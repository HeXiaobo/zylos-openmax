/**
 * Original params of connector write-confirmation actions, kept on this host
 * by digest (OPENM-1668). This file is the ONLY place they are kept.
 *
 * A web confirmation card has no tap deadline any more: the requester can
 * answer days after it was sent, when the Agent no longer remembers what it
 * asked to run. conn.confirm_prepare therefore writes {digest → params} here;
 * the card record (pending-questions.json) keeps only the digests in
 * `meta.actions[]`, and recording the card marks the entries it references
 * (`cards`). conn.confirm_actions reads the params back by digest after the
 * tap. The gate still compares digests, so the params handed back are exactly
 * what the requester confirmed.
 *
 * Kept OUT of the card text and meta on purpose: a [CARD] passes through C4
 * and is stored in c4.db, so params there would be one more copy of business
 * data. Kept out of pending-questions.json too: that record is printed by
 * comm.pending / comm.answered. This file is local only, mode 0600, beside
 * pending-questions.json in the component's data directory, written the same
 * way (file lock + atomic replace), as compact JSON.
 *
 * Bounds:
 *   - one action's params at most CONFIRM_PARAMS_MAX_BYTES (64 KB of JSON),
 *     and one prepare (= one card) at most CONFIRM_PARAMS_CARD_MAX_BYTES
 *     (256 KB) in total; over either, confirm_prepare refuses with
 *     PARAMS_TOO_LARGE and no card is made — every write rewrites the whole
 *     file.
 *   - retention follows the cards: an entry a card references is kept while
 *     some card still in use references it (the caller passes that digest set,
 *     see pending-question.js `confirmParamDigestsInUse`) and never longer than
 *     30 days after it was attached (the platform's card window). An entry no
 *     card was recorded for is dropped CONFIRM_PARAMS_UNATTACHED_TTL_MS (1
 *     hour) after it was stored: prepare and send happen in the same turn,
 *     normally seconds apart, so an hour covers a slow turn while a prepared
 *     card the Agent never sent does not linger.
 *
 * Params that look like they carry a credential are never stored
 * (`credentialPath`): the card still works, and after the tap the Agent
 * re-supplies identical params as before.
 */

import fs from 'fs';
import path from 'path';
import { RUNTIME_DIR } from './session.js';
import { LOCK_STALE_MS, withFileLock } from './file-lock.js';

// Not imported from pending-question.js: that module imports this one
// (recording a card attaches the entries it references).

/** The params store beside a pending-questions file (tests pass their own). */
export function confirmParamsPathFor(pendingFile) {
  return path.join(path.dirname(pendingFile), 'confirm-params.json');
}

export const CONFIRM_PARAMS_PATH = path.join(RUNTIME_DIR, 'confirm-params.json');

/** Largest params (JSON, UTF-8 bytes) one action may store: 64 KB. */
export const CONFIRM_PARAMS_MAX_BYTES = 64 * 1024;
/** Largest params total (JSON, UTF-8 bytes) of one prepare / card: 256 KB. */
export const CONFIRM_PARAMS_CARD_MAX_BYTES = 256 * 1024;
/** An entry a card references is dropped at the latest this long after it was attached (30 days). */
export const CONFIRM_PARAMS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** An entry no card was recorded for is dropped this long after it was stored. */
export const CONFIRM_PARAMS_UNATTACHED_TTL_MS = 60 * 60 * 1000;

/** UTF-8 size of the params' JSON. */
export function paramsByteSize(params) {
  return Buffer.byteLength(JSON.stringify(params ?? {}), 'utf8');
}

/** The PARAMS_TOO_LARGE error confirm_prepare throws (no card is made). */
export function paramsTooLargeError(where, bytes, limit = CONFIRM_PARAMS_MAX_BYTES) {
  return Object.assign(new Error(
    `${where}: params are ${bytes} bytes, over the ${limit}-byte (${Math.round(limit / 1024)} KB) limit for a confirmation card — no card was made. `
    + 'Tell the user the change is too large to confirm in one card and split it into smaller batches, each prepared and confirmed on its own. '
    + '参数过大，无法生成确认卡：请告诉用户改动太大，拆成几批分别确认。',
  ), { status: 413, code: 'PARAMS_TOO_LARGE', bytes, limit });
}

// ---------------------------------------------------------------------------
//  Credential detection
// ---------------------------------------------------------------------------

/**
 * Key-name fragments (after lowercasing and dropping every non-alphanumeric
 * character) that name a credential. Matched as SUBSTRINGS, so `X-Api-Key`,
 * `apiToken`, `oauth_token`, `aws_secret_access_key`, `db_password`,
 * `webhook_secret`, `session_id`, `Set-Cookie`, `signing_key` … all match.
 *
 * Accepted false positives (the params are then just not stored — the card
 * still works and the Agent re-supplies them after the tap): `session…`
 * fields of ordinary data, `token…` counts, `…pwd…` inside a longer word.
 * `auth` inside `author` / `authority` / `authorized…` is NOT counted (product
 * and content data use those a lot); `authorization` and `oauth` always are.
 */
export const CREDENTIAL_KEY_FRAGMENTS = Object.freeze([
  'token', 'secret', 'passw', 'pwd', 'apikey', 'auth', 'cookie', 'credential', 'privatekey', 'signing',
  'session', 'jwt', 'passphrase', 'accesskey',
]);

function credentialKey(key) {
  let k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k) return false;
  if (k.includes('authorization') || k.includes('oauth')) return true;
  k = k.replace(/author/g, '');
  return CREDENTIAL_KEY_FRAGMENTS.some((f) => k.includes(f));
}

/** String values that carry a credential whatever their key. */
const CREDENTIAL_VALUE_RES = Object.freeze([
  /^\s*(?:bearer|basic)\s+\S{8,}/i, // an Authorization header value
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/, // JWT
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE )?KEY-----/, // PEM key block
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/, // GitHub tokens
  /\bxox[abpr]-[A-Za-z0-9-]{8,}/, // Slack tokens
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI / Stripe-style secret keys
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]+:[^\s/?#@]+@/i, // URL with user:password@
  /[?&#](?:access_token|api_key|apikey|token|auth_token|client_secret|password)=[^&\s]+/i, // credential query param
]);

/** Deeper than this cannot be checked: treated as credential-like (not stored). */
export const CREDENTIAL_MAX_DEPTH = 20;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const present = (v) => v !== null && v !== undefined && v !== '';

/**
 * The path of the first credential-looking part of `params`, or null:
 *   - a key whose name contains a CREDENTIAL_KEY_FRAGMENTS fragment, with a
 *     non-empty value;
 *   - a header pair `{name|key: "<credential name>", value: …}`;
 *   - a string value matching CREDENTIAL_VALUE_RES;
 *   - a string that is itself JSON (an object / array), checked the same way;
 *   - anything nested deeper than CREDENTIAL_MAX_DEPTH (cannot be checked, so
 *     not stored).
 */
export function credentialPath(params, depth = 0, at = 'params') {
  if (depth > CREDENTIAL_MAX_DEPTH) return `${at} (nested deeper than ${CREDENTIAL_MAX_DEPTH} levels)`;
  if (typeof params === 'string') {
    if (CREDENTIAL_VALUE_RES.some((re) => re.test(params))) return at;
    const t = params.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      let parsed;
      try { parsed = JSON.parse(t); } catch { parsed = undefined; }
      if (parsed !== undefined) return credentialPath(parsed, depth + 1, `${at}<json>`);
    }
    return null;
  }
  if (params === null || typeof params !== 'object') return null;
  if (isObj(params)) {
    const name = typeof params.name === 'string' ? params.name : typeof params.key === 'string' ? params.key : null;
    if (name !== null && 'value' in params && present(params.value) && credentialKey(name)) return `${at}.value`;
  }
  for (const [k, v] of Object.entries(params)) {
    const here = Array.isArray(params) ? `${at}[${k}]` : `${at}.${k}`;
    if (!Array.isArray(params) && credentialKey(k) && present(v)) return here;
    const found = credentialPath(v, depth + 1, here);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------
//  The store
// ---------------------------------------------------------------------------

function readAll(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObj(raw) ? raw : {};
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

function withParamsLock(file, fn) {
  return withFileLock(`${file}.lock`, fn, {
    staleMs: LOCK_STALE_MS,
    onTimeout: () => new Error(`confirm params: ${file}.lock is held by another process`),
  });
}

/** An entry a card was recorded for. */
const attached = (e) => Array.isArray(e?.cards) && e.cards.length > 0;

/**
 * Drop what no card needs any more. Mutates and returns `entries`.
 *   - never attached: CONFIRM_PARAMS_UNATTACHED_TTL_MS after it was stored;
 *   - attached: when `inUse` (the digests the cards still in use reference) is
 *     given and does not have it, or CONFIRM_PARAMS_TTL_MS after the last
 *     attach.
 */
export function pruneConfirmParams(entries, now = Date.now(), { inUse = null } = {}) {
  for (const [digest, e] of Object.entries(entries)) {
    if (!isObj(e)) { delete entries[digest]; continue; }
    if (attached(e)) {
      const at = Date.parse(e.attachedAt);
      if (Number.isNaN(at) || now - at > CONFIRM_PARAMS_TTL_MS || (inUse && !inUse.has(digest))) delete entries[digest];
    } else {
      const at = Date.parse(e.storedAt);
      if (Number.isNaN(at) || now - at > CONFIRM_PARAMS_UNATTACHED_TTL_MS) delete entries[digest];
    }
  }
  return entries;
}

/**
 * Store params under their digest. `items` = [{digest, params, where?}] (one
 * prepare = one card). Throws PARAMS_TOO_LARGE (nothing stored) when one is
 * over 64 KB or all together over 256 KB. Items whose params look like they
 * carry a credential are skipped and reported. `inUse` (optional) lets the
 * write also drop entries no card in use references.
 * @returns {{stored: string[], refused: {digest: string, path: string}[]}}
 */
export function storeConfirmParams(items, { now = Date.now(), file = CONFIRM_PARAMS_PATH, inUse = null } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && typeof x.digest === 'string');
  let total = 0;
  list.forEach((x, i) => {
    const bytes = paramsByteSize(x.params);
    if (bytes > CONFIRM_PARAMS_MAX_BYTES) throw paramsTooLargeError(x.where || `actions[${i}]`, bytes);
    total += bytes;
  });
  if (total > CONFIRM_PARAMS_CARD_MAX_BYTES) throw paramsTooLargeError('actions (all together)', total, CONFIRM_PARAMS_CARD_MAX_BYTES);
  const stored = [];
  const refused = [];
  const keep = [];
  for (const x of list) {
    const cred = credentialPath(x.params);
    if (cred) refused.push({ digest: x.digest, path: cred });
    else keep.push(x);
  }
  if (!keep.length) return { stored, refused };
  withParamsLock(file, () => {
    const entries = pruneConfirmParams(readAll(file), now, { inUse });
    const at = new Date(now).toISOString();
    for (const x of keep) {
      const prev = isObj(entries[x.digest]) ? entries[x.digest] : {};
      entries[x.digest] = { ...prev, params: x.params ?? {}, storedAt: at };
      stored.push(x.digest);
    }
    writeAll(file, entries);
  });
  return { stored, refused };
}

/**
 * Note that card `cardMessageId` references these digests (it was just
 * recorded), so their entries follow the card's retention instead of the
 * one-hour unattached one. Digests with no entry are ignored. `inUse` as for
 * pruneConfirmParams. Returns the digests that have stored params.
 */
export function attachConfirmParams(digests, cardMessageId, { now = Date.now(), file = CONFIRM_PARAMS_PATH, inUse = null } = {}) {
  const want = [...new Set((digests || []).filter((d) => typeof d === 'string'))];
  if (!want.length || !fs.existsSync(file)) return [];
  return withParamsLock(file, () => {
    const entries = readAll(file);
    const at = new Date(now).toISOString();
    const hit = [];
    for (const d of want) {
      const e = entries[d];
      if (!isObj(e)) continue;
      e.cards = [...new Set([...(Array.isArray(e.cards) ? e.cards : []), String(cardMessageId)])];
      e.attachedAt = at;
      hit.push(d);
    }
    // The card just recorded is in use whatever the caller computed.
    const use = inUse ? new Set([...inUse, ...hit]) : null;
    writeAll(file, pruneConfirmParams(entries, now, { inUse: use }));
    return hit;
  });
}

/** The stored params of `digest`, or undefined when none are on file. */
export function readConfirmParams(digest, { now = Date.now(), file = CONFIRM_PARAMS_PATH } = {}) {
  const e = readAll(file)[digest];
  if (!isObj(e) || !('params' in e)) return undefined;
  const at = Date.parse(attached(e) ? e.attachedAt : e.storedAt);
  if (Number.isNaN(at) || now - at > CONFIRM_PARAMS_TTL_MS) return undefined;
  return e.params;
}

/** Every entry on file (tests / observability). */
export function listConfirmParams({ file = CONFIRM_PARAMS_PATH } = {}) {
  return readAll(file);
}
