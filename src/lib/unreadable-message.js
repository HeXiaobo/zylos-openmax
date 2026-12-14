/**
 * Unreadable-message classification for the /sync catch-up content fetch.
 *
 * Problem this solves (coco-workspace/cws-zylos-runtime#182)
 * ---------------------------------------------------------
 * The comm-bridge treats every THROWN content fetch
 * (GET /conversations/{conv}/messages/{id}) as TRANSIENT: not counted toward
 * the give-up budget, not skipped, cursor not advanced, sweep halted (the PR#76
 * ordering contract). A 403 is not transient: once the agent has been removed
 * from a conversation, every message in it stays unreadable forever. One such
 * message in the backlog halted the catch-up on the same seq every ~15s (the
 * inbox-ledger gap re-sync), so no later sync-only message ever reached the
 * agent.
 *
 * What this module decides
 * ------------------------
 * Only a cws-comm refusal counts as "unreadable": a 403/404/410 whose body is
 * the cws-core D8 error envelope carrying the generic downstream code
 * `COMM_ERROR` (cws-core cwscommConnectError → { error: { code: 'COMM_ERROR',
 * status, title, detail } }). A non-JSON 403 (gateway / Cloudflare Access /
 * WAF HTML page), or one with cws-core's own code (AUTH_FORBIDDEN,
 * SYS_FORBIDDEN, …), is not about this conversation: transient, as before.
 *
 * A message-level refusal alone cannot tell "the agent can no longer read this
 * conversation" from a broader permission problem. So the caller re-checks the
 * conversation itself (GET /conversations/{conv}, bypassing the cache) and this
 * module maps (message failure, conversation probe outcome) to one action:
 *
 *   message GET        conversation probe                action
 *   ----------------   -------------------------------   ---------
 *   403 COMM_ERROR     403 / 404 / 410 COMM_ERROR        'skip'      — confirmed: skip now (capped)
 *   403 COMM_ERROR     2xx (still readable)              'count'     — bounded give-up counter
 *   403 COMM_ERROR     anything else (5xx, 429, network,
 *                      timeout, non-comm 403/404)        'transient' — unchanged halt
 *   404/410 COMM_ERROR 403 / 404 / 410 COMM_ERROR        'skip'      — conversation gone (capped)
 *   404/410 COMM_ERROR 2xx                               'transient' — may be replication lag
 *   404/410 COMM_ERROR anything else                     'transient'
 *   anything else      (no re-check)                     'transient' (fail safe)
 *
 * Both reads go through the same cws-comm permission check, so a global comm
 * failure (a permission regression, a token for the wrong org) can make both
 * refuse for every message. The immediate skip is therefore capped per sweep:
 * at most MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP distinct conversations.
 * A further conversation halts the sweep (cursor stays before it, one ALARM).
 *
 * Pure and side-effect-free (comm-bridge.js runs side effects on import and is
 * not directly unit-testable), like content-fetch-giveup.js and
 * sync-head-retry.js.
 */

/**
 * The cws-core code for an unmapped error proxied from cws-comm (cws-core
 * apperror.CodeCommError). GET /conversations/{id} and
 * GET /conversations/{id}/messages/{id} both map cws-comm's refusals to it.
 */
export const COMM_ERROR_CODE = 'COMM_ERROR';

// Distinct conversations whose messages one /sync sweep may skip at once as
// unreadable. Kept small, like MAX_CONTENT_FETCH_ATTEMPTS (5): an Agent is
// rarely removed from more than one or two conversations between two sweeps,
// while a global comm refusal (both reads fail for every message) spans the
// inbox's mix of conversations and trips the cap within the first few. Counting
// conversations, not messages, lets a busy group the Agent left be skipped in
// one sweep. Past the cap the sweep halts on the message (not skipped, cursor
// not advanced) and logs one ALARM; the next sweep starts a new budget.
export const MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP = 3;

/**
 * True when a thrown client.js error is the cws-core D8 error envelope with
 * code COMM_ERROR: `err.body` is the parsed JSON object and
 * `err.body.error.code === 'COMM_ERROR'`. A non-JSON body (client.js keeps the
 * raw text) or any other code is false.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isCommError(err) {
  const body = err?.body;
  if (!body || typeof body !== 'object') return false;
  const env = body.error;
  return !!env && typeof env === 'object' && env.code === COMM_ERROR_CODE;
}

/**
 * Classify a thrown content-fetch error as a cws-comm refusal. client.js
 * attaches the response status as `err.status` and the parsed body as
 * `err.body`; the message text is not parsed.
 *
 * @param {unknown} err
 * @returns {'forbidden'|'not-found'|null} 'forbidden' for a COMM_ERROR 403,
 *   'not-found' for a COMM_ERROR 404/410, null for everything else (5xx, 429,
 *   401, network, timeout, a 403/404 without the COMM_ERROR envelope, …).
 */
export function isUnreadableFetchError(err) {
  if (!isCommError(err)) return null;
  const status = err.status;
  if (status === 403) return 'forbidden';
  if (status === 404 || status === 410) return 'not-found';
  return null;
}

/**
 * Decide what to do with a message whose content fetch failed as unreadable,
 * given the outcome of the conversation re-check.
 *
 * @param {object}  args
 * @param {'forbidden'|'not-found'} args.reason  from isUnreadableFetchError on
 *   the message GET.
 * @param {boolean} args.probeOk     the conversation GET succeeded (2xx).
 * @param {unknown} [args.probeError] the error the conversation GET threw.
 * @returns {'skip'|'count'|'transient'}
 */
export function decideUnreadableAction({ reason, probeOk, probeError } = {}) {
  if (reason !== 'forbidden' && reason !== 'not-found') return 'transient';
  if (probeOk === true) {
    // The conversation is still readable. A message-level 403 there is odd but
    // persistent-looking: count it toward the bounded give-up. A message-level
    // 404 there may be replication lag: keep it transient (unchanged).
    return reason === 'forbidden' ? 'count' : 'transient';
  }
  // The conversation itself is a comm 403/404/410: the agent can no longer read it.
  if (isUnreadableFetchError(probeError)) return 'skip';
  // 5xx / 429 / network / timeout / a non-comm refusal: unknown, stay transient.
  return 'transient';
}

/**
 * The unreadable reason carried by a resolveInboundContent result, or null.
 * 'unreadable' carries it as `reason` (a COMM_ERROR 403); 'error' carries
 * `unreadableReason` when its last error was a COMM_ERROR 404/410.
 *
 * @param {object} contentResult
 * @returns {'forbidden'|'not-found'|null}
 */
export function unreadableReasonOf(contentResult) {
  if (contentResult?.status === 'unreadable') {
    return contentResult.reason === 'forbidden' || contentResult.reason === 'not-found' ? contentResult.reason : null;
  }
  if (contentResult?.status === 'error') {
    return contentResult.unreadableReason === 'not-found' ? 'not-found' : null;
  }
  return null;
}

/**
 * Route a failed content fetch to one handler action (comm-bridge.js runs the
 * side effects). Pure: `sweepSkips` is read, never mutated; the caller adds the
 * conversation after a 'skip' on the /sync path.
 *
 * @param {object} args
 * @param {object} args.contentResult  resolveInboundContent result (status !== 'ok').
 * @param {{ok: boolean, error?: unknown}|null} [args.probe]  conversation
 *   re-check, null when not re-checked (no unreadable reason).
 * @param {boolean} args.isSync        the /sync catch-up path.
 * @param {number|null} args.syncSeq   inbox seq (sync path only), else null.
 * @param {string} args.conversationId
 * @param {Set<string>|null} [args.sweepSkips]  conversations this sweep has
 *   already skipped as unreadable (null on realtime).
 * @param {number} [args.maxSkipConversations]
 * @returns {{ action: 'skip'|'skip-cap-exceeded'|'count'|'poison'|'transient',
 *   countsTowardGiveUp: boolean, forceReconnect: boolean }}
 *   - skip: confirmed unreadable; skip it (sync: ledger skip + advance;
 *     realtime: just not forwarded).
 *   - skip-cap-exceeded: confirmed, but this sweep already skipped
 *     maxSkipConversations other conversations: halt, ALARM, not skipped.
 *   - count: COMM_ERROR 403 in a readable conversation: durable give-up counter.
 *   - poison: the GET succeeded with an empty body: durable give-up counter.
 *   - transient: halt and re-pull in order; never counted, never skipped.
 *   countsTowardGiveUp is true only for count/poison on the sync path.
 */
export function routeContentFetchFailure({
  contentResult,
  probe = null,
  isSync,
  syncSeq,
  conversationId,
  sweepSkips = null,
  maxSkipConversations = MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP,
} = {}) {
  const hasSeq = isSync === true && typeof syncSeq === 'number';
  const reconnect = isSync !== true;
  const reason = unreadableReasonOf(contentResult);
  if (reason) {
    const decision = decideUnreadableAction({
      reason,
      probeOk: probe?.ok === true,
      probeError: probe?.error,
    });
    if (decision === 'skip') {
      if (!hasSeq) return { action: 'skip', countsTowardGiveUp: false, forceReconnect: false };
      const seen = sweepSkips instanceof Set ? sweepSkips : new Set();
      if (seen.has(conversationId) || seen.size < maxSkipConversations) {
        return { action: 'skip', countsTowardGiveUp: false, forceReconnect: false };
      }
      return { action: 'skip-cap-exceeded', countsTowardGiveUp: false, forceReconnect: false };
    }
    if (decision === 'count') return { action: 'count', countsTowardGiveUp: hasSeq, forceReconnect: reconnect };
    return { action: 'transient', countsTowardGiveUp: false, forceReconnect: reconnect };
  }
  if (contentResult?.status === 'skip-empty') {
    return { action: 'poison', countsTowardGiveUp: hasSeq, forceReconnect: reconnect };
  }
  return { action: 'transient', countsTowardGiveUp: false, forceReconnect: reconnect };
}
