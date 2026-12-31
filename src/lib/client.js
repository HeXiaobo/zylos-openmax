/**
 * Shared HTTP client for all REST calls.
 *
 * The agent only talks to ONE REST surface: cws-core (server.bff_url).
 * cws-core acts as the gateway for cws-kb and cws-as — KB/AS routes are
 * forwarded server-side, not called directly.
 *
 *   - cws-core gateway → /me, /members, /agents, /projects, /tasks, /issues,
 *                        /conversations, /conversations/{id}/messages,
 *                        /api/v1/kbs/*, /api/v1/orgs/{orgId}/*,
 *                        /api/v1/artifacts/*
 *                        base URL  : server.bff_url
 *                        scope hdr : X-Org-Id (for kb/as paths)
 *
 * Multi-org JWT routing
 * ---------------------
 * Every request resolves its bearer token via `getAccessToken(orgId)`. When
 * the caller threads an `orgId` (kbClient/asClient factories, comm-bridge's
 * per-org REST helpers `getForOrg`/`postForOrg`/...), that org's cached JWT
 * is used. When `orgId` is omitted, we fall back to `resolveDefaultOrgId()`
 * (env COCO_ORG_ID, or the single enabled org). This keeps single-org
 * deployments and one-shot CLIs working without code changes, while
 * multi-org deployments get correctly-scoped tokens per request.
 *
 * Cloudflare Access (test env only): every request is also tagged with the
 * CF-Access-Client-Id / CF-Access-Client-Secret headers from `cf-access.js`.
 * Delete that import + spread when promoting to production.
 *
 * On success: returns parsed JSON (or raw text if response is not JSON).
 * On HTTP error: throws Error whose .message is the server's error detail
 * and .status carries the HTTP status code.
 */

import { loadConfig, resolveDefaultOrgId } from './config.js';
import { getAccessToken, invalidate as invalidateToken, exchange as exchangeToken } from './token.js';
import { cfAccessHeaders } from './cf-access.js';
import { redactSecrets } from './redact.js';
import { parseJsonLossless } from './lossless-json.js';
import { fetchFollowingRedirects } from './follow-redirects.js';

// 401 → refresh-and-retry throttle. Keyed by effective orgId (default-org
// resolved when orgId is omitted). Records the timestamp of the last
// 401-triggered refresh; subsequent 401s within the window propagate
// without re-refreshing — protects /auth/refresh from being storm-called
// during a server-side outage or a misconfigured request that always 401s.
const REFRESH_ON_401_WINDOW_MS = 10 * 60 * 1000;   // 10 minutes
const _last401RefreshByOrg = new Map();

function tryConsumeRefreshAttempt(effectiveOrgId) {
  const key = String(effectiveOrgId || '');
  const now = Date.now();
  const last = _last401RefreshByOrg.get(key) || 0;
  if (now - last < REFRESH_ON_401_WINDOW_MS) return false;
  _last401RefreshByOrg.set(key, now);
  return true;
}

let activeApiKey = null;
let activeBaseUrl = null;
let activeHeaders = null;

export function setApiKey(token)  { activeApiKey = token || null; }
export function setBaseUrl(url)   { activeBaseUrl = url || null; }
export function setHeaders(h)     { activeHeaders = h || null; }

// ============================================================================
//  Base URL / token / header resolution
// ============================================================================

function resolveBaseUrl() {
  if (activeBaseUrl) return activeBaseUrl;
  if (process.env.COCO_API_URL) return process.env.COCO_API_URL;
  const cfg = loadConfig();
  return cfg.server?.bff_url
      || cfg.comm?.core_url || cfg.comm?.api_url
      || 'http://127.0.0.1:8080';
}

async function resolveToken(orgId) {
  // Prefer an explicitly-set override (tests / one-shot CLI invocations).
  if (activeApiKey) return activeApiKey;
  // Allow an env-supplied bearer to override the cached agent JWT — useful
  // for "act as user" one-shot ops (e.g. running an admin-only command from
  // the agent runtime by minting a user JWT first). Never persisted.
  if (process.env.COCO_USER_TOKEN) return process.env.COCO_USER_TOKEN;
  // Historical CLI/smoke-test name. Keep it as a compatibility fallback so
  // the environment variable documented by every operations reference is
  // actually honored by one-shot commands.
  if (process.env.COCO_AUTH_TOKEN) return process.env.COCO_AUTH_TOKEN;
  // Use the token manager: returns a cached or freshly-refreshed JWT for
  // the given org. Falls back to the raw api_key if token.js cannot reach
  // cws-core (e.g. offline). Note: the api_key works as a bearer only on
  // /auth/agent/token — every other endpoint requires a real JWT.
  try {
    return await getAccessToken(orgId || resolveDefaultOrgId());
  } catch {
    return loadConfig().agent?.api_key || '';
  }
}

/**
 * Re-acquire the agent JWT for an org after a 401 the built-in single retry
 * did not cure (see auth-retry.js). Drops the cached token so the next request
 * re-reads the shared token file — adopting a pair another process has just
 * rotated — and with `force` mints a fresh one from the api_key, which cannot
 * be a revoked token. A no-op while an explicit bearer override is in effect
 * (setApiKey / COCO_USER_TOKEN / COCO_AUTH_TOKEN): there is nothing to renew.
 */
export async function reacquireToken(orgId, { force = false } = {}) {
  if (activeApiKey || process.env.COCO_USER_TOKEN || process.env.COCO_AUTH_TOKEN) return;
  const effectiveOrgId = orgId || resolveDefaultOrgId() || '';
  invalidateToken(effectiveOrgId);
  if (force) await exchangeToken(effectiveOrgId);
}

function resolveCoreHeaders() {
  if (activeHeaders) return activeHeaders;
  const cfg = loadConfig();
  const out = {};
  const deviceId = cfg.agent?.device_id || cfg.device_id || process.env.COCO_DEVICE_ID    || '';
  const version  = cfg.agent?.app_version || cfg.app_version || process.env.COCO_CLIENT_VERSION || '';
  if (deviceId) out['X-Device-Id']      = deviceId;
  if (version)  out['X-Client-Version'] = version;
  return out;
}

// ============================================================================
//  URL building
// ============================================================================

function buildUrl(baseUrl, path, query) {
  const base = (baseUrl || '').replace(/\/$/, '');
  let url = path.startsWith('http') ? path : `${base}${path}`;
  if (!query) return url;

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const v of value) params.append(key, String(v));
    } else {
      params.set(key, String(value));
    }
  }
  const qs = params.toString();
  if (qs) url += `?${qs}`;
  return url;
}

// ============================================================================
//  Generic request impl (baseUrl + headers injected by caller)
// ============================================================================

// Verbose RPC logging
// -------------------
// Two independent sinks:
//
//   1) stderr — controlled by COCO_RPC_LOG. Default ON; set to '0' to silence
//      it (smoke tests do this so test client output stays clean). Never
//      stdout: the service CLIs print their JSON result there (#474).
//
//   2) file   — controlled by COCO_RPC_LOG_FILE. When set to a path, every
//      RPC line is also appended there (best-effort, sync append, JSON-line
//      friendly). This is **independent of COCO_RPC_LOG** — file logging
//      stays on even when stdout is silenced, which is the integration-phase
//      ask: smoke tests run with stdout off but we still want full traces
//      on disk for post-mortem. Set to empty string or unset to disable.
//
// Tagged `[rpc]` for grep-friendliness.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

function rpcLogConsoleEnabled() {
  return process.env.COCO_RPC_LOG !== '0';
}
function rpcLogFilePath() {
  const p = process.env.COCO_RPC_LOG_FILE;
  return p && p.length > 0 ? p : null;
}

let _rpcLogFileEnsured = false;
function ensureRpcLogDir(filePath) {
  if (_rpcLogFileEnsured) return;
  try { mkdirSync(dirname(filePath), { recursive: true }); } catch {}
  _rpcLogFileEnsured = true;
}
function appendRpcLine(line) {
  const filePath = rpcLogFilePath();
  if (!filePath) return;
  try {
    ensureRpcLogDir(filePath);
    appendFileSync(filePath, `${new Date().toISOString()} ${line}\n`);
  } catch { /* best-effort: don't crash RPCs on disk errors */ }
}

// `logRedactKeys` (optional): extra top-level field names whose values never
// reach the log line, for a route whose payload is sensitive as a whole (e.g.
// the request-signing route: the signed URL and the request body). Applied on
// top of redactSecrets; the request/response objects themselves are untouched.
function redactForLog(data, logRedactKeys) {
  const out = redactSecrets(data);
  if (!Array.isArray(logRedactKeys) || !logRedactKeys.length) return out;
  const hide = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
    const copy = { ...o };
    for (const k of logRedactKeys) if (k in copy) copy[k] = '[REDACTED]';
    return copy;
  };
  // Hide both at the top level and inside a D8 envelope's `data`.
  const top = hide(out);
  if (top && typeof top === 'object' && top.data && typeof top.data === 'object') top.data = hide(top.data);
  return top;
}

function logRpcRequest(method, url, body, orgId, quietOnSuccess, logRedactKeys, sensitiveBody) {
  const tag = orgId ? `org=${orgId}` : '';
  const bodyStr = body === undefined ? '(no body)' :
    sensitiveBody ? '[REDACTED]' : JSON.stringify(redactForLog(body, logRedactKeys));
  const line = `[rpc] → ${method} ${url} ${tag} req: ${bodyStr}`;
  // High-frequency periodic reporters opt into quietOnSuccess: skip the console
  // request line entirely (the response line handles the success/error split).
  // The file sink is unaffected. stderr, never stdout: stdout is the CLI result.
  if (!quietOnSuccess && rpcLogConsoleEnabled()) console.error(line);
  appendRpcLine(line);
}

function logRpcResponse(method, url, status, data, quietOnSuccess, quietStatuses, logRedactKeys, sensitiveBody) {
  let bodyStr;
  try {
    bodyStr = sensitiveBody ? '[REDACTED]' :
      typeof data === 'string' ? data : JSON.stringify(redactForLog(data, logRedactKeys));
  }
  catch { bodyStr = String(data); }
  const line = `[rpc] ← ${method} ${url} resp ${status}: ${bodyStr}`;
  // quietOnSuccess suppresses the console line only for 2xx/3xx; errors (>=400)
  // still log via console.warn so failures are never hidden. The file sink is
  // unaffected. quietStatuses: expected error statuses the caller handles itself
  // (console only). Both levels write to stderr, never stdout (#474).
  const quiet = (quietOnSuccess && status < 400) || (Array.isArray(quietStatuses) && quietStatuses.includes(status));
  if (rpcLogConsoleEnabled() && !quiet) {
    const level = status >= 400 ? 'warn' : 'error';
    console[level](line);
  }
  appendRpcLine(line);
}

// Waits for `promise` until `ms` elapses; then rejects with a TOKEN_TIMEOUT
// error. The promise itself keeps running (a shared token refresh other callers
// may be waiting on, bounded by token.js's own deadline); a rejection it
// settles with after we stopped waiting is consumed here, and the timer is
// cleared either way.
function waitForToken(promise, ms, message) {
  promise.catch(() => {});
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message);
      err.code = 'TOKEN_TIMEOUT';
      reject(err);
    }, Math.max(0, ms));
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function doRequest(baseUrl, method, path, { body, query, extraHeaders, orgId, timeoutMs, quietOnSuccess, quietStatuses, retryOn401 = true, logRedactKeys, sensitiveBody } = {}) {
  const url = buildUrl(baseUrl, path, query);
  // Opt-in deadline for the whole request: resolving the bearer token
  // (possibly a refresh or exchange against cws-core), the send, the response
  // body and the one 401 retry all share it. Without timeoutMs nothing is
  // bounded here, as before.
  const deadline = timeoutMs ? Date.now() + timeoutMs : null;
  const label = `${method} ${url}`;

  // Single attempt: resolve token, send, parse response. Returned shape lets
  // the caller decide whether to retry without re-doing all the bookkeeping.
  const sendOnce = async () => {
    const headers = {
      Accept: 'application/json',
      ...cfAccessHeaders(),
      ...(extraHeaders || {}),
    };
    const token = deadline
      ? await waitForToken(resolveToken(orgId), deadline - Date.now(),
        `${label}: no access token within the ${timeoutMs}ms request deadline`)
      : await resolveToken(orgId);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    logRpcRequest(method, url, body, orgId, quietOnSuccess, logRedactKeys, sensitiveBody);

    // Native fetch has no deadline, so a connection that is accepted and then
    // never answered hangs this promise for as long as the socket stays up —
    // which for a caller driven by an interval timer means its runs pile up
    // behind the hung one. The signal covers the response body too.
    let res, text;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(sensitiveBody ? { redirect: 'error' } : {}),
        ...(deadline ? { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) } : {}),
      });
      text = await res.text();
    } catch (err) {
      if (deadline && err?.name === 'TimeoutError') {
        const timeout = new Error(`${label}: no response within the ${timeoutMs}ms request deadline`);
        timeout.code = 'REQUEST_TIMEOUT';
        timeout.cause = err;
        throw timeout;
      }
      throw err;
    }
    let data;
    // Lossless: integers beyond 2^53 in a response (e.g. a provider ID relayed
    // by cws-connect) keep their exact digits as strings.
    try { data = parseJsonLossless(text); } catch { data = text; }

    logRpcResponse(method, url, res.status, data, quietOnSuccess, quietStatuses, logRedactKeys, sensitiveBody);
    return { res, data, text };
  };

  let attempt = await sendOnce();

  // 401 → refresh JWT and retry once. Throttle to one refresh per orgId per
  // REFRESH_ON_401_WINDOW_MS so an outage or misconfigured request can't
  // storm /auth/refresh. invalidate() clears the in-memory token cache;
  // the retry's resolveToken() will mint a fresh JWT via /auth/agent/token.
  if (attempt.res.status === 401 && retryOn401) {
    const effectiveOrgId = orgId || resolveDefaultOrgId() || '';
    if (tryConsumeRefreshAttempt(effectiveOrgId)) {
      console.warn(
        `[rpc] 401 on ${method} ${url}; refreshing JWT for org=${effectiveOrgId || '(identity)'} and retrying once`,
      );
      invalidateToken(effectiveOrgId);
      attempt = await sendOnce();
    } else {
      console.warn(
        `[rpc] 401 on ${method} ${url}; refresh throttled (last attempt <10min ago), propagating`,
      );
    }
  }

  const { res, data, text } = attempt;
  if (!res.ok) {
    // cws-core error envelope nests human-readable detail under `error`:
    //   { error: { title, status, detail, code, errors: [...] }, request_id, ... }
    // Previous extraction returned the whole `error` object when `detail` was
    // absent at the top level, which produced "[object Object]" as Error.message.
    // Drill into the envelope first, then fall back to flat shapes, then to text.
    let message;
    if (data && typeof data === 'object') {
      const env = (data.error && typeof data.error === 'object') ? data.error : null;
      message = (env && (env.detail || env.title))
             || data.detail
             || data.message
             || (typeof data.error === 'string' ? data.error : null);
    }
    if (!message) message = text || `HTTP ${res.status}`;
    const err = new Error(String(message));
    err.status = res.status;
    err.body = data;
    const retryAfter = res.headers?.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(delay)) err.retryAfterMs = Math.max(0, delay);
    }
    throw err;
  }
  return data;
}

// ============================================================================
//  Frontend URL builder
// ============================================================================

/**
 * Build a browser-navigable frontend URL. The frontend SPA is mounted at
 * `server.frontend_base_path` (default `/workspace`) on the same origin as
 * bff_url. Example:
 *
 *   frontendUrl('/knowledge?kb=xxx&node=yyy')
 *   → '{bff_url}/workspace/knowledge?kb=xxx&node=yyy'
 */
export function frontendUrl(path) {
  const base = resolveBaseUrl().replace(/\/$/, '');
  const prefix = (loadConfig().server?.frontend_base_path || '/workspace').replace(/\/$/, '');
  const p = (path && !path.startsWith('/')) ? `/${path}` : (path || '');
  return `${base}${prefix}${p}`;
}

// ============================================================================
//  cws-core client (module-global helpers — backward compatible)
// ============================================================================

async function request(method, path, opts = {}) {
  const { keepCursor, keepEnvelope, ...reqOpts } = opts;
  const result = await doRequest(resolveBaseUrl(), method, path, {
    ...reqOpts,
    extraHeaders: { ...resolveCoreHeaders(), ...(opts.extraHeaders || {}) },
  });
  // cws-core wraps every response in a D8 envelope:
  //   - single:     { data, request_id, server_time }
  //   - paginated:  { data, pagination, request_id, server_time }
  //   - cursor:     { data, next_cursor?, request_id, server_time }
  // The cursor form is only surfaced to callers that opt in (keepCursor) so
  // every existing caller keeps receiving the bare `data` exactly as before.
  // keepEnvelope returns the whole response, for a route that puts more than
  // `data` / `pagination` at the top level (e.g. the page comments list's
  // `current_revision_id`).
  if (keepEnvelope) return result;
  if (keepCursor) {
    if (result && typeof result === 'object' && 'data' in result && 'request_id' in result) {
      return { data: result.data, next_cursor: result.next_cursor };
    }
    return { data: result, next_cursor: undefined };
  }
  if (result && typeof result === 'object' && 'data' in result && 'request_id' in result) {
    if ('pagination' in result) {
      return { data: result.data, pagination: result.pagination };
    }
    return result.data;
  }
  return result;
}

// Default-org variants (use COCO_ORG_ID env or single-enabled-org).
// `get` takes an optional `{ timeoutMs }` so a caller that must not block
// indefinitely (e.g. a best-effort pre-send roster fetch) can bound the
// request; omitting it preserves the original no-deadline behaviour.
export const get   = (path, query, { timeoutMs } = {}) => request('GET', path, { query, timeoutMs });
export const post  = (path, body)  => request('POST',   path, { body });
export const patch = (path, body)  => request('PATCH',  path, { body });
export const put   = (path, body)  => request('PUT',    path, { body });
export const del   = (path)        => request('DELETE', path);

// Org-aware variants. Use these in any code path that knows which org it's
// running on (e.g. per-org WS message handlers, multi-org CLI commands).
// They resolve the JWT against that specific org's cache, so a multi-org
// agent never accidentally calls cws-core with the wrong org's token.
// `logRedactKeys` (optional) hides whole response fields from the [rpc] log
// lines, like postForOrg's (e.g. billing numbers in billing.js reads).
// `sensitiveBody` hides all request/response content and refuses redirects
// on routes carrying credentials, including non-JSON upstream error bodies.
// `keepEnvelope` returns the whole response instead of unwrapping `data`.
export const getForOrg   = (orgId, path, query, { timeoutMs, extraHeaders, quietOnSuccess, quietStatuses, logRedactKeys, sensitiveBody, keepEnvelope } = {}) =>
  request('GET', path, { query, orgId, timeoutMs, extraHeaders, quietOnSuccess, quietStatuses, logRedactKeys, sensitiveBody, keepEnvelope });
// `extraHeaders` rides along like getForOrg's (e.g. Acquire's
// X-Connect-Client-Capabilities); `logRedactKeys` hides whole fields from the
// [rpc] log lines (see redactForLog).
export const postForOrg  = (orgId, path, body, { timeoutMs, quietOnSuccess, quietStatuses, retryOn401, extraHeaders, logRedactKeys, sensitiveBody } = {}) =>
  request('POST', path, { body, orgId, timeoutMs, quietOnSuccess, quietStatuses, retryOn401, extraHeaders, logRedactKeys, sensitiveBody });

// Org-scoped GET that also attaches caller-supplied request headers — used when
// a route needs a one-shot bearer that is NOT the org JWT (e.g. cws-connect's
// X-Channel-Bind-Token, a short-lived credential-pull token). Same org-scoped
// JWT resolution + D8 envelope unwrapping as getForOrg.
// `sensitiveBody` (optional) as for getForOrg (a channel credential pull).
export const getForOrgWithHeaders = (orgId, path, extraHeaders, query, { sensitiveBody } = {}) =>
  request('GET', path, { query, orgId, extraHeaders, sensitiveBody });
// Org-scoped GET for cursor-paged endpoints: same JWT resolution as getForOrg,
// but resolves to `{ data, next_cursor }` (next_cursor undefined when the server
// omits it — e.g. the last page, or an older backend without cursor paging).
// `extraHeaders` (optional) rides along like getForOrgWithHeaders — e.g. the
// connect catalog's X-Connect-Client-Capabilities.
export const getForOrgPage = (orgId, path, query, { timeoutMs, extraHeaders } = {}) =>
  request('GET', path, { query, orgId, timeoutMs, extraHeaders, keepCursor: true });
// `logRedactKeys` as for getForOrg (a KB page comment edit hides its `body`).
export const patchForOrg = (orgId, path, body, { logRedactKeys } = {}) => request('PATCH', path, { body, orgId, logRedactKeys });
// `quietStatuses` / `sensitiveBody` / `logRedactKeys` as for getForOrg (the
// task inventory PUT keeps its up-to-2 MB snapshot out of the [rpc] log; a KB
// page content write hides its `body`).
export const putForOrg   = (orgId, path, body, { timeoutMs, quietOnSuccess, quietStatuses, retryOn401, sensitiveBody, logRedactKeys } = {}) =>
  request('PUT', path, { body, orgId, timeoutMs, quietOnSuccess, quietStatuses, retryOn401, sensitiveBody, logRedactKeys });
export const delForOrg   = (orgId, path)        => request('DELETE', path, { orgId });

/**
 * Prefix a logical path with the cws-core API prefix.
 *
 * Override via COCO_API_PREFIX to talk to a different deployment.
 */
export function apiPath(p) {
  const prefix = process.env.COCO_API_PREFIX ?? '/api/v1';
  return prefix + p;
}

// ============================================================================
//  Org-scoped clients for KB and AS routes
// ============================================================================

function makeClient(baseUrl, scopeHeaders, orgId) {
  const wrap = (method) => (path, second) => {
    const opts = method === 'GET' ? { query: second } : { body: second };
    return doRequest(baseUrl, method, path, { ...opts, extraHeaders: scopeHeaders, orgId });
  };
  return {
    get:    wrap('GET'),
    post:   wrap('POST'),
    patch:  wrap('PATCH'),
    put:    wrap('PUT'),
    del:    (path) => doRequest(baseUrl, 'DELETE', path, { extraHeaders: scopeHeaders, orgId }),
    baseUrl,
    headers: scopeHeaders,
    orgId,
  };
}

/**
 * Org-scoped client for cws-kb routes (forwarded by cws-core gateway).
 *
 * @param {string} [orgId]  override the resolved org id (else uses COCO_ORG_ID,
 *                          or the single enabled org from config.orgs)
 */
export function kbClient(orgId) {
  const oid = orgId || resolveDefaultOrgId();
  const headers = oid ? { 'X-Org-Id': oid } : {};
  return makeClient(resolveBaseUrl(), headers, oid);
}

/**
 * Org-scoped client for cws-as routes (forwarded by cws-core gateway).
 */
export function asClient(orgId) {
  const oid = orgId || resolveDefaultOrgId();
  const headers = oid ? { 'X-Org-Id': oid } : {};
  return makeClient(resolveBaseUrl(), headers, oid);
}

// ============================================================================
//  Raw helpers (used by upload flows that need direct fetch)
// ============================================================================

/**
 * PUT raw bytes to an absolute (typically pre-signed) URL.
 *
 * Pre-signed URLs carry their own AWS SigV4 auth in the query string, so we
 * don't add a Bearer token. We DO inject `CF-Access-Client-*` headers on
 * every outbound request — the BFF gateway fronts both the API and the
 * artifact storage (`{bff_url}/cws-artifacts/*`) through the same
 * Cloudflare Access zone, and any request without service-token headers
 * gets 302'd to the login page. Sending CF headers to a pure third-party
 * S3/MinIO endpoint is harmless (the headers are ignored).
 */
export async function putBytes(url, buf, contentType, extraHeaders = {}) {
  const headers = {
    'Content-Type': contentType || 'application/octet-stream',
    ...cfAccessHeaders(),
    ...extraHeaders,
  };
  const res = await fetch(url, { method: 'PUT', headers, body: buf });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`PUT ${res.status}: ${text || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return { ok: true, status: res.status };
}

/**
 * GET raw bytes from an absolute URL. Used to fetch the download URLs returned
 * by `/artifacts/resolve`. Mirrors `putBytes` re: CF Access injection.
 *
 * The URL may be a short-lived platform link that redirects to the storage
 * object; redirects are followed (bounded, https never downgraded, each URL
 * requested once — see follow-redirects.js). A failed GET is not retried here:
 * the link may be single-use, so callers that can re-resolve do so instead.
 */
export async function getBytes(url, { fetchImpl } = {}) {
  const res = await fetchFollowingRedirects(url, { headers: cfAccessHeaders(), fetchImpl });
  if (!res.ok) {
    // Release the failed response's body (the caller may re-resolve and retry).
    try { await res.body?.cancel?.(); } catch { /* best effort */ }
    const err = new Error(`GET ${res.status}: ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}
