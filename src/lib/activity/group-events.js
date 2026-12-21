/**
 * Reads one session group's runtime events from Core's Dashboard API
 * (`GET /api/groups/:id/events`, zylos-core 1.1.x skills/dashboard/docs/api.md),
 * for the multi-session step source (session-events.js, #497).
 *
 * The read goes through the process-wide Dashboard client (dashboard-client.js):
 * Core's Dashboard socket on Core ≥ 1.1.0-beta.6 (allowed by openmax's
 * `groups.read` grant), the legacy read-only key on older 1.x, the sandbox
 * gateway in the sandbox. Nothing is retried here and nothing falls back to
 * another source: every answer that is not a well-formed page of THIS group's
 * events is reported as a failure, and the caller shows status only.
 *
 * Result: `{ ok: true, items, nextCursor, afterCursor }`, or
 * `{ ok: false, reason, status? }` with reason one of
 *   invalid_cursor  400 invalid_cursor (a Dashboard restart invalidates cursors)
 *   forbidden       401 / 403 (no groups.read grant, or no token); `code` is
 *                   Core's refusal code when the body has one
 *   not_found       404 (a Core without the route)
 *   http_<status>   any other non-200
 *   unknown_shape   200 whose body or rows are not what this reader knows
 *                   (including a row of another session group)
 *   timeout         no complete answer within SESSION_EVENTS_READ_TIMEOUT_MS
 *   unreachable     the request threw otherwise (socket / network)
 *
 * Each read has its own deadline (SESSION_EVENTS_READ_TIMEOUT_MS, headers and
 * body), longer than the client's default: Core answers this route slowly.
 */

import { SESSION_EVENTS_READ_TIMEOUT_MS } from './constants.js';

export const EVENTS_PAGE_LIMIT = 100;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cursorOk = (c) => c === null || c === undefined || typeof c === 'string';

/** The query string of one read: `level` plain | technical; a `cursor` reads `direction` from it. */
export function eventsPath(group, { level = 'plain', cursor = null, direction = null, limit = EVENTS_PAGE_LIMIT } = {}) {
  const q = new URLSearchParams({ level, filter: 'all', limit: String(limit) });
  if (cursor) {
    q.set('cursor', cursor);
    q.set('direction', direction || 'after');
  }
  return `/api/groups/${encodeURIComponent(group)}/events?${q}`;
}

/**
 * One row as the step source needs it, or null when the row is not of a
 * known shape: `id`, an integer `event_seq`, `event_type`, `session_group`
 * equal to the group asked for, and at plain level the `activity` field
 * (null or an object).
 */
function validRow(row, group, level) {
  if (!isObj(row)) return false;
  if (typeof row.id !== 'string' || !row.id) return false;
  if (!Number.isSafeInteger(row.event_seq)) return false;
  if (typeof row.event_type !== 'string' || !row.event_type) return false;
  if (row.session_group !== group) return false;
  if (row.metadata != null && !isObj(row.metadata)) return false;
  if (level === 'plain' && !(Object.hasOwn(row, 'activity') && (row.activity === null || isObj(row.activity)))) return false;
  return true;
}

function errorCode(body) {
  const e = body?.error;
  if (typeof e === 'string') return e;
  if (isObj(e) && typeof e.code === 'string') return e.code;
  return typeof body?.code === 'string' ? body.code : null;
}

/**
 * @param {{ dashboard: { get: Function }, port?: () => number|undefined, timeoutMs?: number }} deps
 * @returns {(group: string, query?: object) => Promise<object>}
 */
export function createGroupEventsReader({ dashboard, port = () => undefined, timeoutMs = SESSION_EVENTS_READ_TIMEOUT_MS } = {}) {
  return async function readGroupEvents(group, query = {}) {
    const level = query.level === 'technical' ? 'technical' : 'plain';
    let res;
    try {
      res = await dashboard.get(port(), eventsPath(group, { ...query, level }), { readBody: true, timeoutMs });
    } catch (err) {
      const timedOut = err?.name === 'AbortError' || err?.name === 'TimeoutError';
      return { ok: false, reason: timedOut ? 'timeout' : 'unreachable' };
    }
    if (!res) return { ok: false, reason: 'forbidden' };
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (res.status !== 200) {
      if (res.status === 400 && errorCode(body) === 'invalid_cursor') return { ok: false, reason: 'invalid_cursor', status: 400 };
      // `code`: Core's refusal (API_NOT_ALLOWED: no grant; CROSS_CHANNEL_FORBIDDEN: another channel's group).
      if (res.status === 401 || res.status === 403) {
        const code = errorCode(body);
        return { ok: false, reason: 'forbidden', status: res.status, ...(code ? { code } : {}) };
      }
      if (res.status === 404) return { ok: false, reason: 'not_found', status: 404 };
      return { ok: false, reason: `http_${res.status}`, status: res.status };
    }
    if (!isObj(body) || !Array.isArray(body.items) || !cursorOk(body.nextCursor) || !cursorOk(body.afterCursor)) {
      return { ok: false, reason: 'unknown_shape', status: 200 };
    }
    if (!body.items.every((row) => validRow(row, group, level))) return { ok: false, reason: 'unknown_shape', status: 200 };
    return { ok: true, items: body.items, nextCursor: body.nextCursor ?? null, afterCursor: body.afterCursor ?? null };
  };
}
