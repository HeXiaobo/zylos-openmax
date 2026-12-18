/**
 * Authenticated reads of the local zylos Dashboard, shared by every periodic
 * reader in the comm-bridge daemon (runtime-metrics, task inventory).
 *
 * Dashboard auth: when zylos-dashboard has password auth enabled, all
 * `/api/*` routes return 401 unless authenticated. The client exchanges a
 * `zylos_ak_...` API key at `POST /api/auth/token` for a short-lived session
 * token (`zylos_st_...`), caches it until expiry (with a safety margin), and
 * attaches it to its Dashboard reads. A 401 from a read triggers one
 * re-exchange + one retry.
 *
 * Legacy HTTP key auto-provisioning: when the client
 * has no working key — none configured and the dashboard demands auth
 * (a read answers 401), or the exchange itself returns 401 (invalid key) — it
 * self-provisions via the dashboard's local CLI
 * (`api-key.js generate openmax-metrics read`, falling back to
 * `api-key.js rotate openmax-metrics` when the name already exists), parses
 * the `Key: zylos_ak_...` line from stdout, persists it into config.json
 * `metricsReport.dashboardApiKey` (via updateConfig, so the in-memory config
 * stays coherent), and proceeds with the normal exchange in the same read.
 * Core decides whether the component may provision a key.
 * A manually configured key is always tried first. Auto-provision runs at
 * most ONCE per client (success or fail — no rotate-loops); if the CLI is
 * missing/fails/unparseable, or a provisioned key is still rejected, the
 * client warns once and goes quiet until restart.
 *
 * One client per key name and process: the comm-bridge daemon creates the
 * metrics client once and hands it to every reader, so they share one session
 * token and one provision attempt (two clients would each rotate the same
 * `openmax-metrics` key and revoke each other's). A reader created without
 * one gets its own (tests, CLIs).
 *
 * Session-group starts (group-launch.js) use a second client with their own
 * key, `openmax-groups`, scoped `groups.read,groups.control,groups.settings`
 * (`keyName` / `keyScope` / `persistKey`), persisted at
 * `groupLaunch.dashboardApiKey`. The metrics key keeps its `read` scope: it is
 * never rotated or widened here. `request` sends a POST / PUT body with the
 * same token handling as `get`.
 *
 * Moved out of metrics-reporter.js unchanged; deps are injected so the logic
 * is unit-testable without a live dashboard (see metrics-reporter.test.js).
 */

import fs from 'fs';
import http from 'node:http';
import path from 'path';
import { execFile as execFileCb } from 'child_process';
import { promisify } from 'util';
import { updateConfig } from './config.js';

import { isSandboxed, zylosDir } from './sandbox.js';
import { SANDBOX_DASHBOARD_PORT } from './dashboard-address.js';
export const DASHBOARD_FETCH_TIMEOUT_MS = 5000;
const TOKEN_EXPIRY_MARGIN_MS = 30_000;

// Dashboard-local API-key CLI (same machine/user — reads/writes the dashboard
// store directly, no HTTP auth involved). Overridable via `apiKeyCliPath` for
// tests / nonstandard layouts.
const DEFAULT_API_KEY_CLI = path.join(zylosDir(), '.claude/skills/dashboard/scripts/api-key.js');
const PROVISION_KEY_NAME = 'openmax-metrics';
const PROVISION_KEY_SCOPE = 'read';
const DEFAULT_PURPOSE = 'runtime-metrics and task inventory';
const KEY_LINE_RE = /^(?:Key|New key): (zylos_ak_\S+)$/m;
const CLI_TIMEOUT_MS = 15_000;

const promisifiedExecFile = promisify(execFileCb);
const realExecFile = (file, args) => promisifiedExecFile(file, args, { timeout: CLI_TIMEOUT_MS });

// Default key persister — writes the provisioned key into openmax's own
// config.json via updateConfig so the in-memory config cache stays coherent.
function persistKeyToConfig(key) {
  persistKeyToConfigSection('metricsReport')(key);
}

// Only the main service supplies this transport. Core checks the component
// on each new connection, so all Dashboard callers share its keep-alive pool.
export function createDashboardSocket({
  socketPath = path.join(zylosDir(), 'sock/dashboard.sock'),
  component = process.env.ZYLOS_COMPONENT || 'openmax',
  notify = () => {},
  warn = () => {},
} = {}) {
  const agent = new http.Agent({ keepAlive: true });
  function available() {
    return fs.statSync(socketPath, { throwIfNoEntry: false }) !== undefined;
  }

  async function request(method, pathname, body, timeout, peerFallbackKind) {
    const signal = AbortSignal.timeout(timeout);
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        socketPath, agent, method, path: pathname, signal,
        headers: {
          'X-Zylos-Component': component,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      }, resolve);
      req.on('error', reject);
      req.end(body);
    }).catch(error => {
      // A failed connect cannot have delivered a group write to Core.
      if (error.syscall !== 'connect' || !['ECONNREFUSED', 'ENOENT'].includes(error.code)) throw error;
      if (!warnedSocketConnection) {
        warnedSocketConnection = true;
        warn(`Dashboard socket connection failed (${error.code}); falling back to legacy HTTP`);
      }
      return null;
    });
    if (res === null) return null;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (peerFallbackKind && res.statusCode === 403) {
      let error;
      try { error = JSON.parse(bytes.toString()).error; } catch { /* preserve non-JSON refusals */ }
      if (error?.code === 'COMPONENT_PEER_MISMATCH') {
        if (!warnedSocketPeerMismatch) {
          warnedSocketPeerMismatch = true;
          warn(`Dashboard socket peer verification failed (COMPONENT_PEER_MISMATCH) for ${peerFallbackKind}; falling back to legacy HTTP`);
        }
        return null;
      }
    }
    return new Response([204, 205, 304].includes(res.statusCode) ? null : bytes, {
      status: res.statusCode, headers: res.headers,
    });
  }
  let schedules = false;
  let groups = false;
  let notified = false;
  let warnedUnsupported = false;
  let warnedRefreshFailure = false;
  let warnedSocketConnection = false;
  let warnedSocketPeerMismatch = false;
  let pending;
  async function refresh() {
    const res = await request('GET', '/api/host/grants', undefined, DASHBOARD_FETCH_TIMEOUT_MS);
    if (res === null) {
      schedules = groups = false;
      return;
    }
    if (res?.status === 404 || (res?.status === 403 && (await res.json()).error?.code === 'API_NOT_REGISTERED')) {
      schedules = groups = false;
      if (!warnedUnsupported) {
        warnedUnsupported = true;
        warn('Dashboard grants endpoint is unavailable on this Core');
      }
      return;
    }
    if (res?.status !== 200) throw new Error('grants unavailable');
    const grants = (await res.json()).dashboardApi;
    if (!Array.isArray(grants)) throw new Error('invalid grants');
    warnedRefreshFailure = false;
    const full = action => grants.some(g => g?.action === action && g.scope?.channel === '*');
    const read = full('groups.read');
    const control = full('groups.control');
    const settings = grants.some(g => g?.action === 'groups.settings' && g.scope == null);
    schedules = full('schedules.read');
    groups = read && control && settings;
    if (!notified && !schedules && !read && !control && !settings) {
      notified = true;
      void Promise.resolve().then(() => notify({
        event_id: 'openmax-dashboard-grants-v1',
        text: '如需通过 Dashboard 上报任务清单和按会话设置模型，请在支持组件完全访问的 Core 中打开 openmax 权限，'
          + '为 schedules.read、groups.read、groups.control 选择所有频道，并勾选 groups.settings。',
      })).catch(() => warn('Dashboard grant notice failed'));
    }
  }
  function refreshGrants() {
    pending ??= refresh().catch(() => {
      schedules = groups = false;
      if (!warnedRefreshFailure) {
        warnedRefreshFailure = true;
        warn('Dashboard grants unavailable');
      }
    }).finally(() => { pending = undefined; });
    return pending;
  }
  return { available, request, refreshGrants,
    canReadSchedules: () => schedules, canLaunchGroups: () => groups };
}

/** A persister writing the key to `config[section].dashboardApiKey`. */
export function persistKeyToConfigSection(section) {
  return (key) => updateConfig((cfg) => {
    cfg[section] = cfg[section] || {};
    cfg[section].dashboardApiKey = key;
  });
}

/**
 * @returns {{
 *   get: (port: number, pathname: string, opts?: {readBody?: boolean, timeoutMs?: number}) => Promise<object|null>,
 *   request: (port: number, method: string, pathname: string, opts?: {body?: object, readBody?: boolean, timeoutMs?: number}) => Promise<object|null>,
 *   isQuiet: () => boolean,
 * }}
 *   `get` resolves to the Response (or, with `readBody`, a Response-like
 *   `{ok, status, json}` whose body was read inside the deadline), or null
 *   when no token can be had this read (transient exchange failure, or the
 *   unrecoverable auth state that has already warned). Network errors and
 *   timeouts throw. `isQuiet` is true after that unrecoverable auth state.
 *   `timeoutMs` replaces the client's deadline (`fetchTimeoutMs`) for that one
 *   call only (the request itself, not the token exchange); with `readBody`
 *   or on the socket it covers the body too.
 */
export function createDashboardClient({
  log,
  warn,
  dashboardApiKey = '',
  sandboxed = isSandboxed(),
  dashboardSocket = null,
  fetch = globalThis.fetch,
  now = Date.now,
  execFile = realExecFile,
  fileExists = fs.existsSync,
  persistKey = persistKeyToConfig,
  apiKeyCliPath = DEFAULT_API_KEY_CLI,
  fetchTimeoutMs = DASHBOARD_FETCH_TIMEOUT_MS,
  keyName = PROVISION_KEY_NAME,
  keyScope = PROVISION_KEY_SCOPE,
  purpose = DEFAULT_PURPOSE,
  configKey = 'metricsReport.dashboardApiKey',
} = {}) {
  let apiKey = dashboardApiKey;       // may be replaced by an auto-provisioned key
  const useSocket = () => !sandboxed && dashboardSocket?.available();
  async function refreshGrants() {
    if (useSocket()) await dashboardSocket.refreshGrants();
  }
  let provisionAttempted = false;     // auto-provision runs at most once per client
  let provisionPromise = null;        // serialize overlapping reads onto one attempt
  let authQuiet = false;              // unrecoverable auth state — warned once, quiet until restart
  let cachedToken = null;             // { token, expiresAtMs }

  // With `readBody`, the body is read inside the same deadline and returned
  // as a Response-like `{ok, status, json}`; otherwise only the response
  // headers are bounded, as before.
  async function fetchWithTimeout(url, opts = {}, { readBody = false, timeoutMs = fetchTimeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: controller.signal });
      if (!readBody) return res;
      const text = await res.text();
      return { ok: res.ok, status: res.status, json: async () => JSON.parse(text) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Exchange the API key for a session token. Returns:
  //   { token }             — success (token cached)
  //   { token: null }       — transient failure, retried next read
  //   { invalidKey: true }  — 401, the key is invalid → auto-provision path
  async function exchangeToken(port) {
    const res = await fetchWithTimeout(`http://127.0.0.1:${port}/api/auth/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (res.status === 401) return { invalidKey: true };
    if (!res.ok) return { token: null };
    const body = await res.json();
    const expiresAtMs = body.ttl_seconds != null
      ? now() + body.ttl_seconds * 1000
      : (body.expires_at ? Date.parse(body.expires_at) : now());
    cachedToken = { token: body.token, expiresAtMs };
    return { token: body.token };
  }

  async function runApiKeyCli(args) {
    const { stdout } = await execFile(process.execPath, [apiKeyCliPath, ...args]);
    return String(stdout);
  }

  // Generate (or rotate, when the name already exists) an API key via the
  // dashboard's local CLI and parse it from stdout. Throws on any failure
  // (CLI missing, non-zero exit, unparseable output).
  async function provisionKey() {
    if (!fileExists(apiKeyCliPath)) {
      throw new Error(`dashboard api-key CLI not found at ${apiKeyCliPath}`);
    }
    let stdout;
    try {
      stdout = await runApiKeyCli(['generate', keyName, keyScope]);
    } catch (err) {
      const errText = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
      if (!/already exists/i.test(errText)) throw err;
      stdout = await runApiKeyCli(['rotate', keyName]);
    }
    const m = KEY_LINE_RE.exec(stdout);
    if (!m) throw new Error('could not parse api key from CLI output');
    return m[1];
  }

  // Make sure we have an auto-provisioned key to try. At most one provision
  // attempt per client (success or fail); any dead end here warns once and
  // silences the client until restart. Returns true when a fresh key was
  // provisioned and persisted.
  async function ensureProvisionedKey() {
    if (provisionPromise) return provisionPromise;
    if (provisionAttempted) {
      authQuiet = true;
      warn(`dashboard api key "${keyName}" rejected (401) after auto-provision — `
        + `${purpose} unavailable until restart`);
      return false;
    }
    provisionAttempted = true;
    provisionPromise = (async () => {
      const key = await provisionKey();
      apiKey = key;
      persistKey(key);
      log?.(`dashboard api key auto-provisioned ("${keyName}") and saved to config`);
      return true;
    })();
    try {
      return await provisionPromise;
    } catch (err) {
      authQuiet = true;
      warn(`dashboard api key auto-provision failed (${err?.message || err}) — `
        + `${purpose} needs the dashboard component, or set ${configKey} manually; `
        + `${purpose} unavailable until restart`);
      return false;
    } finally {
      provisionPromise = null;
    }
  }

  // Get a session token, auto-provisioning the key when there is none or the
  // current one is rejected. Returns the token string, or null to skip this
  // read (transient exchange failures retry next time; unrecoverable auth
  // states have warned once and set authQuiet).
  async function getToken(port) {
    if (cachedToken && cachedToken.expiresAtMs - TOKEN_EXPIRY_MARGIN_MS > now()) {
      return cachedToken.token;
    }
    cachedToken = null;
    if (!apiKey && !(await ensureProvisionedKey())) return null;
    let r = await exchangeToken(port);
    if (r.invalidKey) {
      if (!(await ensureProvisionedKey())) return null;
      r = await exchangeToken(port);
      if (r.invalidKey) {
        // The freshly provisioned key is rejected too — provisionAttempted is
        // already set, so this warns once and goes quiet.
        await ensureProvisionedKey();
        return null;
      }
    }
    return r.token;
  }

  /**
   * GET `pathname` with the current token. A 401 re-exchanges (or provisions)
   * once and retries once. Returns the Response, or null when no token can be
   * had this read (transient exchange failure, or the unrecoverable auth state
   * that has already warned). Network errors and timeouts throw.
   */
  async function dashboardGet(port, pathname, { readBody = false, timeoutMs = fetchTimeoutMs } = {}) {
    return dashboardRequest(port, 'GET', pathname, { readBody, timeoutMs });
  }

  /**
   * `get` for any method; `body` is sent as JSON. Same token handling: a 401
   * re-exchanges (or provisions) once and retries once.
   */
  async function dashboardRequest(port, method, pathname, { body, readBody = false, timeoutMs = fetchTimeoutMs } = {}) {
    const init = method === 'GET' ? {} : {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const jsonHeaders = body === undefined ? {} : { 'Content-Type': 'application/json' };
    if (sandboxed) {
      return fetchWithTimeout(`http://127.0.0.1:${SANDBOX_DASHBOARD_PORT}${pathname}`, {
        ...init, redirect: 'error', ...(body === undefined ? {} : { headers: jsonHeaders }),
      }, { readBody, timeoutMs });
    }
    const groupRequest = keyName === 'openmax-groups';
    const scheduleRequest = /^\/api\/schedules(?:[/?]|$)/.test(pathname);
    if (groupRequest) await refreshGrants();
    if (useSocket()) {
      if (groupRequest ? dashboardSocket.canLaunchGroups() : !scheduleRequest || dashboardSocket.canReadSchedules()) {
        const peerFallbackKind = groupRequest ? 'groups' : scheduleRequest ? 'schedules' : undefined;
        const response = await dashboardSocket.request(method, pathname, init.body, timeoutMs,
          peerFallbackKind);
        if (response) return response;
      }
      if (authQuiet) return null;
    }
    const get = (token) => fetchWithTimeout(`http://127.0.0.1:${port}${pathname}`, {
      ...init,
      headers: { ...jsonHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, { readBody, timeoutMs });
    let token = null;
    if (apiKey) {
      token = await getToken(port);
      if (!token) return null;
    }
    let res = await get(token);
    if (res.status === 401) {
      // With a key: session token expired/revoked server-side — re-exchange
      // once. Without one: the dashboard demands auth — auto-provision a key
      // (inside getToken). Either way, retry the read once.
      cachedToken = null;
      token = await getToken(port);
      if (!token) return null;
      res = await get(token);
    }
    return res;
  }

  return { get: dashboardGet, request: dashboardRequest, refreshGrants,
    isQuiet: () => authQuiet && !useSocket() };
}
