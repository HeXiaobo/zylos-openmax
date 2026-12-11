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
 *     some card still in use references it (that digest set is read under the
 *     pending-questions lock, see pending-question.js
 *     `storeConfirmParamsForCards` / `recordPendingQuestion`) and never longer than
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
import { containsSecretText } from './text-redact.js';
import { containsSecretShape } from './activity/privacy.js';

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

/*
 * Detection reuses the two existing secret detectors instead of a third
 * implementation: text-redact.js `containsSecretText` (Authorization /
 * Bearer / Basic, secret-ish `key=value` incl. `password=` in DSNs, URL
 * user:password@ with a bounded scheme, secret query parameters, command
 * password flags, sk- / ghp_ / github_pat_ / glpat- / xox?- / AKIA / AIza /
 * npm_ / hf_ / zylos_ak_ tokens, JWTs, PEM keys) and activity/privacy.js
 * `containsSecretShape` (its token shapes and `Authorization:` / `Cookie:` /
 * `X-Api-Key:` header lines). Both are linear in the input (anchored or
 * bounded patterns), so a 256 KB card is checked in milliseconds. Only the
 * shapes neither of them knows are added here (EXTRA_VALUE_RES).
 */

/**
 * Key names that name a credential, judged on the key's LAST part (the key
 * split on non-alphanumerics and camelCase: `X-Api-Key` → x / api / key,
 * `nextPageToken` → next / page / token), like privacy.js matches on the end
 * of a key. So `max_tokens`, `auth_required`, `signing_date`, `session_id`,
 * `coauthor` are data; `db_password`, `webhook_secret`, `refreshToken`,
 * `Set-Cookie`, `pin`, `otp`, `signature` are not.
 */
const CREDENTIAL_LAST = new Set([
  'token', 'secret', 'secrets', 'password', 'passwd', 'pwd', 'pass', 'passphrase', 'passcode',
  'auth', 'oauth', 'authorization', 'cookie', 'cookies', 'credential', 'credentials', 'jwt', 'bearer',
  'signature', 'sig', 'hmac', 'pin', 'otp', 'totp', 'dsn',
]);
/** A last part ending in one of these is a credential too (`dbpassword`, `accesstoken`, `setcookie`). */
const CREDENTIAL_LAST_ENDINGS = Object.freeze([
  'password', 'passwd', 'passphrase', 'secret', 'apikey', 'accesskey', 'secretkey', 'privatekey',
  'clientkey', 'signingkey', 'accountkey', 'credential', 'credentials', 'cookie', 'authorization', 'token',
]);
/** `<qualifier>_key` is a credential for these qualifiers (`api_key`, `client_key`, `AccountKey`); `sort_key`, `primary_key` are not. */
const CREDENTIAL_KEY_QUALIFIERS = new Set([
  'api', 'access', 'secret', 'private', 'client', 'signing', 'account', 'encryption', 'master', 'auth',
  'session', 'ssh', 'shared', 'storage', 'sas', 'app', 'hmac', 'license', 'consumer',
]);
/**
 * `<resource>_token` names a document / page, not a credential (Lark / Feishu
 * operations pass `app_token`, `obj_token`, `file_token`, `page_token`, …):
 * the part before `token` is one of these. `app_access_token`,
 * `tenant_access_token` end in access + token and stay credentials.
 */
const RESOURCE_TOKEN_QUALIFIERS = new Set([
  'page', 'app', 'obj', 'file', 'folder', 'node', 'doc', 'docx', 'document', 'spreadsheet', 'sheet', 'wiki',
  'space', 'parent', 'table', 'bitable', 'base', 'block', 'minute', 'minutes', 'root', 'src', 'dst', 'source',
  'target', 'origin', 'continuation', 'cursor', 'sync', 'pagination', 'upload', 'media', 'image', 'attachment',
  'drive', 'board', 'whiteboard', 'mindnote', 'slides', 'view', 'form', 'record', 'object', 'chat', 'shortcut',
]);
/** Keys written as one lower-case word that are data (`pagetoken`). */
const BENIGN_KEYS = new Set([...RESOURCE_TOKEN_QUALIFIERS].map((q) => `${q}token`).concat(['nextpagetoken']));

/** The parts of a key name, lower-cased: `X-Api-Key` → [x, api, key], `nextPageToken` → [next, page, token]. */
export function keyParts(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when a key / header name names a credential (see CREDENTIAL_LAST). */
export function credentialKey(key) {
  const parts = keyParts(key);
  if (!parts.length) return false;
  const last = parts[parts.length - 1];
  const prev = parts[parts.length - 2];
  if (BENIGN_KEYS.has(parts.join(''))) return false;
  if (last === 'token' && prev && RESOURCE_TOKEN_QUALIFIERS.has(prev)) return false;
  if (CREDENTIAL_LAST.has(last)) return true;
  if (last === 'key' && prev && CREDENTIAL_KEY_QUALIFIERS.has(prev)) return true;
  if ((last === 'string' && prev === 'connection') || (last === 'str' && prev === 'conn')) return true;
  if (parts.join('').endsWith('accesskeyid')) return true; // aws_access_key_id
  return CREDENTIAL_LAST_ENDINGS.some((e) => last.endsWith(e)) && !last.endsWith('tokens');
}

/**
 * Values that never carry a credential, whatever the key (`auth: false`,
 * `password: null`, `token: "true"`).
 */
const PLAIN_VALUE_RE = /^(?:true|false|null|none|undefined|yes|no|on|off|required|optional)$/i;
const plainValue = (v) => typeof v === 'boolean' || (typeof v === 'string' && PLAIN_VALUE_RE.test(v.trim()));

/**
 * Credential shapes neither shared detector knows. Each is anchored at the
 * start of a run (lookbehind) or of the string, with bounded quantifiers.
 */
const EXTRA_VALUE_RES = Object.freeze([
  // A header value on its own: "Bearer abc", "Basic dXNlcjpw" (any length).
  /^\s*(?:bearer|basic|token|digest)\s+[A-Za-z0-9._~+/=:-]+\s*$/i,
  // Stripe secret / restricted keys (sk_live_, sk_test_, rk_live_ …).
  /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  // Slack app-level tokens.
  /(?<![A-Za-z0-9_-])xapp-[A-Za-z0-9-]{8,}/,
  // Azure storage connection strings.
  /(?<![A-Za-z0-9])(?:AccountKey|SharedAccessKey|SharedAccessSignature)\s*=\s*[^;\s]{8,}/i,
]);

/** True when a string looks like it carries a credential. */
function credentialText(s) {
  return EXTRA_VALUE_RES.some((re) => re.test(s)) || containsSecretShape(s) || containsSecretText(s);
}

/** Deeper than this cannot be checked: treated as credential-like (not stored). */
export const CREDENTIAL_MAX_DEPTH = 20;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const present = (v) => v !== null && v !== undefined && v !== '' && !plainValue(v);

/**
 * The path of the first credential-looking part of `params`, or null:
 *   - a key credentialKey() names a credential, with a value that is not
 *     empty, true / false / null (or such a string);
 *   - a header pair `{name|key: "<credential name>", value: …}`, or a header
 *     tuple `["<credential name>", "<value>"]`;
 *   - a string value credentialText() flags;
 *   - a string that is itself JSON (an object / array), checked the same way;
 *   - anything nested deeper than CREDENTIAL_MAX_DEPTH (cannot be checked, so
 *     not stored).
 * False positives are accepted (the params are then just not stored — the
 * card still works and the Agent re-supplies them after the tap).
 */
export function credentialPath(params, depth = 0, at = 'params') {
  if (depth > CREDENTIAL_MAX_DEPTH) return `${at} (nested deeper than ${CREDENTIAL_MAX_DEPTH} levels)`;
  if (typeof params === 'string') {
    const t = params.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      let parsed;
      try { parsed = JSON.parse(t); } catch { parsed = undefined; }
      if (parsed !== undefined && parsed !== null && typeof parsed === 'object') return credentialPath(parsed, depth + 1, `${at}<json>`);
    }
    return credentialText(params) ? at : null;
  }
  if (params === null || typeof params !== 'object') return null;
  if (isObj(params)) {
    const name = typeof params.name === 'string' ? params.name : typeof params.key === 'string' ? params.key : null;
    if (name !== null && 'value' in params && present(params.value) && credentialKey(name)) return `${at}.value`;
  } else if (params.length === 2 && typeof params[0] === 'string' && typeof params[1] === 'string'
    && present(params[1]) && credentialKey(params[0])) {
    return `${at}[1]`;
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
 * carry a credential are skipped and reported.
 *
 * `inUse` (optional) lets the write also drop attached entries no card in use
 * references. It must be read under the pending-questions lock, or a card
 * recorded by another process in between loses its params (R2 #1): pass it as
 * a function together with `around`, a wrapper that takes that lock around
 * the write (lock order: pending, then params — the same as
 * recordPendingQuestion). pending-question.js `storeConfirmParamsForCards`
 * does both. Without `inUse` only unattached entries past their hour go.
 * @returns {{stored: string[], refused: {digest: string, path: string}[]}}
 */
export function storeConfirmParams(items, {
  now = Date.now(), file = CONFIRM_PARAMS_PATH, inUse = null, around = (fn) => fn(),
} = {}) {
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
  around(() => withParamsLock(file, () => {
    const use = typeof inUse === 'function' ? inUse() : inUse;
    const entries = pruneConfirmParams(readAll(file), now, { inUse: use });
    const at = new Date(now).toISOString();
    for (const x of keep) {
      const prev = isObj(entries[x.digest]) ? entries[x.digest] : {};
      entries[x.digest] = { ...prev, params: x.params ?? {}, storedAt: at };
      stored.push(x.digest);
    }
    writeAll(file, entries);
  }));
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
