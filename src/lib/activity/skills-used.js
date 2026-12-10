/**
 * "Skills used this turn" (OPENM-1396, wsb#830 PRD §6.5, tech-plan-delta
 * 11-27 §3.3, route (b)): once a turn of an OpenMax Web DM has ENDED, the
 * plugin reports the skills the turn called to cws-core (K3,
 * skill-usage-contract.js), which projects them onto the turn's first reply.
 * Nothing rides on the reply itself any more.
 *
 * Lifecycle of one turn (all state in <dir>/<source message id>.json, written
 * only by the comm-bridge process; the sender writes <id>.reply):
 *
 *   1. comm-bridge registers every inbound OpenMax Web DM (and DM topic) turn
 *      from a human member (registerSkillTurn) — with the skills the user
 *      picked, possibly none. It records where each recent session log ends,
 *      so the turn is read from there on, never from a tail.
 *   2. the sender (scripts/send.js, send-body.js) records the message id of
 *      the turn's first delivered reply (planFirstReply → <id>.reply, 'wx').
 *   3. a background task (skill-usage-reporter.js) advances the scan of the
 *      session log incrementally (advanceScan, a stored byte offset per log)
 *      until the turn's turn_end, decides the report (resolveTurnOutcome /
 *      finalizeScan / decideReport) and PUTs it; the registration is deleted
 *      after success or give-up.
 *
 * The list must be whole or absent (PRD:「不能把『没记到』显示成『没用到』」):
 * complete only when the turn's turn_end was seen and none of these happened
 * (each adds a reason; complete=false never carries skill ids):
 *   - the runtime is not Claude Code (Codex has no Skill tool);
 *   - another input entered the turn that is not a message of the same
 *     conversation (another conversation or channel, a scheduler / system
 *     input, a spilled message whose conversation is only in its file, a
 *     second `user` input before the turn_end);
 *   - the inbound was merged into another message's turn and is not its lead
 *     (below);
 *   - the turn was interrupted (Claude's「[Request interrupted by user…]」
 *     input or interrupted tool result);
 *   - a log record after the inbound has an unknown shape, does not parse, is
 *     too long to read, or the log was rewritten under the scan;
 *   - a Skill call without a skill name, or a name of a skill of this host
 *     that maps to no skill_id (a name no skill directory here claims — a
 *     Claude Code built-in such as `simplify`, a plugin's `x:y`, a user-level
 *     skill — is not a host skill and is ignored);
 *   - a synchronous subagent call (its log is not read) while a skill the
 *     user picked was not seen used in the main session (PRD v0.3.35 §6.5:
 *     when every picked skill was seen, the turn stays complete; skills only
 *     a subagent used are not listed, a known limitation);
 *   - work deferred past the runtime's turn_end (Bash or a Task / Agent
 *     subagent with run_in_background, a tool result marked isAsync,
 *     Monitor, ScheduleWakeup, CronCreate, Workflow, SendMessage): the turn
 *     that ends is not the end of the work, and a later wake-up's skills are
 *     not read;
 *   - the activity run of the message is status_only, or merged when the
 *     message is not a merged turn's lead (only when activity is on; nothing
 *     here depends on OPENMAX_ACTIVITY otherwise);
 *   - more than 50 distinct skills;
 *   - no turn_end within TURN_END_WAIT_MS.
 *
 * Merged turns (Mia, 12-10): messages of the same conversation batched into
 * one input or queued into the running turn (queued_command / absorbed) are
 * one unit. Every skill of the turn, before and after an insertion, goes to
 * its lead: the earliest of those messages that has a reply — the turn's
 * first message when it was replied, else (REPLY_WAIT_MS after the turn_end)
 * the earliest later one with a reply. The lead is reported as any turn is
 * (its own picks decide `delegated`, its own activity run `status_only`; the
 * run's merged_turn notice is waived); every other message of the turn is
 * incomplete (`merged_input`). Nobody leads when another message of the unit
 * picked a skill the lead did not pick (`merged_picks`): the page compares
 * the list with the lead message's own picks only, and K3 has no field for
 * the union. The first message's registration names the
 * lead and leaves each later one a verdict file (<id>.merged); a later
 * message waits for it at most MERGE_WAIT_MS after its turn_end. Each report
 * carries the message's own source and reply ids. A turn that is incomplete
 * for any other reason (interrupt, deferred work, delegated, unknown record,
 * too many, another conversation's message…) has no lead: all incomplete.
 *
 * A Read, or a Bash read (cat / head / sed …), of the skills/<dir>/SKILL.md of
 * a non-system skill of this host is a use of that skill (PRD v0.3.35 §6.5),
 * listed like a Skill call (a dir that maps to no skill_id: unrecognized_skill).
 *
 * skill_id: a market-installed skill lives in skills/market--<slug>/ with a
 * `.market-managed` file naming its skill_id; any other skill directory is
 * `local:<dir>` (the C-16 location_id). System skills are reported like any
 * other: cws-core filters by the Agent's catalog and stores the names.
 *
 * Which session log: on a multi-session Core the turn runs in its session
 * group's own session, so once comm-bridge knows the group (the forward's
 * result, noteSkillTurnSessionGroup) the scan reads that group's session
 * log(s) (activity-monitor/session-groups/<group>/current-session.json).
 * A pointer counts only once its log has been written since the registration
 * (POINTER_FRESH_SLACK_MS), judged again on every tick: a group's pointer
 * outlives the group (reclaimed group, single-session Core that still names a
 * group), and an idle live session writes its log only once it takes the
 * turn. Until a pointer counts — no group, single-session Core, pointer not
 * readable or stale — the scan reads the newest MAX_TRACKED_LOGS logs, where
 * the one live session is.
 *
 * Never throws into the send path or the bridge.
 */

import fs from 'fs';
import path from 'path';
import { RUNTIME_DIR } from '../session.js';
import { parseClaudeRecord } from './adapters/claude-jsonl.js';
import { encodeProjectDir, readRuntimeName } from './collector.js';
import { endpointSourceMessageId } from './marker.js';
import { createRunStore } from './run-store.js';
import { SOURCE_MESSAGE_ID_RE, MAX_TRACKED_LOGS, MAX_LINE_BYTES } from './constants.js';
import { isSystemSkillDir } from './system-skills.js';

export const SKILLS_USED_DIR = process.env.OPENMAX_SKILLS_USED_DIR || path.join(RUNTIME_DIR, 'skills-used');
export const MAX_SKILLS_USED_IDS = 50;
/** A registration (and its report retries) is kept at most this long. */
export const SKILL_TURN_RETENTION_MS = 24 * 60 * 60 * 1000;
/** No turn_end by then → the turn is reported incomplete. */
export const TURN_END_WAIT_MS = 12 * 60 * 60 * 1000;
/** After the turn_end, how long the first reply's id may still arrive. */
export const REPLY_WAIT_MS = 5 * 60 * 1000;
/**
 * How long a message merged into another message's turn waits, after its own
 * turn_end, for that turn's first message to name the turn's lead.
 */
export const MERGE_WAIT_MS = 3 * REPLY_WAIT_MS;
/** Log bytes one registration reads per tick, all logs together. */
export const SCAN_BYTES_PER_TICK = 4 * 1024 * 1024;
/**
 * Log bytes all registrations together read per reporter tick
 * (skill-usage-reporter.js). A single over-long line may overshoot it once
 * (up to MAX_LINE_BYTES), as for SCAN_BYTES_PER_TICK.
 */
export const SCAN_BYTES_PER_TICK_TOTAL = 8 * 1024 * 1024;
/**
 * A log first seen after the registration (a new session, or an older log
 * written again) is read from this far before its end at first sight, not
 * from its start: the message reached it at most a tick before.
 */
export const NEW_LOG_LOOKBACK_BYTES = 8 * 1024 * 1024;
/**
 * A session group's pointer counts when its log was written at most this long
 * before the registration (or after it): file mtimes are taken from a coarser
 * clock than Date.now(). A reclaimed group's log is far older.
 */
export const POINTER_FRESH_SLACK_MS = 5 * 1000;

const SKILL_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const LOCATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MARKET_PREFIX = 'market--';
const SKILL_MD_HEAD_BYTES = 64 * 1024;
const DELEGATE_TOOLS = new Set(['Agent', 'Task']);
// Work that goes on after the runtime's turn_end (a later wake-up may call
// skills the list would miss): background Bash and subagents, monitors,
// wake-ups, crons, workflows, messages to other agents.
const DEFERRED_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'Workflow', 'SendMessage']);
const defersWork = (ev) => DEFERRED_TOOLS.has(ev.name)
  || ((ev.name === 'Bash' || DELEGATE_TOOLS.has(ev.name)) && ev.input?.run_in_background === true);
// A path to a skill's SKILL.md: <path> and <dir> captured.
const SKILL_MD_RE = /([^\s"'`;|&()<>]*skills\/([^/\s"'`;|&()<>]+)\/SKILL\.md)(?![^\s"'`;|&()<>])/g;
// Commands that print a file's content (not ls / grep -l / edits).
const BASH_READ_VERBS = new Set(['cat', 'head', 'tail', 'sed', 'less', 'more', 'awk', 'bat', 'nl', 'view']);
// Inputs that start or enter a turn (an `enqueue` only queues a message).
const TURN_INPUT_FORMS = new Set(['user', 'queued_command', 'absorbed']);
// Claude Code's own input after an interrupt (Esc / interrupted tool use).
const INTERRUPT_RE = /^\[Request interrupted by user/;

const validMessageId = (id) => typeof id === 'string' && SOURCE_MESSAGE_ID_RE.test(id);
// zylos-core session group (c4-session-group.js parseSessionGroup): namespace[:name].
const SESSION_GROUP_RE = /^[a-z][a-z0-9_-]{0,31}(:[A-Za-z0-9][A-Za-z0-9_.:-]{0,94})?$/;
const SESSION_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const regPath = (dir, id) => path.join(dir, `${id}.json`);
const replyPath = (dir, id) => path.join(dir, `${id}.reply`);
// A merged turn's verdict for one of its later messages, written by the
// registration of the turn's first message (settleMergedHead).
const mergedPath = (dir, id) => path.join(dir, `${id}.merged`);
// The picks of a later message of a merged turn, left behind when its
// registration is dropped, so the first message can still judge them
// (settleMergedHead) whatever order the reporter handles the two in.
const picksPath = (dir, id) => path.join(dir, `${id}.picks`);

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function writeJson(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

// ── session logs ──────────────────────────────────────────────────────────────

function projectDir({ homeDir, zylosDir }) {
  return path.join(homeDir, '.claude/projects', encodeProjectDir(fs.realpathSync(zylosDir)));
}

/** The newest MAX_TRACKED_LOGS session logs: [{ p, size, mtime }]. */
function recentLogs(dirs) {
  const dir = projectDir(dirs);
  return fs.readdirSync(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .map((n) => {
      const p = path.join(dir, n);
      try { const st = fs.statSync(p); return { p, size: st.size, mtime: st.mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .sort((x, y) => y.mtime - x.mtime)
    .slice(0, MAX_TRACKED_LOGS);
}

/**
 * The session log of a session group's current session on a multi-session
 * Core (zylos-core session-group-paths.js: activity-monitor/session-groups/
 * <group>/current-session.json names the session; every group session runs
 * in the zylos dir, so its log is in the same project dir). Null when the
 * pointer or the log is not there.
 */
export function groupSessionLog(group, { homeDir, zylosDir }) {
  try {
    if (typeof group !== 'string' || !SESSION_GROUP_RE.test(group)) return null;
    const pointer = readJson(path.join(zylosDir, 'activity-monitor/session-groups', group, 'current-session.json'));
    const sid = pointer?.sessionId;
    if (typeof sid !== 'string' || !SESSION_ID_RE.test(sid)) return null;
    const p = path.join(projectDir({ homeDir, zylosDir }), `${sid}.jsonl`);
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** Whether a log was written since `since` (POINTER_FRESH_SLACK_MS slack). */
function writtenSince(p, since) {
  try { return fs.statSync(p).mtimeMs >= since - POINTER_FRESH_SLACK_MS; } catch { return false; }
}

// ── registration (comm-bridge) ────────────────────────────────────────────────

/**
 * comm-bridge: register the turn of inbound message `sourceMessageId`, before
 * it is handed to the runtime. Records where each recent session log ends.
 * An existing registration is kept (a redelivery does not restart it). A
 * non-Claude runtime registers only a turn with a selection (nothing could
 * be reported for one without). Returns true when a registration exists
 * afterwards. Never throws.
 */
export function registerSkillTurn({
  sourceMessageId, conversationId, orgId, memberId, selectedSkillIds = [],
  dir = SKILLS_USED_DIR,
  homeDir = process.env.HOME || '/tmp',
  zylosDir = path.join(homeDir, 'zylos'),
  now = Date.now(),
}) {
  try {
    const id = sourceMessageId == null ? '' : String(sourceMessageId);
    if (!validMessageId(id) || typeof conversationId !== 'string' || !conversationId) return false;
    if (typeof orgId !== 'string' || !orgId || typeof memberId !== 'string' || !memberId) return false;
    const selected = Array.isArray(selectedSkillIds) ? selectedSkillIds.filter((s) => typeof s === 'string' && s) : [];
    const runtime = readRuntimeName(zylosDir);
    if (runtime !== 'claude' && selected.length === 0) return false;
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(regPath(dir, id))) return true;
    const logs = {};
    if (runtime === 'claude') {
      try { for (const l of recentLogs({ homeDir, zylosDir })) logs[l.p] = { offset: l.size }; } catch {}
    }
    const reg = {
      v: 2, source_message_id: id, conversation_id: conversationId, org_id: orgId, member_id: memberId,
      registered_at: now, runtime, selected_skill_ids: selected,
      scan: { logs, anchor_log: null, ids: [], reasons: [], ended_at: null, delegated: false },
      report: { attempts: 0, next_at: 0 },
    };
    const fd = fs.openSync(regPath(dir, id), 'wx', 0o600);
    try { fs.writeSync(fd, JSON.stringify(reg)); } finally { fs.closeSync(fd); }
    return true;
  } catch (err) {
    return err?.code === 'EEXIST';
  }
}

/**
 * comm-bridge, after the forward: the session group the turn went to (the
 * full `namespace:name`), so the scan reads that group's session log rather
 * than guessing from the newest logs. Ignored for an invalid group, an
 * unknown registration, or one that already has it. Never throws.
 */
export function noteSkillTurnSessionGroup(sourceMessageId, sessionGroup, { dir = SKILLS_USED_DIR } = {}) {
  try {
    const id = String(sourceMessageId ?? '');
    if (!validMessageId(id) || typeof sessionGroup !== 'string' || !SESSION_GROUP_RE.test(sessionGroup)) return false;
    const reg = readJson(regPath(dir, id));
    if (!reg || reg.session_group) return false;
    reg.session_group = sessionGroup;
    writeJson(regPath(dir, id), reg);
    return true;
  } catch {
    return false;
  }
}

/** Remove a turn's registration, reply record and merged-turn verdict (forward failed, reported, gave up). */
export function dropSkillTurn(sourceMessageId, { dir = SKILLS_USED_DIR } = {}) {
  const id = String(sourceMessageId ?? '');
  if (!validMessageId(id)) return;
  const reg = readJson(regPath(dir, id));
  const picks = reg?.scan?.merged === true && Array.isArray(reg.selected_skill_ids) ? reg.selected_skill_ids : [];
  if (picks.length > 0) { try { writeJson(picksPath(dir, id), { selected_skill_ids: picks }); } catch {} }
  for (const p of [regPath(dir, id), replyPath(dir, id), mergedPath(dir, id)]) {
    try { fs.unlinkSync(p); } catch {}
  }
}

export function readSkillTurn(sourceMessageId, { dir = SKILLS_USED_DIR } = {}) {
  return readJson(regPath(dir, String(sourceMessageId)));
}

export function writeSkillTurn(reg, { dir = SKILLS_USED_DIR } = {}) {
  writeJson(regPath(dir, reg.source_message_id), reg);
}

/** Registered source message ids (in no particular order). */
export function listSkillTurns({ dir = SKILLS_USED_DIR } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => /^[0-9]{1,19}\.json$/.test(n)).map((n) => n.slice(0, -5));
}

/**
 * A message's own picks: from its registration, else from the .picks file its
 * dropped registration left (dropSkillTurn); null when neither is there.
 */
function memberPicks(id, dir) {
  const v = readJson(regPath(dir, id))?.selected_skill_ids ?? readJson(picksPath(dir, id))?.selected_skill_ids;
  return Array.isArray(v) ? v : null;
}

/** Remove .reply / .merged / .picks files whose registration is gone and that are past retention. */
export function sweepOrphans({ dir = SKILLS_USED_DIR, now = Date.now() } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const ext = ['.reply', '.merged', '.picks'].find((e) => n.endsWith(e));
    if (!ext && !n.endsWith('.tmp')) continue;
    // A live registration's files are removed with it (dropSkillTurn), never here.
    if (ext && names.includes(`${n.slice(0, -ext.length)}.json`)) continue;
    const p = path.join(dir, n);
    try { if (now - fs.statSync(p).mtimeMs > SKILL_TURN_RETENTION_MS) fs.unlinkSync(p); } catch {}
  }
}

// ── the first reply (scripts/send.js, send-body.js) ───────────────────────────

/**
 * Plan recording the turn's first reply. Null unless the reply names its
 * inbound message (`|msg:<id>`) and that message's turn is registered for
 * this conversation. settle('ok', messageId) records the delivered reply's
 * message id unless an earlier reply already did ('wx': the first delivered
 * reply wins); any other outcome records nothing, so the next reply may.
 * @returns {null | { settle: (outcome: string, messageId?: string|null) => void }}
 */
export function planFirstReply({ sourceMessageId, convId, dir = SKILLS_USED_DIR }) {
  try {
    const id = sourceMessageId == null ? '' : String(sourceMessageId).trim();
    if (!validMessageId(id) || !convId) return null;
    const reg = readJson(regPath(dir, id));
    if (!reg || reg.conversation_id !== convId) return null;
    if (fs.existsSync(replyPath(dir, id))) return null;
    return {
      settle(outcome, messageId) {
        try {
          const mid = messageId == null ? '' : String(messageId);
          if (outcome !== 'ok' || !validMessageId(mid)) return;
          const fd = fs.openSync(replyPath(dir, id), 'wx', 0o600);
          try { fs.writeSync(fd, JSON.stringify({ reply_message_id: mid, at: Date.now() })); } finally { fs.closeSync(fd); }
        } catch {}
      },
    };
  } catch {
    return null;
  }
}

/**
 * Wrap a card POST (…/interaction-requests) so a delivered card is recorded as
 * the turn's first reply, like a text reply: a card sent before any
 * text is the reply the turn's skills belong to, and the later text is not.
 * Settles on the POST's own success, with the card's message id, so a card
 * the server accepted is recorded even if the caller later refuses the
 * response (e.g. no action_ids). A failed POST records nothing.
 * `firstReply` null → `postFn` unchanged.
 */
export function postRecordingFirstReply(postFn, firstReply) {
  if (!firstReply) return postFn;
  return async (p, body) => {
    const res = await postFn(p, body);
    firstReply.settle('ok', res?.message_id ?? res?.data?.message_id ?? res?.id ?? null);
    return res;
  };
}

export function readFirstReply(sourceMessageId, { dir = SKILLS_USED_DIR } = {}) {
  const r = readJson(replyPath(dir, String(sourceMessageId)));
  return r && validMessageId(r.reply_message_id) ? r.reply_message_id : null;
}

// ── skill name → skill_id ─────────────────────────────────────────────────────

function frontmatterName(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(SKILL_MD_HEAD_BYTES);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (!m) return null;
  const line = /^name:\s*(.+?)\s*$/m.exec(m[1]);
  if (!line) return null;
  const v = line[1].replace(/^(["'])(.*)\1$/, '$2').trim();
  return v || null;
}

function marketSkillId(dirPath) {
  let raw;
  try { raw = fs.readFileSync(path.join(dirPath, '.market-managed'), 'utf8'); } catch { return null; }
  let id = null;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.skill_id === 'string') id = j.skill_id;
  } catch {
    const m = /^\s*skill_id\s*[:=]\s*["']?([^"'\s]+)["']?\s*$/m.exec(raw);
    if (m) id = m[1];
  }
  return id && SKILL_ID_RE.test(id) ? id : null;
}

/**
 * Map every skill directory of `skillsDir` (one level, no dot dirs) to its
 * skill_id, keyed by both its SKILL.md frontmatter `name` and its directory
 * name. A key two skills claim with different ids resolves to nothing, as
 * does a market directory without a readable `.market-managed`. `known`
 * tells whether any skill directory here claims the name at all (a name none
 * claims is not a skill of this host: a Claude Code built-in, a plugin's, a
 * user-level one).
 * `resolveDir` maps a skill directory name alone (a SKILL.md read names the
 * directory, not the skill).
 * @returns {{ resolve: (name: string) => string|null, resolveDir: (dir: string) => string|null,
 *   known: (name: string) => boolean }}
 */
export function buildSkillIdMap({ skillsDir }) {
  const byKey = new Map();
  const byDir = new Map();
  const put = (key, id) => {
    if (!key) return;
    if (byKey.has(key) && byKey.get(key) !== id) byKey.set(key, null);
    else byKey.set(key, id);
  };
  let names = [];
  try { names = fs.readdirSync(skillsDir); } catch {}
  for (const dir of names) {
    if (dir.startsWith('.')) continue;
    const p = path.join(skillsDir, dir);
    try { if (!fs.statSync(p).isDirectory()) continue; } catch { continue; }
    const md = path.join(p, 'SKILL.md');
    if (!fs.existsSync(md)) continue;
    let id = null;
    if (dir.startsWith(MARKET_PREFIX)) id = marketSkillId(p);
    else if (LOCATION_ID_RE.test(dir)) id = `local:${dir}`;
    put(dir, id);
    put(frontmatterName(md), id);
    byDir.set(dir, id);
  }
  return {
    resolve: (name) => (typeof name === 'string' && byKey.get(name)) || null,
    resolveDir: (dir) => (typeof dir === 'string' && byDir.get(dir)) || null,
    known: (name) => typeof name === 'string' && byKey.has(name),
  };
}

// ── the turn, from the runtime log (incremental) ──────────────────────────────

function segmentNamesSource(seg, sourceMessageId) {
  const ctx = seg?.ctx || {};
  if (ctx.sourceMessageId === sourceMessageId) return true;
  const rv = ctx.replyVia;
  return !!rv && rv.channel === 'openmax' && endpointSourceMessageId(rv.endpoint) === sourceMessageId;
}

const namesSource = (ev, id) => ev?.t === 'input' && Array.isArray(ev.segments) && ev.segments.some((s) => segmentNamesSource(s, id));

/**
 * The message id of a segment from the turn's own conversation (its
 * message-context names `conversationId` and its reply-via line is openmax),
 * else null: another conversation or channel, a scheduler / system input, or a
 * spilled message (its conversation is only in the spill file).
 */
function sameConversationMessage(seg, conversationId) {
  const ctx = seg?.ctx || {};
  if (!conversationId || ctx.spillConvId != null || ctx.convAttr !== conversationId) return null;
  const rv = ctx.replyVia;
  if (!rv || rv.channel !== 'openmax') return null;
  const id = ctx.sourceMessageId || endpointSourceMessageId(rv.endpoint);
  return validMessageId(id) ? id : null;
}

const inputSegments = (ev) => (Array.isArray(ev.segments) && ev.segments.length ? ev.segments : [{ head: ev.head, ctx: ev.ctx }]);

/**
 * Feed parsed log events (claude-jsonl.js shapes, `{t:'unknown'}` for a record
 * that did not parse) into a turn's scan state, in log order. Mutates and
 * returns `scan`: { anchored, ids, reasons, ended, delegated, members, merged }.
 * Events before the anchor (an input of a turn-starting form naming the
 * message) are skipped; the turn_end after it ends the turn and the rest is
 * ignored. An input naming the message again before that restarts the turn (a
 * redelivery).
 * Merged turns (PRD §6.5, Mia 12-10): messages of the same conversation
 * (`conversationId`) batched into one input or queued into the running turn
 * (queued_command / absorbed) make one unit with the turn. The turn's first
 * message (first segment of the turn-starting `user` input) records the later
 * ones in `members`, in order, and keeps every skill of the turn; a later one
 * is `merged` (its outcome comes from the first message's verdict,
 * settleMergedHead). Any other input in the turn — another conversation, a
 * spilled message, a scheduler / system input, a second `user` input — is
 * `merged_input` (the whole turn incomplete).
 * `known(name)` (buildSkillIdMap): whether an unresolved Skill name is a skill
 * of this host at all; without it every unresolved name counts.
 * `isLocalSkillMd(path)`: whether a SKILL.md path read is one of this host's
 * skills dir; without it every such path counts. `resolveDir(dir)` maps the
 * directory of a SKILL.md read to its skill_id (default: `resolve`).
 * A synchronous subagent call only sets `delegated`; finalizeScan decides
 * whether it makes the turn incomplete (a picked skill not seen in the main
 * session). A background one (run_in_background, or a result marked isAsync)
 * is `deferred_work`, as background Bash is.
 * @returns {{ consumed: number }} events used up to and including the turn_end
 */
export function feedTurnEvents(scan, events, {
  sourceMessageId, conversationId, resolve, resolveDir = resolve, known = () => true, isLocalSkillMd = () => true,
}) {
  const why = (r) => { if (!scan.reasons.includes(r)) scan.reasons.push(r); };
  // Another message in the turn: one of this conversation joins the unit, anything else spoils it.
  const joins = (seg) => {
    const id = sameConversationMessage(seg, conversationId);
    if (!id) { why('merged_input'); return; }
    if (id === sourceMessageId || scan.merged) return;
    if (!(scan.members ||= []).includes(id)) scan.members.push(id);
  };
  let i = 0;
  for (; i < events.length && !scan.ended; i++) {
    const ev = events[i];
    if (namesSource(ev, sourceMessageId) && TURN_INPUT_FORMS.has(ev.form)) {
      scan.anchored = true;
      scan.ids = [];
      scan.reasons = [];
      scan.delegated = false;
      scan.members = [];
      const segs = inputSegments(ev);
      const self = segs.findIndex((s) => segmentNamesSource(s, sourceMessageId));
      // Queued into a running turn, or batched behind another message.
      scan.merged = ev.form !== 'user' || self > 0;
      segs.forEach((seg, k) => { if (k !== self) joins(seg); });
      continue;
    }
    if (!scan.anchored) continue;
    if (!ev || ev.t === 'unknown') { why('unknown_record'); continue; }
    if (ev.t === 'input') {
      if (!TURN_INPUT_FORMS.has(ev.form)) continue;
      if (INTERRUPT_RE.test(ev.head || '')) { why('interrupted'); continue; }
      // A `user` input is a turn boundary the log did not close with a turn_end.
      if (ev.form === 'user') { why('merged_input'); continue; }
      inputSegments(ev).forEach(joins);
      continue;
    }
    if (ev.t === 'turn_end') {
      // Codex-shaped turn_end only (codex-rollout.js); the Claude adapter's
      // turn_end has no flag, its interrupts are the input / tool result above.
      if (ev.interrupted === true) why('interrupted');
      scan.ended = true;
      continue;
    }
    if (ev.t === 'tool_end') {
      if (ev.isError && INTERRUPT_RE.test(ev.result?.text || '')) why('interrupted');
      // A call the runtime ran asynchronously (a background subagent's
      // toolUseResult.isAsync): it finishes after the turn_end.
      if (ev.result?.meta?.isAsync === true) why('deferred_work');
      continue;
    }
    if (ev.t !== 'tool_start') continue;
    if (ev.name === 'Skill') {
      const name = ev.input?.skill;
      if (typeof name !== 'string' || !name.trim()) { why('unrecognized_invocation'); continue; }
      const id = resolve(name.trim());
      if (!id) {
        // Not a skill of this host (built-in, plugin `x:y`, user-level): not
        // reportable, and it does not make the list less whole.
        if (name.includes(':') || !known(name.trim())) continue;
        why('unrecognized_skill');
        continue;
      }
      if (!scan.ids.includes(id)) scan.ids.push(id);
      continue;
    }
    if (defersWork(ev)) { why('deferred_work'); continue; }
    // A synchronous subagent: finalizeScan decides (PRD v0.3.35 §6.5).
    if (DELEGATE_TOOLS.has(ev.name)) { scan.delegated = true; continue; }
    // A direct read of a non-system skill's SKILL.md is a use of that skill.
    for (const dir of skillFilesRead(ev, isLocalSkillMd)) {
      if (isSystemSkillDir(dir)) continue;
      const id = resolveDir(dir);
      if (!id) { why('unrecognized_skill'); continue; }
      if (!scan.ids.includes(id)) scan.ids.push(id);
    }
  }
  return { consumed: i };
}

// A heredoc operator and its delimiter (quoted, unquoted or `\`-escaped).
const HEREDOC_OP_RE = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"`]+))/;

/**
 * Split a shell command into simple commands at `;` `&&` `||` `|` `&`, newlines,
 * `(` `)` `$(` and backticks, outside quotes (and at `$(` `)` and backticks
 * inside double quotes). A heredoc's body (the lines after the line that opens
 * it, through its terminator line — leading tabs stripped for `<<-`; several
 * on one line in order) is not commands and is skipped; parsing resumes after
 * the terminator. An unterminated body runs to the end.
 */

export function splitShellCommands(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  const heredocs = []; // opened on the current line, bodies not yet skipped
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      else if (q === '"' && ('`)'.includes(c) || (c === '$' && cmd[i + 1] === '('))) {
        // Command substitution inside double quotes runs a command too.
        if (c === '$') i++;
        push();
        continue;
      }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '\\' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
    if (c === '<' && cmd.startsWith('<<<', i)) { cur += '<<<'; i += 2; continue; }
    if (c === '<' && cmd[i + 1] === '<') {
      // A heredoc (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<-EOF`): its
      // body starts on the next line; a here-string `<<<` is not one.
      const m = HEREDOC_OP_RE.exec(cmd.slice(i));
      if (m) {
        heredocs.push({ strip: m[1] === '-', delim: m[2] ?? m[3] ?? m[4] });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === '\n') {
      push();
      // Skip each pending heredoc's body, through its terminator line, in order.
      for (const { strip, delim } of heredocs.splice(0)) {
        while (i < cmd.length) {
          const end = cmd.indexOf('\n', i + 1);
          const lineText = cmd.slice(i + 1, end === -1 ? cmd.length : end);
          i = end === -1 ? cmd.length : end;
          if ((strip ? lineText.replace(/^\t+/, '') : lineText) === delim) break;
        }
      }
      continue;
    }
    // `2>&1` / `&>f` are redirections, not a background `&`.
    const redirectAmp = c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>');
    if ((';&|()`'.includes(c) && !redirectAmp) || (c === '$' && cmd[i + 1] === '(')) {
      if (c === '$') i++;
      push();
      continue;
    }
    cur += c;
  }
  push();
  return out;
}

/**
 * The text of a Bash command whose files a read verb prints: for each simple
 * command whose verb (after `VAR=…` / `sudo`) is a read verb, its arguments
 * without output redirection targets (`> f`, `2>>f`; `<f` is kept). So a
 * write is not a read: `cat > SKILL.md <<'EOF'` (create-skill's way of
 * writing a skill — the redirect target is dropped and the heredoc body is
 * skipped through its terminator, splitShellCommands) and an in-place edit (`-i…`,
 * `--in-place`: `sed -i`, the whole simple command is skipped).
 */
function bashReadArgs(command) {
  const out = [];
  for (const simple of splitShellCommands(command)) {
    const words = simple.split(/\s+/);
    let k = 0;
    while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]) || words[k] === 'sudo' || words[k] === 'command')) k++;
    if (!BASH_READ_VERBS.has(words[k])) continue;
    const args = words.slice(k + 1);
    if (args.some((a) => /^-i/.test(a) || a === '--in-place' || a.startsWith('--in-place='))) continue;
    out.push(args.join(' ').replace(/\d*>>?&?\s*\S*/g, ' '));
  }
  return out;
}

/**
 * Expand a path as the runtime's shell would see it (`~`, `$HOME`, relative
 * to the zylos dir, where the runtime runs) and tell whether it names a
 * <skillsDir>/<dir>/SKILL.md of this host.
 */
function isHostSkillMd(raw, { homeDir, zylosDir, skillsDir }) {
  let p = raw.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, homeDir);
  if (!path.isAbsolute(p)) p = path.join(zylosDir, p);
  const parent = path.dirname(path.dirname(path.normalize(p)));
  if (parent === path.normalize(skillsDir)) return true;
  try { return fs.realpathSync(parent) === fs.realpathSync(skillsDir); } catch { return false; }
}

/**
 * Skill dirs whose SKILL.md this tool call reads (Read, or a Bash read),
 * kept only where `isLocal(path)` (a SKILL.md of this host's skills dir).
 * Only Read and Bash reads count; Grep / Glob / Edit / writes and the like
 * are not a use, nor is a SKILL.md outside this host's skills dir (a cloned
 * repo, a user-level skill). The caller skips system skills
 * (system-skills.js — the runtime reads comm-bridge's before its first send,
 * Memory Sync reads zylos-memory's); create-skill is not a system skill (PRD
 * §6.7 lists it), so reading its SKILL.md is a use of it.
 */
function skillFilesRead(ev, isLocal) {
  let texts = [];
  if (ev.name === 'Read') texts = [ev.input?.file_path];
  else if (ev.name === 'Bash' && typeof ev.input?.command === 'string') texts = bashReadArgs(ev.input.command);
  const dirs = [];
  for (const t of texts) {
    if (typeof t !== 'string') continue;
    for (const m of t.matchAll(SKILL_MD_RE)) if (isLocal(m[1])) dirs.push(m[2]);
  }
  return dirs;
}

function parseLine(line, sessionId) {
  let rec;
  try { rec = JSON.parse(line); } catch { return [{ t: 'unknown' }]; }
  const res = parseClaudeRecord(rec, { sessionId });
  return res.status === 'unknown' ? [{ t: 'unknown' }] : res.events;
}

function readRange(file, start, len) {
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  let n;
  try { n = fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
  return buf.subarray(0, n);
}

/**
 * Read whole lines of one log from `cur.offset`, at most `budget` bytes (or,
 * with `allowLong`, a single line longer than that up to MAX_LINE_BYTES). Advances `cur` past what it returns.
 * A longer line is skipped (cur.skipping until its newline) and reported as
 * one unknown record. A partial last line is left for the next tick.
 * @returns {{ lines: string[], bytes: number, skippedLine: boolean }}
 */
function readLines(file, cur, budget, size, { allowLong = true } = {}) {
  const out = { lines: [], bytes: 0, skippedLine: false };
  if (cur.offset >= size) return out;
  if (cur.skipping) {
    const chunk = readRange(file, cur.offset, Math.min(budget, size - cur.offset));
    const nl = chunk.indexOf(0x0a);
    out.bytes = nl === -1 ? chunk.length : nl + 1;
    cur.offset += out.bytes;
    if (nl !== -1) { cur.skipping = false; out.skippedLine = true; }
    return out;
  }
  let len = Math.min(budget, size - cur.offset);
  let chunk = readRange(file, cur.offset, len);
  let nl = chunk.lastIndexOf(0x0a);
  if (nl === -1 && len < size - cur.offset) {
    // The next line is longer than what is left of the budget: stop for this
    // tick, unless nothing was read yet — then read that one line, up to the
    // line limit.
    if (!allowLong) return out;
    len = Math.min(MAX_LINE_BYTES, size - cur.offset);
    chunk = readRange(file, cur.offset, len);
    nl = chunk.indexOf(0x0a);
    if (nl === -1) {
      if (len < MAX_LINE_BYTES) return out; // still being written
      cur.skipping = true;
      cur.offset += chunk.length;
      out.bytes = chunk.length;
      return out;
    }
  }
  if (nl === -1) return out; // partial line at the end of the log
  out.lines = chunk.subarray(0, nl).toString('utf8').split('\n');
  out.bytes = nl + 1;
  cur.offset += nl + 1;
  return out;
}

/**
 * Advance a registration's scan by at most `budget` log bytes. Reads only
 * past the stored offsets: the logs that existed at registration from where
 * they ended then; a log first seen later from NEW_LOG_LOOKBACK_BYTES before
 * its end; once the inbound is found, only that log. Which logs: once the
 * turn's session group (reg.session_group) has a pointer whose log was
 * written since the registration, that group's session logs only — every
 * such session the pointer named since (scan.group_logs); until then the
 * newest MAX_TRACKED_LOGS. Mutates `reg.scan`.
 * @returns {{ ended: boolean, bytes: number }}
 */
export function advanceScan(reg, {
  homeDir = process.env.HOME || '/tmp',
  zylosDir = path.join(homeDir, 'zylos'),
  skillsDir = path.join(zylosDir, '.claude/skills'),
  budget = SCAN_BYTES_PER_TICK,
  now = Date.now(),
  dir = SKILLS_USED_DIR,
} = {}) {
  const scan = reg.scan;
  if (scan.ended_at) return { ended: true, bytes: 0 };
  if (now - reg.registered_at > TURN_END_WAIT_MS) {
    addReason(scan, 'turn_end_not_seen');
    scan.ended_at = now;
    return { ended: true, bytes: 0 };
  }
  if (reg.runtime !== 'claude') {
    scan.reasons = ['runtime_unsupported'];
    scan.ended_at = now;
    return { ended: true, bytes: 0 };
  }
  let bytes = 0;
  let resolver = null;
  const map = () => (resolver ||= buildSkillIdMap({ skillsDir }));
  const resolve = (name) => map().resolve(name);
  const resolveDir = (dir) => map().resolveDir(dir);
  const known = (name) => map().known(name);
  const isLocalSkillMd = (p) => isHostSkillMd(p, { homeDir, zylosDir, skillsDir });
  const firstSight = (size) => ({ offset: Math.max(0, size - NEW_LOG_LOOKBACK_BYTES), skipping: size > NEW_LOG_LOOKBACK_BYTES });
  try {
    let files;
    if (scan.anchor_log) {
      files = [scan.anchor_log];
    } else {
      const groupLog = reg.session_group ? groupSessionLog(reg.session_group, { homeDir, zylosDir }) : null;
      // Judged on every tick: a stale pointer (reclaimed group, single-session
      // Core) is not trusted, and an idle live session counts from the tick
      // its log is first written after the registration.
      if (groupLog && !(scan.group_logs || []).includes(groupLog) && writtenSince(groupLog, reg.registered_at)) {
        (scan.group_logs ||= []).push(groupLog);
      }
      if (scan.group_logs?.length) {
        // The group's own session(s): other logs are other groups' sessions.
        for (const p of Object.keys(scan.logs)) if (!scan.group_logs.includes(p)) delete scan.logs[p];
        for (const p of scan.group_logs) {
          if (scan.logs[p]) continue;
          try { scan.logs[p] = firstSight(fs.statSync(p).size); } catch {}
        }
      } else {
        // No group (single-session Core), or its pointer not readable or not
        // (yet) written since the registration.
        for (const l of recentLogs({ homeDir, zylosDir })) {
          if (!scan.logs[l.p]) scan.logs[l.p] = firstSight(l.size);
        }
      }
      files = Object.keys(scan.logs);
    }
    for (const file of files) {
      const cur = scan.logs[file];
      let size;
      try { size = fs.statSync(file).size; } catch { continue; }
      if (size < cur.offset) {
        // Rewritten under us: what was read can no longer be trusted.
        if (scan.anchor_log === file) { addReason(scan, 'log_rewritten'); scan.ended_at = now; return { ended: true, bytes }; }
        cur.offset = 0;
        cur.skipping = false;
      }
      const sessionId = path.basename(file, '.jsonl');
      while (bytes < budget && cur.offset < size) {
        const { lines, bytes: n, skippedLine } = readLines(file, cur, budget - bytes, size, { allowLong: bytes === 0 });
        if (n === 0) break;
        bytes += n;
        const state = {
          anchored: scan.anchor_log === file, ids: scan.ids, reasons: scan.reasons, ended: false, delegated: scan.delegated === true,
          members: scan.members || [], merged: scan.merged === true,
        };
        if (skippedLine && state.anchored) addReason(scan, 'unknown_record');
        let consumedBytes = 0;
        for (const line of lines) {
          consumedBytes += Buffer.byteLength(line, 'utf8') + 1;
          if (!line.trim()) continue;
          const wasAnchored = state.anchored;
          feedTurnEvents(state, parseLine(line, sessionId), {
            sourceMessageId: reg.source_message_id, conversationId: reg.conversation_id, resolve, resolveDir, known, isLocalSkillMd,
          });
          if (state.anchored && !wasAnchored) {
            // Found: the other logs are not read again.
            scan.anchor_log = file;
            for (const p of Object.keys(scan.logs)) if (p !== file) delete scan.logs[p];
          }
          if (state.ended) {
            // Leave the offset just past the turn_end line.
            cur.offset -= n - consumedBytes;
            break;
          }
        }
        scan.ids = state.ids;
        scan.reasons = state.reasons;
        scan.delegated = state.delegated;
        scan.members = state.members;
        scan.merged = state.merged;
        // Each later message's picks are kept in the first message's scan as it
        // joins, so settling the turn never needs its registration later.
        for (const m of scan.members) {
          if (scan.member_picks?.[m]) continue;
          const picks = memberPicks(m, dir);
          if (picks) (scan.member_picks ||= {})[m] = picks;
        }
        if (state.ended) { scan.ended_at = now; return { ended: true, bytes }; }
      }
      if (scan.anchor_log) break;
      if (bytes >= budget) break;
    }
  } catch {
    // An unreadable project dir is retried on the next tick.
  }
  return { ended: false, bytes };
}

function addReason(scan, r) {
  if (!scan.reasons.includes(r)) scan.reasons.push(r);
}

/**
 * Degrade on the activity run of this message, when there is one. A merged
 * turn's lead (`waiveMergedTurn`) ignores the run's merged_turn notice: the
 * scan has already checked that every message merged in is of the same
 * conversation.
 */
export function activityReasons({ runStore = createRunStore(), convId, sourceMessageId, waiveMergedTurn = false }) {
  const out = [];
  try {
    const ids = runStore.readActive()?.by_conversation?.[convId];
    if (!Array.isArray(ids)) return out;
    for (const id of ids) {
      const run = runStore.readRun(id);
      if (!run || String(run.source_message_id) !== sourceMessageId) continue;
      if (run.status_only === true && !out.includes('status_only')) out.push('status_only');
      if (waiveMergedTurn) continue;
      if ((run.events || []).some((e) => e?.kind === 'notice' && e.code === 'merged_turn') && !out.includes('merged_turn')) out.push('merged_turn');
    }
  } catch {}
  return out;
}

/**
 * The outcome of an ended turn: complete only with no reasons; an incomplete
 * one carries no skill ids. A turn that called a subagent is incomplete
 * (`delegated`) only when a skill the user picked was not seen used in the
 * main session (the subagent may have used it; its log is not read).
 * A message merged into another message's turn (`scan.merged`) is incomplete
 * (`merged_input`) unless that turn's verdict names it the lead (`verdict`,
 * readMergedVerdict): then the turn's skills and reasons are the verdict's,
 * checked against this message's own picks and activity run.
 * @returns {{ complete: boolean, skillIds: string[], reasons: string[] }}
 */
export function finalizeScan(reg, { runStore, verdict } = {}) {
  const scan = reg.scan;
  const lead = scan.merged === true && verdict?.lead === true;
  const turn = lead ? verdict : scan;
  const ids = Array.isArray(turn.ids) ? turn.ids : [];
  const reasons = [...(Array.isArray(turn.reasons) ? turn.reasons : [])];
  if (scan.merged === true && !lead && !reasons.includes('merged_input')) reasons.push('merged_input');
  if (scan.merged !== true && scan.merged_reason && !reasons.includes(scan.merged_reason)) reasons.push(scan.merged_reason);
  if (reg.runtime === 'claude') {
    const waiveMergedTurn = lead || (scan.merged !== true && (scan.members || []).length > 0);
    for (const r of activityReasons({
      ...(runStore ? { runStore } : {}), convId: reg.conversation_id, sourceMessageId: reg.source_message_id, waiveMergedTurn,
    })) {
      if (!reasons.includes(r)) reasons.push(r);
    }
    if (ids.length > MAX_SKILLS_USED_IDS && !reasons.includes('too_many')) reasons.push('too_many');
    const picked = reg.selected_skill_ids || [];
    if (turn.delegated === true && picked.some((id) => !ids.includes(id)) && !reasons.includes('delegated')) {
      reasons.push('delegated');
    }
  }
  const complete = reasons.length === 0;
  return { complete, skillIds: complete ? [...ids] : [], reasons };
}

// ── merged turns: which message the turn's skills belong to ───────────────────

export function readMergedVerdict(sourceMessageId, { dir = SKILLS_USED_DIR } = {}) {
  const v = readJson(mergedPath(dir, String(sourceMessageId)));
  return v && typeof v === 'object' && typeof v.lead === 'boolean' ? v : null;
}

const olderId = (a, b) => a.length < b.length || (a.length === b.length && a < b);

/**
 * Whether a registration may still name `reg` (a merged message) the lead of
 * its turn: an earlier message of the same conversation whose scan already
 * lists it, or that has not ended yet (it may not have read that far).
 */
function mayStillLead(reg, dir) {
  const id = reg.source_message_id;
  for (const other of listSkillTurns({ dir })) {
    if (other === id || !olderId(other, id)) continue;
    const o = readSkillTurn(other, { dir });
    if (!o?.scan || o.conversation_id !== reg.conversation_id) continue;
    if ((o.scan.members || []).includes(id) || !o.scan.ended_at) return true;
  }
  return false;
}

/**
 * The first message of a merged turn names the lead once the replies are
 * known: itself when it has a reply, else (REPLY_WAIT_MS after the turn_end)
 * the earliest later message with one. Each later message that is registered
 * gets a verdict file (lead or not); the lead's carries the turn's skills and
 * reasons. When another message of the unit picked a skill the lead did not
 * pick, nobody leads and the first message is incomplete (`merged_picks`).
 * A turn already incomplete needs no reply: nobody leads it. Written
 * once (scan.merged_settled).
 * @returns {boolean} false while the lead cannot be named yet
 */
function settleMergedHead(reg, { dir, now }) {
  const scan = reg.scan;
  if (scan.merged_settled) return true;
  const turnReasons = [...scan.reasons];
  if (scan.ids.length > MAX_SKILLS_USED_IDS) turnReasons.push('too_many');
  let lead = null;
  if (turnReasons.length === 0) {
    if (readFirstReply(reg.source_message_id, { dir })) {
      lead = reg.source_message_id;
    } else {
      if (now - scan.ended_at < REPLY_WAIT_MS) return false;
      lead = scan.members.find((m) => readFirstReply(m, { dir })) || null;
    }
  }
  // Every pick of the unit must be one the lead itself picked: the page compares
  // the lead's list with the lead message's own picks only (K3 has no field for
  // the union), so another message's extra pick would be shown wrongly — no lead.
  if (lead) {
    const picksOf = (id) => (id === reg.source_message_id ? reg.selected_skill_ids : scan.member_picks?.[id] || memberPicks(id, dir)) || [];
    const own = picksOf(lead);
    if ([reg.source_message_id, ...scan.members].some((id) => picksOf(id).some((k) => !own.includes(k)))) {
      lead = null;
      scan.merged_reason = 'merged_picks';
    }
  }
  for (const m of scan.members) {
    if (!fs.existsSync(regPath(dir, m))) continue;
    const verdict = m === lead
      ? { lead: true, head: reg.source_message_id, ids: [...scan.ids], reasons: [], delegated: scan.delegated === true }
      : { lead: false, head: reg.source_message_id };
    try { writeJson(mergedPath(dir, m), verdict); } catch { return false; }
  }
  scan.merged_settled = true;
  try { writeSkillTurn(reg, { dir }); } catch {}
  return true;
}

/**
 * The outcome of an ended turn, or 'wait' while a merged turn's lead is not
 * known yet. The first message of a merged turn (scan.members) first names
 * the lead (settleMergedHead); a message merged into another's turn waits for
 * that verdict while a registration may still give it (at most MERGE_WAIT_MS
 * after its own turn_end), then is the lead or incomplete. Any other turn:
 * finalizeScan as is.
 * @returns {{ action: 'wait' } | { action: 'go', outcome: { complete, skillIds, reasons } }}
 */
export function resolveTurnOutcome(reg, { dir = SKILLS_USED_DIR, now = Date.now(), runStore } = {}) {
  const scan = reg.scan;
  const opts = runStore ? { runStore } : {};
  if (scan.ended_at && reg.runtime === 'claude') {
    if (scan.merged === true) {
      const verdict = readMergedVerdict(reg.source_message_id, { dir });
      // A reason of its own (e.g. another conversation's message next to it) spoils the whole turn: no lead to wait for.
      if (!verdict && scan.reasons.length === 0 && now - scan.ended_at < MERGE_WAIT_MS && mayStillLead(reg, dir)) return { action: 'wait' };
      return { action: 'go', outcome: finalizeScan(reg, { ...opts, verdict }) };
    }
    if ((scan.members || []).length > 0 && !settleMergedHead(reg, { dir, now })) return { action: 'wait' };
  }
  return { action: 'go', outcome: finalizeScan(reg, opts) };
}

/**
 * What to do with a registration now. Pure.
 *   { action: 'wait' }                      turn not over, or reply id not yet known
 *   { action: 'drop', why }                 nothing to report (deleted)
 *   { action: 'report', complete, skillIds, replyMessageId, reasons }
 * Rules: no Web reply → nothing; no selection and (incomplete or no skill
 * called) → nothing (the UI would show nothing either way; an incomplete
 * no-selection turn is dropped as soon as a reason appears, before its
 * turn_end); otherwise report once the turn has ended.
 */
export function decideReport({ reg, outcome, replyMessageId, now = Date.now() }) {
  const selected = (reg.selected_skill_ids || []).length > 0;
  // Without a selection an incomplete turn shows nothing: stop reading early.
  if (!selected && reg.scan.reasons.length > 0) return { action: 'drop', why: 'incomplete_no_selection' };
  if (!reg.scan.ended_at) return { action: 'wait' };
  if (!selected && (!outcome.complete || outcome.skillIds.length === 0)) {
    return { action: 'drop', why: outcome.complete ? 'no_skills' : 'incomplete_no_selection' };
  }
  if (!replyMessageId) {
    // Codex: the end of its turn is not read here, so its reply may come late.
    const waitMs = reg.runtime === 'claude' ? REPLY_WAIT_MS : SKILL_TURN_RETENTION_MS;
    if (now - reg.scan.ended_at < waitMs) return { action: 'wait' };
    return { action: 'drop', why: 'no_reply' };
  }
  return { action: 'report', complete: outcome.complete, skillIds: outcome.skillIds, replyMessageId, reasons: outcome.reasons };
}
