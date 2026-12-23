/**
 * The cws-core K3 contract for "skills used this turn" (OPENM-1396,
 * tech-plan-delta 11-27 §3.2 MR-K3). Everything the plugin assumes about the
 * endpoint is here, so it can be adjusted in one place when K3 lands.
 *
 *   PUT /api/v1/agents/{member_id}/skill-usage        (Agent JWT, self-report)
 *   { source_message_id, reply_message_id, complete, skill_ids, merged_message_ids? }
 *
 *   - member_id: the Agent's own member id in the org of the conversation
 *     (cws-core authorizeAgentSelfReport: the caller must be that Agent);
 *   - source_message_id: the user's message that started the turn;
 *   - reply_message_id: the turn's first Web reply, sent by this Agent (K3
 *     checks sender and that the conversation is a human ↔ Agent DM or a topic
 *     of one); one record per reply, upserted;
 *   - complete: true only when the turn's turn_end was seen and the list is
 *     provably whole; false → skill_ids is always [];
 *   - skill_ids: every skill the turn called, first-use order, deduplicated,
 *     at most 50 (market skill_id, or `local:<dir>`); system skills included —
 *     K3 filters by the Agent's catalog and stores the names of the time.
 *
 *   - merged_message_ids: other user messages in the same complete turn,
 *     up to 20. Core reads the user's selections from those messages.
 *
 * Answers the reporter relies on:
 *   422 unexpected property at body.merged_message_ids
 *                      → old Core. Retry once with the four-field body and
 *                        use that format for the org for one hour.
 *   2xx                → stored (or nothing to store); the registration is removed;
 *   404 + problem+json body whose error.code is exactly "SKILL_USAGE_DISABLED"
 *     ({"error":{"type":"…/SKILL_USAGE_DISABLED","title":"Not Found","status":404,
 *       "detail":"…","code":"SKILL_USAGE_DISABLED"},"request_id":…,"server_time":…};
 *      client.js parses every response body as JSON, whatever its Content-Type)
 *                      → the feature is off for the org (CONVERSATION_SKILLS_ENABLED):
 *                        the org is paused and re-probed later; the record is dropped;
 *   404 without that exact code (route missing — a server without K3 —,
 *     other or lower-case code)
 *                      → that record is given up, and the org gets a short PUT
 *                        backoff (the reporter's routeBackoffMs, 1 h, warned
 *                        once per window); no pause of registrations;
 *   400, 403, 409, 422 (any other 4xx)
 *                      → that record is rejected: given up (409 SKILL_USAGE_SOURCE_ALREADY_REPORTED
 *                        — the source message is already recorded under another
 *                        reply —, 409 SKILL_USAGE_REPLY_ALREADY_REPORTED and
 *                        403 SKILL_USAGE_AGENT_NOT_IN_CATALOG_ORG included: only
 *                        that record, no retry, no pause);
 *   401                → the reporter re-mints the org's token and sends once
 *                        more; a second 401 gives that record up;
 *   503, 5xx, 429,     → retry with backoff while the registration is kept.
 *   network, timeout
 */

/** Path under /api/v1 (pass through client.js apiPath). */
export function skillUsagePath(memberId) {
  return `/agents/${encodeURIComponent(memberId)}/skill-usage`;
}

export function skillUsageBody({ sourceMessageId, replyMessageId, complete, skillIds, mergedMessageIds }) {
  return {
    source_message_id: String(sourceMessageId),
    reply_message_id: String(replyMessageId),
    complete: complete === true,
    skill_ids: complete === true ? [...skillIds] : [],
    ...(complete === true && mergedMessageIds?.length ? { merged_message_ids: [...mergedMessageIds] } : {}),
  };
}

/** The error code K3 returns, with 404, when the feature is off for the org (exact match, cws-core upper-case codes). */
export const SKILL_USAGE_DISABLED_CODE = 'SKILL_USAGE_DISABLED';

/**
 * How the reporter treats an error from the PUT (client.js errors carry
 * `status` and the parsed response as `body`).
 * @returns {'disabled'|'route_missing'|'merged_unsupported'|'retry'|'give_up'}
 */
export function classifySkillUsageError(err) {
  const s = err?.status;
  if (s === 404) return err?.body?.error?.code === SKILL_USAGE_DISABLED_CODE ? 'disabled' : 'route_missing';
  const details = err?.body?.error?.errors;
  if (s === 422 && Array.isArray(details) && details.some((detail) =>
    detail?.location === 'body.merged_message_ids' && detail?.message === 'unexpected property')) return 'merged_unsupported';
  if (s == null || s === 429 || s >= 500) return 'retry';
  return 'give_up';
}
