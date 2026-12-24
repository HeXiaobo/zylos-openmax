/**
 * Step source for multi-session hosts (#497): a run's steps come only from
 * Core's own event record of the session group its message was delivered to
 * (`GET /api/groups/:id/events`, read by group-events.js). Rows of any other
 * session group are never read for it.
 *
 * Used instead of attribution.js + collector.js when the host runs in
 * multi-session mode (index.js); single-session hosts and zylos-core 0.9.x keep
 * the runtime-log path. The interface index.js needs from an attribution
 * (runs, addRun, openRuns, trackedRuns, noteReplyClaim, noteReplyDelivered,
 * closeLeftoverRun, tick …) is the same; reply detection is send.js's claim
 * files (index.js checkClaims), as on the log path.
 *
 * Reading. One read per session group with an open run, at most every
 * SESSION_EVENTS_POLL_MS (shared by every run of the group); a group with no
 * open run is not read, and a group whose previous read is still running is
 * skipped until it ends (Core answers this route slowly; each read has its
 * own SESSION_EVENTS_READ_TIMEOUT_MS deadline). Once a stream has a cursor,
 * every read asks only for the rows after it; without one it starts from the
 * SESSION_EVENTS_START_LIMIT newest rows and pages back only as far as it
 * must. A read of several pages moves its cursor only after every page was
 * read. Two streams:
 *   - technical, only while a run of the group waits for its delivery: Core's
 *     `deliver` event (router diagnostic, `metadata.conversation_id` = the C4
 *     id c4-receive returned for the message, `metadata.pasted_at`) is the
 *     run's anchor. The plain view does not list `deliver`.
 *   - plain, once a run is anchored: tool steps (`activity` kind tool, start /
 *     end matched by `tool_use_id` / `call_id`), commentary (`activity` kind
 *     commentary, or Claude's `commentaryRole: "candidate"` text, shown — as
 *     Core's own page does — only when a step follows it in the same turn),
 *     and the turn boundaries.
 * While the technical stream is read, plain rows after its last row are held
 * for the next poll, so a row is never handled before a delivery that precedes
 * it. A cursor Core no longer accepts (a Dashboard restart) is dropped: the
 * stream is read again from the newest rows back to the last row handled (at
 * most SESSION_EVENTS_REREAD_PAGES pages; a larger backlog is a gap and the
 * group's runs show status only), and rows already handled are skipped by
 * event id. Subagent rows are skipped (the log
 * path never reads subagent logs either).
 *
 * Which run. A run enters its group's turn when the rows pass its delivery.
 * A step goes to the earliest-delivered unanswered run in the turn; with none,
 * to a run delivered but not yet worked on (a message the runtime took into
 * the running turn), else it opens a continuation of the run the turn last
 * answered (OPENM-1089 ①, held CONTINUATION_HOLD_MS like on the log path).
 * Turn end: `stop` / `turn_complete` (a queued message taken just before a
 * stop counts after it, Core's STOP_HOOK_LAG_MS rule); a new input
 * (`user_prompt_submit` / `input_dequeue`) also ends a turn that never
 * stopped. At the end, answered runs close done; unanswered ones get the
 * NO_REPLY_GRACE_MS grace; one delivered in the middle of the ended turn that
 * got nothing of it was queued behind it and re-enters at the next input.
 * `dashboard_interrupt` (stop / stop all) ends the group's unanswered runs
 * failed / interrupted (#499; the stop-all rule of #504, see onStop); a restart
 * lifecycle event ends them failed / runtime_restarted, and those already
 * waiting for their no-reply grace failed / interrupted. The existing timers
 * (QUEUED_NO_START, ACTIVE_IDLE, NO_REPLY_GRACE) apply as on the log path.
 *
 * Fail closed. Any read that is not a well-formed page of the group's own
 * events shows nothing new for the group's runs and is retried with backoff;
 * nothing ever falls back to the runtime logs. A slow or passing failure
 * (timeout, unreachable, 5xx, a cursor refused again) keeps the cursor, so
 * the next read that succeeds goes on from the same row. Any other answer (no
 * grant, 401 / 403 / 404, other 4xx, unknown shape) turns the group's open
 * runs status-only for good (they still end by their reply, the turn
 * boundaries or the timers). The first 403 API_NOT_ALLOWED (no `groups.read` grant) is
 * reported through `onAccessDenied` (the owner notice).
 */

import path from 'path';
import { classifyTool } from './classify.js';
import { isVisibleTool, thinkingBody } from './present.js';
import { displayLine } from './detail.js';
import { EVENTS_PAGE_LIMIT } from './group-events.js';
import { markStatusOnly, STATUS_ONLY_ACCESS_DENIED } from './run-store.js';
import {
  NO_REPLY_GRACE_MS, ACTIVE_IDLE_TIMEOUT_MS, QUEUED_NO_START_TIMEOUT_MS, REPLY_REF_WINDOW_MS,
  MAX_CONTINUATIONS_PER_TURN, CONTINUATION_HOLD_MS, OBJECT_LIMIT,
  SESSION_EVENTS_POLL_MS, SESSION_EVENTS_RETRY_MAX_MS, SESSION_EVENTS_PAGES_PER_READ,
  SESSION_EVENTS_START_LIMIT, SESSION_EVENTS_LOOKBACK_PAGES, SESSION_EVENTS_REREAD_PAGES, SESSION_EVENTS_SEEN_IDS,
  PROMPT_DELIVERY_LAG_MS, STOP_HOOK_LAG_MS,
} from './constants.js';

const MAX_RUN_EVENTS = 2000;
const MAX_PENDING_COMMENTARY = 20;

const INPUT_TYPES = new Set(['user_prompt_submit', 'input_dequeue']);
const TURN_END_TYPES = new Set(['stop', 'turn_complete']);
// Core's lifecycle records of a session that was restarted, rotated,
// reclaimed or lost (zylos-core 1.1.x labelled event types).
export const RESTART_TYPES = new Set([
  'session_end', 'crash_detected', 'rotate_done', 'manual_restart_done', 'restart_done', 'reclaim_done',
  'no_response_restart', 'tool_timeout_restart',
]);
const TOOL_START_TYPES = new Set(['pre_tool_use', 'tool_call']);
const TOOL_END_TYPES = new Set(['post_tool_use', 'post_tool_failure', 'tool_result']);

/** Core orders events by (event_seq, id); `id` breaks ties. */
export function cmpKey(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}
const keyOf = (row) => [row.event_seq, row.id];
const metaOf = (row) => (row.metadata && typeof row.metadata === 'object' ? row.metadata : {});
const isSubagentRow = (row) => typeof metaOf(row).agent_id === 'string' && metaOf(row).agent_id !== '';
const callKeyOf = (row) => {
  const m = metaOf(row);
  const k = m.tool_use_id ?? m.call_id;
  return typeof k === 'string' && k ? k : null;
};

/**
 * The tool input classify.js understands, rebuilt from what Core records of a
 * call (tool name + its display detail; Core keeps no command text). A Bash
 * detail is used only when it is the agent's own description.
 */
function toolInput(name, detail, meta) {
  if (!detail) return {};
  switch (name) {
    case 'Bash': case 'Monitor':
      return meta.detail_source === 'description' ? { description: detail } : {};
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return { file_path: detail };
    case 'Grep': case 'Glob':
      return { pattern: detail };
    case 'WebSearch':
      return { query: detail };
    case 'WebFetch':
      return { url: /^[a-z][a-z0-9+.-]*:\/\//i.test(detail) ? detail : `https://${detail}` };
    case 'Agent': case 'Task':
      return { description: detail };
    case 'Skill':
      return { skill: detail };
    default:
      return {};
  }
}

/** A tool row → the step's category / title / object (classify.js, the log path's own rules). */
export function classifyEventTool(row) {
  const meta = metaOf(row);
  const name = typeof meta.tool_name === 'string' ? meta.tool_name.replace(/^functions\./, '') : '';
  const detail = typeof meta.tool_detail === 'string' ? meta.tool_detail.trim() : '';
  const cls = classifyTool(name, toolInput(name, detail, meta));
  if (cls.category !== 'waiting' && !cls.title && !cls.object) {
    // Codex: Core's own label names the file an edit / read touched.
    const label = row.activity?.label;
    if (label && typeof label.arg === 'string' && ['edit', 'read', 'write'].includes(label.key)) {
      const object = displayLine(path.basename(label.arg), OBJECT_LIMIT);
      if (object) cls.object = object;
    }
  }
  return cls;
}

export function createSessionEvents({
  now = Date.now,
  emitter,
  stats,
  throttle,
  persist = () => {},
  onRunClosed = () => {},
  // OPENM-1089 ①: build + register a continuation run of `parent` (index.js).
  spawnContinuation = () => null,
  // OPENM-1089 ②: send.js's guard skipped this run's reply (a skip file, no claim).
  hasSkip = () => false,
  continuationHoldMs = CONTINUATION_HOLD_MS,
  // (group, { level, cursor?, direction?, limit? }) → group-events.js result
  readEvents = async () => ({ ok: false, reason: 'unavailable' }),
  // Core refused a read with 403: openmax lacks `groups.read` (called once per process).
  onAccessDenied = () => {},
} = {}) {
  const runs = new Map();
  /** session group → read and turn state */
  const groups = new Map();
  let deniedReported = false;

  const isOpen = (run) => run && run.state !== 'closed';
  const unreplied = (run) => isOpen(run) && run.state !== 'replied';
  const live = (run) => isOpen(run) || run._refListed === true;
  const byAnchor = (a, b) => cmpKey(a._anchor, b._anchor) || (a.created_at - b.created_at);
  const count = (obj, k) => { stats[obj] = stats[obj] || {}; stats[obj][k] = (stats[obj][k] || 0) + 1; };

  function groupOf(name) {
    let G = groups.get(name);
    if (!G) {
      G = {
        name,
        tech: null,            // { cursor } of the technical stream, null → read from the newest rows
        plain: null,           // { cursor } of the plain stream
        techHigh: null,        // key of the last technical row read
        lastKey: null,         // key of the last plain row handled
        held: [],              // plain rows after techHigh, handled next poll
        seen: new Set(),
        turnOpen: null,        // null: not known yet
        turnStartAt: null,
        lastMain: null,        // { type, at, key } of the last main-agent row
        pending: [],           // commentary candidates waiting for a step
        calls: new Map(),      // tool call key → { runId, ev }
        lastAnswered: null,
        continuations: 0,
        failures: 0,
        nextReadAt: 0,
        reading: null,         // the read in flight, if any
      };
      groups.set(name, G);
    }
    return G;
  }

  const groupRuns = (G) => [...runs.values()].filter((r) => r._group === G.name);
  const inTurn = (G) => groupRuns(G).filter((r) => r._inTurn && live(r));

  function touch(run, t = now()) {
    run._lastEventAt = t;
  }

  function nextEventId(run) {
    const n = Number.isInteger(run.next_event) ? run.next_event : 1;
    run.next_event = n + 1;
    return `e${n}`;
  }

  /** Record the event on the run (for the summary) and queue it for the wire (as attribution.js). */
  function deliver(run, ev) {
    if (!isOpen(run)) return;
    touch(run);
    run._turnEvents = (run._turnEvents || 0) + 1;
    if (run.status_only) {
      emitter.pushEvent(run, ev);   // counted as dropped by the emitter
      return;
    }
    const events = run.events || (run.events = []);
    if (ev.kind === 'tool' && ev.ended_at != null) {
      const i = events.findIndex((e) => e.kind === 'tool' && e.id === ev.id);
      if (i !== -1) {
        events[i] = { ...ev };
        emitter.pushEvent(run, ev);
        return;
      }
    }
    if (events.length >= MAX_RUN_EVENTS) {
      run.dropped = (run.dropped || 0) + 1;
      stats.events_dropped += 1;
    } else {
      events.push({ ...ev });
    }
    emitter.pushEvent(run, ev);
  }

  function closeRun(run, state, reason = null, { silent = false } = {}) {
    if (!isOpen(run)) return;
    run.state = 'closed';
    run.ended_at = now();
    run.focus = false;
    run._awaitNoReply = false;
    run._awaitStart = false;
    if (silent) {
      run.discarded = true;
      emitter.discard(run);
    } else emitter.finish(run, state, reason);
    emitter.untrack(run);
    const k = `${state}${reason ? `/${reason}` : ''}`;
    stats.runs_closed[k] = (stats.runs_closed[k] || 0) + 1;
    persist(run);
    onRunClosed(run);
  }

  function enterTurn(G, run, at, startKey) {
    run._inTurn = true;
    run._startKey = startKey;
    run._awaitNoReply = false;
    run._awaitStart = false;
    run._turnEvents = 0;
    run.turn_ended_at = null;
    if (run.state !== 'replied') run.state = 'active';
    run.turn_id = `${G.name}:${startKey ? startKey[0] : 'delivery'}`;
    if (!Number.isFinite(run.exec_started_at)) {
      const t = Number.isFinite(Number(at)) ? Number(at) : now();
      run.exec_started_at = Math.min(Math.max(t, run.created_at || 0), Math.max(now(), run.created_at || 0));
    }
    touch(run);
    emitter.setState(run, 'thinking');
    persist(run);
  }

  /**
   * The turn ends for the runs in it (all, or those that entered before
   * `keepFrom`): answered → done, interrupted → failed / interrupted, an
   * unanswered continuation → done (dropped if never shown), else the
   * no-reply grace. A run delivered mid-turn that got nothing of it was queued
   * behind it: it re-enters at the next input.
   */
  function endTurn(G, { interrupted = false, keepFrom = null } = {}) {
    const all = inTurn(G);
    const ended = all.filter((r) => !keepFrom || !r._startKey || cmpKey(r._startKey, keepFrom) < 0);
    const t = now();
    for (const run of ended) {
      run._inTurn = false;
      if (run._refListed) {
        run._refListed = false;
        persist(run);
      }
      if (!isOpen(run)) continue;
      if (run.state === 'replied') closeRun(run, 'done');
      else if (interrupted || run._stopped) closeRun(run, 'failed', 'interrupted');
      else if (run.continues) closeRun(run, 'done', null, { silent: emitter.unsent(run) });
      else {
        run.turn_ended_at = t;
        run._awaitNoReply = true;
        run._awaitStart = run._midTurn === true && !(run._turnEvents > 0);
        run._midTurn = false;
        run.focus = false;
        emitter.setState(run, 'thinking');
        persist(run);
      }
    }
    const endedIds = new Set(ended.map((r) => r.run_id));
    for (const [k, c] of G.calls) if (endedIds.has(c.runId)) G.calls.delete(k);
    if (ended.length === all.length) {
      G.lastAnswered = null;
      G.continuations = 0;
    }
  }

  function markReplied(run, via) {
    if (!unreplied(run)) return false;
    run.state = 'replied';
    run.replied_at = now();
    stats.replied_via[via] = (stats.replied_via[via] || 0) + 1;
    if (run._awaitNoReply) {
      closeRun(run, 'done');
      return true;
    }
    persist(run);
    return true;
  }

  /** The reply of `run` is known delivered: done now (idempotent, as attribution.js). */
  function completeOnReply(run, via) {
    if (!isOpen(run)) return false;
    if (run.state !== 'replied') {
      markReplied(run, via);
      if (!isOpen(run)) {
        run.closed_on_reply = true;
        return true;
      }
    }
    run.closed_on_reply = true;
    const G = run._group ? groups.get(run._group) : null;
    const turnLive = !!(G && run._inTurn);
    // Later replies of the same turn still find the run (reference form).
    run._refListed = turnLive;
    stats.closed_on_reply = stats.closed_on_reply || {};
    stats.closed_on_reply[via] = (stats.closed_on_reply[via] || 0) + 1;
    closeRun(run, 'done');
    if (turnLive) {
      G.lastAnswered = run;
      run._continuable = true;
    }
    return true;
  }

  /** OPENM-1089 ①: work after the reply in the same turn opens a continuation. */
  function maybeContinue(G, cls, at) {
    if (G.turnOpen !== true) return null;
    if (inTurn(G).some(unreplied)) return null;
    const parent = G.lastAnswered;
    if (!parent || parent._continuable !== true) return null;
    if (!isVisibleTool({ kind: 'tool', category: cls.category })) return null;
    if (G.continuations >= MAX_CONTINUATIONS_PER_TURN) return null;
    let run = null;
    try {
      run = spawnContinuation(parent);
    } catch {
      run = null;
    }
    if (!run) return null;
    G.continuations += 1;
    run.session_group = parent.session_group;
    run._group = G.name;
    run._anchor = parent._anchor;
    run._typed = parent._typed;
    if (parent.status_only) markStatusOnly(run, parent.status_only_reason);
    runs.set(run.run_id, run);
    enterTurn(G, run, at, parent._startKey);
    if (continuationHoldMs > 0) emitter.hold(run, now() + continuationHoldMs);
    else emitter.emitNow(run);
    stats.continuations = (stats.continuations || 0) + 1;
    return run;
  }

  /** The earliest-delivered unanswered run in the turn. */
  function focusOf(G) {
    return inTurn(G).filter(unreplied).sort(byAnchor)[0] || null;
  }

  function addCommentary(run, text, at) {
    const body = thinkingBody(text);
    if (!body) return;
    deliver(run, { id: nextEventId(run), kind: 'commentary', text: body, at });
  }

  function startTool(G, run, row, cls, at) {
    const ev = { id: nextEventId(run), kind: 'tool', category: cls.category, at };
    if (!isVisibleTool(ev)) return;
    if (cls.title) ev.title = cls.title;
    if (cls.object) ev.object = cls.object;
    if (cls.live_preview) ev.live_preview = true;
    run.step_count = (Number.isInteger(run.step_count) ? run.step_count : 0) + 1;
    deliver(run, ev);
    const k = callKeyOf(row);
    if (k) G.calls.set(k, { runId: run.run_id, ev });
  }

  /** The rows have passed `run`'s delivery: it enters the turn. */
  function cross(G, run) {
    run._crossed = true;
    // Delivered while a turn ran, not as the input that opened it (Core
    // records the delivery after the prompt it caused, within 2 s).
    run._midTurn = G.turnOpen === true
      && !(Number.isFinite(G.turnStartAt) && Math.abs(run._typed - G.turnStartAt) <= PROMPT_DELIVERY_LAG_MS);
    enterTurn(G, run, run._typed, null);
    G.turnOpen = true;
  }

  function onInput(G, row, key, at) {
    G.pending = [];
    // The input of a run just delivered (its prompt is recorded after the
    // delivery) does not end that run's turn.
    const own = (r) => r._startKey == null && Number.isFinite(r._typed) && Math.abs(r._typed - at) <= PROMPT_DELIVERY_LAG_MS;
    const before = inTurn(G);
    const keep = before.filter(own);
    if (before.length > keep.length) {
      for (const r of keep) r._inTurn = false;
      endTurn(G);
      for (const r of keep) r._inTurn = true;
    }
    for (const r of keep) r._startKey = key;
    G.turnOpen = true;
    G.turnStartAt = at;
    // Messages queued behind the ended turn: the runtime takes them now.
    for (const r of groupRuns(G).filter((x) => isOpen(x) && x._awaitStart && cmpKey(x._anchor, key) < 0).sort(byAnchor)) {
      enterTurn(G, r, at, key);
    }
    G.lastMain = { type: row.event_type, at, key };
  }

  function onTurnEnd(G, at) {
    G.pending = [];
    const lm = G.lastMain;
    // A queued message taken just before the stop hook was taken after it.
    const keepFrom = lm && lm.type === 'input_dequeue' && at >= lm.at && at - lm.at <= STOP_HOOK_LAG_MS ? lm.key : null;
    endTurn(G, { keepFrom });
    G.turnOpen = keepFrom ? true : false;
  }

  /**
   * A Dashboard stop or stop all (`dashboard_interrupt`; Core 1.1.x records
   * both alike: its metadata has only the control id, and the stop notice
   * Core types into the session is not in the events). Every unanswered run
   * of the group delivered before it is stopped (as the runtime-log path does
   * for a stop all, #504):
   *   - in the running turn → failed / interrupted now;
   *   - waiting for its no-reply grace (its turn ended unanswered, also when
   *     the runtime logged a dequeue / prompt just before the stop) → now;
   *   - delivered but not started yet (queued in the runtime, which still runs
   *     it after the stop) → failed / interrupted when its turn ends
   *     unanswered, or when its timers run out.
   * A run that replies still ends done; runs delivered after the stop and
   * other groups' runs are not touched. Continuations end as their turn does.
   */
  function onStop(G, key) {
    G.pending = [];
    // Delivered while the turn ran and got nothing of it: still queued in the
    // runtime, which takes it after the stop.
    for (const run of inTurn(G)) {
      if (!unreplied(run) || run._midTurn !== true || run._turnEvents > 0) continue;
      run._inTurn = false;
      run._midTurn = false;
      run._awaitStart = true;
      run._awaitNoReply = true;
      run.turn_ended_at = now();
    }
    endTurn(G, { interrupted: true });
    G.turnOpen = false;
    stats.session_events_stops = (stats.session_events_stops || 0) + 1;
    for (const run of groupRuns(G)) {
      if (!unreplied(run) || run.continues || !run._anchor || cmpKey(run._anchor, key) > 0) continue;
      if (run._awaitStart) run._stopped = true;
      else if (run._awaitNoReply) closeRun(run, 'failed', 'interrupted');
    }
  }

  function onRestart(G) {
    G.pending = [];
    for (const run of inTurn(G)) {
      run._inTurn = false;
      if (run._refListed) {
        run._refListed = false;
        persist(run);
      }
      if (!isOpen(run)) continue;
      if (run.state === 'replied') closeRun(run, 'done');
      else closeRun(run, 'failed', 'runtime_restarted');
    }
    // A run whose turn already ended unanswered (in its no-reply grace) can
    // no longer be answered: failed / interrupted now. One delivered but not
    // started yet (_awaitStart) may still be run: it keeps its timers.
    for (const run of groupRuns(G)) {
      if (run._awaitNoReply && !run._awaitStart && unreplied(run)) closeRun(run, 'failed', 'interrupted');
    }
    G.calls.clear();
    G.turnOpen = null;
    G.turnStartAt = null;
    G.lastAnswered = null;
    G.continuations = 0;
  }

  function onToolStart(G, row, key, at) {
    G.lastMain = { type: row.event_type, at, key };
    const cls = classifyEventTool(row);
    if (cls.category === 'waiting') return;
    let target = focusOf(G);
    if (!target) {
      // A delivered message the runtime takes into the running turn.
      const waiting = groupRuns(G).filter((r) => isOpen(r) && r._awaitStart && cmpKey(r._anchor, key) < 0).sort(byAnchor)[0];
      if (waiting) {
        enterTurn(G, waiting, at, key);
        target = waiting;
      }
    }
    if (!target) target = maybeContinue(G, cls, at);
    const pending = row.commentaryRole === 'tool' ? G.pending : [];
    if (row.commentaryRole === 'tool') G.pending = [];
    if (!target || !unreplied(target)) {
      stats.attribution_unfocused_events += 1;
      return;
    }
    for (const c of pending) addCommentary(target, c.text, c.at);
    startTool(G, target, row, cls, at);
  }

  function onToolEnd(G, row, at) {
    G.lastMain = { type: row.event_type, at, key: keyOf(row) };
    const status = row.activity?.status;
    if (status === 'running') return;
    const k = callKeyOf(row);
    const c = k ? G.calls.get(k) : null;
    if (!c) return;
    G.calls.delete(k);
    const run = runs.get(c.runId);
    if (!isOpen(run)) return;
    const error = row.event_type === 'post_tool_failure' || status === 'failed' || status === 'interrupted';
    deliver(run, { ...c.ev, ended_at: Math.max(at, c.ev.at), error });
  }

  function handleRow(G, row) {
    const key = keyOf(row);
    const t = Date.parse(row.timestamp);
    const at = Number.isFinite(t) ? t : now();
    for (const run of groupRuns(G).filter((r) => isOpen(r) && r._anchor && !r._crossed).sort(byAnchor)) {
      if (cmpKey(run._anchor, key) < 0) cross(G, run);
    }
    if (isSubagentRow(row)) return;
    const type = row.event_type;
    const act = row.activity && typeof row.activity === 'object' ? row.activity : null;
    if (INPUT_TYPES.has(type)) return onInput(G, row, key, at);
    if (TURN_END_TYPES.has(type)) return onTurnEnd(G, at);
    if (type === 'dashboard_interrupt') return onStop(G, key);
    if (RESTART_TYPES.has(type)) return onRestart(G);
    if (TOOL_START_TYPES.has(type)) {
      if (act?.kind === 'tool' && act.start === true) onToolStart(G, row, key, at);
      return;
    }
    if (TOOL_END_TYPES.has(type)) return onToolEnd(G, row, at);
    if (act?.kind === 'commentary') {
      // Text a runtime marks as commentary itself (Codex).
      G.lastMain = { type, at, key };
      const target = focusOf(G);
      if (target) addCommentary(target, act.text, at);
      else stats.attribution_unfocused_events += 1;
      return;
    }
    if (row.commentaryRole === 'candidate' && typeof row.summary === 'string' && row.summary.trim()) {
      G.lastMain = { type, at, key };
      G.pending.push({ text: row.summary, at });
      if (G.pending.length > MAX_PENDING_COMMENTARY) G.pending.shift();
    }
  }

  // ── reads ────────────────────────────────────────────────────────────────

  // Failures that say nothing about the answer the next read will get.
  const passing = (res) => res.reason === 'timeout' || res.reason === 'unreachable'
    || res.reason === 'invalid_cursor' || (Number.isInteger(res.status) && res.status >= 500);

  function fail(G, res) {
    G.failures += 1;
    G.nextReadAt = now() + Math.min(SESSION_EVENTS_POLL_MS * 2 ** (G.failures - 1), SESSION_EVENTS_RETRY_MAX_MS);
    const sticky = !passing(res);
    const accessDenied = res.status === 403 && res.code === 'API_NOT_ALLOWED';
    for (const run of groupRuns(G)) {
      if (!isOpen(run)) continue;
      if (sticky && markStatusOnly(run, accessDenied ? STATUS_ONLY_ACCESS_DENIED : res.reason)) persist(run);
      // The no-start timer cannot tell a run that waits from one not read.
      if (!run._anchor) run._blind = true;
    }
    count('session_events_errors', res.reason);
    // Only Core's "not granted" refusal asks the owner for the grant (a group
    // of another channel, CROSS_CHANNEL_FORBIDDEN, is not fixed by it).
    if (accessDenied && !deniedReported) {
      deniedReported = true;
      try { onAccessDenied(); } catch {}
    }
    throttle.warn(`session_events_${res.reason}`,
      `session group ${G.name}: progress steps unavailable (${res.reason}${res.status ? ` HTTP ${res.status}` : ''}); `
      + (sticky ? 'its runs show status only' : 'no new steps until a read succeeds'));
    return false;
  }

  async function read(G, query) {
    stats.session_events_reads = (stats.session_events_reads || 0) + 1;
    let res;
    try {
      res = await readEvents(G.name, query);
    } catch {
      res = { ok: false, reason: 'unreachable' };
    }
    return res && typeof res === 'object' ? res : { ok: false, reason: 'unknown_shape' };
  }

  function anchor(run, row) {
    const meta = metaOf(row);
    const t = Date.parse(row.timestamp);
    run._anchor = keyOf(row);
    run._typed = Number.isFinite(meta.pasted_at) ? meta.pasted_at : (Number.isFinite(t) ? t : now());
    run._blind = false;
    stats.session_events_anchored = (stats.session_events_anchored || 0) + 1;
  }

  const lastKeyOf = (items) => (items.length ? keyOf(items[items.length - 1]) : null);
  const maxKey = (a, b) => (!a ? b : !b ? a : cmpKey(a, b) >= 0 ? a : b);

  /** Technical stream: find the deliveries of the group's waiting runs. */
  async function readDeliveries(G, waiting, retried = false) {
    const want = new Map(waiting.map((r) => [String(r.c4_id), r]));
    const scan = (items) => {
      for (const row of items) {
        if (row.event_type !== 'deliver') continue;
        const id = metaOf(row).conversation_id;
        const run = id != null ? want.get(String(id)) : null;
        if (run) {
          anchor(run, row);
          want.delete(String(id));
        }
      }
    };
    if (!G.tech?.cursor) {
      // The newest rows, then back a small page at a time while a waiting
      // run's delivery may be older (it is never older than the run).
      const res = await read(G, { level: 'technical', limit: SESSION_EVENTS_START_LIMIT });
      if (!res.ok) return fail(G, res);
      scan(res.items);
      G.techHigh = maxKey(G.techHigh, lastKeyOf(res.items));
      const since = Math.min(...[...want.values()].map((r) => r.created_at || 0)) - PROMPT_DELIVERY_LAG_MS;
      let { items, nextCursor: older } = res;
      for (let n = 1; want.size && older && n < SESSION_EVENTS_LOOKBACK_PAGES
        && !(Date.parse(items[0]?.timestamp) < since); n++) {
        const back = await read(G, { level: 'technical', cursor: older, direction: 'before', limit: SESSION_EVENTS_START_LIMIT });
        if (!back.ok) return fail(G, back);
        scan(back.items);
        ({ items, nextCursor: older } = back);
      }
      G.tech = { cursor: res.afterCursor };
      return true;
    }
    for (let n = 0; n < SESSION_EVENTS_PAGES_PER_READ; n++) {
      const res = await read(G, { level: 'technical', cursor: G.tech.cursor, direction: 'after' });
      if (!res.ok && res.reason === 'invalid_cursor' && !retried) {
        stats.session_events_reanchored = (stats.session_events_reanchored || 0) + 1;
        G.tech = null;
        return readDeliveries(G, [...want.values()], true);
      }
      if (!res.ok) return fail(G, res);
      scan(res.items);
      G.techHigh = maxKey(G.techHigh, lastKeyOf(res.items));
      if (res.afterCursor) G.tech.cursor = res.afterCursor;
      if (res.items.length < EVENTS_PAGE_LIMIT) break;
    }
    return true;
  }

  /**
   * Plain stream: the rows to handle, oldest first, or null after a failure.
   * The cursor moves only once every page of this read was read: a page that
   * fails leaves it where it was, so the next read gets the same rows again.
   * Without a cursor (first read, or one Core no longer accepts): the newest
   * SESSION_EVENTS_START_LIMIT rows, then back up to SESSION_EVENTS_REREAD_PAGES
   * full pages until the rows reach the last row handled (or the earliest
   * delivery). A backlog larger than that is a gap: `gap` is set and the
   * caller shows status only for the group's runs.
   */
  async function readRows(G, retried = false) {
    if (!G.plain?.cursor) {
      const res = await read(G, { level: 'plain', limit: SESSION_EVENTS_START_LIMIT });
      if (!res.ok) return fail(G, res) && null;
      let items = res.items;
      const anchors = groupRuns(G).filter((r) => r._anchor && live(r)).map((r) => r._anchor).sort(cmpKey);
      const floor = G.lastKey || anchors[0] || null;
      const short = () => floor && items.length && cmpKey(keyOf(items[0]), floor) > 0;
      let older = res.nextCursor;
      for (let n = 0; short() && older && n < SESSION_EVENTS_REREAD_PAGES; n++) {
        const back = await read(G, { level: 'plain', cursor: older, direction: 'before', limit: EVENTS_PAGE_LIMIT });
        if (!back.ok) return fail(G, back) && null;
        items = [...back.items, ...items];
        older = back.nextCursor;
      }
      G.plain = { cursor: res.afterCursor };
      return { items, complete: true, gap: Boolean(short() && older) };
    }
    const items = [];
    let cursor = G.plain.cursor;
    let complete = false;
    for (let n = 0; n < SESSION_EVENTS_PAGES_PER_READ; n++) {
      const res = await read(G, { level: 'plain', cursor, direction: 'after' });
      if (!res.ok && res.reason === 'invalid_cursor' && !retried) {
        // Read again from the newest rows back; rows handled are skipped by id.
        stats.session_events_reanchored = (stats.session_events_reanchored || 0) + 1;
        G.plain = null;
        const again = await readRows(G, true);
        return again && { ...again, items: [...items, ...again.items] };
      }
      if (!res.ok) return fail(G, res) && null;
      items.push(...res.items);
      if (res.afterCursor) cursor = res.afterCursor;
      if (res.items.length < EVENTS_PAGE_LIMIT) {
        complete = true;
        break;
      }
    }
    G.plain.cursor = cursor;
    return { items, complete };
  }

  function markSeen(G, id) {
    G.seen.add(id);
    if (G.seen.size > SESSION_EVENTS_SEEN_IDS) G.seen.delete(G.seen.values().next().value);
  }

  function handleRows(G, items, { cap, complete }) {
    const byId = new Map();
    for (const row of [...G.held, ...items]) {
      if (G.seen.has(row.id)) continue;
      if (G.lastKey && cmpKey(keyOf(row), G.lastKey) <= 0) continue;
      byId.set(row.id, row);
    }
    G.held = [];
    const rows = [...byId.values()].sort((a, b) => cmpKey(keyOf(a), keyOf(b)));
    for (const row of rows) {
      if (cap && cmpKey(keyOf(row), cap) > 0) {
        G.held.push(row);
        continue;
      }
      markSeen(G, row.id);
      G.lastKey = keyOf(row);
      handleRow(G, row);
    }
    // Every row up to `upTo` is handled: a run delivered by then enters its turn.
    const upTo = cap || (complete ? null : G.lastKey);
    for (const run of groupRuns(G).filter((r) => isOpen(r) && r._anchor && !r._crossed).sort(byAnchor)) {
      if (!upTo || cmpKey(run._anchor, upTo) <= 0) cross(G, run);
    }
  }

  async function pollGroup(G) {
    G.nextReadAt = now() + SESSION_EVENTS_POLL_MS;
    const waiting = groupRuns(G).filter((r) => isOpen(r) && !r._anchor && r.c4_id != null);
    let cap = null;
    if (waiting.length) {
      if (!(await readDeliveries(G, waiting))) return;
      cap = G.techHigh;
    } else {
      G.tech = null;       // read from the newest rows when a run waits again
    }
    if (!groupRuns(G).some((r) => r._anchor && live(r))) {
      G.failures = 0;
      return;
    }
    const got = await readRows(G);
    if (!got) return;
    G.failures = 0;
    if (got.gap) {
      // Rows between the last one handled and what was read back are missing:
      // steps could go to the wrong run, so the group's runs show status only.
      stats.session_events_gaps = (stats.session_events_gaps || 0) + 1;
      for (const run of groupRuns(G)) {
        if (isOpen(run) && markStatusOnly(run, 'gap')) persist(run);
      }
      throttle.warn('session_events_gap', `session group ${G.name}: more rows than a re-read covers; its runs show status only`);
    }
    handleRows(G, got.items, { cap, complete: got.complete });
  }

  /** Start the reads that are due; a group whose read is still running is skipped. */
  function poll() {
    const t = now();
    const active = new Set();
    for (const run of runs.values()) if (run._group && live(run)) active.add(run._group);
    for (const [name, G] of groups) if (!active.has(name) && !G.reading) groups.delete(name);
    const started = [];
    for (const name of active) {
      const G = groupOf(name);
      if (G.reading) {
        if (t >= G.nextReadAt) stats.session_events_busy = (stats.session_events_busy || 0) + 1;
        continue;
      }
      if (t < G.nextReadAt) continue;
      G.reading = pollGroup(G)
        .catch((err) => throttle.warn('session_events_poll', err?.message || String(err)))
        .finally(() => { G.reading = null; });
      started.push(G.reading);
    }
    return Promise.all(started).then(() => {});
  }

  return {
    runs,
    groups,
    get degraded() { return false; },

    addRun(run) {
      runs.set(run.run_id, run);
    },
    removeRun(runId) {
      runs.delete(runId);
    },
    getRun(id) {
      return runs.get(id);
    },
    openRuns() {
      return [...runs.values()].filter(isOpen);
    },
    /** Open runs, plus runs closed on their reply whose turn has not ended yet. */
    trackedRuns() {
      return [...runs.values()].filter(live);
    },
    closeRun,

    /**
     * C4 accepted the run's message: read the session group it went to (the
     * c4-receive answer). Without one the run can only show its status.
     */
    bindRun(run, group) {
      if (typeof group !== 'string' || !group || /[\u0000-\u001f]/.test(group)) {
        markStatusOnly(run, 'no_session_group');
        run._blind = true;
        throttle.warn('session_events_no_group', `run ${run.run_id}: no session group in the C4 answer; status only`);
        return;
      }
      run.session_group = group;
      run._group = group;
      groupOf(group);
    },

    /** A run left open by the previous openmax process (OPENM-1108): done, as attribution.js. */
    closeLeftoverRun(run) {
      if (!isOpen(run)) return;
      const t = now();
      for (const ev of run.events || []) {
        if (ev.kind !== 'tool' || ev.ended_at != null) continue;
        ev.ended_at = Math.max(t, Number(ev.at) || 0);
        ev.error = false;
        touch(run, t);
        emitter.pushEvent(run, ev);
      }
      closeRun(run, 'done');
    },

    degradeAll() {},
    recover() {},

    /** send.js's claim file for this run exists. */
    noteReplyClaim(runId) {
      const run = runs.get(runId);
      if (run) markReplied(run, 'claim');
    },

    /** send.js's claim for this run is `delivered` (POST 2xx): the run ends now. */
    noteReplyDelivered(runId) {
      return completeOnReply(runs.get(runId), 'claim');
    },

    /**
     * Read every session group that has a run and is due; resolves when the
     * reads started by this call end. Never two reads of one group at a time.
     */
    poll,

    /** Resolves when no read is in flight. */
    async idle() {
      for (;;) {
        const pending = [...groups.values()].map((G) => G.reading).filter(Boolean);
        if (!pending.length) return;
        await Promise.all(pending);
      }
    },

    /** Timers, as attribution.js; a run whose group could never be read waits for its reply. */
    tick() {
      const t = now();
      for (const run of runs.values()) {
        if (!isOpen(run)) {
          if (run._refListed && t - (run.ended_at || 0) >= REPLY_REF_WINDOW_MS) {
            run._refListed = false;
            persist(run);
          }
          continue;
        }
        if (run._awaitNoReply && t - run.turn_ended_at >= NO_REPLY_GRACE_MS) {
          if (run._stopped) {
            closeRun(run, 'failed', 'interrupted');
            continue;
          }
          let skipped = false;
          try { skipped = hasSkip(run) === true; } catch { skipped = false; }
          closeRun(run, 'done', run.ambiguous_reply === true || skipped ? null : 'no_reply');
          continue;
        }
        const notStarted = run.state === 'queued' || run.state === 'created';
        if (notStarted && !run._restartPending && !run._blind
          && t - (run.created_at || 0) >= QUEUED_NO_START_TIMEOUT_MS) {
          closeRun(run, 'done', 'no_reply');
          continue;
        }
        const last = run._lastEventAt || run.created_at;
        if (t - last >= ACTIVE_IDLE_TIMEOUT_MS) {
          if (notStarted) closeRun(run, 'done', 'no_reply');
          else closeRun(run, 'failed', 'interrupted');
        }
      }
    },
  };
}
