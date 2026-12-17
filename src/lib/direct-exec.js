/**
 * Direct-mode local-egress execution for cws-connect connections.
 *
 * For a `direct` connection this agent holds a real `access_token` in the local
 * credential cache and the action catalog carries a `url_template` (+ optional
 * `headers_template`) per action. This module takes an action slug + params and:
 *
 *   1. resolves the action definition from the LOCAL catalog,
 *   2. validates params against the action's `input_schema` (lenient — the
 *      authoritative check still runs provider/server-side),
 *   3. fills `{placeholder}` tokens in the url_template (path + query) from BOTH
 *      the action params AND the credential's `url_placeholders` (connection-owned
 *      NON-secret URL parts like a self-hosted connector's `base_url` — e.g.
 *      Jenkins, whose url_template starts with "{base_url}"), builds the JSON body
 *      from the *remaining* params, and injects the credential's auth generically
 *      (canonical `Authorization: <scheme> <token>` derived from token_type, or an
 *      optional auth_injection descriptor placing it in a custom header/query)
 *      plus any templated headers,
 *   4. makes the HTTP request FROM THIS HOST directly to the provider, and
 *      (B2: an action whose headers_template carries the reserved
 *      X-Openmax-Token-Exchange header gets a Meta PAGE token derived from the
 *      connection's user token instead, cached in
 *      `<connectionId>.page-tokens.json` for 45 min — see meta-page-token.js),
 *   5. returns the SAME shape the server execute path returns —
 *      `{ status_code, headers, body }` — as a raw passthrough (the provider
 *      body is never transformed; the LLM reads it).
 *
 * SECURITY RED LINE: request assembly is code-driven from the catalog. The
 * caller/LLM only supplies `action` + `params`; it can NEVER supply a free-form
 * URL. The action name must resolve in the catalog and the URL can only be the
 * registered `url_template` expanded with schema-checked params.
 *
 * Host protection: a placeholder the connection provides in url_placeholders
 * (e.g. Shopify `shop`, Amazon `region_host`, `base_url`) can never be
 * overridden by a caller param (400 on a differing value), and every assembled
 * request's origin must be one the catalog / connection defines, or — when the
 * caller fills the host — one the connector's static host rule
 * (STATIC_HOST_RULES) admits, or a label under a domain the template fixes
 * (403 otherwise), before the credential is attached. Redirects are followed
 * by this module, and credential headers are dropped once a redirect leaves
 * the original origin.
 *
 * Token lifecycle (O4): two independent signals answer two questions.
 *   - `token_type` gates whether a token can be refreshed AT ALL: cws-connect
 *     stores `"api_key"` for api_key connections (no refresh flow) and
 *     `"bearer"` for OAuth. An api_key is NEVER refreshed — not proactively, not
 *     on a 401; a provider 401 is surfaced to the user.
 *   - `expires_at` gates whether a refreshable (OAuth) token should be refreshed
 *     PROACTIVELY before the call: present AND near/expired → refresh first.
 * A refreshable token WITHOUT `expires_at` (non-expiring OAuth like GitHub) is
 * not refreshed proactively but IS refreshed reactively — a provider 401
 * triggers a single refresh + retry; a second 401 is surfaced (no loop).
 * Refresh = re-acquire via cws-core (injected `acquire`) + re-save the cache.
 *
 * Server-side request signing: a connection whose credential carries
 * `request_signing` (set by cws-connect on Acquire, never inferred from the
 * connector slug) has every plain-path request signed by cws-core /sign
 * before it is sent — see sendSigned in invokeDirect and request-signing.js.
 * request_spec actions, `_download` and the Meta page-token exchange are not
 * signed in this phase and fail closed (422) on such a connection.
 *
 * Pure-ish: `fetch`, `acquire`, and `saveCache` are injectable so this is unit
 * testable without network or disk. No import-time side effects.
 */

import { redactSecrets } from './redact.js';
import { isUnsafeIntegerLiteral, parseJsonLossless, rawifyUnsafeIntegers } from './lossless-json.js';
import { errorCodeOf, requestSigningOf, signWithRetry } from './request-signing.js';
import { specError } from './request-spec/errors.js';
import { parseRequestSpec, validateRequestSpec } from './request-spec/spec.js';
import { evalExpression, evalTemplate, isMissing } from './request-spec/template.js';
import { buildRfc822 } from './request-spec/rfc822.js';
import { resolveFiles } from './request-spec/files.js';
import { runPrefetch } from './request-spec/prefetch.js';
import { runResumableUpload } from './request-spec/resumable.js';
import { parseBatchResponse } from './request-spec/batch.js';
import { summarizeParams, summarizeFiles } from './request-spec/redact.js';
import { formEncode } from './request-spec/encoders/form.js';
import * as jsonEncoder from './request-spec/encoders/json.js';
import * as formEncoder from './request-spec/encoders/form.js';
import * as noneEncoder from './request-spec/encoders/none.js';
import * as mediaEncoder from './request-spec/encoders/media.js';
import * as multipartRelatedEncoder from './request-spec/encoders/multipart-related.js';
import * as multipartFormEncoder from './request-spec/encoders/multipart-form.js';
import * as batchMixedEncoder from './request-spec/encoders/batch-mixed.js';
import {
  findExchangeMarker,
  isExchangeHeaderName,
  parseExchangeMarker,
  validateGraphId,
  graphVersionOf,
  isGraphOrigin,
  isGraphTokenError,
  createPageTokenResolver,
  defaultPageTokenCache,
  TOKEN_EXCHANGE_HEADER,
  META_GRAPH_ORIGIN,
} from './meta-page-token.js';

// Cap on the provider response we read into memory (mirrors the server-side
// 10MB read limit). A larger body is truncated (and flagged) rather than
// buffered without bound.
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

// Refresh an OAuth token this many ms BEFORE its stated expiry, so a request
// launched right at the edge does not race the clock.
export const DEFAULT_EXPIRY_SKEW_MS = 60 * 1000;

// Methods that carry a request body built from the leftover params.
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// ---------------------------------------------------------------------------
//  Catalog resolution
// ---------------------------------------------------------------------------

/**
 * Resolve an action slug ("toolkit-slug/action-name") to its catalog entry.
 * Matches on "<toolkit>/<action>" first (the canonical invoke form), then falls
 * back to a bare "<action>" match. Returns null when nothing matches.
 */
export function resolveActionDef(actions, actionSlug) {
  if (!Array.isArray(actions) || !actionSlug) return null;
  const exact = actions.find((a) => `${a.toolkit}/${a.action}` === actionSlug);
  if (exact) return exact;
  return actions.find((a) => a.action === actionSlug) || null;
}

/**
 * The error a direct call to an action missing from the app's catalog fails
 * with (404, nothing sent). conn.invoke / conn.confirm_prepare raise the same
 * one up front, so a missing direct action never asks for a confirmation.
 */
export function unknownActionError(actionSlug) {
  return Object.assign(new Error(`unknown action "${actionSlug}" for app (not in local catalog)`), { status: 404, code: 'unknown_action', sent: false });
}

// ---------------------------------------------------------------------------
//  Param validation (lenient — server remains the authority)
// ---------------------------------------------------------------------------

function typeMatches(value, type) {
  switch (type) {
    case 'string':  return typeof value === 'string';
    // An integer beyond the safe range arrives as its exact digits, a string
    // (lossless-json.js): it is still that integer.
    case 'number':  return typeof value === 'number' || isUnsafeIntegerLiteral(value);
    case 'integer': return (typeof value === 'number' && Number.isInteger(value)) || isUnsafeIntegerLiteral(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array':   return Array.isArray(value);
    case 'object':  return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'null':    return value === null;
    default:        return true; // unknown/compound type — don't block
  }
}

/**
 * Validate params against an action `input_schema` (JSON Schema, body-oriented).
 * Deliberately lenient: only enforces `required` presence and declared-property
 * types. `additionalProperties` is NOT enforced because the flat `params` object
 * mixes body fields with URL path/query placeholders (which the body schema does
 * not describe). Empty/absent schema → no validation (unknown, don't block).
 */
export function validateParams(params, schema) {
  const errors = [];
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { ok: true, errors };
  const props = (schema.properties && typeof schema.properties === 'object') ? schema.properties : {};
  for (const req of Array.isArray(schema.required) ? schema.required : []) {
    if (params[req] === undefined || params[req] === null) errors.push(`missing required param "${req}"`);
  }
  for (const [k, v] of Object.entries(params || {})) {
    const p = props[k];
    if (p && p.type && v !== undefined && v !== null && !typeMatches(v, p.type)) {
      errors.push(`param "${k}" expected type ${p.type}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
//  Request assembly (code-driven from the catalog url_template)
// ---------------------------------------------------------------------------

function hasVal(v) {
  return v !== undefined && v !== null && v !== '';
}

/**
 * Encode a PATH-segment value: percent-encode as data (so query-reserved and
 * unsafe chars are escaped) but PRESERVE the path separator "/". A resource-name
 * value like "people/me" must stay "people/me" in the path — full
 * encodeURIComponent turns it into "people%2Fme", which many providers 404.
 *
 * SECURITY (path traversal): keeping "/" literal means a caller-supplied value
 * could otherwise smuggle a "." or ".." navigation segment (e.g.
 * "a/../../admin") that the URL/HTTP client resolves UP and OUT of the
 * catalog-declared path — letting the connection credential reach an adjacent,
 * UNDECLARED endpoint of the same provider (breaking the "callers can only hit
 * URLs declared in the catalog" boundary). A bare "." / ".." segment is never a
 * legitimate resource name, and it cannot be carried as an inert literal in a
 * URL path (the WHATWG URL parser treats "..", ".%2e", "%2e.", "%2e%2e" — any
 * case — ALL as navigation, so percent-encoding the dots does not help), so any
 * such segment is REJECTED (400) rather than passed through. Names that merely
 * CONTAIN dots ("file.txt", "a.b", "...", ".hidden") are unaffected — only the
 * exact navigation segments "." / ".." are refused.
 *
 * Each remaining segment is encodeURIComponent'd and the segments are rejoined
 * with "/". For any value WITHOUT a navigation segment this is byte-for-byte
 * identical to the previous `encodeURIComponent(s).replace(/%2F/g, '/')` (only
 * an input "/" ever produces "%2F", so splitting on "/" first changes nothing
 * else); the sole behavioural change is that "." / ".." now throw.
 */
function encodePathValue(s) {
  return String(s)
    .split('/')
    .map((seg) => {
      if (seg === '.' || seg === '..') {
        throw Object.assign(
          new Error(`illegal path segment "${seg}" in path value: "." / ".." navigation is not allowed`),
          { status: 400 },
        );
      }
      return encodeURIComponent(seg);
    })
    .join('/');
}

/**
 * Validate a caller value that fills a placeholder located in the URL's
 * SCHEME/AUTHORITY (e.g. a tenant subdomain in
 * "https://{tenant}.provider.example/..."). Unlike a path value, an authority
 * value must NEVER be able to end or restructure the authority, or the caller
 * could move the whole (credentialed) request to a host of their choosing.
 *
 * SECURITY: with "/" preserved (as encodePathValue does), `tenant =
 * "attacker.example/x"` on the template above assembles to
 * "https://attacker.example/x.provider.example/..." whose host parses as
 * "attacker.example" — sending the connection's Authorization header to an
 * attacker-chosen host (SSRF + credential exfiltration). So we ALLOWLIST only
 * the characters a real authority token needs — host-label chars
 * (alphanumerics, "-", "."), ":" (port) and "[" "]" (IPv6 literal) — and reject
 * everything else (400). That refuses the authority-boundary characters "/",
 * "\" (WHATWG treats it as "/"), "?", "#", "@" (userinfo), and "%" (no
 * percent-encoding games), which are the ways a value could escape the host.
 * A value that passes is authority-safe, so it is substituted VERBATIM
 * (percent-encoding ":" would corrupt a legitimate "host:port"). A legit
 * tenant/subdomain that merely adds a label (e.g. "acme") stays inside the
 * template's own registrable domain ("acme.provider.example").
 */
function encodeAuthorityValue(s) {
  const str = String(s);
  if (!/^[A-Za-z0-9._:[\]-]+$/.test(str)) {
    throw Object.assign(
      new Error('illegal character in URL authority value (only host-label / port / IPv6 characters are allowed — it must not be able to change the request host)'),
      { status: 400 },
    );
  }
  return str;
}

/**
 * Canonicalize a credential `token_type` into the HTTP Authorization scheme word.
 * Mirrors cws-connect's `canonicalAuthScheme` (connection_service.go) EXACTLY:
 *   - ""  / "bearer" (any case) / "api_key" (any case) → "Bearer".
 *     ("api_key" is a mode marker, NOT a real scheme; providers that carry a
 *     personal token in the Authorization header expect "Bearer", so normalize
 *     it rather than emit the invalid "Authorization: api_key".)
 *   - "basic" (any case) → "Basic" (the token value already holds
 *     base64(username:token), pre-baked at connection-creation time).
 *   - anything else → returned VERBATIM (e.g. "Token", "SSWS").
 */
export function canonicalAuthScheme(tokenType) {
  const t = tokenType == null ? '' : String(tokenType);
  if (t === '' || t.toLowerCase() === 'bearer' || t.toLowerCase() === 'api_key') return 'Bearer';
  if (t.toLowerCase() === 'basic') return 'Basic';
  return t;
}

function fillTemplateValue(str, params, urlPlaceholders, consumed) {
  return String(str).replace(/\{([^}]+)\}/g, (_, key) => {
    consumed.add(key);
    if (hasVal(params[key])) return String(params[key]);
    if (hasVal(urlPlaceholders[key])) return String(urlPlaceholders[key]);
    return '';
  });
}

// input_schema arrives from the catalog as a JSON string; accept object too.
// Empty / invalid / non-object → null (never throws).
function parseSchema(schema) {
  if (typeof schema === 'string') {
    if (!schema.trim()) return null;
    try { return JSON.parse(schema); } catch { return null; }
  }
  return schema && typeof schema === 'object' ? schema : null;
}

/**
 * Refuse a param whose value is not one of the `enum` values its input_schema
 * property declares (top-level properties, and the items of a top-level array
 * property whose `items` declares an `enum`). Unlike validateParams this parses
 * the schema TEXT the catalog delivers, so it applies to every direct action,
 * with or without request_spec: a catalog that splits one platform API into a
 * safe action and a dangerous one (e.g. shopee_ads edit_manual_product_ads
 * without stop / delete vs stop_or_delete_manual_product_ads) relies on the
 * enum being enforced. Absent / null values and properties without an enum are
 * not checked; required / type stay validateParams' business.
 */
export function validateEnums(params, schema) {
  const errors = [];
  const s = parseSchema(schema);
  const props = (s && s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)) ? s.properties : null;
  if (!props || !params || typeof params !== 'object') return { ok: true, errors };
  const inEnum = (value, list) => list.some((e) => (e !== null && typeof e === 'object')
    ? JSON.stringify(e) === JSON.stringify(value)
    : e === value);
  const show = (list) => list.map((e) => JSON.stringify(e)).join(', ');
  for (const [k, v] of Object.entries(params)) {
    const p = props[k];
    if (!p || typeof p !== 'object' || v === undefined || v === null) continue;
    if (Array.isArray(p.enum) && p.enum.length && !inEnum(v, p.enum)) {
      errors.push(`param "${k}" must be one of ${show(p.enum)}, got ${JSON.stringify(v)}`);
      continue;
    }
    const itemsEnum = p.items && typeof p.items === 'object' && Array.isArray(p.items.enum) && p.items.enum.length ? p.items.enum : null;
    if (itemsEnum && Array.isArray(v)) {
      v.forEach((it, i) => {
        if (it !== undefined && it !== null && !inEnum(it, itemsEnum)) {
          errors.push(`param "${k}[${i}]" must be one of ${show(itemsEnum)}, got ${JSON.stringify(it)}`);
        }
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

function schemaProperties(schema) {
  const s = parseSchema(schema);
  return (s && s.properties && typeof s.properties === 'object') ? s.properties : {};
}

// Query value serialization. Default (no `x-query-style`) keeps String(v).
// `x-query-style: "json"` JSON-encodes arrays/objects; strings/numbers/booleans
// pass through unchanged (so a caller-supplied JSON string still works).
function serializeQueryValue(v, propSchema) {
  if (propSchema && propSchema['x-query-style'] === 'json' && v !== null && typeof v === 'object') {
    return JSON.stringify(v);
  }
  return String(v);
}

/**
 * Apply the GENERIC connection auth to a request in place. Mirrors cws-connect
 * (and matches assembleRequest's original inline logic EXACTLY). Two paths:
 *   - `authInjection` descriptor present ({ location, name, value_template }) →
 *     expand value_template's literal "{token}" with the token, then place it:
 *     location==='query' appends name=encodeURIComponent(expanded) to the URL
 *     (URL-encoded — it rides in the query); location==='header' sets
 *     headers[name] VERBATIM, after dropping any templated header of the same
 *     name (case-insensitive) so the descriptor truly wins (no comma-merge).
 *   - descriptor absent (today's 100% path) → set
 *     headers.Authorization = canonicalAuthScheme(tokenType) + ' ' + token.
 * Returns the (possibly query-appended) URL. `headers` is mutated in place.
 *
 * Extracted so BOTH normal request assembly and the Bug3 download branch inject
 * the connection credential identically — one auth code path, no drift.
 */
function applyAuthToRequest(url, headers, token, tokenType, authInjection) {
  if (authInjection && typeof authInjection === 'object' && authInjection.location && authInjection.name) {
    const vt = typeof authInjection.value_template === 'string' ? authInjection.value_template : '{token}';
    const expanded = vt.replace(/\{token\}/g, token == null ? '' : String(token));
    if (authInjection.location === 'query') {
      // Query value IS URL-encoded (it rides in the URL); header value is verbatim.
      return `${url}${url.includes('?') ? '&' : '?'}${authInjection.name}=${encodeURIComponent(expanded)}`;
    }
    // Drop any templated header of the SAME NAME case-insensitively before
    // setting ours — otherwise a template `x-api-key` and an injected
    // `X-API-Key` both survive as distinct object keys and Node/fetch merges
    // them into one comma-joined value, so the descriptor would not truly win.
    const lower = authInjection.name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === lower) delete headers[k];
    }
    headers[authInjection.name] = expanded;
    return url;
  }
  headers.Authorization = `${canonicalAuthScheme(tokenType)} ${token}`;
  return url;
}

/**
 * Build the concrete HTTP request from an action definition + params + token.
 * Returns { method, url, headers, body }. `body` is undefined when there is no
 * body to send. Throws (status 422) when the action has no url_template (catalog
 * too old for direct mode) or (status 400) when a required PATH placeholder has
 * no value.
 *
 * Placeholder rules:
 *   - PATH placeholders are required — a missing value is an error (a literal
 *     "{id}" / "{base_url}" must never reach the wire).
 *   - QUERY placeholders are optional — a missing value drops that whole
 *     key=value pair. A present value is String(v) by default; if the action's
 *     input_schema declares that property with `"x-query-style":"json"`, an
 *     array/object value is JSON.stringify'd instead (scalars unchanged). The
 *     keyword is ignored for path/header placeholders, body fields and `_query`.
 *   - HEADER placeholders (from headers_template) fill from both sources too.
 *   - Any param NOT consumed by a placeholder becomes a body field (body
 *     methods only). url_placeholders never contribute to the body.
 *
 * Placeholders resolve from TWO sources: the action `params` AND the
 * credential's `url_placeholders` (connection-owned, NON-secret URL parts like a
 * self-hosted connector's `base_url`, e.g. Jenkins whose url_template starts
 * with "{base_url}"). The CONNECTION wins on a name clash: a caller value that
 * differs from a provided url_placeholder the action templates is refused (400,
 * see withoutConnectionOwnedParams); an equal one is ignored. The assembled URL
 * then passes checkRequestOrigin (catalog / connection origins, static per-
 * connector host rules) before auth is attached. A value from `params` is
 * URL-encoded (it is data — a path/query value); a value from `url_placeholders`
 * is substituted VERBATIM (it is structural — a scheme/host/base-URL prefix that
 * must not be percent-encoded, or "https://host/x" would corrupt into
 * "https%3A%2F%2F…").
 *
 * Auth injection is GENERIC (mirrors cws-connect). Two paths:
 *   - `authInjection` descriptor present ({ location, name, value_template }) →
 *     expand value_template's literal "{token}" placeholder with the token, then
 *     place it: location==='header' sets headers[name] (verbatim, NOT
 *     URL-encoded); location==='query' appends name=encodeURIComponent(expanded)
 *     to the assembled URL's query string. The descriptor WINS over a
 *     headers_template key of the same name.
 *   - descriptor absent (today's 100% path) → set
 *     headers['Authorization'] = canonicalAuthScheme(tokenType) + ' ' + token.
 *     A headers_template 'authorization' key can NEVER override this.
 *
 * @param {object} actionDef
 * @param {object} [params]           action params (caller/LLM supplied)
 * @param {string} token             the injected token (EffectiveToken — already
 *                                   pre-baked for basic/token_param modes)
 * @param {object} [urlPlaceholders] connection-owned url placeholder values
 * @param {string} [tokenType]       credential token_type → Authorization scheme
 * @param {object} [authInjection]   optional generic injection descriptor
 *                                   { location:'header'|'query', name, value_template }
 * @param {object} [opts]            { noAuth, catalog, slug } — forwarded to
 *                                   assembleBase (catalog → trusted origins,
 *                                   slug = application slug → static host rule)
 */
export function assembleRequest(actionDef, params = {}, token, urlPlaceholders = {}, tokenType = '', authInjection = null, opts = {}) {
  const base = assembleBase(actionDef, params, token, urlPlaceholders, tokenType, authInjection, opts);
  const { method, url, headers, consumed } = base;

  // Body — every param not consumed by a placeholder, for body-bearing methods,
  // encoded per the action's `encoding` (catalog field; '' / absent = JSON):
  //   - "none" never sends a body (nor a Content-Type), even for POST;
  //   - DELETE sends a body only when input_schema declares at least one
  //     property not bound to a url/header placeholder — the server's
  //     declaredBodySchemaFields rule (plan F3), so a stray param can no longer
  //     turn a no-body DELETE into one with a body;
  //   - "form" marks the result (`encoding: 'form'`) so sendDirect
  //     form-encodes it (plan F2 — form-encoded direct-mode writes were sent as
  //     JSON before), with Content-Type application/x-www-form-urlencoded.
  const encoding = normalizeEncoding(actionDef.encoding);
  let body;
  if (BODY_METHODS.has(method) && encoding !== 'none'
      && !(method === 'DELETE' && declaredBodySchemaFields(actionDef).size === 0)) {
    const bodyObj = {};
    for (const [k, v] of Object.entries(params)) {
      if (!consumed.has(k)) bodyObj[k] = v;
    }
    if (Object.keys(bodyObj).length > 0) {
      body = bodyObj;
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = encoding === 'form' ? 'application/x-www-form-urlencoded' : 'application/json';
      }
    } else if (method !== 'DELETE' && encoding === 'json' && declaresJsonContentType(headers)) {
      // A POST / PUT / PATCH whose action declares Content-Type
      // application/json but got no body param (every body field optional,
      // or none at all) sends an empty JSON object, not an empty body:
      // providers such as Shopee reject the bodyless request ("Invalid param
      // type") and accept {} — the same body cws-connect's proxy path sends.
      // Actions without that declared header are unchanged (no body).
      body = {};
    }
  }
  const out = { method, url, headers, body };
  if (body !== undefined && encoding === 'form') out.encoding = 'form';
  // JSON bodies: an integer param beyond the safe range is held as its exact
  // digits (a string); encodeAssembledBody sends it as a raw JSON number where
  // the input_schema declares integer / number. Non-enumerable so the
  // assembled shape (and anything that inspects or logs it) is unchanged.
  if (body !== undefined && encoding === 'json') {
    const bodySchema = parseSchema(actionDef.input_schema);
    if (bodySchema) Object.defineProperty(out, 'bodySchema', { value: bodySchema, enumerable: false });
  }
  return out;
}

/** Whether the assembled headers declare a JSON Content-Type (any case, any parameters). */
function declaresJsonContentType(headers) {
  return Object.entries(headers || {}).some(([h, v]) => h.toLowerCase() === 'content-type'
    && /^application\/(?:[\w.+-]*\+)?json\b/i.test(String(v).trim()));
}

/** '' / absent / unknown legacy value → 'json'; 'form' / 'none' as-is. */
function normalizeEncoding(enc) {
  return enc === 'form' || enc === 'none' ? enc : 'json';
}

/**
 * Mirror of cws-connect's declaredBodySchemaFields: the input_schema's
 * top-level property names minus the url_template / headers_template
 * placeholder names. ""/invalid/property-less schema → empty set.
 */
export function declaredBodySchemaFields(actionDef) {
  const props = schemaProperties(actionDef && actionDef.input_schema);
  const out = new Set(Object.keys(props));
  for (const n of templatedParamNames(actionDef)) out.delete(n);
  return out;
}

function templatedParamNames(actionDef) {
  const names = new Set();
  const add = (str) => { for (const m of String(str || '').matchAll(/\{([^}]+)\}/g)) names.add(m[1]); };
  add(actionDef && actionDef.url_template);
  const ht = actionDef && actionDef.headers_template;
  if (ht && typeof ht === 'object') Object.values(ht).forEach(add);
  return names;
}

// ---------------------------------------------------------------------------
//  Host protection: connection-owned placeholders + final-origin check
// ---------------------------------------------------------------------------

/**
 * Drop caller params that name a placeholder the CONNECTION already provides.
 *
 * url_placeholders are connection-owned (cws-connect Acquire): a self-hosted
 * `base_url`, DocuSign `base_uri` / `account_id`, Shopify `shop`, Amazon
 * `region_host`, ... Several of them ARE the request host, so a caller value
 * must never replace them — otherwise a prompt-injected agent passing
 * `shop: "attacker.example"` would send the connection token to that host.
 *
 * Rule (url_template path / authority / query AND headers_template, so one key
 * means one value everywhere in the request): when url_placeholders has a
 * non-empty value for a key the action templates, the connection value is
 * authoritative —
 *   - a caller value that differs from it is REFUSED (400);
 *   - a caller value equal to it (trimmed, case-insensitive) is accepted and
 *     dropped, so agents that echo the value they see (Shopify `shop`, DocuSign
 *     `account_id` are still listed as action params) keep working;
 *   - absent from url_placeholders → the caller value is used as before
 *     (backward compatible, e.g. Amazon `region_host` before cws-connect
 *     delivers it).
 * Keys url_placeholders provides but the action does not template are left
 * alone (they stay ordinary params / body fields). The error never echoes the
 * connection value or any credential.
 */
function withoutConnectionOwnedParams(actionDef, params, uph) {
  let out = params;
  for (const key of templatedParamNames(actionDef)) {
    if (!hasVal(uph[key]) || !hasVal(params[key])) continue;
    const same = String(params[key]).trim().toLowerCase() === String(uph[key]).trim().toLowerCase();
    if (!same) {
      throw Object.assign(
        new Error(`param "${key}" is set by the connection and cannot be overridden — omit "${key}" from params (action ${actionDef.toolkit}/${actionDef.action})`),
        { status: 400, code: 'connection_placeholder_override' },
      );
    }
    if (out === params) out = { ...params };
    delete out[key];
  }
  return out;
}

const SHOPIFY_SHOP_HOST_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;
const AMAZON_SPAPI_HOSTS = new Set([
  'sellingpartnerapi-na.amazon.com',
  'sellingpartnerapi-eu.amazon.com',
  'sellingpartnerapi-fe.amazon.com',
]);
const SHOPIFY_HOST_RULE = { allows: (h) => SHOPIFY_SHOP_HOST_RE.test(h), expected: '<store>.myshopify.com' };
// Lazada venue API hosts (cws-connect lazadaAPIHosts). A local connection
// delivers its {lazada_host}; a cross-border connection (one token, several
// venues) does not, so the caller picks one of these per call and cws-connect
// SignRequest further limits it to the connection's own venues.
const LAZADA_API_HOSTS = new Set([
  'api.lazada.com.my',
  'api.lazada.sg',
  'api.lazada.co.th',
  'api.lazada.com.ph',
  'api.lazada.vn',
  'api.lazada.co.id',
]);

/**
 * Static per-connector host rules, keyed by APPLICATION slug (the connection's
 * index `slug` / the credential's `provider`; NOT the action toolkit, which is
 * e.g. "shopify-orders"). Mirrors cws-connect's InstanceHostSpec allowlists
 * (internal/app/instance_host.go): Shopify `{shop}` must be a
 * <store>.myshopify.com host, Amazon SP-API `{region_host}` one of the three
 * regional endpoints, Lazada `{lazada_host}` one of the six venue API hosts. Applied to every action of the connector whose
 * url_template host is a placeholder, whether the host came from the
 * connection or (before cws-connect delivers it) from the caller.
 */
export const STATIC_HOST_RULES = Object.freeze({
  'shopify-oauth': SHOPIFY_HOST_RULE,
  shopify: SHOPIFY_HOST_RULE,
  amazon_spapi: {
    allows: (h) => AMAZON_SPAPI_HOSTS.has(String(h).toLowerCase()),
    expected: [...AMAZON_SPAPI_HOSTS].join(' | '),
  },
  lazada: {
    allows: (h) => LAZADA_API_HOSTS.has(String(h).toLowerCase()),
    expected: [...LAZADA_API_HOSTS].join(' | '),
  },
});

/** Does the template's host part (authority, or a leading "{base_url}"-style prefix) contain a placeholder? */
function templateHostHasPlaceholder(template) {
  const t = String(template || '');
  const schemeM = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(t);
  if (!schemeM) return t.startsWith('{');
  const rest = t.slice(schemeM[0].length);
  const end = rest.search(/[/?#]/);
  return (end === -1 ? rest : rest.slice(0, end)).includes('{');
}

function refuseOrigin(message) {
  return Object.assign(new Error(message), { status: 403, code: 'direct_origin_refused' });
}

/**
 * Final-origin check, run on every assembled direct request before the
 * credential is attached:
 *   1. Static host rule — when the connector (by `slug`) has one and the
 *      action's host is a placeholder: https, no explicit port, no userinfo,
 *      and the host must satisfy the rule (403 otherwise).
 *   2. When the action's host is fully defined by operator/connection data
 *      (templateOrigin with url_placeholders substituted verbatim is non-null),
 *      the final origin must be in deriveTrustedOrigins (catalog url_template
 *      origins + url_placeholders.base_url origin — never caller data; 403).
 *   3. Otherwise a caller fills part of the host and no static rule exists.
 *      That is only allowed when the template fixes the domain the caller
 *      value sits under (e.g. "https://{tenant}.provider.example": the caller
 *      adds a label, already restricted by encodeAuthorityValue). A host the
 *      caller would define on its own ("https://{host}/…", "{base_url}…" the
 *      connection does not provide, "{a}.{b}", "{x}.com") is refused (403),
 *      before the credential is attached.
 * An assembled URL that does not parse as an absolute URL is refused (400).
 */
function checkRequestOrigin(url, { actionDef, catalog, urlPlaceholders, slug }) {
  let parsed;
  try { parsed = new URL(url); } catch {
    throw Object.assign(
      new Error(`assembled URL for action ${actionDef.toolkit}/${actionDef.action} is not a valid absolute URL`),
      { status: 400 },
    );
  }
  const where = `action ${actionDef.toolkit}/${actionDef.action}`;
  const rule = slug ? STATIC_HOST_RULES[String(slug).toLowerCase()] : undefined;
  if (rule && templateHostHasPlaceholder(actionDef.url_template)) {
    if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password
        || !rule.allows(parsed.hostname)) {
      throw refuseOrigin(`refused to send ${where} to host "${parsed.host}": this connector only allows ${rule.expected}`);
    }
  }
  if (templateOrigin(actionDef.url_template, urlPlaceholders)) {
    const trusted = deriveTrustedOrigins(catalog, actionDef, urlPlaceholders);
    if (!trusted.includes(parsed.origin)) {
      throw refuseOrigin(`refused to send ${where} to origin "${parsed.origin}": not an origin of this connection's catalog`);
    }
  } else if (!rule && !templateFixesHostDomain(actionDef.url_template, urlPlaceholders)) {
    throw refuseOrigin(`refused to send ${where}: its host would come from a request param, and neither the connection nor a host rule for this connector defines it`);
  }
}

/**
 * For a template whose host still has a caller placeholder after the
 * connection's url_placeholders are substituted: does the template itself fix
 * the domain under that placeholder? True only when the host text after the
 * last placeholder (port removed) is a literal domain of at least two labels,
 * e.g. ".provider.example". A template without a literal scheme ("{base_url}…"
 * not provided by the connection) never does.
 */
function templateFixesHostDomain(template, uph) {
  const resolved = String(template || '').replace(/\{([^}]+)\}/g, (m, key) => (hasVal(uph[key]) ? String(uph[key]) : m));
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(resolved);
  if (!m) return false;
  const authority = m[1].slice(m[1].lastIndexOf('@') + 1);
  const suffix = authority.slice(authority.lastIndexOf('}') + 1).replace(/:\d*$/, '');
  return /^\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(suffix);
}

/**
 * URL + query + headers + auth part of request assembly (unchanged logic,
 * shared by the classic path, request_spec actions, prefetch and batch
 * sub-requests). Returns { method, url, headers, consumed }. `noAuth` skips the
 * credential injection (batch sub-requests ride inside an authenticated outer
 * request).
 */
export function assembleBase(actionDef, callerParams = {}, token, urlPlaceholders = {}, tokenType = '', authInjection = null, { noAuth = false, catalog = null, slug = null } = {}) {
  if (!actionDef || typeof actionDef.url_template !== 'string' || !actionDef.url_template) {
    throw Object.assign(
      new Error('action has no url_template — local catalog is too old for direct execution (run conn.catalog {refresh:true})'),
      { status: 422 },
    );
  }
  const method = String(actionDef.method || 'GET').toUpperCase();
  const template = actionDef.url_template;
  const uph = (urlPlaceholders && typeof urlPlaceholders === 'object') ? urlPlaceholders : {};
  const consumed = new Set();
  // Connection-owned url_placeholders are AUTHORITATIVE: a caller value for a
  // key the connection already provides is refused when it differs (400) and
  // otherwise dropped, so every placeholder below resolves to the connection
  // value. `params` is the caller params minus those keys.
  const params = withoutConnectionOwnedParams(actionDef, callerParams || {}, uph);

  const qIdx = template.indexOf('?');
  const pathPart = qIdx >= 0 ? template.slice(0, qIdx) : template;
  const queryPart = qIdx >= 0 ? template.slice(qIdx + 1) : '';

  // Path placeholders — required. Resolved in TWO passes so a caller value can
  // never alter the URL authority (host):
  //   Pass 1 substitutes the connection-owned url_placeholders VERBATIM. These
  //     are trusted structural parts (scheme/host/base-URL prefix, e.g.
  //     "{base_url}" → "https://jenkins.example.com") and legitimately contain
  //     "://" and "/". Caller (params) placeholders are LEFT in place.
  //   With the trusted parts revealed, we locate the URL authority (between
  //     "scheme://" and the next "/"). Pass 2 then substitutes each caller
  //     (params) placeholder, choosing the encoder by WHERE it sits: an
  //     authority placeholder must not keep "/" (encodeAuthorityValue, rejects
  //     host-boundary chars); a pathname placeholder keeps "/" for real
  //     resource names like "people/me" (encodePathValue). A key that
  //     url_placeholders provides never reaches pass 2 from the caller: it was
  //     removed from `params` above (withoutConnectionOwnedParams), so pass 1
  //     always fills it with the connection value.
  const pass1 = pathPart.replace(/\{([^}]+)\}/g, (m, key) => {
    if (hasVal(params[key])) return m;              // caller value → defer to pass 2
    if (hasVal(uph[key])) { consumed.add(key); return String(uph[key]); } // trusted, verbatim
    return m;                                       // unresolved → pass 2 throws
  });
  // Authority span = after "scheme://" up to the next "/" (or end). Caller
  // placeholders whose offset falls inside it fill the host/authority.
  const schemeM = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(pass1);
  const authStart = schemeM ? schemeM[0].length : -1;
  let authEnd = -1;
  if (authStart >= 0) {
    const slash = pass1.indexOf('/', authStart);
    authEnd = slash === -1 ? pass1.length : slash;
  }
  const path = pass1.replace(/\{([^}]+)\}/g, (m, key, offset) => {
    consumed.add(key);
    if (hasVal(params[key])) {
      const inAuthority = authStart >= 0 && offset >= authStart && offset < authEnd;
      // Authority values NEVER keep "/" (host-safe, rejects boundary chars);
      // pathname values are DATA that keeps "/" so "people/me" stays a real
      // path. Query encoding (below) is unchanged (always encodeURIComponent).
      return inAuthority ? encodeAuthorityValue(params[key]) : encodePathValue(params[key]);
    }
    // Neither source has it (uph was already folded in pass 1). A leading
    // "{base_url}"-style placeholder is a connection-owned URL part the
    // credential should have carried — surface it as a 422 (connection/
    // credential too old) rather than a missing-param 400.
    if (pathPart.startsWith(`{${key}}`)) {
      throw Object.assign(
        new Error(`connection is missing URL placeholder "${key}" (e.g. base_url) — reconnect the connection or refresh the credential; url_placeholders did not provide it`),
        { status: 422 },
      );
    }
    throw Object.assign(new Error(`missing required path param "${key}" for action ${actionDef.toolkit}/${actionDef.action}`), { status: 400 });
  });

  // Query placeholders — optional (drop the pair when the value is absent).
  // Same two-source resolution (a connection-provided key always takes the
  // connection value, see above); query values are always URL-encoded, after
  // serializeQueryValue (per-property `x-query-style`, default String(v)).
  const querySchemaProps = schemaProperties(actionDef.input_schema);
  const outPairs = [];
  for (const pair of queryPart.split('&').filter(Boolean)) {
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const rawV = eq >= 0 ? pair.slice(eq + 1) : '';
    const m = /^\{([^}]+)\}$/.exec(rawV);
    if (m) {
      const key = m[1];
      consumed.add(key);
      const v = hasVal(params[key]) ? params[key] : uph[key];
      if (!hasVal(v)) continue; // optional query param omitted
      outPairs.push(`${k}=${encodeURIComponent(serializeQueryValue(v, querySchemaProps[key]))}`);
    } else {
      outPairs.push(pair); // static query segment
    }
  }
  let url = path + (outPairs.length ? `?${outPairs.join('&')}` : '');

  // Bug2 — generic caller query passthrough. Some actions need extra query
  // params the catalog template doesn't declare (e.g. Drive about-get's
  // `fields=`). A caller may pass a namespaced `params._query` object whose
  // key/values are appended to the query string just assembled above.
  //   - QUERY-ONLY: we only ever append to the query section of the URL that
  //     path/query assembly already produced, so `_query` can NEVER influence
  //     the scheme, host, or path.
  //   - Absent (or non-object) `_query` → this block is skipped entirely, so the
  //     assembled URL is byte-for-byte identical to before this change.
  //   - Marked consumed (BELOW, before the body is built) so it never leaks into
  //     the request body.
  //   - Appended BEFORE the auth-injection query append (which follows), so the
  //     existing `?`/`&` separator logic and auth_injection behavior still hold.
  if (params._query !== null && typeof params._query === 'object' && !Array.isArray(params._query)) {
    consumed.add('_query');
    for (const [k, v] of Object.entries(params._query)) {
      if (!hasVal(v)) continue;
      // An Array value → one `k=<enc>` pair per element; a scalar → a single pair.
      const vals = Array.isArray(v) ? v : [v];
      for (const el of vals) {
        url += `${url.includes('?') ? '&' : '?'}${encodeURIComponent(k)}=${encodeURIComponent(String(el))}`;
      }
    }
  }

  // Headers — templated headers first (Authorization is ours, never the
  // template's), then the generic auth injection is applied last so it wins.
  const headers = {};
  const headerTemplate = (actionDef.headers_template && typeof actionDef.headers_template === 'object') ? actionDef.headers_template : {};
  for (const [hk, hv] of Object.entries(headerTemplate)) {
    if (hk.toLowerCase() === 'authorization') continue; // never let the template override our injected auth
    // Reserved executor directive (B2 Meta page-token exchange) — consumed by
    // invokeDirect, NEVER sent to the provider.
    if (isExchangeHeaderName(hk)) continue;
    headers[hk] = fillTemplateValue(hv, params, uph, consumed);
  }

  // Defense in depth: the final origin must be one the connection / catalog
  // defines (or, for a caller-supplied host part, one the connector's static
  // host rule admits) — checked BEFORE any credential is attached.
  checkRequestOrigin(url, { actionDef, catalog, urlPlaceholders: uph, slug });

  // Generic auth injection (mirrors cws-connect). A descriptor, when present,
  // fully controls placement and wins over any templated header of the same
  // name; otherwise we fall back to the canonical Authorization header — the
  // path taken by 100% of connections today. (Applied after any _query pairs.)
  if (!noAuth) url = applyAuthToRequest(url, headers, token, tokenType, authInjection);

  return { method, url, headers, consumed };
}

// ---------------------------------------------------------------------------
//  Token lifecycle helpers
// ---------------------------------------------------------------------------

/**
 * Can this token be refreshed at all? Gated solely by `token_type`: cws-connect
 * stores `"api_key"` for api_key connections (which have NO refresh flow) and
 * `"bearer"` for OAuth. Everything that is not explicitly `"api_key"` is treated
 * as refreshable OAuth (a missing token_type defaults to refreshable — the
 * GitHub-style no-expiry OAuth case). This is what separates a non-refreshable
 * api_key from a no-expiry OAuth token: `expires_at` alone cannot, since both
 * lack it.
 */
export function isTokenRefreshable(cred) {
  if (!cred) return false;
  // Normalized exact match: api_key is the fixed value "api_key", while OAuth's
  // token_type varies in case across providers ("Bearer"/"bearer"). Only an
  // exact (trimmed, lowercased) "api_key" is non-refreshable; every other value
  // — including any casing of bearer and anything unexpected — is OAuth.
  return String(cred.token_type || '').trim().toLowerCase() !== 'api_key';
}

function expiryMs(cred) {
  const raw = cred && cred.expires_at;
  if (raw == null) return null;
  if (typeof raw === 'number') {
    // Heuristic: values below ~year-2001-in-ms are epoch seconds.
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const parsed = Date.parse(String(raw));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Is the token at/near expiry? `expires_at` presence gates PROACTIVE refresh: a
 * token with no `expires_at` returns false — it is never proactively refreshed
 * (a refreshable one still relies on the reactive-401 backstop; this is the
 * GitHub-style no-expiry OAuth case).
 */
export function isTokenNearExpiry(cred, now = Date.now(), skewMs = DEFAULT_EXPIRY_SKEW_MS) {
  const exp = expiryMs(cred);
  if (exp == null) return false;
  return exp - now <= skewMs;
}

/**
 * Has the token's `expires_at` actually passed (no skew)? Distinct from
 * isTokenNearExpiry: a near-expiry token that fails to refresh is still usable,
 * an expired one is not.
 */
export function isTokenExpired(cred, now = Date.now()) {
  const exp = expiryMs(cred);
  return exp != null && exp <= now;
}

/**
 * The error for a proactive refresh that failed on an ALREADY-EXPIRED cached
 * credential. Sending anyway would use stale values (token, url_placeholders
 * such as sign_* / timestamp) that some providers reject without a 401 (Shopee
 * answers HTTP 200 + error_param "Invalid timestamp."), so the reactive-401
 * backstop never fires and the Agent never learns it must reconnect. Nothing
 * is sent; the Acquire error is passed through (`cause`, server message).
 *
 * Keyed off what cws-core's Acquire route (POST /connect/connections/{id}/
 * credential) actually answers. cws-core maps the cws-connect RPC error by
 * connect code (FailedPrecondition → 412, PermissionDenied → 403, NotFound →
 * 404) and forwards a business code when cws-connect set one:
 *   - an error that already carries a code (an upstream business code in the
 *     body, or a plugin-mapped one such as CONNECT_CLIENT_UPGRADE_REQUIRED
 *     from acquireCredential) → passed through with that code and status
 *   - 404 "connection not found" (deleted / disconnected, or not visible to
 *     this Agent — e.g. unbound from a personal connection) →
 *     connection_not_found: reconnect, or have the owner authorize the Agent
 *   - 403 "not authorized for this connection" (the Agent's authorization on
 *     the connection was removed) → connection_not_authorized: ask the owner
 *     to authorize this Agent again
 *   - 412 "connection is not in a usable state" (status error / expired /
 *     revoked, incl. needs_reauth and a dead refresh grant) →
 *     connection_needs_reauth: re-authorize
 *   - 5xx (incl. cws-core's generic SYS_INTERNAL / SYS_TIMEOUT codes) / no
 *     HTTP answer → credential_refresh_unavailable with the real status (503
 *     when there was no answer): retry later
 *   - anything else → credential_refresh_failed with the Acquire status
 */
export function expiredCredentialRefreshError(err, connId) {
  const status = err && typeof err.status === 'number' ? err.status : null;
  // Already mapped by the plugin (e.g. clientUpgradeError, marked sent:false):
  // its code and message are the actionable ones — pass it through unchanged.
  if (err && err.sent === false && typeof err.code === 'string' && err.code) return err;
  const detail = err && err.message ? ` (server: ${err.message})` : '';
  const head = `the cached credential for connection ${connId} has expired and refreshing it failed${detail}`;
  const tail = 'Nothing was sent to the provider.';
  const make = (st, code, msg) => Object.assign(new Error(`${head}; ${msg} ${tail}`), { status: st, code, sent: false, ...(err ? { cause: err } : {}) });
  const msg = String((err && err.message) || '').toLowerCase();
  if (status == null || status >= 500) {
    // cws-core stamps every 5xx without a business code with SYS_INTERNAL
    // (SYS_TIMEOUT for 504); those say nothing beyond "transient", so they map
    // to credential_refresh_unavailable. A specific business code is kept.
    const code = errorCodeOf(err);
    const generic = !code || code === 'SYS_INTERNAL' || code === 'SYS_TIMEOUT';
    return make(status ?? 503, generic ? 'credential_refresh_unavailable' : code, 'this looks transient (the server did not answer or returned an error) — retry later.');
  }
  // An upstream business code (cws-core error envelope) is kept as-is.
  const upstream = errorCodeOf(err);
  if (upstream) {
    return make(status, upstream, 'the connection cannot be used until its credential is refreshed — act on the server message above.');
  }
  if (status === 404) {
    return make(404, 'connection_not_found', 'the connection no longer exists (disconnected or deleted) or this Agent is no longer authorized on it — ask the user to reconnect this app, or the connection owner to authorize this Agent again, then retry.');
  }
  if (status === 403) {
    return make(status, 'connection_not_authorized', 'this Agent is no longer authorized on the connection (its authorization was removed) — ask the connection owner to authorize this Agent on it again, then retry.');
  }
  if (/not in a usable state|needs_reauth|reauth/.test(msg)) {
    return make(status, 'connection_needs_reauth', 'the connection is expired, revoked or needs to be re-authorized — ask the user to re-authorize (or reconnect) this app, then retry.');
  }
  return make(status, 'credential_refresh_failed', 'the connection cannot be used until its credential is refreshed — check the connection, reconnect it if this persists.');
}

/**
 * Decide the execution path for a resolved connection from its cached
 * credential: `direct` iff a cached credential exists and its mode is `direct`,
 * otherwise `proxy` (server-side execute). This is the O2 mode split.
 */
export function chooseExecMode(credential) {
  return credential && credential.credential_mode === 'direct' ? 'direct' : 'proxy';
}

/**
 * Resolve the credential + execution mode for an invoke, re-acquiring on a cache
 * miss so a direct connection with NO local credential file is not wrongly
 * downgraded to proxy.
 *
 * A direct connection may have no cache file — authorized while offline, runtime/
 * wiped/reinstalled, or conn.clear_cache was run. Since cws-connect now rejects a
 * direct connection on the proxy/execute path (ErrDirectNotProxyable/422), on a
 * miss we `acquire` once: `acquire` works for both modes and returns
 * `credential_mode`, so a direct result is saved locally and used, while a proxy
 * result leaves the credential null (→ proxy path, which caches nothing). An
 * acquire FAILURE propagates — we never silently downgrade a direct call.
 *
 * @returns {Promise<{credential: object|null, mode: 'direct'|'proxy'}>}
 */
export async function resolveCredential({ orgId, connectionId, cached }, { acquire, saveCache = () => {} } = {}) {
  let credential = cached || null;
  if (!credential && acquire) {
    const acquired = await acquire(orgId, connectionId); // throws → surfaced by caller
    if (acquired && acquired.credential_mode === 'direct') {
      saveCache(connectionId, acquired);
      credential = acquired;
    }
    // proxy / unknown → leave credential null so chooseExecMode routes to proxy.
  }
  return { credential, mode: chooseExecMode(credential) };
}

// ---------------------------------------------------------------------------
//  Audit logging (O6) — URL + params only, secrets redacted, short.
// ---------------------------------------------------------------------------

// Mirrors client.js's RPC logging surfaces: stderr gated by COCO_RPC_LOG,
// file append gated by COCO_RPC_LOG_FILE. Tagged [conn.direct] for grep.
function defaultAudit(line) {
  if (process.env.COCO_RPC_LOG !== '0') console.error(line);
  const filePath = process.env.COCO_RPC_LOG_FILE;
  if (filePath && filePath.length > 0) {
    // Lazy import to keep this a leaf module in the common (no-file) path.
    import('node:fs').then(({ appendFileSync, mkdirSync }) => {
      try {
        import('node:path').then(({ dirname }) => {
          try { mkdirSync(dirname(filePath), { recursive: true }); } catch {}
          try { appendFileSync(filePath, `${new Date().toISOString()} ${line}\n`); } catch {}
        });
      } catch {}
    }).catch(() => {});
  }
}

function auditDirectCall(method, urlTemplate, params, audit) {
  // Log the UN-expanded url_template, NOT the concrete URL: a query placeholder
  // like "?api_key={api_key}" would otherwise expand to the plaintext secret in
  // the log line. The template keeps placeholders literal ("{api_key}"), so no
  // secret can ever reach the log via the URL. Params are separately redacted
  // (redactSecrets masks secret-shaped keys), and headers (where Authorization
  // lives) are never logged. One short line.
  const safeParams = JSON.stringify(redactSecrets(params || {}));
  audit(`[conn.direct] → ${method} ${urlTemplate} params: ${safeParams}`);
}

// ---------------------------------------------------------------------------
//  HTTP send + orchestration
// ---------------------------------------------------------------------------

function headersToObject(h) {
  if (!h) return {};
  if (typeof h.entries === 'function') return Object.fromEntries(h.entries());
  if (typeof h.forEach === 'function') { const o = {}; h.forEach((v, k) => { o[k] = v; }); return o; }
  return { ...h };
}

/**
 * Read a fetch Response body with a STREAMING byte cap, so an oversized provider
 * response never fully lands in memory. Reads `res.body` incrementally and
 * accumulates up to MAX_RESPONSE_BYTES; the moment the running total exceeds the
 * cap it cancels the stream and THROWS (over-cap is an ERROR, not a silent
 * truncation — a truncated body would be a corrupt/misleading passthrough).
 *
 * Returns the RAW bytes as a Buffer — it does NOT decode. Decoding is the
 * caller's job (sendDirect), which decides utf8-vs-base64 from the response
 * content-type. Force-decoding to utf8 here would irreversibly corrupt binary
 * bodies (PDFs, images, …), replacing every non-utf8 byte with U+FFFD.
 *
 * Falls back to `res.text()` only when the response exposes no readable stream
 * (e.g. a minimal test double); that path still enforces the cap, but by then
 * the body is already buffered (and text() has already lossily decoded binary),
 * so it is a compatibility fallback, not the memory-safety or binary-fidelity
 * guarantee. Production `fetch` always provides `res.body`.
 */
async function readCappedBytes(res) {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw Object.assign(
        new Error(`provider response exceeds the ${MAX_RESPONSE_BYTES}-byte cap`),
        { status: 502 },
      );
    }
    return Buffer.from(text, 'utf8');
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length ?? value.byteLength ?? 0;
      if (total > MAX_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* best-effort */ }
        throw Object.assign(
          new Error(`provider response exceeds the ${MAX_RESPONSE_BYTES}-byte cap`),
          { status: 502 },
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released/cancelled */ }
  }
  return Buffer.concat(chunks);
}

/**
 * Read one header value from a fetch Response's headers, tolerating both a real
 * `Headers`/`Map` (has `.get`) and a plain object (test doubles). Case-insensitive.
 */
function getHeaderValue(h, name) {
  if (!h) return '';
  if (typeof h.get === 'function') return h.get(name) || '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === lower) return v || '';
  }
  return '';
}

/**
 * Is this response content-type textual (safe to utf8-decode + attempt JSON)?
 * Textual → utf8/JSON passthrough (today's behavior). Non-textual → binary,
 * base64-encoded by the caller. An ABSENT/empty content-type is treated as
 * textual so the existing `{status_code, headers, body}` shape is preserved for
 * every response that was decoded before this change.
 */
function isTextualContentType(contentType) {
  const t = String(contentType || '').toLowerCase();
  if (!t) return true; // no content-type → default to textual (preserve prior behavior)
  const mime = t.split(';', 1)[0].trim();
  if (!mime) return true;
  // Not a type/subtype at all (e.g. Shopee's shop APIs answer
  // "content-type: CONTENT_TYPE_JSON", INT 2026-12-17): malformed, so treat
  // it like an absent content-type (textual) instead of base64-ing JSON.
  if (!mime.includes('/')) return true;
  if (mime.includes('json')) return true;                 // any */json, *+json, json-ish vendor type
  if (mime.startsWith('text/')) return true;              // text/*
  if (mime === 'application/json') return true;
  if (mime.endsWith('+json')) return true;                // *+json (e.g. application/ld+json)
  if (mime === 'application/xml' || mime.endsWith('+xml')) return true; // xml + *+xml (e.g. image/svg+xml)
  if (mime === 'application/javascript' || mime === 'application/ecmascript') return true;
  if (mime === 'application/csv') return true;             // text/csv already covered by text/*
  if (mime === 'application/x-ndjson' || mime === 'application/ndjson') return true;
  if (mime === 'application/x-www-form-urlencoded') return true;
  if (mime === 'application/graphql') return true;
  return false;
}

/**
 * Send one assembled request and normalize the response into the server-parity
 * shape `{ status_code, headers, body }`. Raw passthrough — the provider body is
 * never transformed. The body is read with a streaming cap (see readCappedBytes):
 * a response over MAX_RESPONSE_BYTES throws (status 502) rather than being
 * buffered whole or silently truncated.
 *
 * Body decoding is content-type driven so binary responses survive intact:
 *   - TEXTUAL content-type (application/json, text/*, xml, *+json, csv, js, …)
 *     or an absent content-type → utf8-decode, then attempt JSON.parse; on
 *     failure keep the raw string. This preserves the exact prior behavior and
 *     the `{ status_code, headers, body }` shape (NO body_encoding field) for
 *     every current text/JSON caller.
 *   - BINARY content-type (everything else — PDFs, images, octet-stream, …) →
 *     base64-encode the raw bytes and add a `body_encoding: 'base64'`
 *     discriminator so the caller can round-trip losslessly. utf8-decoding these
 *     would replace every non-utf8 byte with U+FFFD, corrupting the body.
 */
/**
 * Normalize a fetch Response into the server-parity `{ status_code, headers,
 * body }` shape, reading the body with the streaming byte cap and choosing the
 * decode from the content-type (textual → utf8/JSON; binary → base64 +
 * body_encoding). Extracted so the normal send path and the Bug3 download branch
 * share ONE response path (same cap, same content-type branching) — no drift.
 */
async function normalizeResponse(res) {
  const buf = await readCappedBytes(res);
  const headers = headersToObject(res.headers);
  const contentType = getHeaderValue(res.headers, 'content-type');

  if (isTextualContentType(contentType)) {
    const text = buf.toString('utf8');
    let body;
    // Lossless: an integer beyond 2^53 (e.g. a Shopee task_id) keeps its exact
    // digits as a string instead of being rounded to a different ID.
    try { body = parseJsonLossless(text); } catch { body = text; }
    return { status_code: res.status, headers, body };
  }

  // Binary passthrough — base64 so the bytes round-trip losslessly.
  return { status_code: res.status, headers, body: buf.toString('base64'), body_encoding: 'base64' };
}

/**
 * Send an assembled request and normalize the response.
 *
 * `redirect: 'manual'` (B2 page-token calls) → a single request, a 3xx is
 * returned as-is. Otherwise redirects are followed by fetchFollowingRedirects
 * (bounded, credential headers dropped once the request leaves the original
 * origin). `credential` ({ token, authInjection }) names what to strip.
 */
export async function sendDirect(assembled, { fetchImpl = fetch, redirect, credential } = {}) {
  const body = encodeAssembledBody(assembled);
  if (redirect === 'manual') {
    const res = await fetchImpl(assembled.url, { method: assembled.method, headers: assembled.headers, body, redirect: 'manual' });
    return normalizeResponse(res);
  }
  const res = await fetchFollowingRedirects(fetchImpl, {
    method: assembled.method, url: assembled.url, headers: assembled.headers, body,
  }, credential);
  return normalizeResponse(res);
}

// ---------------------------------------------------------------------------
//  Redirect handling for credentialed requests
// ---------------------------------------------------------------------------

/** Max redirects followed for one direct request (fetch's own default is 20). */
export const MAX_DIRECT_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Headers that describe a request body; dropped when a redirect turns the
// request into a body-less GET (as fetch does).
const BODY_HEADER_NAMES = new Set(['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']);

/**
 * Lower-cased names of the request headers that carry a credential: the
 * standard ones (Authorization, Proxy-Authorization, Cookie), the connection's
 * auth_injection header, and any header whose value contains the token (e.g. a
 * headers_template value or a pre-baked custom scheme).
 */
function credentialHeaderNames(headers, { token, authInjection } = {}) {
  const names = new Set(['authorization', 'proxy-authorization', 'cookie']);
  if (authInjection && typeof authInjection === 'object' && authInjection.location === 'header' && authInjection.name) {
    names.add(String(authInjection.name).toLowerCase());
  }
  const tok = token == null ? '' : String(token);
  if (tok) {
    for (const [k, v] of Object.entries(headers || {})) {
      if (v != null && String(v).includes(tok)) names.add(k.toLowerCase());
    }
  }
  return names;
}

function isReplayableBody(body) {
  return body === undefined || body === null || typeof body === 'string'
    || body instanceof Uint8Array || body instanceof ArrayBuffer;
}

async function discardBody(res) {
  try { if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* best-effort */ }
}

/**
 * fetch with redirects handled here instead of by fetch (`redirect: 'manual'`
 * on every hop), so credentials never follow the request to another origin:
 *   - same origin as the original request → follow with the headers as-is;
 *   - any other origin → follow, but without every credential-bearing header
 *     (credentialHeaderNames); once dropped they stay dropped for later hops;
 *   - 303 → GET without body (HEAD stays HEAD); 301/302 turn a POST into a GET
 *     without body (fetch semantics); 307/308 keep method and body;
 *   - a 3xx without Location, or a 307/308 whose body cannot be replayed, is
 *     returned as-is; a non-http(s) Location or more than `maxRedirects` hops
 *     fails (502).
 */
async function fetchFollowingRedirects(fetchImpl, req, credential = {}, { maxRedirects = MAX_DIRECT_REDIRECTS } = {}) {
  let { method, url, body } = req;
  let headers = { ...(req.headers || {}) };
  const strip = credentialHeaderNames(headers, credential);
  const startOrigin = new URL(url).origin;
  let stripped = false;
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(url, { method, headers, body, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = getHeaderValue(res.headers, 'location');
    if (!location) return res;
    if ((res.status === 307 || res.status === 308) && !isReplayableBody(body)) return res;
    if (hop >= maxRedirects) {
      await discardBody(res);
      throw Object.assign(new Error(`provider redirected more than ${maxRedirects} times`), { status: 502, code: 'too_many_redirects' });
    }
    let next;
    try { next = new URL(location, url); } catch { next = null; }
    if (!next || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
      await discardBody(res);
      throw Object.assign(new Error('provider redirected to an unsupported location'), { status: 502, code: 'bad_redirect' });
    }
    await discardBody(res);
    if (res.status === 303 ? (method !== 'GET' && method !== 'HEAD')
      : ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !BODY_HEADER_NAMES.has(k.toLowerCase())));
    }
    if (!stripped && next.origin !== startOrigin) {
      stripped = true;
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !strip.has(k.toLowerCase())));
    }
    url = next.toString();
  }
}

// The wire body for an assembled request: request_spec encoders hand over
// final bytes (`rawBody`); the classic path keeps JSON.stringify (byte-identical
// to before) unless the action is form-encoded.
function encodeAssembledBody(assembled) {
  if (assembled.rawBody !== undefined) return assembled.rawBody;
  if (assembled.body === undefined) return undefined;
  if (assembled.encoding === 'form') return formEncode(assembled.body);
  return JSON.stringify(rawifyUnsafeIntegers(assembled.body, assembled.bodySchema));
}

// ---------------------------------------------------------------------------
//  Bug3 — generic, SSRF-safe download branch
// ---------------------------------------------------------------------------
//
// Drive file download (and similar) needs to GET raw bytes from a provider URI
// (`.../files/{id}?alt=media`, or a `downloadUri` returned by a prior call). No
// action template can fetch a caller-supplied URI, and a free-URI fetch was
// deliberately disallowed (SSRF + credential exfiltration). This branch adds one
// generic, provider-scoped exception: a caller may pass `params._download = {
// url }`, and the URL is fetched with the connection credential ONLY when its
// host is proven to belong to the SAME provider as the invoked action/connection.

/**
 * Extract the HTTPS/HTTP ORIGIN (scheme://host:port, with the default port
 * normalized away) from a single action `url_template`, substituting the
 * connection-owned url_placeholders VERBATIM first (exactly like
 * assembleRequest's pass 1 — so a "{base_url}/…" template resolves to its real
 * origin). Matching on ORIGIN (not just hostname) means a different port is a
 * different service and is NOT admitted. Returns null when the template is
 * absent, or when its authority STILL contains an unresolved "{…}" placeholder
 * after substitution (a CALLER placeholder such as "{tenant}.provider.example" —
 * we must never trust a caller value to define the allowlist), or when the
 * authority is unparseable.
 */
function templateOrigin(template, uph) {
  if (typeof template !== 'string' || !template) return null;
  const resolved = template.replace(/\{([^}]+)\}/g, (m, key) => (hasVal(uph[key]) ? String(uph[key]) : m));
  const schemeM = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/]*)/.exec(resolved);
  if (!schemeM || !schemeM[2] || schemeM[2].includes('{') || schemeM[2].includes('}')) return null;
  try { const o = new URL(`${schemeM[1]}${schemeM[2]}`).origin; return o && o !== 'null' ? o : null; }
  catch { return null; }
}

/**
 * Collect the EXACT-ORIGIN allowlist for a Bug3 download, from
 * operator/provider-controlled (never caller-supplied) sources only:
 *   - the origin of EVERY entry in the local action `catalog`'s url_template
 *     (the full provider surface this connection is scoped to), plus the invoked
 *     `actionDef`'s own origin, each resolved via templateOrigin (connection
 *     url_placeholders substituted verbatim; templates whose authority is still
 *     a caller "{…}" placeholder are skipped), and
 *   - the origin of the connection's `url_placeholders.base_url` (self-hosted
 *     connectors whose base_url IS the provider origin).
 * De-duplicated. Each member is `scheme://host[:port]` (default port removed).
 *
 * SECURITY: this is an EXACT-ORIGIN allowlist — the download URL's origin must
 * equal a member. Origin (not hostname) so a SAME-HOST DIFFERENT-PORT target
 * (e.g. catalog "https://tenant.example:443/…" vs download
 * "https://tenant.example:8443/admin") is a different service and is REFUSED.
 * There is deliberately NO registrable-domain / sibling-subdomain admission:
 * without a Public Suffix List that heuristic cannot tell a real registrable
 * domain from a multi-label public suffix or a tenant-per-subdomain SaaS, so it
 * would admit e.g. attacker.atlassian.net under acme.atlassian.net and
 * exfiltrate the connection token. If a provider's genuine download origin is
 * not among its own catalog origins, failing closed (403) is the correct
 * default; a per-connection operator allowlist is a possible future opt-in, not
 * a hole opened by default.
 */
function deriveTrustedOrigins(catalog, actionDef, urlPlaceholders) {
  const uph = (urlPlaceholders && typeof urlPlaceholders === 'object') ? urlPlaceholders : {};
  const origins = new Set();
  const add = (o) => { if (o) origins.add(o); };
  if (typeof uph.base_url === 'string' && uph.base_url) {
    try { const o = new URL(uph.base_url).origin; if (o && o !== 'null') add(o); } catch { /* unparseable → ignore */ }
  }
  add(templateOrigin(actionDef && actionDef.url_template, uph));
  if (Array.isArray(catalog)) {
    for (const entry of catalog) add(templateOrigin(entry && entry.url_template, uph));
  }
  return [...origins];
}

/**
 * Execute a Bug3 download, integrated with the SAME OAuth refresh lifecycle as a
 * normal invoke:
 *   1. Validate the target (shape, https, EXACT-ORIGIN allowlist) — fail-closed
 *      BEFORE any refresh, token attach, or network call.
 *   2. Proactive near-expiry refresh (refreshable/OAuth only), like invokeDirect.
 *   3. GET with the connection auth attached (same applyAuthToRequest path) —
 *      redirect:'manual' so a 3xx is returned as-is, never auto-followed with the
 *      token.
 *   4. Reactive-401 backstop: on a provider 401, refresh ONCE and retry ONCE.
 *      CRITICAL — after ANY refresh the trusted origins are RE-DERIVED from the
 *      (possibly changed) credential and the target is RE-VALIDATED before the
 *      retry GET, so a mutated credential can never send the token to a
 *      now-untrusted origin.
 * The response is normalized through the SAME path sendDirect uses (streaming
 * cap + content-type branching → base64 for binary, parsed text/JSON otherwise).
 */
async function invokeDownload({
  catalog, actionDef, download, credential, orgId, connId,
  fetchImpl, acquire, saveCache = () => {}, clearCache = () => {}, now = Date.now, skewMs = DEFAULT_EXPIRY_SKEW_MS,
  audit, log = () => {}, warn = () => {},
}) {
  if (download === null || typeof download !== 'object' || Array.isArray(download)
      || typeof download.url !== 'string' || !download.url) {
    throw Object.assign(new Error('_download must be an object of shape { url: "<https provider uri>" }'), { status: 400 });
  }
  let parsed;
  try { parsed = new URL(download.url); }
  catch { throw Object.assign(new Error(`_download.url is not a valid absolute URL: ${download.url}`), { status: 400 }); }
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`_download.url must be https (refused non-https target "${parsed.protocol}//${parsed.host}")`), { status: 400 });
  }

  // Origin allowlist check against a given credential. Throws (422/403) BEFORE
  // anything is sent; the token is never attached to a URL that fails this.
  const validateOrigin = (c) => {
    const trusted = deriveTrustedOrigins(catalog, actionDef, c && c.url_placeholders);
    if (trusted.length === 0) {
      throw Object.assign(
        new Error('cannot determine the provider origin(s) for this connection/catalog from a trusted source — a download target cannot be validated, so it is refused'),
        { status: 422 },
      );
    }
    if (!trusted.includes(parsed.origin)) {
      throw Object.assign(
        new Error(`_download.url origin "${parsed.origin}" is not a known origin of this connection's provider (allowed: ${trusted.join(', ')}) — refused to prevent SSRF / credential exfiltration`),
        { status: 403 },
      );
    }
  };
  // Re-validate against `c`, then attach the connection auth (same scheme/
  // injection as assembleRequest). Returns the { url, headers } to GET.
  const buildRequest = (c) => {
    refuseSigning(c, '_download');
    validateOrigin(c);
    const headers = {};
    const url = applyAuthToRequest(
      parsed.toString(), headers,
      c && c.access_token, c && c.token_type, c && c.auth_injection,
    );
    return { url, headers };
  };
  // A 3xx is returned AS-IS (status + Location header, no body / body_encoding)
  // and NEVER auto-followed (redirect:'manual'), so the token never rides an
  // open redirect to an unvalidated origin. Otherwise normalize as usual.
  const finalize = async (res) => {
    if (res.status >= 300 && res.status < 400) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* best-effort */ }
      return { status_code: res.status, headers: headersToObject(res.headers) };
    }
    return normalizeResponse(res);
  };

  let cred = credential;
  // (1) fail-fast validation against the current credential, pre-refresh.
  validateOrigin(cred);

  // (2) Proactive near-expiry refresh — refreshable (OAuth) tokens with an
  // at/near expires_at only; api_key untouched. Non-fatal on failure unless the
  // token has already expired.
  if (acquire && isTokenRefreshable(cred) && isTokenNearExpiry(cred, now(), skewMs)) {
    try {
      const fresh = await acquire(orgId, connId);
      if (fresh && fresh.access_token) { saveCache(connId, fresh); cred = fresh; }
      log(`[conn.direct] refreshed near-expiry token conn=${connId} (download)`);
    } catch (e) {
      warn(`[conn.direct] proactive refresh failed conn=${connId} (download): ${e.message}`);
      // An already-expired credential cannot be used: fail with the Acquire
      // error instead of sending stale values (see expiredCredentialRefreshError).
      if (isTokenExpired(cred, now())) {
        if (e && e.status === 404) clearCache(connId);
        throw expiredCredentialRefreshError(e, connId);
      }
    }
  }

  // (3) Build (RE-validates against the possibly-refreshed cred) + GET.
  let { url, headers } = buildRequest(cred);
  audit(`[conn.direct] ↓ GET ${parsed.origin}${parsed.pathname} (download)`);
  let res = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual' });

  // (4) Reactive-401 backstop (refreshable/OAuth only): refresh ONCE + retry
  // ONCE. RE-DERIVE + RE-VALIDATE the origin against the refreshed credential
  // (buildRequest) BEFORE the retry — a changed credential that no longer trusts
  // this origin throws 403 here, so the token is never sent on the retry.
  if (res.status === 401 && acquire && isTokenRefreshable(cred)) {
    log(`[conn.direct] provider 401 conn=${connId} (download); reactive refresh + retry once`);
    const fresh = await acquire(orgId, connId); // if refresh itself throws, surface it
    if (fresh && fresh.access_token) {
      saveCache(connId, fresh);
      cred = fresh;
      ({ url, headers } = buildRequest(cred)); // re-validate before re-attaching the token
      audit(`[conn.direct] ↓ GET ${parsed.origin}${parsed.pathname} (download retry)`);
      res = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual' });
    }
  }

  return finalize(res);
}

/**
 * Full direct-mode invoke: resolve → validate → (proactive OAuth refresh) →
 * assemble → send → (reactive-401 OAuth refresh once) → return.
 *
 * @param {object} args
 *   - orgId, connection ({id, applicationId, slug}), actionSlug, params
 *   - catalog: the action array (from the local catalog cache)
 *   - credential: the cached credential record (with access_token, expires_at,…)
 * @param {object} deps
 *   - fetchImpl        (default global fetch)
 *   - acquire(orgId, connectionId) → fresh credential record (re-acquire/refresh)
 *   - saveCache(connectionId, cred) → persist the refreshed credential
 *   - clearCache(connectionId) → drop the local credential cache (used when the
 *                      refresh of an expired credential says the connection is gone)
 *   - now()            (default Date.now) — for expiry math / tests
 *   - skewMs, audit, log, warn
 *   - pageTokenCache   (default: file-backed FilePageTokenCache under
 *                      CREDENTIALS_DIR, so derived tokens survive across the
 *                      one-shot conn.invoke processes) — B2 Meta Page token
 *                      cache, see meta-page-token.js
 *   - signRequest(orgId, connectionId, req) → cws-core /sign response; used
 *                      only when the credential carries request_signing
 */
export async function invokeDirect(
  { orgId, connection, actionSlug, params = {}, catalog, credential },
  deps = {},
) {
  const {
    fetchImpl = fetch,
    acquire,
    saveCache = () => {},
    clearCache = () => {},
    now = Date.now,
    skewMs = DEFAULT_EXPIRY_SKEW_MS,
    audit = defaultAudit,
    log = () => {},
    warn = () => {},
    pageTokenCache = defaultPageTokenCache,
    signRequest,
  } = deps;

  const actionDef = resolveActionDef(catalog, actionSlug);
  if (!actionDef) {
    throw unknownActionError(actionSlug);
  }

  // Bug3 — SSRF-safe download branch. A reserved `params._download = { url }`
  // diverts to a raw byte GET of a caller-supplied provider URI (the ONLY path
  // that may fetch a caller URL), gated to the same provider as this action/
  // connection. It intentionally skips input_schema validation (the action's
  // body schema does not describe a download) but runs the SAME OAuth refresh
  // lifecycle as a normal invoke (proactive near-expiry + reactive-401-once),
  // re-validating the target origin after any refresh. When `_download` is
  // absent, none of this runs and the normal action-template flow below is
  // entirely unaffected.
  const hasSpec = actionDef.request_spec !== undefined && actionDef.request_spec !== null && actionDef.request_spec !== '';
  // B2 × request_spec: the page-token exchange is only wired into the plain
  // (assembleRequest) path. A request_spec action carrying the reserved
  // X-Openmax-Token-Exchange marker fails closed BEFORE any network call —
  // never silently strip the marker and send the user token instead.
  if (hasSpec) refuseExchangeMarker(actionDef, 'actions with a request_spec');
  if (hasSpec && params && params._download != null) {
    throw specError(400, '_download cannot be combined with this action (it builds its own request body); use the plain download action instead');
  }
  if (params && params._download != null) {
    refuseExchangeMarker(actionDef, '_download');
    refuseSigning(credential, '_download');
    return invokeDownload({
      catalog, actionDef, download: params._download, credential,
      orgId, connId: connection.id,
      fetchImpl, acquire, saveCache, clearCache, now, skewMs, audit, log, warn,
    });
  }

  // request_spec actions: validate the spec (422) and the plugin capabilities
  // (426) before anything else — no network call happens for a refused spec.
  // Request signing covers the plain path below and multipart_form / media
  // request_spec actions (isSignableSpec); any other request_spec action of a
  // connection that must sign fails closed here, before any prefetch, file
  // read or send.
  const signableSpec = hasSpec && isSignableSpec(actionDef.request_spec);
  if (hasSpec && !signableSpec) refuseSigning(credential, 'actions with a request_spec');
  const analysis = hasSpec ? validateRequestSpec(actionDef.request_spec, actionDef, catalog) : null;

  // input_schema reaches the catalog as JSON TEXT. validateParams only
  // inspects an object schema, so for legacy actions the lenient check has
  // always been a no-op on catalog entries — kept as-is (byte-identical
  // requests for every action without request_spec). request_spec actions
  // parse it, so a missing required param (e.g. `to` on a forward) is refused
  // locally before any prefetch or send.
  const v = validateParams(params, hasSpec ? parseSchema(actionDef.input_schema) : actionDef.input_schema);
  if (!v.ok) {
    throw Object.assign(new Error(`params failed input_schema validation: ${v.errors.join('; ')}`), { status: 400 });
  }
  // enum values are enforced for every action (schema text parsed), before
  // any prefetch, file read or send.
  const ev = validateEnums(params, actionDef.input_schema);
  if (!ev.ok) {
    throw Object.assign(new Error(`params failed input_schema validation: ${ev.errors.join('; ')}`), { status: 400 });
  }

  let cred = credential;
  const connId = connection.id;
  if (analysis) checkUnmappedParams(params, analysis);
  // Host-protection context for every assembly of this invoke: the catalog
  // (trusted origins) and the APPLICATION slug (static host rules) — the
  // connection index slug, else the provider recorded with the credential.
  const hostCtx = (c) => ({ catalog, slug: (connection && connection.slug) || (c && c.provider) || null });

  // Proactive refresh: refreshable (OAuth) tokens only, and only when they carry
  // an `expires_at` that is at/near expiry. api_key (token_type "api_key") is
  // never touched. A refresh failure here is non-fatal while the token is still
  // valid — proceed and let the reactive-401 backstop try; once it has expired,
  // the call fails with the Acquire error (expiredCredentialRefreshError).
  if (acquire && isTokenRefreshable(cred) && isTokenNearExpiry(cred, now(), skewMs)) {
    try {
      const fresh = await acquire(orgId, connId);
      if (fresh && fresh.access_token) { saveCache(connId, fresh); cred = fresh; }
      log(`[conn.direct] refreshed near-expiry token conn=${connId}`);
    } catch (e) {
      warn(`[conn.direct] proactive refresh failed conn=${connId}: ${e.message}`);
      // Near-expiry but still valid → proceed. Already expired → fail with the
      // Acquire error; never send stale token/url_placeholders (sign_*,
      // timestamp) that a provider may reject without a 401.
      if (isTokenExpired(cred, now())) {
        if (e && e.status === 404) clearCache(connId); // connection gone: drop its cache
        throw expiredCredentialRefreshError(e, connId);
      }
    }
  }

  if (analysis) {
    if (!signableSpec) refuseSigning(cred, 'actions with a request_spec'); // the refreshed credential too
    return invokeRequestSpec({
      orgId, connId, actionDef, params, catalog, analysis, hostCtx,
      getCred: () => cred, setCred: (c) => { cred = c; },
    }, { ...deps, fetchImpl, acquire, saveCache, audit, log, warn });
  }

  // B2 — optional Meta Page access-token exchange, declared by the action's
  // reserved X-Openmax-Token-Exchange header. Absent → exchange stays null and
  // everything below behaves exactly as before.
  const exchange = prepareExchange(actionDef, params, connId, { fetchImpl, pageTokenCache, audit });
  const sendParams = exchange ? exchange.sendParams : params;

  // Assemble + send with a credential. With an exchange, the Page token derived
  // from the credential's user token replaces it (canonical Authorization:
  // Bearer, no auth_injection), and the final URL is re-checked to be Graph.
  const send = async (c, { forceExchange = false } = {}) => {
    const signing = requestSigningOf(c);
    if (signing) {
      if (exchange) {
        throw Object.assign(
          new Error(`${TOKEN_EXCHANGE_HEADER} is not supported on a connection that requires request signing (refused for ${actionDef.toolkit}/${actionDef.action}); nothing was sent`),
          { status: 422, code: 'request_signing_unsupported_path', sent: false },
        );
      }
      return sendSigned(c, signing);
    }
    let token = c && c.access_token;
    let tokenType = c && c.token_type;
    let authInjection = c && c.auth_injection;
    if (exchange) {
      token = await exchange.resolver.resolve(c && c.access_token, exchange.kind, exchange.id, { force: forceExchange });
      tokenType = 'bearer';
      authInjection = null;
    }
    const assembled = assembleRequest(actionDef, sendParams, token, c && c.url_placeholders, tokenType, authInjection, hostCtx(c));
    if (exchange && !isGraphOrigin(assembled.url)) {
      throw Object.assign(new Error(`refusing to send a derived Page access token outside ${META_GRAPH_ORIGIN}`), { status: 422 });
    }
    auditDirectCall(assembled.method, actionDef.url_template, params, audit);
    // A derived Page token must never ride a redirect off the Graph origin:
    // with an exchange the 3xx is returned as-is (same rule as _download).
    // Otherwise redirects are followed without the credential off-origin.
    return sendDirect(assembled, exchange
      ? { fetchImpl, redirect: 'manual' }
      : { fetchImpl, credential: { token, authInjection } });
  };

  // Request signing (credential carries request_signing). Order:
  //   1. assemble WITHOUT auth (same template / placeholder / origin rules);
  //   2. serialize the body ONCE — those exact bytes go to /sign and on the
  //      wire (never re-stringified); over max_body_bytes → refused locally;
  //   3. sign (one retry on a transient failure; any failure → error, never
  //      an unsigned request); re-sign once if the signature already expired;
  //   4. the returned URL passes the same final-origin check as an assembled
  //      one (checkRequestOrigin) — the server's host check is not trusted
  //      alone;
  //   5. the server's extra headers are merged, then the connection auth is
  //      applied (header placement; it is not part of the signature);
  //   6. sent once, redirects NOT followed: a 3xx is an error (the next hop
  //      would carry a signature for another URL).
  // Called again by the reactive-401 backstop, so a retry is signed afresh.
  const sendSigned = async (c, signing) => {
    refuseQueryAuthWithSigning(c, connId);
    const assembled = assembleRequest(actionDef, sendParams, '', c && c.url_placeholders, '', null, { ...hostCtx(c), noAuth: true });
    const encoded = encodeAssembledBody(assembled);
    const bodyBytes = encoded === undefined ? undefined
      : (typeof encoded === 'string' ? Buffer.from(encoded, 'utf8') : Buffer.from(encoded));
    const bodyLen = bodyBytes ? bodyBytes.length : 0;
    if (signing.maxBodyBytes && bodyLen > signing.maxBodyBytes) {
      throw Object.assign(
        new Error(`request body is ${bodyLen} bytes, over this connection's signing limit of ${signing.maxBodyBytes} bytes; send less data per call. Nothing was sent to the provider.`),
        { status: 400, code: 'CONNECT_BODY_TOO_LARGE', sent: false },
      );
    }
    // No auditDirectCall here: on a signed connection the audit carries only
    // method + host + path (+ the status) — never params / body, the signed
    // query or the signature.
    return signAndSend({
      c, signing, assembled, body: bodyBytes, signedBody: bodyBytes,
      contentType: getHeaderValue(assembled.headers, 'content-type'),
      actionDef, catalog, slug: hostCtx(c).slug, orgId, connId,
    }, { signRequest, fetchImpl, now, audit });
  };

  // Re-acquire the connection credential once (reactive backstop). Returns true
  // when a fresh credential was obtained; a throwing acquire is surfaced.
  let refreshed = false;
  const refreshCred = async () => {
    const fresh = await acquire(orgId, connId); // if refresh itself throws, surface it
    if (!fresh || !fresh.access_token) return false;
    saveCache(connId, fresh);
    cred = fresh;
    refreshed = true;
    return true;
  };

  // send() plus the exchange-time Graph 190 rule: the page-token exchange
  // itself got 190 → the USER token is invalid/expired → refresh the
  // credential and retry, at most ONCE per invoke (shared `refreshed` flag, so
  // neither this nor the provider-401 backstop below can loop). Used for the
  // first send AND the forced re-derive after a page-token 190.
  const sendHandlingUserToken190 = async (opts) => {
    try {
      return await send(cred, opts);
    } catch (e) {
      if (refreshed || !(e && e.graphTokenInvalid && acquire && isTokenRefreshable(cred))) throw e;
      log(`[conn.direct] user token rejected during page-token exchange conn=${connId}; reactive refresh + retry once`);
      if (!(await refreshCred())) throw e;
      return send(cred, opts);
    }
  };

  let result = await sendHandlingUserToken190();

  // B2: Graph rejected the (possibly cached) Page token (code 190) → drop it,
  // re-derive from the user token and retry ONCE. A second 190 is surfaced. If
  // the forced re-derive finds the user token itself rejected, the credential
  // is refreshed once (unless already refreshed this invoke) as above.
  if (exchange && isGraphTokenError(result)) {
    log(`[conn.direct] page token rejected (Graph 190) conn=${connId}; invalidate + re-derive + retry once`);
    exchange.resolver.invalidate(cred && cred.access_token, exchange.kind, exchange.id);
    result = await sendHandlingUserToken190({ forceExchange: true });
  }

  // Reactive refresh backstop (refreshable/OAuth only): a provider 401 → refresh
  // ONCE and retry. This covers no-expiry OAuth (GitHub) and any token whose
  // proactive refresh was skipped/stale. An api_key is NOT refreshed here — its
  // 401 is surfaced as-is. A second 401 is likewise surfaced (no loop).
  if (!refreshed && result.status_code === 401 && acquire && isTokenRefreshable(cred)) {
    log(`[conn.direct] provider 401 conn=${connId}; reactive refresh + retry once`);
    if (await refreshCred()) result = await send(cred);
  }

  return result;
}

// ---------------------------------------------------------------------------
//  request_spec execution (plan §3 / §5): prefetch → files → URL/auth (the
//  unchanged assembleBase) → body template → encoder → single / resumable /
//  batch send. Everything here is provider-agnostic; provider behaviour comes
//  only from the catalog's request_spec data.
// ---------------------------------------------------------------------------

const ENCODERS = {
  json: jsonEncoder, form: formEncoder, none: noneEncoder, media: mediaEncoder,
  multipart_related: multipartRelatedEncoder, multipart_form: multipartFormEncoder,
};

/** Refuse (400) or drop params the spec never references (unmapped_params). */
function checkUnmappedParams(params, analysis) {
  const unknown = Object.keys(params || {}).filter((k) => !analysis.referenced.has(k));
  if (!unknown.length) return;
  if ((analysis.spec.unmapped_params || 'reject') === 'ignore') {
    for (const k of unknown) delete params[k];
    return;
  }
  throw specError(400, `unknown params for this action: ${unknown.join(', ')} (not used by the action; check conn.action_describe)`);
}

function setContentType(headers, contentType) {
  for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
  if (contentType) headers['Content-Type'] = contentType;
}

function originOfUrl(u) { try { return new URL(u).origin; } catch { return null; } }

async function invokeRequestSpec({ orgId, connId, actionDef, params, catalog, analysis, hostCtx, getCred, setCred }, deps) {
  const { fetchImpl, acquire, saveCache, audit, log } = deps;
  const { spec, encoding } = analysis;

  // One send helper for every request this invocation makes: build(cred) →
  // {method,url,headers,body}; a provider 401 refreshes once and rebuilds.
  const refresh = async () => {
    const cred = getCred();
    if (!acquire || !isTokenRefreshable(cred)) return false;
    const fresh = await acquire(orgId, connId);
    if (!fresh || !fresh.access_token) return false;
    saveCache(connId, fresh);
    setCred(fresh);
    return true;
  };
  // Redirects are followed without the credential off-origin
  // (fetchFollowingRedirects), same as the plain path.
  const fetchReq = (req) => {
    const c = getCred();
    refuseSigning(c, 'actions with a request_spec'); // a credential refreshed mid-invoke too
    return fetchFollowingRedirects(fetchImpl, req, { token: c && c.access_token, authInjection: c && c.auth_injection });
  };
  const sendBuilt = async (build, { refreshOn401 = true } = {}) => {
    let req = build(getCred());
    let res = await fetchReq(req);
    if (res.status === 401 && refreshOn401 && await refresh()) {
      log(`[conn.direct] provider 401 conn=${connId}; reactive refresh + retry once`);
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* best effort */ }
      req = build(getCred());
      res = await fetchReq(req);
    }
    return normalizeResponse(res);
  };
  const base = (def, p, opts) => {
    const c = getCred();
    return assembleBase(def, p, c && c.access_token, c && c.url_placeholders, c && c.token_type, c && c.auth_injection, { ...hostCtx(c), ...opts });
  };
  // Full (URL + headers + body) assembly with the current credential's
  // url_placeholders but WITHOUT auth — used for batch sub-requests, which
  // ride inside the authenticated outer request.
  const assembleNoAuth = (def, p) => {
    const c = getCred();
    return assembleRequest(def, p, '', c && c.url_placeholders, '', null, { ...hostCtx(c), noAuth: true });
  };

  // ③ prefetch (read-only GETs of same-catalog actions)
  let prefetch = {};
  if (spec.prefetch) {
    const pf = await runPrefetch(spec.prefetch, { params, catalog }, (def, p) => {
      refuseExchangeMarker(def, 'request_spec prefetch steps');
      return sendBuilt(() => {
        const r = base(def, p);
        return { method: 'GET', url: r.url, headers: r.headers };
      });
    });
    if (pf.failed) return pf.failed;
    prefetch = pf.results;
  }

  // ④ files
  const { files, cleanup } = await resolveFiles(spec.files, params, {
    home: deps.home, componentDir: deps.componentDir, resolveArtifact: deps.resolveArtifact,
    fetchImpl: deps.artifactFetch || fetchImpl, orgId, tmpDir: deps.tmpDir,
  });
  try {
    // ⑤ URL / query / headers / auth — the unchanged assembly.
    const first = base(actionDef, params);
    const origin = originOfUrl(first.url);
    // A signed upload (multipart_form / media) audits only method + host +
    // path + status (signAndSend), like every request of a signing connection.
    const signUpload = SIGNABLE_UPLOAD_ENCODINGS.has(encoding) && !!requestSigningOf(getCred());
    if (!signUpload) audit(`[conn.direct] → ${first.method} ${actionDef.url_template} (request_spec ${encoding}) origin=${origin} params: ${summarizeParams(params, files)}${Object.keys(files).length ? ` files: ${summarizeFiles(files)}` : ''}`);

    const rfcOpts = deps.rfc822Options || {};
    const ctx = { params, prefetch, files, rfc822: (fields) => buildRfc822(fields, rfcOpts) };

    // ⑧c batch
    if (spec.batch) return await sendBatch({ spec, params, catalog, actionDef, origin, base, assembleNoAuth, sendBuilt, boundary: deps.boundary });

    // ⑥ body template
    const evalNode = (node) => evalTemplate(node, ctx);

    // ⑧b resumable
    if (spec.upload) {
      const meta = spec.body === undefined ? undefined : evalNode(spec.body);
      const enc = jsonEncoder.encode({ value: meta });
      // The init URL/headers are assembled WITHOUT auth; runResumableUpload
      // authorizes every request (init + chunks) with the current credential.
      const unauth = base(actionDef, params, { noAuth: true });
      const initHeaders = { ...unauth.headers };
      setContentType(initHeaders, enc.contentType ? 'application/json; charset=UTF-8' : undefined);
      for (const [hk, hv] of Object.entries(spec.upload.init_headers || {})) {
        const val = evalNode(hv);
        if (isMissing(val)) continue;
        const sv = String(val);
        if (/[\r\n\0]/.test(sv)) throw specError(400, `upload header ${hk} must not contain CR/LF/NUL`);
        initHeaders[hk] = sv;
      }
      const streamParam = Object.keys(spec.files).find((n) => spec.files[n].stream);
      const file = files[streamParam];
      if (!file) throw specError(400, `missing required file parameter "${streamParam}"`);
      return await runResumableUpload({
        upload: spec.upload,
        init: { method: first.method, url: unauth.url, headers: initHeaders, body: enc.body },
        file,
      }, {
        fetchImpl,
        normalize: normalizeResponse,
        authorize: (url, headers) => {
          const c = getCred();
          return applyAuthToRequest(url, headers, c && c.access_token, c && c.token_type, c && c.auth_injection);
        },
        refresh,
        sleep: deps.sleep,
        audit,
      });
    }

    // ⑦ encoder + ⑧a single send
    let encoded;
    if (encoding === 'multipart_related' || encoding === 'multipart_form') {
      // A templated part name (multipart_part_name_template, e.g. Xero Files'
      // file part named {{name}}) is rendered like any other template; every
      // placeholder in it must yield a non-blank scalar (so "{{name}}.pdf"
      // never goes out as ".pdf"), and the encoder's header-safety check then
      // runs on the rendered value.
      const partName = (part, i) => {
        if (typeof part.name !== 'string' || !part.name.includes('{{')) return part.name;
        for (const [, src] of part.name.matchAll(/\{\{([^{}]+)\}\}/g)) {
          const v = evalExpression(src, ctx);
          const ref = `parts[${i}].name: {{${src.trim()}}}`;
          if (isMissing(v) || v === null || (typeof v === 'string' && v.trim() === '')) {
            throw specError(400, `${ref} is missing or empty: pass the parameter it names`);
          }
          if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
            throw specError(400, `${ref} is not a scalar value (got ${Array.isArray(v) ? 'an array' : 'an object'}): pass a string`);
          }
        }
        const name = String(evalNode(part.name));
        if (name.trim() === '') throw specError(400, `parts[${i}].name rendered empty: pass the parameter it names`);
        return name;
      };
      const parts = spec.parts.map((part, i) => ('file' in part
        ? { value: files[part.file] === undefined ? undefined : files[part.file], part, i }
        : { value: evalNode(part.body), content_type: part.content_type, part, i }))
        .filter((p) => p.value !== undefined && !isMissing(p.value))
        .map(({ part, i, ...p }) => ({ ...p, name: partName(part, i) }));
      encoded = ENCODERS[encoding].encode({ parts, boundary: deps.boundary });
    } else {
      const value = spec.body === undefined ? undefined : evalNode(spec.body);
      encoded = ENCODERS[encoding].encode({ value });
    }
    if (signUpload) {
      return await sendSignedUpload({
        orgId, connId, actionDef, params, catalog, hostCtx, getCred, encoded, base, fetchReq, refresh,
      }, deps);
    }
    return await sendBuilt(() => {
      const r = base(actionDef, params);
      setContentType(r.headers, encoded.contentType);
      return { method: r.method, url: r.url, headers: r.headers, body: encoded.body };
    });
  } finally {
    cleanup();
  }
}

/**
 * multipart_form or media (raw file bytes) request_spec on a connection that
 * requires signing. The body is assembled ONCE by the caller (`encoded`:
 * bytes + Content-Type — with the fixed boundary for multipart, the file's
 * type for media); this only (re)signs and sends it:
 *   1. URL / headers assembled WITHOUT auth, Content-Type = encoded.contentType;
 *   2. /sign gets the final URL and that Content-Type with NO body (no signer
 *      covers an upload body: TikTok Shop's algorithm excludes multipart,
 *      Xero's check only reads the URL; the server skips its body-size cap
 *      for such a body-less upload);
 *   3. the URL the server returns is sent with the assembled bytes
 *      (signAndSend: origin check, header merge, auth, no redirects).
 * A provider 401 re-acquires once and re-signs — with the SAME bytes, never
 * reassembled. Should the refreshed credential no longer require signing, the
 * retry is the ordinary unsigned send of the same bytes.
 */
async function sendSignedUpload({ orgId, connId, actionDef, params, catalog, hostCtx, getCred, encoded, base, fetchReq, refresh }, deps) {
  const { fetchImpl, audit, log, signRequest, now } = deps;
  const sendOnce = async () => {
    const c = getCred();
    const signing = requestSigningOf(c);
    if (!signing) {
      const r = base(actionDef, params);
      setContentType(r.headers, encoded.contentType);
      return normalizeResponse(await fetchReq({ method: r.method, url: r.url, headers: r.headers, body: encoded.body }));
    }
    refuseQueryAuthWithSigning(c, connId);
    const assembled = base(actionDef, params, { noAuth: true });
    setContentType(assembled.headers, encoded.contentType);
    return signAndSend({
      c, signing, assembled, body: encoded.body, signedBody: undefined, contentType: encoded.contentType,
      actionDef, catalog, slug: hostCtx(c).slug, orgId, connId, auditTemplate: true,
    }, { signRequest, fetchImpl, now, audit });
  };
  let result = await sendOnce();
  if (result.status_code === 401 && await refresh()) {
    log(`[conn.direct] provider 401 conn=${connId}; reactive refresh + re-sign once`);
    result = await sendOnce();
  }
  return result;
}

async function sendBatch({ spec, params, catalog, actionDef, origin, base, assembleNoAuth, sendBuilt, boundary }) {
  const b = spec.batch;
  const items = params[b.items_param];
  if (!Array.isArray(items) || items.length === 0) throw specError(400, `${b.items_param} must be a non-empty array of {action, params}`);
  if (items.length > b.max_items) throw specError(400, `${b.items_param} has ${items.length} items; at most ${b.max_items} per call`);
  const allowed = new Set(b.allowed_actions);
  const packed = items.map((it, i) => {
    if (!it || typeof it !== 'object' || typeof it.action !== 'string') throw specError(400, `${b.items_param}[${i}] must be {action, params}`);
    if (!allowed.has(it.action)) throw specError(400, `${b.items_param}[${i}]: action "${it.action}" is not allowed in this batch (allowed: ${b.allowed_actions.join(', ')})`);
    const def = resolveActionDef(catalog, it.action);
    if (!def || `${def.toolkit}/${def.action}` !== it.action) throw specError(400, `${b.items_param}[${i}]: action "${it.action}" is not in the local catalog`);
    if (def.request_spec) throw specError(400, `${b.items_param}[${i}]: action "${it.action}" cannot be batched (it has its own request_spec)`);
    refuseExchangeMarker(def, `batch items (${b.items_param}[${i}])`);
    const subParams = it.params && typeof it.params === 'object' && !Array.isArray(it.params) ? it.params : {};
    if (subParams._download != null) throw specError(400, `${b.items_param}[${i}]: _download cannot be batched`);
    const sv = validateParams(subParams, def.input_schema);
    if (!sv.ok) throw specError(400, `${b.items_param}[${i}]: ${sv.errors.join('; ')}`);
    const sev = validateEnums(subParams, def.input_schema);
    if (!sev.ok) throw specError(400, `${b.items_param}[${i}]: ${sev.errors.join('; ')}`);
    // One assembly for URL, headers and body: url placeholders (e.g.
    // {base_url}) resolved from the credential, no auth injected —
    // sub-requests ride inside the authenticated outer request.
    const asm = assembleNoAuth(def, subParams);
    const u = new URL(asm.url);
    if (u.origin !== origin) throw specError(400, `${b.items_param}[${i}]: action "${it.action}" targets ${u.origin}, not the batch endpoint origin ${origin}`);
    const pathQuery = `${u.pathname}${u.search}`;
    if (b.path_prefix && !u.pathname.startsWith(b.path_prefix)) throw specError(400, `${b.items_param}[${i}]: path ${u.pathname} is outside ${b.path_prefix}`);
    const headers = { ...asm.headers };
    const body = asm.body !== undefined ? encodeAssembledBody(asm) : undefined;
    return { method: asm.method, path: pathQuery, headers, body, action: it.action };
  });
  const enc = batchMixedEncoder.encode({ items: packed, boundary });
  const res = await sendBuilt(() => {
    const r = base(actionDef, {});
    setContentType(r.headers, enc.contentType);
    return { method: r.method, url: r.url, headers: r.headers, body: enc.body };
  });
  const ct = res.headers ? (res.headers['content-type'] || res.headers['Content-Type'] || '') : '';
  if (res.status_code < 200 || res.status_code >= 300 || !/^multipart\//i.test(ct)) return res;
  const text = res.body_encoding === 'base64' ? Buffer.from(res.body, 'base64').toString('utf8')
    : typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
  const results = parseBatchResponse(text, ct, packed);
  return { status_code: res.status_code, headers: res.headers, body: { results } };
}

/**
 * B2 — fail closed (422) when an action that is executed through the
 * request_spec engine (the action itself, a prefetch step, or a batch item)
 * declares the X-Openmax-Token-Exchange marker. The exchange is only wired into
 * the plain invokeDirect path; there the marker would otherwise be stripped by
 * assembleBase and the connection's USER token sent instead.
 */
function refuseExchangeMarker(def, where) {
  if (findExchangeMarker(def) === null) return;
  throw specError(422,
    `${TOKEN_EXCHANGE_HEADER} is not supported for ${where} (refused for ${def.toolkit}/${def.action}); `
    + 'the Page access-token exchange only runs on plain direct actions');
}

/**
 * Sign one assembled request through cws-core /sign and send it. Shared by
 * the plain path (sendSigned) and multipart_form / media request_spec
 * actions (sendSignedUpload).
 *
 *   - `assembled` = { method, url, headers } built WITHOUT auth;
 *   - `body`       = the exact bytes sent to the provider (never rebuilt here,
 *                    so a re-sign reuses them as-is);
 *   - `signedBody` = the bytes handed to /sign — the same bytes on the plain
 *                    path; undefined (no `body` field) for multipart_form and
 *                    media uploads, whose body no signer covers;
 *   - `contentType` = sent as content_type (for multipart it carries the
 *                    already-fixed boundary; for media the file's type);
 *   - `auditTemplate` = when true the audit shows the real (origin-checked)
 *                    host + the action's url_template path (placeholders, no
 *                    values) instead of the real path: an upload path carries
 *                    document ids and the file name.
 *
 * Steps: sign (one retry on a transient failure; any failure → error, never
 * an unsigned request); re-sign once if the signature already expired; the
 * returned URL passes the same final-origin check as an assembled one
 * (checkRequestOrigin); the server's headers are merged, then the connection
 * auth is applied (header placement; not part of the signature); sent once,
 * redirects NOT followed (a 3xx is an error).
 */
async function signAndSend(
  { c, signing, assembled, body, signedBody, contentType, actionDef, catalog, slug, orgId, connId, auditTemplate = false },
  { signRequest, fetchImpl, now = Date.now, audit },
) {
  const signReq = {
    action: `${actionDef.toolkit}/${actionDef.action}`,
    method: assembled.method,
    url: assembled.url,
    ...(signedBody ? { body: signedBody.toString('base64') } : {}),
    ...(contentType ? { content_type: contentType } : {}),
  };
  if (typeof signRequest !== 'function') {
    throw Object.assign(new Error('internal: this connection requires request signing but no signing client is configured; nothing was sent'),
      { status: 500, code: 'request_signing_unavailable', sent: false });
  }
  const signedLen = signedBody ? signedBody.length : 0;
  const signOnce = () => signWithRetry((r) => signRequest(orgId, connId, r), signReq, { maxBodyBytes: signing.maxBodyBytes, bodyBytes: signedLen, scheme: signing.scheme });
  let signed = await signOnce();
  if (signed.expiresAtMs !== null && signed.expiresAtMs <= now()) {
    signed = await signOnce();
    if (signed.expiresAtMs !== null && signed.expiresAtMs <= now()) {
      throw Object.assign(new Error('request signing failed: the server returned an already-expired signature twice (check this host\'s clock); nothing was sent to the provider'),
        { status: 502, code: 'request_signing_expired', sent: false });
    }
  }
  checkRequestOrigin(signed.url, { actionDef, catalog, urlPlaceholders: (c && c.url_placeholders) || {}, slug });
  const target = new URL(signed.url);
  const shown = `${target.origin}${auditTemplate ? templatePathForAudit(actionDef.url_template) : target.pathname}`;
  audit(`[conn.direct] signed (${signing.scheme}) → ${assembled.method} ${shown}`);
  const headers = { ...assembled.headers };
  for (const [hk, hv] of Object.entries(signed.headers)) {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === hk.toLowerCase()) delete headers[k];
    headers[hk] = hv;
  }
  const url = applyAuthToRequest(signed.url, headers, c && c.access_token, c && c.token_type, c && c.auth_injection);
  const res = await fetchImpl(url, { method: assembled.method, headers, body, redirect: 'manual' });
  audit(`[conn.direct] signed (${signing.scheme}) ← ${res.status} ${assembled.method} ${shown}`);
  if (REDIRECT_STATUSES.has(res.status)) {
    await discardBody(res);
    throw Object.assign(
      new Error(`provider answered HTTP ${res.status} (redirect) to a signed request of ${target.origin}${target.pathname}; redirects are not followed for connections that require request signing`),
      { status: 502, code: 'signed_request_redirected', provider_status: res.status },
    );
  }
  return normalizeResponse(res);
}

/**
 * The url_template's path for the audit: query dropped, and the scheme +
 * host (literal or a `{placeholder}` host, e.g. https://{lazada_host}) or a
 * leading `{base_url}`-style placeholder stripped, so only the path with its
 * `{placeholders}` remains. The caller prefixes the real, origin-checked host.
 */
function templatePathForAudit(template) {
  let path = String(template || '').split('?')[0];
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/^\{[^}/]*\}/, '');
  if (!path.startsWith('/')) path = `/${path}`;
  return path;
}

/** A query-placed token would change the signed URL after signing (422). */
function refuseQueryAuthWithSigning(c, connId) {
  const authInjection = c && c.auth_injection;
  if (authInjection && typeof authInjection === 'object' && authInjection.location === 'query') {
    throw Object.assign(
      new Error(`connection ${connId} requires request signing but places its credential in the URL query; that combination is not supported (nothing was sent)`),
      { status: 422, code: 'request_signing_unsupported_auth', sent: false },
    );
  }
}

/** request_spec encodings a signing connection can send (sendSignedUpload). */
const SIGNABLE_UPLOAD_ENCODINGS = new Set(['multipart_form', 'media']);

/**
 * Whether a request_spec can be signed: only a single multipart_form or media
 * (raw bytes) send (no prefetch — its GETs would go out unsigned —, no
 * resumable upload, no batch). Takes the raw catalog value or a parsed spec;
 * anything unparsable is not signable (the spec validation reports it on
 * non-signing connections).
 */
function isSignableSpec(rawSpec) {
  let spec;
  try { spec = parseRequestSpec(rawSpec); } catch { return false; }
  return !!spec && SIGNABLE_UPLOAD_ENCODINGS.has(spec.encoding)
    && spec.prefetch === undefined && spec.upload === undefined && spec.batch === undefined;
}

/**
 * Request signing covers the plain invokeDirect path and multipart_form /
 * media request_spec actions (isSignableSpec). `_download` and every other
 * request_spec shape of a connection that requires signing fail closed (422)
 * before anything is sent, instead of going out unsigned.
 */
function refuseSigning(cred, where) {
  if (!requestSigningOf(cred)) return;
  throw Object.assign(
    new Error(`${where} cannot be used on a connection that requires request signing (not supported yet); nothing was sent`),
    { status: 422, code: 'request_signing_unsupported_path', sent: false },
  );
}

/**
 * B2 — prepare the Meta Page token exchange for an action, or return null when
 * the action carries no X-Openmax-Token-Exchange marker (unchanged behavior).
 *
 * Fails closed BEFORE any network call: unknown/malformed marker (422), action
 * not on https://graph.facebook.com (422), id param missing/non-numeric (400).
 * The id param, when it is not itself a url_template placeholder (e.g. an
 * object-keyed action like POST /{object_id}/comments that takes page_id only
 * to pick the token), is removed from the params that are assembled so it
 * never leaks into the request body.
 */
function prepareExchange(actionDef, params, connId, { fetchImpl, pageTokenCache, audit }) {
  const marker = findExchangeMarker(actionDef);
  if (marker === null) return null;
  const { kind, param } = parseExchangeMarker(marker);
  if (!isGraphOrigin(actionDef.url_template)) {
    throw Object.assign(
      new Error(`${TOKEN_EXCHANGE_HEADER} is only supported on ${META_GRAPH_ORIGIN} actions (refused for ${actionDef.toolkit}/${actionDef.action})`),
      { status: 422 },
    );
  }
  const id = validateGraphId(params ? params[param] : undefined, param);
  let sendParams = params;
  if (!String(actionDef.url_template).includes(`{${param}}`)) {
    sendParams = { ...params };
    delete sendParams[param];
  }
  // Fixed-origin GET for the exchange: no caller URL, redirects not followed,
  // response read through the same capped normalizer as every provider call.
  const graphGet = async (url, userToken) => {
    if (!url.startsWith(`${META_GRAPH_ORIGIN}/`)) throw new Error('internal: exchange URL must be on the Graph origin');
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${userToken}` },
      redirect: 'manual',
    });
    return normalizeResponse(res);
  };
  const resolver = createPageTokenResolver({
    connId, cache: pageTokenCache, graphGet, version: graphVersionOf(actionDef.url_template), audit,
  });
  return { kind, id, sendParams, resolver };
}
