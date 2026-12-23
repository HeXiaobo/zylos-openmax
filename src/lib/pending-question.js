/**
 * Durable record of a choice card this agent is waiting on an answer to.
 *
 * A card asks a question in a conversation and the answer arrives, minutes or
 * days later, as a separate `interaction_receipt` message. The receipt names
 * the card it answers — and nothing else: it cannot say what the card was FOR.
 * So the question's meaning has to be written down when it is asked, or the
 * answer arrives decodable but meaningless.
 *
 * It lives on disk rather than in memory because every way this waiting ends
 * destroys memory: the model's session turns over, the service restarts, and
 * for the upgrade question specifically, the very act being authorized
 * restarts the process. In-memory state would die at exactly the moment it is
 * needed. Same reasoning, and the same shape, as connect-result-queue.js.
 *
 * `RUNTIME_DIR` is in the component's data directory, not the skill directory
 * `zylos upgrade` overwrites, so the record survives an upgrade. That is
 * load-bearing for the upgrade question specifically: the upgrade being
 * authorized replaces the code and restarts the service, and only afterwards
 * is the answer read back. `auto-upgrade.js` parks its marker in the same
 * directory for the same reason.
 *
 * A record can still be missing when a receipt arrives: the card was never
 * asked from here, `clearPendingQuestion` already retired it, or
 * `recordPendingQuestion` dropped the oldest to stay under
 * `PENDING_QUESTIONS_MAX`. `readAll` also turns an unreadable file into an
 * empty list, so corruption is indistinguishable from absence here. Either way
 * `findPendingQuestion` returns null and the answer is not actionable — the
 * safe direction, since the alternative is acting on a question nobody can
 * read back.
 */

import fs from 'fs';
import path from 'path';
import { RUNTIME_DIR } from './session.js';
import { LOCK_STALE_MS, withFileLock } from './file-lock.js';
import { attachConfirmParams, confirmParamsPathFor, storeConfirmParams } from './confirm-params.js';

export const PENDING_QUESTIONS_PATH = path.join(RUNTIME_DIR, 'pending-questions.json');

/**
 * How long an answer still counts — see `isExpired`. 30 days, to match the
 * card's own interaction window: the choice-card reference states a 30-day
 * window for a card, and cws-comm carries the same figure as its card
 * interaction window.
 *
 * It is deliberately not shorter. A local deadline tighter than the server's is
 * the failure this module otherwise warns about — between the two, the card is
 * still live and clickable, the person answers it, the receipt arrives, and we
 * refuse an answer that both the server and the UI consider valid, blaming them
 * for being late.
 */
export const PENDING_QUESTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Bound the file. Questions are rare; a runaway writer is the only way to hit this. */
export const PENDING_QUESTIONS_MAX = 50;

function readAll(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    // Missing or corrupt: an unanswerable question is better than a crash on
    // every inbound receipt.
    return [];
  }
}

function writeAll(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Atomic replace: the bridge (receipts) and
  // the CLIs (cards, conn.invoke's confirmation gate) all write this file, and
  // a reader must never see half of it.
  // 0600: the records name members, conversations and what was asked of them.
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

/** A lock with no live holder pid older than this is a crashed holder's (see file-lock.js). */
export const PENDING_LOCK_STALE_MS = LOCK_STALE_MS;

/**
 * Run `fn` holding `<file>.lock` (file-lock.js: O_EXCL create, safe stale
 * takeover). Read-modify-write sequences from different processes would
 * otherwise lose each other's writes — for a write-confirmation card that is
 * a consumed action coming back to life. A lock that cannot be taken within
 * LOCK_WAIT_MS is an error, never a silent unlocked write.
 */
export function withPendingLock(file, fn) {
  const lock = `${file}.lock`;
  return withFileLock(lock, fn, {
    staleMs: PENDING_LOCK_STALE_MS,
    onTimeout: () => new Error(`pending question: ${lock} is held by another process`),
  });
}

/**
 * Read-modify-write the whole list under the lock. `mutate(records, changed)`
 * edits the array in place, calls `changed()` when it did, and returns
 * whatever the caller wants back; the file is rewritten only after `changed()`.
 */
export function mutatePendingQuestions(mutate, { file = PENDING_QUESTIONS_PATH } = {}) {
  return withPendingLock(file, () => {
    const records = readAll(file);
    let changed = false;
    const result = mutate(records, () => { changed = true; });
    if (changed) writeAll(file, records);
    return result;
  });
}

/** The card kind of a connector write confirmation (OPENM-1239). */
export const CONNECTOR_CONFIRM_KIND = 'connector.write_confirm';
/** A prepared external-IM write confirmation (no card; connector-confirm.js). */
export const CONNECTOR_CONFIRM_EXTERNAL_KIND = 'connector.write_confirm_external';
/**
 * An external-IM text confirmation must arrive within this long after
 * conn.confirm_prepare. Web confirmation cards have no tap deadline any more
 * (OPENM-1668): they can be answered for as long as the platform keeps the
 * card clickable (PENDING_QUESTION_TTL_MS).
 */
export const CONNECTOR_CONFIRM_TTL_MS = 30 * 60 * 1000;
/**
 * A web confirmation card tapped more than this long after it was sent is
 * "stale" (OPENM-1668 Q4): the tap is recorded, but the card's actions are
 * not released (stale_reconfirm_required) — the Agent asks the requester again
 * with a new card built from the stored original params.
 */
export const CONFIRM_CARD_STALE_MS = 30 * 60 * 1000;
/**
 * After a valid tap, the confirmed actions may run for this long, measured
 * from the tap (the receipt-sourced `outcome.at` the bridge recorded), not
 * from the card send.
 */
export const CONFIRM_EXEC_WINDOW_MS = 30 * 60 * 1000;
/**
 * Connector confirmation cards are counted apart from every other record
 * (OPENM-1668 Q3): at most this many are kept, the oldest dropped first. A
 * dropped card tapped later is rejected as card_not_found.
 */
export const CONFIRM_CARDS_MAX = 200;

/**
 * A connector write-confirmation card (or prepared external-IM confirmation)
 * that can still authorize something: not fully used, not stopped.
 *
 * A card has no tap deadline (OPENM-1668): unanswered, it is live for
 * PENDING_QUESTION_TTL_MS (30 days, the platform's card window) after it was
 * sent; answered (from the receipt) within CONFIRM_CARD_STALE_MS of the send,
 * for CONFIRM_EXEC_WINDOW_MS after the tap. A stale tap releases nothing.
 *
 * An external-IM confirmation keeps its 30-minute rule: live for
 * CONNECTOR_CONFIRM_TTL_MS after the prepare, then CONFIRM_EXEC_WINDOW_MS
 * after the first confirmed call.
 */
export function isLiveConfirmCard(record, now = Date.now()) {
  if (record?.kind !== CONNECTOR_CONFIRM_KIND && record?.kind !== CONNECTOR_CONFIRM_EXTERNAL_KIND) return false;
  if (['used', 'stopped'].includes(record.status)) return false;
  const asked = Date.parse(record.askedAt);
  if (Number.isNaN(asked)) return false;
  if (record.kind === CONNECTOR_CONFIRM_EXTERNAL_KIND) {
    if (record.status === 'expired') return false;
    // A prepared external-IM confirmation: confirmedAt is the gate's clock.
    const confirmed = Date.parse(record.confirmedAt);
    if (!Number.isNaN(confirmed)) return now - confirmed <= CONFIRM_EXEC_WINDOW_MS;
    return now - asked <= CONNECTOR_CONFIRM_TTL_MS;
  }
  if (record.outcome?.source === 'receipt') {
    const answered = Date.parse(record.outcome.at);
    if (Number.isNaN(answered) || answered - asked > CONFIRM_CARD_STALE_MS) return false;
    return now - answered <= CONFIRM_EXEC_WINDOW_MS;
  }
  return now - asked <= PENDING_QUESTION_TTL_MS;
}

/** A connector confirmation card sent more than PENDING_QUESTION_TTL_MS ago (30-day cleanup). */
function isAgedConfirmCard(record, now) {
  if (record?.kind !== CONNECTOR_CONFIRM_KIND) return false;
  const asked = Date.parse(record.askedAt);
  return !Number.isNaN(asked) && now - asked > PENDING_QUESTION_TTL_MS;
}

/**
 * A confirmation card that can still lead to something: not used or stopped,
 * not cancelled, sent within 30 days, and — when validly tapped — still inside
 * its execution window. A stale tap counts (it leads to a re-confirmation).
 */
export function isConfirmCardInUse(record, now = Date.now()) {
  if (record?.kind !== CONNECTOR_CONFIRM_KIND) return false;
  if (['used', 'stopped'].includes(record.status)) return false;
  const asked = Date.parse(record.askedAt);
  if (Number.isNaN(asked) || now - asked > PENDING_QUESTION_TTL_MS) return false;
  const o = record.outcome;
  if (o?.source !== 'receipt') return true;
  if (o.optionIndex !== 0) return false;
  const answered = Date.parse(o.at);
  if (Number.isNaN(answered) || answered - asked > CONFIRM_CARD_STALE_MS) return true;
  return now - answered <= CONFIRM_EXEC_WINDOW_MS;
}

/** The params digests the confirmation cards still in use reference (confirm-params.js retention). */
export function confirmParamDigestsInUse(records, now = Date.now()) {
  const out = new Set();
  for (const r of records || []) {
    if (!isConfirmCardInUse(r, now)) continue;
    for (const a of Array.isArray(r.meta?.actions) ? r.meta.actions : []) {
      if (typeof a?.digest === 'string') out.add(a.digest);
    }
  }
  return out;
}

/**
 * Bound the list. Connector confirmation cards (`connector.write_confirm`)
 * are counted on their own (OPENM-1668): any sent more than 30 days ago is
 * dropped; beyond `confirmMax`, cards no longer in use go first, then the
 * oldest. Everything else is bounded to
 * `max`, dropping the oldest first — except live prepared external-IM
 * confirmations, which go only once nothing else is left to drop (then the
 * oldest of them first). Order is preserved.
 */
export function trimPendingQuestions(records, max = PENDING_QUESTIONS_MAX, now = Date.now(), { confirmMax = CONFIRM_CARDS_MAX } = {}) {
  const drop = new Set();
  const cards = [];
  const others = [];
  records.forEach((r, i) => {
    if (r?.kind !== CONNECTOR_CONFIRM_KIND) { others.push(i); return; }
    if (isAgedConfirmCard(r, now)) drop.add(i);
    else cards.push(i);
  });
  // Over the card cap: cards that can no longer lead to anything go first
  // (used, stopped, cancelled, execution window over), then the oldest.
  let cardExcess = cards.length - confirmMax;
  for (const i of cards) {
    if (cardExcess <= 0) break;
    if (!isConfirmCardInUse(records[i], now)) { drop.add(i); cardExcess -= 1; }
  }
  for (const i of cards) {
    if (cardExcess <= 0) break;
    if (!drop.has(i)) { drop.add(i); cardExcess -= 1; }
  }
  let excess = others.length - max;
  for (const i of others) {
    if (excess <= 0) break;
    if (!isLiveConfirmCard(records[i], now)) { drop.add(i); excess -= 1; }
  }
  for (const i of others) {
    if (excess <= 0) break;
    if (!drop.has(i)) { drop.add(i); excess -= 1; }
  }
  if (!drop.size) return records;
  return records.filter((_, i) => !drop.has(i));
}

/**
 * Record a question. `cardMessageId` is the id the receipt will name, and
 * `actionIds` are the server's option ids in the order they were sent — the
 * only way to turn an answered action id back into which option it was.
 *
 * `askedAt` is passed in rather than read from the clock so the caller owns
 * the timestamp and the function stays testable.
 */
export function recordPendingQuestion(record, { file = PENDING_QUESTIONS_PATH, paramsFile = confirmParamsPathFor(file) } = {}) {
  const { kind, cardMessageId, conversationId, actionIds, askedAt } = record;
  if (!kind || !cardMessageId || !conversationId || !askedAt) {
    throw new Error('pending question: kind, cardMessageId, conversationId and askedAt are required');
  }
  if (record.interactionType === 'form') {
    // A form is decoded per question: `fields` maps each choice question key
    // to its server option ids in card order, the form's counterpart of
    // `actionIds`. A text question has no ids; `questions` marks it
    // `type: "text"`, so a card of text questions only has empty `fields`.
    const fields = record.fields;
    const hasText = Object.values(record.questions || {}).some((q) => q?.type === 'text');
    const ok = fields && typeof fields === 'object'
      && (Object.keys(fields).length > 0 || hasText)
      && Object.values(fields).every((ids) => Array.isArray(ids) && ids.length > 0);
    if (!ok) {
      throw new Error('pending question: a form needs fields {key: optionIds[]} for its choice questions, or text questions in `questions` — without either an answer cannot be decoded');
    }
  } else if (!Array.isArray(actionIds) || actionIds.length === 0) {
    throw new Error('pending question: actionIds is required — without it an answer cannot be decoded');
  }
  // The record keeps only the digests (meta.actions); the params stay in
  // confirm-params.json alone (OPENM-1668).
  withPendingLock(file, () => {
    const records = readAll(file)
      .filter((r) => String(r.cardMessageId) !== String(cardMessageId));
    records.push({ ...record, askedOf: lowercaseMemberIds(record.askedOf), cardMessageId: String(cardMessageId) });
    const asked = Date.parse(askedAt);
    const clock = Number.isNaN(asked) ? Date.now() : asked;
    const kept = trimPendingQuestions(records, PENDING_QUESTIONS_MAX, clock);
    writeAll(file, kept);
    if (kind === CONNECTOR_CONFIRM_KIND) {
      // Under the pending lock (always taken before the params lock): the
      // entries this card references follow its retention from now on.
      const digests = (Array.isArray(record.meta?.actions) ? record.meta.actions : []).map((a) => a?.digest);
      try {
        attachConfirmParams(digests, cardMessageId, { file: paramsFile, inUse: confirmParamDigestsInUse(kept, clock) });
      } catch { /* the card is recorded; without the mark its params age out after an hour */ }
    }
  });
  return record;
}

/**
 * conn.confirm_prepare's params write (OPENM-1668): confirm-params.js
 * `storeConfirmParams`, with the digests of the cards still in use read
 * under the pending-questions lock and the params written while it is held
 * (lock order: pending, then params — as in recordPendingQuestion). Read
 * without the lock, a card another process records in between would be
 * missing from that set and its params would be dropped.
 */
export function storeConfirmParamsForCards(items, { file = PENDING_QUESTIONS_PATH, paramsFile = confirmParamsPathFor(file), now = Date.now() } = {}) {
  return storeConfirmParams(items, {
    now,
    file: paramsFile,
    around: (fn) => withPendingLock(file, fn),
    inUse: () => confirmParamDigestsInUse(readAll(file), now),
  });
}

/** The question a receipt answers, or null when this agent never asked it. */
export function findPendingQuestion(cardMessageId, { file = PENDING_QUESTIONS_PATH } = {}) {
  if (!cardMessageId) return null;
  const want = String(cardMessageId);
  return readAll(file).find((r) => String(r.cardMessageId) === want) || null;
}

/**
 * Whether the answer arrived too late to act on. The caller supplies `now`,
 * again so the clock is the caller's.
 *
 * The window is PENDING_QUESTION_TTL_MS from `askedAt`, or up to the card's
 * `expiresAt` when that is later. A card's declared expiry can be shorter,
 * but it is not used to refuse here: the server already refuses an answer
 * after the expiry, so a receipt means the answer reached it in time, and
 * that receipt can be read here a while later. Refusing it by this clock is
 * the local-deadline-tighter-than-the-server's failure described at
 * PENDING_QUESTION_TTL_MS. Whether the card itself is past its expiry is
 * `isCardExpired`.
 *
 * 🔴 This bounds the answer, it does not vouch for the action. Well inside
 * the window an answer can still be stale — a card asking "upgrade to v2?"
 * answered weeks later names a version that may no longer be the one on offer,
 * and upgrading on it upgrades to something nobody was asked about. So whoever
 * acts re-reads the current target and version first; the recorded parameters
 * are what was asked, never the authorization to run them now. This function
 * only says the answer arrived too late to count at all.
 */
export function isExpired(record, now, { ttlMs = PENDING_QUESTION_TTL_MS } = {}) {
  if (!record?.askedAt) return true;
  const asked = Date.parse(record.askedAt);
  if (Number.isNaN(asked)) return true;
  const expires = Date.parse(record.expiresAt);
  return now > Math.max(asked + ttlMs, Number.isNaN(expires) ? -Infinity : expires);
}

/**
 * Whether the card can no longer be answered: past the `expiresAt` the server
 * reported (on the send, or in a later expiry-change notice). A record from
 * before cards carried one falls back to the window counted from `askedAt`.
 * For listing what is still waiting, not for judging a receipt (`isExpired`).
 */
export function isCardExpired(record, now) {
  const expires = Date.parse(record?.expiresAt);
  if (!Number.isNaN(expires)) return now >= expires;
  return isExpired(record, now);
}

/**
 * Store a card's new expiry from an expiry-change notice. Returns whether a
 * record was updated: a card that is not on file (another Agent's, cleared, or
 * trimmed) has nothing to update. Notices can arrive out of order (a replay
 * after a reconnect, two notices whose detail fetches finish in the other
 * order), so the record keeps the time of the change it holds
 * (`expiryChangedAt`, the notice's `changed_at`) and a notice for an older
 * change is ignored. A notice with no readable `changedAt` cannot be ordered
 * and is applied as it comes, leaving the kept time as it was.
 */
export function updatePendingExpiry(cardMessageId, expiresAt, changedAt, { file = PENDING_QUESTIONS_PATH } = {}) {
  const at = Date.parse(expiresAt);
  if (!cardMessageId || Number.isNaN(at)) return false;
  const changed = Date.parse(changedAt);
  const want = String(cardMessageId);
  return mutatePendingQuestions((records, markChanged) => {
    const r = records.find((x) => String(x.cardMessageId) === want);
    if (!r) return false;
    if (!Number.isNaN(changed) && changed < Date.parse(r.expiryChangedAt)) return false;
    r.expiresAt = new Date(at).toISOString();
    if (!Number.isNaN(changed)) r.expiryChangedAt = new Date(changed).toISOString();
    markChanged();
    return true;
  }, { file });
}

/**
 * Whether this member's click counts. The interaction protocol has no
 * authorization of its own — anyone in the conversation can press the button —
 * so the question records who it was asked of, and the answer is checked
 * against that. Missing either side is a refusal, never a pass.
 *
 * `askedOf` is one member id (every record written before forms) or a list of
 * them (a form asked of several answerers, any one of whom settles it).
 */
export function isAnswerAuthorized(record, actorMemberId) {
  if (!actorMemberId) return false;
  const want = memberIdKey(actorMemberId);
  return askedOfList(record).some((id) => id === want);
}

const MEMBER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A member id in the form it is stored and compared in: lowercased when it is
 * a member id (UUID), the form the platform sends back as the answering
 * member and the form a choice card sends as asked_of; anything else as
 * written. Every comparison against a record's askedOf passes the other side
 * through this too, so an id the Agent wrote in uppercase (on the card, or
 * later as the requester) still matches.
 */
export function memberIdKey(id) {
  const s = String(id);
  return MEMBER_ID_RE.test(s) ? s.toLowerCase() : s;
}

function lowercaseMemberIds(askedOf) {
  const lower = (id) => (typeof id === 'string' ? memberIdKey(id) : id);
  return Array.isArray(askedOf) ? askedOf.map(lower) : lower(askedOf);
}

/**
 * `askedOf` as a list of non-empty id strings, whichever shape was stored,
 * member ids in their compared form (memberIdKey): a record written before
 * ids were stored lowercased reads the same as a new one.
 */
export function askedOfList(record) {
  const raw = Array.isArray(record?.askedOf) ? record.askedOf : [record?.askedOf];
  return raw.filter((id) => id !== undefined && id !== null && id !== '').map(memberIdKey);
}

/**
 * How close together two quick-reply cards to the same person count as "in a
 * row" (wsb#679): an agent with several questions for one person at once
 * should send one choice form, and sending single cards one after another is
 * the pattern this window catches.
 */
export const REPEAT_QUICK_REPLY_WINDOW_MS = 10 * 60 * 1000;

/**
 * The quick-reply card this agent already asked, in `conversationId`, of any
 * member in `askedOf`, less than `windowMs` before `nowIso` — or null. Exactly
 * `windowMs` earlier is outside.
 *
 * Call it before the new card is recorded, or the new card finds itself. A
 * form never counts, and neither does a card already answered and cleared
 * with `comm.pending_clear`: it is no longer on file. This only feeds a
 * warning, so anything it cannot read counts as "none".
 */
export function recentQuickReplyTo(conversationId, askedOf, nowIso, {
  file = PENDING_QUESTIONS_PATH,
  windowMs = REPEAT_QUICK_REPLY_WINDOW_MS,
} = {}) {
  const now = Date.parse(nowIso);
  const want = askedOfList({ askedOf });
  if (Number.isNaN(now) || !conversationId || want.length === 0) return null;
  const hits = readAll(file).filter((r) => {
    if (r.interactionType === 'form' || String(r.conversationId) !== String(conversationId)) return false;
    const asked = Date.parse(r.askedAt);
    if (Number.isNaN(asked) || asked > now || now - asked >= windowMs) return false;
    return askedOfList(r).some((id) => want.includes(id));
  });
  return hits.at(-1) || null;
}

/** The `warning` a second quick-reply card in a row carries (wsb#679). */
export function repeatQuickReplyWarning(earlier) {
  return `a quick-reply card was already sent to the same person in this conversation less than 10 minutes ago (card ${earlier.cardMessageId}). When you ask one person two or more questions at the same time, put them in ONE choice form (fields) instead of several single-question cards. This card was sent anyway.`;
}

/**
 * Read a form's selected option ids back into per-question answers.
 *
 * The receipt's flat `selected_action_ids` is enough: cws-comm numbers option
 * ids across the whole card (`opt_1…opt_N`, contract 04 §1.2), so each id
 * belongs to exactly one question. An id on no question is reported, not
 * dropped — an answer this side cannot place is not one to act on.
 *
 * "Other" has no option id, so it comes in beside the ids: `otherSelected`
 * lists the question keys where it was ticked (the header's `other-selected`)
 * and `otherText` maps a key to what the member typed (the receipt body). A
 * question counts as answered when it has an id or non-blank other text
 * (wsb#602 v1.6 §1); "other" ticked with nothing typed is reported as
 * `otherSelected: true, otherText: null` and does not count. A key on no
 * question is reported in `unknownKeys`, like an id on none.
 *
 * A fill-in question (`questions[key].type === "text"`) is answered by
 * non-blank `text[key]`, the member's words copied from the receipt body; it
 * comes back as `{type: "text", status, text}`. Choice answers carry
 * `type: "choice"`.
 */
export function decodeFormAnswer(record, selectedIds, { otherSelected = [], otherText = {}, text = {} } = {}) {
  const chosen = new Set((selectedIds || []).map(String));
  const ticked = new Set(otherSelected.map(String));
  const texts = otherText && typeof otherText === 'object' ? otherText : {};
  const typed = text && typeof text === 'object' ? text : {};
  const placed = new Set();
  const answers = {};
  let answered = 0;
  // Card order: `questions` was written in card order and names every
  // question; `fields` only the choice ones.
  const keys = [...new Set([...Object.keys(record?.questions || {}), ...Object.keys(record?.fields || {})])];
  const textKeys = new Set();
  const choiceKeys = new Set();
  for (const key of keys) {
    const q = record.questions?.[key] || {};
    if (q.type === 'text') {
      textKeys.add(key);
      const value = typeof typed[key] === 'string' && typed[key].trim() ? typed[key].trim() : null;
      if (value !== null) answered += 1;
      answers[key] = { type: 'text', status: value !== null ? 'answered' : 'unanswered', text: value };
      continue;
    }
    const optionIds = Array.isArray(record.fields?.[key]) ? record.fields[key] : [];
    choiceKeys.add(key);
    const indexes = [];
    optionIds.forEach((id, i) => {
      if (chosen.has(String(id))) { indexes.push(i); placed.add(String(id)); }
    });
    const text = typeof texts[key] === 'string' && texts[key].trim() ? texts[key].trim() : null;
    const isAnswered = indexes.length > 0 || text !== null;
    if (isAnswered) answered += 1;
    answers[key] = {
      type: 'choice',
      status: isAnswered ? 'answered' : 'unanswered',
      optionIndexes: indexes,
      optionKeys: Array.isArray(q.optionKeys) ? indexes.map((i) => q.optionKeys[i] ?? '') : [],
      labels: Array.isArray(q.optionLabels) ? indexes.map((i) => q.optionLabels[i] ?? '') : [],
      otherSelected: ticked.has(key) || text !== null,
      otherText: text,
    };
  }
  const unknownIds = [...chosen].filter((id) => !placed.has(id));
  // Own keys only: `in` would also find `constructor`, `toString` … on the
  // prototype and take them for questions on the card. "Other" belongs to a
  // choice question and typed text to a text question; either on the other
  // kind is a key this side cannot place.
  const unknownKeys = [...new Set([
    ...[...ticked, ...Object.keys(texts)].filter((k) => !choiceKeys.has(k)),
    ...Object.keys(typed).filter((k) => !textKeys.has(k)),
  ])];
  return { answers, answered, total: Object.keys(answers).length, unknownIds, unknownKeys };
}

/**
 * Whether two decoded form answers say the same thing, question by question.
 *
 * Not a JSON comparison: an outcome stored by an older version has no
 * `otherSelected` (it could not read "other"), and comparing raw JSON would
 * turn an answer it accepted into an expired one on the first read after an
 * upgrade. A missing `otherSelected` is "not ticked"; labels and option keys
 * follow from the indexes, so only status, indexes, "other" and typed text are
 * compared.
 */
export function sameFormAnswers(a, b) {
  const keysOf = (x) => Object.keys(x && typeof x === 'object' ? x : {}).sort();
  const ka = keysOf(a);
  const kb = keysOf(b);
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  const norm = (q) => JSON.stringify([
    q?.status ?? '',
    Array.isArray(q?.optionIndexes) ? q.optionIndexes.map(Number) : [],
    q?.otherSelected === true,
    typeof q?.otherText === 'string' ? q.otherText : null,
    typeof q?.text === 'string' ? q.text : null,
  ]);
  return ka.every((k) => norm(a[k]) === norm(b[k]));
}

/**
 * Write what a form card's receipt said onto its record. Group completeness is
 * judged across receipts that arrive minutes or days apart, so each card's
 * outcome has to outlive the turn that read it. Writing the same outcome twice
 * (a redelivered receipt) changes nothing that is read.
 */
export function recordFormOutcome(cardMessageId, outcome, { file = PENDING_QUESTIONS_PATH } = {}) {
  const want = String(cardMessageId);
  // Under the lock: an unlocked read-modify-write here could put back a
  // stale copy of another card (e.g. a confirm card's consumed/used mark).
  return mutatePendingQuestions((records, changed) => {
    const r = records.find((x) => String(x.cardMessageId) === want);
    if (!r) return null;
    r.outcome = outcome;
    changed();
    return r;
  }, { file });
}

/**
 * Where a split-card group stands (PRD §8.18, T-13 / T-14).
 *
 * A group is the cards recorded in one conversation under one `group.id`. Per
 * index, the newest record wins, so re-asking a missing card under the same id
 * and index replaces the dead one rather than leaving the group stuck on it.
 *
 * Per index: `answered` (an actionable outcome), `unusable` (settled, but not
 * by someone asked, or too late — the card cannot be answered again),
 * `expired` (no answer, and past the card's expiry: isCardExpired),
 * `waiting`, or `notRecorded` (no card on file for that index: never sent,
 * cleared on its own, or pushed out past PENDING_QUESTIONS_MAX). The group is `complete` only when every index
 * is answered. `needsReask` lists every index that cannot complete as asked —
 * `notRecorded` included, or a group missing one record would wait forever.
 * `answers` (once complete) is each index's answers in card order, from the
 * same newest-per-index choice.
 */
export function formGroupStatus(conversationId, groupId, now, { file = PENDING_QUESTIONS_PATH, records } = {}) {
  const all = records || readAll(file);
  const members = all.filter((r) => r.group && String(r.group.id) === String(groupId)
    && String(r.conversationId) === String(conversationId));
  if (!members.length) return null;
  const total = Math.max(...members.map((r) => Number(r.group.total) || 0));
  const byIndex = new Map();
  for (const r of members) byIndex.set(Number(r.group.index), r);

  const status = { id: String(groupId), total, answered: [], waiting: [], expired: [], unusable: [], notRecorded: [] };
  for (let i = 1; i <= total; i += 1) {
    const r = byIndex.get(i);
    if (!r) status.notRecorded.push(i);
    else if (r.outcome?.actionable) status.answered.push(i);
    else if (r.outcome) status.unusable.push(i);
    else if (isCardExpired(r, now)) status.expired.push(i);
    else status.waiting.push(i);
  }
  status.complete = total > 0 && status.answered.length === total;
  status.needsReask = [...status.unusable, ...status.expired, ...status.notRecorded].sort((a, b) => a - b);
  status.reminded = members.some((r) => r.groupRemindedAt);
  if (status.complete) {
    status.answers = status.answered.map((i) => {
      const r = byIndex.get(i);
      return { index: i, cardMessageId: r.cardMessageId, answers: r.outcome.answers };
    });
  }
  return status;
}

/**
 * Note that the one reminder a partly answered group is allowed has been
 * spent. Returns true only the first time, so the caller that gets true is the
 * one that may remind.
 */
export function claimGroupReminder(conversationId, groupId, nowIso, { file = PENDING_QUESTIONS_PATH } = {}) {
  return mutatePendingQuestions((records, changed) => {
    const members = records.filter((r) => r.group && String(r.group.id) === String(groupId)
      && String(r.conversationId) === String(conversationId));
    if (!members.length || members.some((r) => r.groupRemindedAt)) return false;
    for (const r of members) r.groupRemindedAt = nowIso;
    changed();
    return true;
  }, { file });
}

/**
 * Drop every card of a group once the group has been acted on. The group id
 * is the agent's own and can repeat across conversations, so the
 * conversation is required: without it this would clear every same-named
 * group.
 */
export function clearPendingGroup(conversationId, groupId, { file = PENDING_QUESTIONS_PATH } = {}) {
  if (!conversationId || !groupId) {
    throw new Error('pending question: clearing a group needs both conversationId and groupId');
  }
  return withPendingLock(file, () => {
    const records = readAll(file);
    const kept = records.filter((r) => !(r.group && String(r.group.id) === String(groupId)
      && String(r.conversationId) === String(conversationId)));
    if (kept.length !== records.length) writeAll(file, kept);
    return records.length - kept.length;
  });
}

/** Drop a question once it has been acted on, or when it expired unanswered. */
export function clearPendingQuestion(cardMessageId, { file = PENDING_QUESTIONS_PATH } = {}) {
  const want = String(cardMessageId);
  return withPendingLock(file, () => {
    const records = readAll(file);
    const kept = records.filter((r) => String(r.cardMessageId) !== want);
    if (kept.length !== records.length) writeAll(file, kept);
    return records.length - kept.length;
  });
}

/** Every question still on file, newest last. Used by the CLI to show state. */
export function listPendingQuestions({ file = PENDING_QUESTIONS_PATH } = {}) {
  return readAll(file);
}
