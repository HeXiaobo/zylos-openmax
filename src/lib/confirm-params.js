/**
 * Original params of connector write-confirmation actions, kept on this host
 * by digest (OPENM-1668).
 *
 * A web confirmation card has no tap deadline any more: the requester can
 * answer days after it was sent, when the Agent no longer remembers what it
 * asked to run. conn.confirm_prepare therefore writes {digest → params} here,
 * the card record picks its actions' params up by `meta.actions[].digest`
 * when it is recorded (pending-question.js), and conn.confirm_actions hands
 * them back after the tap. The gate still compares digests, so the stored
 * params are exactly what the requester confirmed.
 *
 * Kept OUT of the card text and meta on purpose: a [CARD] passes through C4
 * and is stored in c4.db, so params there would be one more copy of business
 * data. This file is local only, mode 0600, beside pending-questions.json in
 * the component's data directory, and written the same way (file lock +
 * atomic replace).
 *
 * Bounds: one entry at most CONFIRM_PARAMS_MAX_BYTES (64 KB of JSON; over it
 * confirm_prepare refuses with PARAMS_TOO_LARGE and no card is made — every
 * write rewrites the whole file), entries dropped 30 days after they were
 * stored (the platform's card window), and at most CONFIRM_PARAMS_MAX_ENTRIES
 * kept (oldest first out). Params that look like they carry a credential are
 * never stored (`credentialPath`): the card still works, and after the tap
 * the Agent re-supplies identical params as before.
 */

import fs from 'fs';
import path from 'path';
import { RUNTIME_DIR } from './session.js';
import { LOCK_STALE_MS, withFileLock } from './file-lock.js';

// Not imported from pending-question.js: that module imports this one (the
// card record picks its params up when it is recorded).

/** The params store beside a pending-questions file (tests pass their own). */
export function confirmParamsPathFor(pendingFile) {
  return path.join(path.dirname(pendingFile), 'confirm-params.json');
}

export const CONFIRM_PARAMS_PATH = path.join(RUNTIME_DIR, 'confirm-params.json');

/** Largest params (JSON, UTF-8 bytes) one action may store: 64 KB. */
export const CONFIRM_PARAMS_MAX_BYTES = 64 * 1024;
/** Entries are dropped this long after they were stored (30 days). */
export const CONFIRM_PARAMS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Bound the file; the oldest entries go first. */
export const CONFIRM_PARAMS_MAX_ENTRIES = 200;

/** UTF-8 size of the params' JSON. */
export function paramsByteSize(params) {
  return Buffer.byteLength(JSON.stringify(params ?? {}), 'utf8');
}

/** The PARAMS_TOO_LARGE error confirm_prepare throws (no card is made). */
export function paramsTooLargeError(where, bytes) {
  return Object.assign(new Error(
    `${where}: params are ${bytes} bytes, over the ${CONFIRM_PARAMS_MAX_BYTES}-byte (64 KB) limit for a confirmation card — no card was made. `
    + 'Tell the user the change is too large to confirm in one card and split it into smaller batches, each prepared and confirmed on its own. '
    + '参数超过 64 KB，无法生成确认卡：请告诉用户改动太大，拆成几批分别确认。',
  ), { status: 413, code: 'PARAMS_TOO_LARGE', bytes, limit: CONFIRM_PARAMS_MAX_BYTES });
}

// Key names (separators and case ignored) that name a credential rather than
// an action parameter.
const CREDENTIAL_KEYS = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'sessiontoken',
  'apikey', 'apisecret', 'secret', 'clientsecret', 'secretkey', 'privatekey', 'password', 'passwd',
  'authorization', 'credential', 'credentials', 'cookie',
]);
const BEARER_RE = /^\s*(?:bearer|basic)\s+\S{8,}/i;

/**
 * The path of the first credential-looking key or value in `params`, or null.
 * A key named like a token / secret / password, or a string value of the form
 * "Bearer …" / "Basic …".
 */
export function credentialPath(params, depth = 0, at = 'params') {
  if (depth > 20 || params === null || typeof params !== 'object') {
    return typeof params === 'string' && BEARER_RE.test(params) ? at : null;
  }
  for (const [k, v] of Object.entries(params)) {
    const here = Array.isArray(params) ? `${at}[${k}]` : `${at}.${k}`;
    if (!Array.isArray(params) && CREDENTIAL_KEYS.has(String(k).toLowerCase().replace(/[^a-z]/g, ''))
      && v !== null && v !== undefined && v !== '') return here;
    const found = credentialPath(v, depth + 1, here);
    if (found) return found;
  }
  return null;
}

function readAll(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeAll(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

/** Drop aged entries, then the oldest beyond the cap. Mutates and returns `entries`. */
export function pruneConfirmParams(entries, now = Date.now(), { max = CONFIRM_PARAMS_MAX_ENTRIES, ttlMs = CONFIRM_PARAMS_TTL_MS } = {}) {
  for (const [digest, e] of Object.entries(entries)) {
    const at = Date.parse(e?.storedAt);
    if (Number.isNaN(at) || now - at > ttlMs) delete entries[digest];
  }
  const keys = Object.keys(entries).sort((a, b) => Date.parse(entries[a].storedAt) - Date.parse(entries[b].storedAt));
  for (let i = 0; i < keys.length - max; i += 1) delete entries[keys[i]];
  return entries;
}

/**
 * Store params under their digest. `items` = [{digest, params}]. Throws
 * PARAMS_TOO_LARGE (nothing stored) when one is over the limit. Items whose
 * params look like they carry a credential are skipped and reported.
 * @returns {{stored: string[], refused: {digest: string, path: string}[]}}
 */
export function storeConfirmParams(items, { now = Date.now(), file = CONFIRM_PARAMS_PATH } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && typeof x.digest === 'string');
  list.forEach((x, i) => {
    const bytes = paramsByteSize(x.params);
    if (bytes > CONFIRM_PARAMS_MAX_BYTES) throw paramsTooLargeError(x.where || `actions[${i}]`, bytes);
  });
  const stored = [];
  const refused = [];
  const keep = [];
  for (const x of list) {
    const cred = credentialPath(x.params);
    if (cred) refused.push({ digest: x.digest, path: cred });
    else keep.push(x);
  }
  if (!keep.length) {
    return { stored, refused };
  }
  withFileLock(`${file}.lock`, () => {
    const entries = readAll(file);
    const at = new Date(now).toISOString();
    for (const x of keep) {
      entries[x.digest] = { params: x.params ?? {}, storedAt: at };
      stored.push(x.digest);
    }
    writeAll(file, pruneConfirmParams(entries, now));
  }, {
    staleMs: LOCK_STALE_MS,
    onTimeout: () => new Error(`confirm params: ${file}.lock is held by another process`),
  });
  return { stored, refused };
}

/** The stored params of `digest`, or undefined when none are on file (or they aged out). */
export function readConfirmParams(digest, { now = Date.now(), file = CONFIRM_PARAMS_PATH } = {}) {
  const e = readAll(file)[digest];
  if (!e || typeof e !== 'object') return undefined;
  const at = Date.parse(e.storedAt);
  if (Number.isNaN(at) || now - at > CONFIRM_PARAMS_TTL_MS) return undefined;
  return e.params;
}

/** Every entry on file (tests / observability). */
export function listConfirmParams({ file = CONFIRM_PARAMS_PATH } = {}) {
  return readAll(file);
}
