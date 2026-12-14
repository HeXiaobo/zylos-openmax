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
 * A message-level 403 (or 404/410) alone cannot tell "the agent can no longer
 * read this conversation" from a broader, temporary permission problem — the
 * 403 body is a generic COMM_ERROR. So the caller re-checks the conversation
 * itself (GET /conversations/{conv}, bypassing the cache) and this module maps
 * (message failure, conversation probe outcome) to one action:
 *
 *   message GET   conversation probe              action
 *   -----------   -----------------------------   ---------
 *   403           403 / 404 / 410                 'skip'      — confirmed: skip now
 *   403           2xx (still readable)            'count'     — bounded give-up counter
 *   403           5xx / 429 / network / timeout   'transient' — unchanged halt
 *   404 / 410     403 / 404 / 410                 'skip'      — conversation gone
 *   404 / 410     2xx                             'transient' — may be replication lag
 *   404 / 410     5xx / 429 / network / timeout   'transient'
 *   anything else                                 'transient' (fail safe)
 *
 * Pure and side-effect-free (comm-bridge.js runs side effects on import and is
 * not directly unit-testable), like content-fetch-giveup.js and
 * sync-head-retry.js.
 */

/**
 * Classify a thrown content-fetch error by its HTTP status. client.js attaches
 * the response status to the error as `err.status`; the message text is not
 * parsed.
 *
 * @param {unknown} err
 * @returns {'forbidden'|'not-found'|null} 'forbidden' for 403, 'not-found' for
 *   404/410, null for everything else (5xx, 429, network, timeout, …).
 */
export function isUnreadableFetchError(err) {
  const status = err?.status;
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
  // The conversation itself is 403/404/410: the agent can no longer read it.
  if (isUnreadableFetchError(probeError)) return 'skip';
  // The probe hit a 5xx / 429 / network error / timeout: unknown, stay transient.
  return 'transient';
}
