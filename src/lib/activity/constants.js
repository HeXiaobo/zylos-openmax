/**
 * Agent activity visibility — shared constants.
 *
 * agent_run schema v3 (taskboard #137 v4): cws-comm and cws-fe do not
 * validate display content (cws-comm checks the frame envelope, and only
 * object / ≤ 16 KiB / agent sender for the stored summary). openmax is the
 * only place that decides what is shown and the only privacy gate (see
 * privacy.js). The enums below are the display contract with cws-fe: fixed UI
 * wording is never sent — the FE maps `category`, `wait_for`, note `code` and
 * `end_reason` keys to its own (i18n) text.
 */

export const SCHEMA_VERSION = 3;

/** Frame envelope states (cws-comm enum). v3 producers send queued → thinking → done | failed. */
export const STATES = Object.freeze(['queued', 'thinking', 'tool', 'done', 'failed']);

/** Display categories of a tool step (FE: icon + process-group title). */
export const CATEGORIES = Object.freeze([
  'command', 'read', 'write', 'edit', 'search_files', 'search_web', 'fetch_web',
  'image', 'delegate', 'kb', 'skill', 'tool',
]);

/**
 * Internal-only categories: a reply send and a wait / poll call are never
 * steps and never counted (decision 6).
 */
export const HIDDEN_CATEGORIES = Object.freeze(['reply', 'waiting']);

/** wait_for keys (running tool step, no real progress): FE maps to text. */
export const WAIT_FOR = Object.freeze({
  command: 'command_result',
  search_web: 'search_results',
  fetch_web: 'page_response',
  delegate: 'subagent_result',
  kb: 'kb_result',
  skill: 'tool_result',
  tool: 'tool_result',
});

/** Note codes. Only merged_turn comes from a run; steps_omitted from compaction. */
export const NOTE_CODES = Object.freeze(['merged_turn', 'steps_omitted']);

/** Run end reasons (summary / terminal frame). */
export const END_REASONS = Object.freeze(['runtime_restarted', 'interrupted', 'no_reply']);

export const DETAIL_TYPES = Object.freeze(['text', 'links', 'output', 'diff', 'children']);

export const RUN_ID_RE = /^r_[0-9a-f]{8}$/;
export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const SOURCE_MESSAGE_ID_RE = /^[0-9]{1,19}$/;
/** One operand of `src/cli/skills.js decline`: a skill_id or skill dir as one shell-safe word (the CLI and the skills-used scan). */
export const SKILL_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

// ── collector ──────────────────────────────────────────────────────────────
export const POLL_INTERVAL_MS = 750;
export const DISCOVERY_INTERVAL_MS = 5_000;
export const DISCOVERY_RETRY_MS = 60_000;
export const READ_CHUNK_BYTES = 1024 * 1024;          // ≤ 1 MiB per file per tick
export const MAX_LINE_BYTES = 4 * 1024 * 1024;        // a longer line is skipped
export const INITIAL_TAIL_BYTES = 2 * 1024 * 1024;    // first look at a log: last 2 MiB
export const MAX_TRACKED_LOGS = 4;
export const DISCOVERY_SLACK_MS = 5_000;
export const UUID_LRU_SIZE = 2_000;
export const MAX_CONSECUTIVE_PARSE_FAILURES = 100;
export const INPUT_HEAD_CHARS = 120;
export const SPILL_READ_BYTES = 8 * 1024;
export const CODEX_SQLITE_TIMEOUT_MS = 1_500;

// ── attribution ────────────────────────────────────────────────────────────
export const NO_REPLY_GRACE_MS = 120_000;
/**
 * OPENM-1831 (AC-14): the platform's stop-all notice, as Core types it into the
 * stopped conversation's session after the Esc, for a stop all only (never a
 * single-run stop). Copies matched:
 *   - cws-core stopall.go stopNoticeTemplate (Chinese, sent today):
 *     "[系统提示] {stopper}在 {HH:MM（UTC）}停止了你在这个会话里当前正在做的事。…"
 *   - stopNoticeTemplateEN (kept for when the notice follows a locale):
 *     "[System note] {stopper} stopped what you were doing in this conversation at {HH:MM (UTC)}. …"
 * Not zylos-core's own default copy ("[System note] The user stopped your
 * current work in this conversation at …"): the Dashboard also sends it for an
 * ordinary interrupt of a busy session, which cancels no queued prompt, so it
 * is no sign of a stop all.
 * Matched on the notice's whole line (marker.stopAllNoticeOf), not on the
 * input head, so a long stopper name cannot push the key phrase out of view.
 */
export const STOP_ALL_NOTICE_RE = /^\[(?:系统提示\] .+?在 .+?停止了你在这个会话里当前正在做的事|System note\] .+? stopped what you were doing in this conversation at )/;
// A notice is one line of at most 500 code points (Core's limit): a longer
// line (UTF-16 units, with margin) is not one. Bounds the scan.
export const STOP_ALL_NOTICE_MAX_CHARS = 1_100;
// One notice is logged several times (enqueue, then absorbed + queued_command,
// or a dequeued user input): those echoes of an enqueued notice act once; a
// pending enqueue is matched with its echoes for at most this long.
export const STOP_ALL_NOTICE_DEDUPE_MS = 10 * 60 * 1000;
/**
 * A run closed on its delivered reply stays selectable for a later reply's
 * reference form until its turn ends, and never longer than this (send.js
 * checks it too: runs/active.json is not rewritten once nothing is open).
 */
export const REPLY_REF_WINDOW_MS = 10 * 60 * 1000;
export const RUNTIME_RESTART_IDLE_MS = 120_000;
// A started run (it entered a runtime turn) with no attributed event for this
// long ends failed / interrupted. An idle cap, not a total-duration cap: every
// attributed event resets it.
export const ACTIVE_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
// A run that never entered a runtime turn (still 'created' / 'queued') ends
// done / no_reply this long after it was registered.
export const QUEUED_NO_START_TIMEOUT_MS = 5 * 60 * 1000;
export const RUN_FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
// Continuation runs (OPENM-1089 ①): after a reply closed the run, later
// visible steps of the same turn open a new run for the same source message —
// at most this many per runtime turn.
export const MAX_CONTINUATIONS_PER_TURN = 10;
// A continuation's live card is held back this long after it opens: post-reply
// bookkeeping (memory notes, session release) that ends the turn within it,
// unanswered, is dropped without any frame — no orphan "done" card above the
// reply. Longer work, or a reply, shows / carries it as before (OPENM-1545:
// 60 s, was 10 s). `activity.continuation_hold_seconds` in config.json
// overrides it (0 … 600 s, above → CONTINUATION_HOLD_MAX_MS, negative or not
// a number → this default; 0 shows it live at once).
export const CONTINUATION_HOLD_MS = 60_000;
export const CONTINUATION_HOLD_MAX_MS = 10 * 60 * 1000;
// A guard-skipped send (runs/<id>.skip, OPENM-1089 ②) explains a log reply
// when send.js wrote the skip file between the send call's start and end as
// the LOG RECORDS date them (not when the collector read them: a backlog may
// delay that arbitrarily), widened by this much for timestamp rounding.
export const REPLY_SKIP_SLACK_MS = 1_000;

// ── session events (multi-session hosts, #497) ─────────────────────────────
// Steps come from Core's per-session-group events API (session-events.js):
// one read per session group with an open run, at most this often; a group
// with no open run is never read.
export const SESSION_EVENTS_POLL_MS = 1_500;
// A failed read is retried after 1.5 s, doubling up to this.
export const SESSION_EVENTS_RETRY_MAX_MS = 60_000;
// Pages (≤ 100 rows each) read per group per poll when there is a backlog.
export const SESSION_EVENTS_PAGES_PER_READ = 5;
// Core's events route is slow (seconds to the first byte on a busy host) and
// its cost grows with the rows of a page. Once a stream has a cursor every
// read asks only for the rows after it; a stream without one (first read of a
// group, or a cursor Core no longer accepts) starts with this many of the
// newest rows and goes back further only until it reaches what it must cover
// (technical: pages of this size, back to the run; plain: see below).
export const SESSION_EVENTS_START_LIMIT = 20;
export const SESSION_EVENTS_LOOKBACK_PAGES = 3;
// The plain stream without a cursor reads back, after its start page, at most
// this many full pages (≤ 100 rows each) to reach the last row it handled; a
// larger backlog is a gap and the group's runs show status only.
export const SESSION_EVENTS_REREAD_PAGES = 4;
// Deadline of one events read, headers and body (the Dashboard client's
// default 5 s stays for every other call). A read still running when the
// next poll is due is not doubled: that group's poll is skipped.
export const SESSION_EVENTS_READ_TIMEOUT_MS = 20_000;
// Event ids kept per group to drop rows seen again after a re-read.
export const SESSION_EVENTS_SEEN_IDS = 2_000;
// Core records a delivery after the runtime reported the prompt for it (about
// half a second later; Core's chat activity pairs them within 2 s).
export const PROMPT_DELIVERY_LAG_MS = 2_000;
// A queued message taken this long before the stop hook it follows was taken
// after that stop (Core workbench/working.js STOP_HOOK_LAG_MS).
export const STOP_HOOK_LAG_MS = 5_000;

// ── emitter ────────────────────────────────────────────────────────────────
export const EMIT_TICK_MS = 250;
export const MERGE_WINDOW_MS = 500;
export const HEARTBEAT_MS = 10_000;
export const TTL_MS = 30_000;
export const MAX_FRAME_EVENTS = 50;                  // steps per frame (server cap 50)
export const MAX_FRAME_BYTES = 15_360;                // server cap 16,384
export const MAX_PENDING_EVENTS = 500;
export const MAX_CONCURRENT_RUNS = 50;
export const MAX_DROPPED = 1_000_000;
export const PROBE_CONFIRM_MS = 2_000;
export const FORBIDDEN_LOCAL_ONLY_AFTER = 10;

// ── text / display caps (plan §3.2 / §3.3) ─────────────────────────────────
export const TEXT_LIMIT = 2_000;                      // thinking body
export const TITLE_LIMIT = 60;                        // step title
export const OBJECT_LIMIT = 60;                       // step object
export const STEP_ID_LIMIT = 32;
export const MAX_STEP_COUNT = 10_000;
export const DETAIL_TEXT_LIMIT = 500;                 // detail.text (code points)
export const LINKS_MAX_ITEMS = 8;
export const LINK_TITLE_LIMIT = 80;
export const LINK_URL_LIMIT = 200;
export const DIFF_PREVIEW_LINES = 40;
export const DIFF_PREVIEW_BYTES = 2 * 1024;
export const CHILDREN_MAX_ITEMS = 10;
export const FRAME_DETAIL_BYTES = 4 * 1024;           // one step's detail on a live frame
export const THINKING_COMPACT_LIMIT = 200;            // compaction level 3
export const AGENT_RUN_LOCAL_BUDGET = 15 * 1024;      // JSON of agent_run itself; server cap 16,384

export const THROTTLED_LOG_INTERVAL_MS = 10_000;
