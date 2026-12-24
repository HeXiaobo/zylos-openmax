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
 *      after success or give-up — except a turn left with background work, which is followed
 *      after its first report and may be re-reported once (OPENM-1734, see
 *      "follow-up after background work" below).
 *
 * The list must be whole or absent (PRD:「不能把『没记到』显示成『没用到』」):
 * complete only when the turn's turn_end was seen and none of these happened
 * (each adds a reason; complete=false never carries skill ids):
 *   - the runtime is not Claude Code (Codex has no Skill tool);
 *   - another input entered the turn that is not a message of the same
 *     conversation (another conversation or channel, a scheduler / system
 *     input, a spilled message whose spill file does not name this
 *     conversation or cannot be read,
 *     another task's wake-up, a second `user` input before the turn_end);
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
 *     or a Bash moved to the background, Monitor, ScheduleWakeup,
 *     CronCreate, Workflow, SendMessage): the turn that ends is not the end
 *     of the work. The wake-up turns of background Bash / subagent calls are
 *     read afterwards and may make the record complete (OPENM-1734);
 *   - the activity run of the message is status_only for a reason other than
 *     a missing groups.read grant, or merged when the message is not a merged
 *     turn's lead. Another input in the turn
 *     (merged) is waived when the whole turn, read from its start, used no
 *     skill at all (PRD v0.3.37 §6.5 ③) — never for a message merged into
 *     another message's turn (Mia 12-10);
 *   - more than 50 distinct skills;
 *   - no turn_end within TURN_END_WAIT_MS;
 *   - a skill the user picked was not used this turn but may still be in the
 *     session's context from an earlier turn (`skill_in_context`, below).
 *
 * A picked skill already in context (PRD v0.3.43 §6.5, Mia 12-15): the Agent
 * may answer from a skill it loaded in an earlier turn of the same session
 * without loading it again (天气查询 called at 16:26, asked again at 16:59).
 * So for each skill the user picked, "not used this turn" is only a definite
 * 「这次没用到」 when the skill was NOT loaded earlier in the same session log:
 *   1. loaded earlier, used this turn       → used (listed);
 *   2. loaded earlier, not used this turn   → incomplete, `skill_in_context`;
 *   3. not loaded earlier, not used         → not used (complete);
 *   4. not loaded earlier, used this turn   → used (listed).
 * "Loaded" is what applyWorkEvent counts as a use (a Skill call, a read of
 * a skill's file, a run of its script; no 「不适用」 decline applied, below),
 * in the anchored log before the anchor; the main session only
 * (sidechain records are filtered out by the adapter). Skills the user did
 * not pick are not looked for (a known limitation: one the Agent answered
 * from context is not listed). The reason is added only to a turn that is
 * otherwise complete (any other reason already says 已指定), is never
 * followed (OPENM-1734), and for a merged turn's lead its own picks and its
 * own look-back decide.
 * Context compaction does not end the look-back. The boundary is a
 * `{type:'system', subtype:'compact_boundary', content:'Conversation
 * compacted', compactMetadata:{trigger, preTokens, postTokens, …}}` record
 * (the adapter ignores it), followed by the summary (a user record with
 * isCompactSummary) and attachments. Claude Code (2.1.280, read in its
 * bundle) re-attaches the skills invoked before a compaction right after it
 * (an `invoked_skills` attachment: "The following skills were invoked EARLIER
 * in this session (before the conversation was compacted)…", most recent
 * first, within a token budget), and files read before it may come back as
 * `file` attachments; which loads survive cannot be told from the log with
 * confidence. So the whole log before the anchor counts: a load before a
 * boundary still means "in context" (better 已指定 than a wrong 没用到).
 * The look-back runs once the turn_end is seen, only when a pick is left
 * neither used nor declined (below), over the anchored log from its start to the anchor line, within
 * the scan's per-tick byte budget (the report waits for it); it reads nothing
 * when the anchor is more than CONTEXT_LOOKBACK_BYTES into the log. It is
 * `partial` — every pick left unused then counts as in context — in that
 * case, when a record there does not parse or is too long, or when the log
 * is rewritten under it. A registration with no look-back result is treated
 * the same way.
 *
 * Merged turns (Mia, 12-10): messages of the same conversation batched into
 * one input or queued into the running turn (queued_command / absorbed) are
 * one unit. Every skill of the turn, before and after an insertion, goes to
 * its lead: the earliest of those messages that has a reply — the turn's
 * first message when it was replied, else (REPLY_WAIT_MS after the turn_end)
 * the earliest later one with a reply. The lead is judged against the picks
 * across the turn and reports the IDs of the other messages. Its own activity
 * run still decides status-only delivery. Every other message is incomplete
 * (merged_input). A turn beyond the coverage limits uses the old rule and
 * stays incomplete if the lead's own picks do not cover the turn. The first
 * message's registration names the lead and leaves each later one a verdict
 * file (<id>.merged); a later message waits for it at most MERGE_WAIT_MS
 * after its turn_end. Each report carries the message's own source and reply
 * ids. A turn that is incomplete for any other reason (interrupt, deferred
 * work, delegated, unknown record, too many, another conversation's
 * message…) has no lead: all incomplete; a first message left with
 * background work may still be followed up (OPENM-1734) on its own reply.
 *
 * A Read, or a Bash read (cat / head / sed …), of the skills/<dir>/SKILL.md of
 * a non-system skill of this host is a use of that skill (PRD v0.3.35 §6.5),
 * listed like a Skill call (a dir that maps to no skill_id: unrecognized_skill).
 * So is a read of any other file under skills/<dir>/ (references/*.md …) and
 * a Bash command running one (`node …/scripts/y.js`, `python3 …/z.py`,
 * `bash …/x.sh`, `…/scripts/x.sh`) (PRD v0.3.43 §6.5); writes, edits, copies,
 * grep and ls are not.
 *
 * 「不适用」 (d518, PRD v0.3.43 §6.5): having read a picked skill and found it
 * does not apply, the Agent runs `node …/src/cli/skills.js decline <skill_id
 * | dir> …` (a no-op CLI, one call for all such picks, ids written out;
 * references/message-context.md). At that call's result, the skills the CLI
 * printed as declined leave the turn's list (cliDeclined: its own output, not
 * the command text, OPENM-1903): a read before it is not a use after all. It
 * only removes: a Skill call of the skill after that result lists it again
 * (later reads or runs do not); a decline of a skill the turn did not use,
 * or of a name that maps to no skill (kept in `declined` as written; the CLI
 * refuses such a name since OPENM-1933, unknown_skill, all but a disabled
 * market skill's id), removes nothing from the list. A declined pick is a definite 没用到 even
 * when it was loaded in an earlier turn (no skill_in_context). Marks of
 * earlier turns do not count: the look-back records loads only and applies no
 * decline, so an earlier command that both reads a skill's file and declines
 * it (`cat …/SKILL.md && node …/skills.js decline x`) still leaves the skill
 * loaded.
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
import { parseClaudeRecord, CLAUDE_INTERRUPT_RE as INTERRUPT_RE } from './adapters/claude-jsonl.js';
import { encodeProjectDir, readRuntimeName } from './collector.js';
import { endpointSourceMessageId, messageContextFromSpillHead, readSpillHead, sourceMessageIdFromSpillHead } from './marker.js';
import { createRunStore, STATUS_ONLY_ACCESS_DENIED } from './run-store.js';
import { SOURCE_MESSAGE_ID_RE, MAX_TRACKED_LOGS, MAX_LINE_BYTES, SKILL_RE } from './constants.js';
import { isSystemSkillDir } from './system-skills.js';
import { MAX_PREFERRED_SKILLS } from '../skill-preference.js';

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
/**
 * The anchored log is read back from its start to the anchor, to find the
 * picked skills loaded earlier in the session (skill_in_context), only when
 * the anchor is at most this far into the log; further in, the look-back is
 * partial without reading anything.
 */
export const CONTEXT_LOOKBACK_BYTES = 32 * 1024 * 1024;

const SKILL_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const LOCATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MARKET_PREFIX = 'market--';
const SKILL_MD_HEAD_BYTES = 64 * 1024;
const DELEGATE_TOOLS = new Set(['Agent', 'Task']);
// Work that goes on after the runtime's turn_end (a later wake-up may call
// skills the list would miss): background Bash and subagents, monitors,
// wake-ups, crons, workflows, messages to other agents.
const DEFERRED_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'Workflow', 'SendMessage']);
// A background Bash or subagent: the runtime wakes the Agent when it ends, with
// a task-notification naming the call's tool-use id (OPENM-1734 follows it).
const startsBackgroundCall = (ev) => (ev.name === 'Bash' || DELEGATE_TOOLS.has(ev.name)) && ev.input?.run_in_background === true;
const defersWork = (ev) => DEFERRED_TOOLS.has(ev.name) || startsBackgroundCall(ev);
// A tool result saying the call went on in the background: a subagent
// launched async (isAsync), a Bash moved to the background (backgroundTaskId).
const resultInBackground = (meta) => meta?.isAsync === true
  || (typeof meta?.backgroundTaskId === 'string' && meta.backgroundTaskId !== '');
/** Follow-up turns read after the first one, at most (PRD v0.3.36 §6.5 ④, wsb#988). */
export const MAX_FOLLOWUP_TURNS = 3;
// Another input in the turn (comm-bridge's scan, or the activity run's notice).
const MERGED_REASONS = new Set(['merged_input', 'merged_turn']);
// The only reasons a first turn may carry and still be followed (not
// skill_in_context: such a turn stays 已指定).
const FOLLOWABLE_REASONS = new Set(['deferred_work', 'delegated']);
const TASK_NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
// Characters that end a path in a command's text.
const PATH_END_RE = /[\s"'`;|&()<>]+/;

/**
 * The paths to a file under a skill's directory (SKILL.md, references/…,
 * scripts/…) in a text: [skillsDir, dir] for each, the <skills> dir being
 * the shortest prefix ending in `skills/` that is followed by `<dir>/<more>`
 * (a skill nested in a skill, waimao-workbench/agent-skills/x, is a file of
 * the installed one); a dot dir is no skill. Linear in the text (a regex
 * with a lazy prefix was quadratic on a long token).
 */
function skillFilePaths(text) {
  const out = [];
  for (const token of text.split(PATH_END_RE)) {
    for (let p = token.indexOf('skills/'); p >= 0; p = token.indexOf('skills/', p + 1)) {
      const start = p + 'skills/'.length;
      const slash = token.indexOf('/', start);
      const dir = token.slice(start, slash);
      if (slash > start && slash < token.length - 1 && !dir.startsWith('.')) { out.push([token.slice(0, p + 'skills'.length), dir]); break; }
    }
  }
  return out;
}
// Commands that print a file's content (not ls / grep -l / edits).
const BASH_READ_VERBS = new Set(['cat', 'head', 'tail', 'sed', 'less', 'more', 'awk', 'bat', 'nl', 'view']);
// Commands that neither read nor run a file they name: no use of a skill.
const NON_USE_VERBS = new Set([
  'ls', 'll', 'tree', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'fd', 'git', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch',
  'chmod', 'chown', 'ln', 'echo', 'printf', 'test', '[', 'stat', 'wc', 'du', 'df', 'file', 'realpath', 'readlink',
  'basename', 'dirname', 'pwd', 'true', 'false', 'sleep', 'which', 'type', 'export', 'unset', 'date', 'pm2', 'kill', 'ps',
  'tee', 'curl', 'wget',
]);
// Interpreters whose first operand is the script they run (`node x.js`, `python3 -u x.py`).
export const SCRIPT_RUNNERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'ruby', 'perl', 'php', 'bun', 'deno', 'tsx', 'ts-node']);
// The 「不适用」 marker CLI (src/cli/skills.js decline <skill> [<skill> …]).
const DECLINE_CLI_RE = /(^|\/)src\/cli\/skills\.js$/;
// Shell syntax words before a command's verb (`for …; do node x.js; done`, `if …; then …`).
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'done', 'fi']);
// Words before a command's verb that only change how it runs.
const COMMAND_PREFIXES = new Set(['sudo', 'command', 'env', 'nohup', 'exec', 'time', 'nice', 'ionice', 'timeout']);
// Options of those prefixes that take a value (`sudo -u bob`, `nice -n 5`, `timeout -s KILL 30`, `env -u X`).
const PREFIX_VALUE_OPTS = {
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U'], nice: ['-n'], ionice: ['-c', '-n', '-p'],
  timeout: ['-s', '-k', '--signal', '--kill-after'], env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
};
// Interpreter options that take a separate value, per interpreter (`python3 -X utf8 a.py`,
// `node -r dotenv/config a.js`); `python3 -I / -E / -O` take none.
const RUNNER_VALUE_OPTS = {
  python: ['-X', '-W', '--check-hash-based-pycs'],
  node: ['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--input-type', '--title', '--inspect-port'],
  ruby: ['-r', '-I', '-E', '-C'],
  perl: ['-I', '-M', '-m'],
  php: ['-d', '-c', '-z'],
  bash: ['-o', '-O'],
  'ts-node': ['-r', '--require', '-O', '--compiler-options', '-P', '--project'],
  tsx: ['-r', '--require', '--import', '--tsconfig'],
  bun: ['-r', '--preload', '--cwd', '--config'],
  deno: ['--config', '--import-map', '--env-file'],
};
// null: an interpreter with no table, whose every option may take a value.
export const runnerValueOpts = (verb) => RUNNER_VALUE_OPTS[/^python/.test(verb) ? 'python' : ['sh', 'zsh'].includes(verb) ? 'bash' : verb] || null;
// Interpreter options known to take no value; any other option before the script makes its operand unsure.
const RUNNER_FLAG_RE = /^(-[uBOsSqbvdiEItwW]+|-OO|--[\w-]+=.*|--(no-warnings|trace-warnings|enable-source-maps|inspect|inspect-brk|watch|experimental-[\w-]+|no-deprecation|trace-uncaught|preserve-symlinks|abort-on-uncaught-exception|unbuffered|verbose|quiet)|-x|-e|-v|--)$/;
// Inputs that start or enter a turn (an `enqueue` only queues a message).
const TURN_INPUT_FORMS = new Set(['user', 'queued_command', 'absorbed']);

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
      v: 3, source_message_id: id, conversation_id: conversationId, org_id: orgId, member_id: memberId,
      registered_at: now, runtime, selected_skill_ids: selected,
      scan: {
        logs, anchor_log: null, ids: [], reasons: [], ended_at: null, delegated: false,
        ...freshTurnFields(),
      },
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
 * directory, not the skill). `isId` tells whether some skill directory here
 * maps to that skill_id (a market id, `local:<dir>`); `readable` whether the
 * directory could be listed at all (src/cli/skills.js decline, OPENM-1933).
 * @returns {{ resolve: (name: string) => string|null, resolveDir: (dir: string) => string|null,
 *   known: (name: string) => boolean, isId: (id: string) => boolean, readable: boolean }}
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
  let readable = false;
  try { names = fs.readdirSync(skillsDir); readable = true; } catch {}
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
    isId: (id) => typeof id === 'string' && [...byDir.values()].includes(id),
    readable,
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
 * spilled message whose spill file does not name this conversation (or cannot
 * be read). A spilled message's <message-context> is only in its spill file:
 * C4 spills any input over 800 characters and keeps a 100-character preview,
 * so in practice every OpenMax DM reaches the log spilled (OPENM-1740).
 */
function sameConversationMessage(seg, conversationId) {
  const ctx = seg?.ctx || {};
  if (!conversationId) return null;
  const rv = ctx.replyVia;
  if (!rv || rv.channel !== 'openmax') return null;
  const viaId = endpointSourceMessageId(rv.endpoint);
  let conv = ctx.convAttr;
  let sid = ctx.sourceMessageId;
  if (ctx.spillConvId != null) {
    const head = readSpillHead(ctx.spillPath);
    conv = head ? messageContextFromSpillHead(head) : null;
    sid = head ? sourceMessageIdFromSpillHead(head) : null;
    // The file must be this message's: its header names the reply-via line's
    // msg: id. The TRUNCATED line is plain text in the input, so a file only
    // counts when both ids are there and agree (else another input's file).
    if (!sid || !viaId || sid !== viaId) return null;
  }
  if (conv !== conversationId) return null;
  const id = sid || viaId;
  return validMessageId(id) ? id : null;
}

const inputSegments = (ev) => (Array.isArray(ev.segments) && ev.segments.length ? ev.segments : [{ head: ev.head, ctx: ev.ctx }]);

/** The per-turn fields of a scan (a redelivery resets them). */
function freshTurnFields() {
  return {
    bg_calls: [], bg_done: [], bg_tasks: {}, bg_agents: [], bg_untracked: false, bg_failed: false, whole_turn: false,
    members: [], merged: false, declined: [], decline_calls: [], cwd_unknown: false,
  };
}

// A background agent that stops while background work of its own still runs
// notifies `completed` with a note that its result may be interim (newer
// runtimes: a summary "… is waiting on its own background work"). The same
// task-id notifies again when it really ends, then often without a tool-use-id.
//
// Rule: an Agent (subagent) call's notification ends the call ONLY in the
// final format — status completed, no mid-run wording, and its note says the
// agent stopped with "no live background children" (or, with no note, its
// summary ends in "finished"). Anything else, including wording this code does
// not recognize (a runtime that rewords its notifications), is NOT the end:
// the call stays pending and the report stays 已指定 (incomplete). The known
// mid-run wording below is kept only as an extra guard, never as the test.
// Other background calls (Bash, Monitor …) have no mid-run notification: a
// completed one ends its call.
const INTERIM_NOTE_RE = /background work of its own still running|result below may be interim/i;
const INTERIM_SUMMARY_RE = /waiting on its own background work/i;
const AGENT_FINAL_NOTE_RE = /no live background children/i;
const AGENT_FINAL_SUMMARY_RE = /\bfinished\s*$/i;

/**
 * The task-notifications a runtime input consists of — the wake-up the runtime
 * sends when a background call stops: [{ toolUseId, taskId, status, interim,
 * final }] (null where the notification has no such tag, e.g. no tool-use-id
 * on a Monitor event or on a background agent's later notification).
 * `interim`: a known mid-run wording (INTERIM_NOTE_RE / INTERIM_SUMMARY_RE).
 * `final`: the final format of an Agent notification (see the rule above) —
 * the only form that ends an Agent call. Null unless the text is task-notifications only (a C4 message,
 * or one merged with a notification, is not a wake-up).
 */
export function taskNotifications(text) {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return null;
  const out = [];
  const tag = (body, name) => {
    const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(body);
    return m ? m[1].trim() || null : null;
  };
  const rest = text.replace(TASK_NOTIFICATION_RE, (_, body) => {
    const status = tag(body, 'status');
    const note = tag(body, 'note');
    const summary = tag(body, 'summary');
    const interim = INTERIM_NOTE_RE.test(note || '') || INTERIM_SUMMARY_RE.test(summary || '');
    out.push({
      toolUseId: tag(body, 'tool-use-id'),
      taskId: tag(body, 'task-id'),
      status,
      interim,
      final: status === 'completed' && !interim
        && (note ? AGENT_FINAL_NOTE_RE.test(note) : AGENT_FINAL_SUMMARY_RE.test(summary || '')),
    });
    return '';
  });
  return out.length > 0 && !rest.trim() ? out : null;
}

/**
 * The call of `calls` a notification is about: by its tool-use id, or else by
 * its task-id (`tasks`: task-id → call id, from the call's result or an
 * earlier notification naming both). Null for anything else. A notification
 * naming one of `calls` teaches `tasks` its task-id.
 */
function wakeCall(n, calls, tasks) {
  if (typeof n.toolUseId === 'string' && n.toolUseId) {
    if (!calls.includes(n.toolUseId)) return null;
    if (tasks && typeof n.taskId === 'string' && n.taskId) tasks[n.taskId] = n.toolUseId;
    return n.toolUseId;
  }
  if (!tasks || typeof n.taskId !== 'string' || !Object.hasOwn(tasks, n.taskId)) return null;
  return calls.includes(tasks[n.taskId]) ? tasks[n.taskId] : null;
}

/** Whether every notification of a wake-up input is about one of `scan`'s calls. */
const ownWake = (ev, scan) => Array.isArray(ev.wake) && ev.wake.length > 0
  && ev.wake.every((n) => wakeCall(n, scan.bg_calls, scan.bg_tasks) !== null);

/**
 * Whether completed notification `n` ends `call`: an Agent call (`agents`)
 * only in the final format, any wording not recognized as final included
 * (the rule above); another background call unless the wording is mid-run.
 */
const endsCall = (n, call, agents) => n.status === 'completed' && !n.interim
  && (!(agents || []).includes(call) || n.final === true);

/** A call ended — only when the notification ends it (endsCall). */
function markWoken(acc, wake) {
  for (const n of wake) {
    const call = wakeCall(n, acc.bg_calls, acc.bg_tasks);
    if (n.status !== 'completed') acc.bg_failed = true;
    if (!call || !endsCall(n, call, acc.bg_agents)) continue;
    if (!acc.bg_done.includes(call)) acc.bg_done.push(call);
  }
}

// The task-id of a call run in the background (the notifications' <task-id>).
const backgroundTaskId = (meta) => [meta?.agentId, meta?.backgroundTaskId]
  .find((v) => typeof v === 'string' && v !== '') || null;

/**
 * Apply one tool event of a turn to `acc` ({ ids, reasons, bg_calls,
 * bg_untracked, delegated }): a skill used (Skill call, SKILL.md read), a
 * degrading case, a background call started (its tool-use id, followed by
 * OPENM-1734), deferred work that cannot be followed (bg_untracked), a
 * synchronous subagent (delegated).
 */
function applyWorkEvent(acc, ev, { resolve, resolveDir = resolve, known = () => true, isLocalSkillsDir = () => true, shellDirs = null }, { loadsOnly = false } = {}) {
  const why = (r) => addReason(acc, r);
  const bg = (callId) => {
    if (typeof callId === 'string' && callId && !acc.bg_calls.includes(callId)) acc.bg_calls.push(callId);
  };
  if (ev.t === 'tool_end') {
    if (ev.isError && INTERRUPT_RE.test(ev.result?.text || '')) why('interrupted');
    // A call the runtime ran asynchronously (a background subagent's
    // toolUseResult.isAsync, a Bash moved to the background): it finishes
    // after the turn_end.
    if (resultInBackground(ev.result?.meta)) { bg(ev.callId); why('deferred_work'); }
    const tid = backgroundTaskId(ev.result?.meta);
    if (tid && acc.bg_tasks && typeof ev.callId === 'string' && acc.bg_calls.includes(ev.callId)) acc.bg_tasks[tid] = ev.callId;
    // A subagent result (agentId) of a background call: an Agent call.
    if (typeof ev.result?.meta?.agentId === 'string' && ev.result.meta.agentId && acc.bg_agents
      && acc.bg_calls.includes(ev.callId) && !acc.bg_agents.includes(ev.callId)) acc.bg_agents.push(ev.callId);
    // 「不适用」: at the marker call's result, what the CLI printed leaves the turn's list.
    if ((acc.decline_calls || []).includes(ev.callId)) {
      acc.decline_calls = acc.decline_calls.filter((c) => c !== ev.callId);
      // At most MAX_PREFERRED_SKILLS (cws-comm's cap on one message's picks)
      // declined in the turn: beyond that nothing more leaves the list (a
      // decline lost, never a wrong 没用到). Only what this result declines leaves the list: a skill a
      // Skill call listed again after an earlier decline stays.
      const declined = new Set(acc.declined ||= []);
      const now = new Set();
      for (const arg of declinedLines(ev)) {
        if (declined.size >= MAX_PREFERRED_SKILLS) break;
        // A skill dir or name maps to its id; anything else is taken as the id itself.
        const id = resolveDir(arg) || resolve(arg) || arg;
        now.add(id);
        if (!declined.has(id)) { declined.add(id); acc.declined.push(id); }
      }
      if (now.size) acc.ids = acc.ids.filter((x) => !now.has(x));
    }
    return;
  }
  if (ev.t !== 'tool_start') return;
  // A subagent call: if it goes on in the background, only its final-format
  // notification ends it (endsCall).
  if (DELEGATE_TOOLS.has(ev.name) && acc.bg_agents && typeof ev.callId === 'string' && ev.callId
    && !acc.bg_agents.includes(ev.callId)) acc.bg_agents.push(ev.callId);
  if (ev.name === 'Skill') {
    const name = ev.input?.skill;
    if (typeof name !== 'string' || !name.trim()) { why('unrecognized_invocation'); return; }
    const id = resolve(name.trim());
    if (!id) {
      // Not a skill of this host (built-in, plugin `x:y`, user-level): not
      // reportable, and it does not make the list less whole.
      if (name.includes(':') || !known(name.trim())) return;
      why('unrecognized_skill');
      return;
    }
    if (!acc.ids.includes(id)) acc.ids.push(id);
    if (acc.declined) acc.declined = acc.declined.filter((d) => d !== id);
    return;
  }
  if (defersWork(ev)) {
    if (startsBackgroundCall(ev)) bg(ev.callId);
    else acc.bg_untracked = true; // no completion wake-up to tie to the turn
    why('deferred_work');
    return;
  }
  // A synchronous subagent: finalizeScan decides (PRD v0.3.35 §6.5).
  if (DELEGATE_TOOLS.has(ev.name)) { acc.delegated = true; return; }
  // A read or run of a non-system skill's file is a use of that skill —
  // unless the skill was declined in this turn.
  const files = skillFilesUsed(ev, isLocalSkillsDir, shellDirs);
  // A read or run that cannot be told (skillFilesUsed's `maybe`): finalizeScan decides.
  if (files.unsure) {
    acc.cwd_unknown = true;
    if (loadsOnly) (acc.maybe ||= []).push(...files.maybe);
  }
  for (const dir of files.dirs) {
    if (isSystemSkillDir(dir)) continue;
    const id = resolveDir(dir);
    if (!id) { why('unrecognized_skill'); continue; }
    if (!acc.ids.includes(id) && !(acc.declined || []).includes(id)) acc.ids.push(id);
  }
  // 「不适用」: a marker call is kept until its result (tool_end above), where
  // the skills its CLI printed leave the turn's list. The look-back (loadsOnly)
  // feeds tool_starts only, each into a fresh probe, so no result there applies
  // a mark: marks of earlier turns do not count, and a read is a load even
  // when the same command declines the skill.
  if (typeof ev.callId === 'string' && ev.callId && runsDeclineCli(ev)) {
    (acc.decline_calls ||= []).push(ev.callId);
  }
}

/**
 * Before the anchor: whether the turn the message may join was read from its
 * start (a turn_end, or a turn-starting user input) and used a skill since
 * — PRD v0.3.37 §6.5 ③ waives a merged turn only when the WHOLE turn used none.
 */
function notePreAnchor(scan, ev, ctx) {
  if (ev?.t === 'turn_end' || (ev?.t === 'input' && ev.form === 'user')) {
    scan.pre_known = true;
    scan.pre_used = false;
    return;
  }
  if (!scan.pre_known || scan.pre_used) return;
  if (!ev || ev.t === 'unknown') { scan.pre_used = true; return; }
  if (ev.t !== 'tool_start') return;
  const probe = { ids: [], reasons: [], bg_calls: [], bg_untracked: false, delegated: false };
  applyWorkEvent(probe, ev, ctx);
  if (probe.ids.length > 0 || probe.reasons.some((r) => r.startsWith('unrecognized'))) scan.pre_used = true;
}

/**
 * Feed parsed log events (claude-jsonl.js shapes, `{t:'unknown'}` for a record
 * that did not parse; an input may carry `wake`, parseLine) into a turn's scan
 * state, in log order. Mutates and returns `scan`: { anchored, ids, reasons,
 * ended, delegated, bg_calls, bg_done, bg_untracked, bg_failed, whole_turn,
 * pre_known, pre_used, members, merged }. Events before the anchor (an input
 * of a turn-starting form naming the message) are skipped but for pre_known /
 * pre_used; the turn_end after it ends the turn and the rest is ignored. An
 * input naming the message again before that restarts the turn (a
 * redelivery).
 * Merged turns (PRD §6.5, Mia 12-10): messages of the same conversation
 * (`ctx.conversationId`) batched into one input or queued into the running
 * turn (queued_command / absorbed) make one unit with the turn. The turn's
 * first message (first segment of the turn-starting `user` input) records the
 * later ones in `members`, in order, and keeps every skill of the turn; a
 * later one is `merged` (its outcome comes from the first message's verdict,
 * settleMergedHead). A spilled message's conversation is read from its spill
 * file. Any other input in the turn — another conversation, a spilled
 * message whose file is unreadable, a scheduler / system input, another task's wake-up, a
 * second `user` input — is `merged_input`.
 * `known(name)` (buildSkillIdMap): whether an unresolved Skill name is a skill
 * of this host at all; without it every unresolved name counts.
 * `isLocalSkillsDir(path, base)`: whether the skills dir of a skill file read
 * or run is this host's (a relative path from the shell's dir `base`);
 * without it every such path counts. `shellDirs` ({ homeDir, zylosDir, skillsDir }):
 * where the shell starts when the record has no cwd, what `cd ~` means, and
 * (skillsDir) where the look-back finds the picked skills' files (maybeTouches);
 * without it only paths naming a skills dir are seen, relative to the zylos dir. `resolveDir(dir)`
 * maps the directory of that file to its skill_id (default: `resolve`).
 * A synchronous subagent call only sets `delegated`; finalizeScan decides
 * whether it makes the turn incomplete (a picked skill not seen in the main
 * session). A background one (run_in_background, or a result marked isAsync)
 * is `deferred_work`, as background Bash is; its tool-use id goes to
 * bg_calls. The wake-up of one of those calls inside the turn is the turn's
 * own (bg_done), not another input.
 * @returns {{ consumed: number }} events used up to and including the turn_end
 */
export function feedTurnEvents(scan, events, ctx) {
  const { sourceMessageId, conversationId } = ctx;
  const why = (r) => addReason(scan, r);
  // Another message in the turn: one of this conversation joins the unit, anything else spoils it.
  const joins = (seg) => {
    const id = sameConversationMessage(seg, conversationId);
    if (!id) { why('merged_input'); return; }
    if (id === sourceMessageId || scan.merged) return;
    if (!(scan.members ||= []).includes(id)) scan.members.push(id);
  };
  scan.bg_calls ||= [];
  scan.bg_done ||= [];
  scan.bg_tasks ||= {};
  scan.bg_agents ||= [];
  let i = 0;
  for (; i < events.length && !scan.ended; i++) {
    const ev = events[i];
    if (namesSource(ev, sourceMessageId) && TURN_INPUT_FORMS.has(ev.form)) {
      // ③ needs the whole turn: the message starts it, or its start was read.
      const whole = ev.form === 'user' || (scan.pre_known === true && scan.pre_used !== true);
      scan.anchored = true;
      scan.anchor_hit = true; // advanceScan records where the anchor line starts
      scan.ids = [];
      scan.reasons = [];
      scan.delegated = false;
      Object.assign(scan, freshTurnFields(), { whole_turn: whole });
      const segs = inputSegments(ev);
      const self = segs.findIndex((s) => segmentNamesSource(s, sourceMessageId));
      // Queued into a running turn, or batched behind another message.
      scan.merged = ev.form !== 'user' || self > 0;
      segs.forEach((seg, k) => { if (k !== self) joins(seg); });
      continue;
    }
    if (!scan.anchored) { notePreAnchor(scan, ev, ctx); continue; }
    if (!ev || ev.t === 'unknown') { why('unknown_record'); continue; }
    if (ev.t === 'input') {
      if (!TURN_INPUT_FORMS.has(ev.form)) continue;
      // This turn's own background call waking it: not another input.
      if (ownWake(ev, scan)) { markWoken(scan, ev.wake); continue; }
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
    applyWorkEvent(scan, ev, ctx);
  }
  return { consumed: i };
}

// A heredoc operator and its delimiter (quoted, unquoted or `\`-escaped).
const HEREDOC_OP_RE = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"`]+))/;

/**
 * Split a shell command into simple commands at `;` `&&` `||` `|` `&`, newlines,
 * `(` `)` `$(` and backticks, outside quotes (and at `$(` and backticks
 * inside double quotes, and the `)` closing such a `$(`). A heredoc's body (the lines after the line that opens
 * it, through its terminator line — leading tabs stripped for `<<-`; several
 * on one line in order) is not commands and is skipped; parsing resumes after
 * the terminator. An unterminated body runs to the end.
 */
export function splitShellCommands(cmd) {
  return splitShellParts(cmd).map((p) => p.text);
}

/**
 * splitShellCommands with the separators around each simple command:
 * { text, before, after, heredoc? }, `before` / `after` the separator text between it
 * and the previous / next one (`&&`, `|`, `;\n`, `$(` …; '' at the ends),
 * `heredoc` the body of a heredoc it opened. A `#` at a word start begins a comment to the end of the line.
 */
function splitShellParts(cmd) {
  const out = [];
  let cur = '';
  let sep = '';
  let q = null;
  let qsub = 0; // `$(` opened inside the current double quotes
  const heredocs = []; // opened on the current line, bodies not yet skipped
  const push = () => {
    if (cur.trim()) {
      if (out.length) out[out.length - 1].after = sep;
      out.push({ text: cur.trim(), before: sep, after: '' });
      sep = '';
    }
    cur = '';
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) { q = null; qsub = 0; }
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      else if (q === '"' && (c === '`' || (c === ')' && qsub > 0) || (c === '$' && cmd[i + 1] === '('))) {
        // Command substitution inside double quotes runs a command too; a
        // `)` closes one only (`"广州 (明天)"` is text).
        if (c === '$') { i++; qsub++; }
        if (c === ')') qsub--;
        push();
        sep += c === '$' ? '$(' : c;
        continue;
      }
      cur += c;
      continue;
    }
    // A comment runs to the end of the line (`# Let's …` opens no quote).
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(cmd[i - 1]))) {
      const nl = cmd.indexOf('\n', i);
      i = (nl === -1 ? cmd.length : nl) - 1;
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
        heredocs.push({ strip: m[1] === '-', delim: m[2] ?? m[3] ?? m[4], owner: out.length });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === '\n') {
      push();
      sep += c;
      // Skip each pending heredoc's body, through its terminator line, in order.
      for (const { strip, delim, owner } of heredocs.splice(0)) {
        const body = [];
        while (i < cmd.length) {
          const end = cmd.indexOf('\n', i + 1);
          const lineText = cmd.slice(i + 1, end === -1 ? cmd.length : end);
          i = end === -1 ? cmd.length : end;
          if ((strip ? lineText.replace(/^\t+/, '') : lineText) === delim) break;
          body.push(lineText);
        }
        // The body is input of the command that opened it (`python3 <<'EOF'` runs it).
        if (out[owner]) out[owner].heredoc = `${out[owner].heredoc ?? ''}${body.join('\n')}\n`;
      }
      continue;
    }
    // `2>&1` / `&>f` are redirections, not a background `&`.
    const redirectAmp = c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>');
    if ((';&|()`'.includes(c) && !redirectAmp) || (c === '$' && cmd[i + 1] === '(')) {
      if (c === '$') i++;
      push();
      sep += c === '$' ? '$(' : c;
      continue;
    }
    cur += c;
  }
  push();
  if (out.length) out[out.length - 1].after = sep;
  return out;
}

/** Split at whitespace outside quotes; quotes are kept (`"a b"` is one word). */
function shellWords(text) {
  const out = [];
  let cur = '';
  let q = null;
  for (const c of text) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (/\s/.test(c)) { if (cur) out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** The words of a simple command from its verb on: `VAR=…`, `sudo`, `env`, `timeout 30` … skipped. */
function commandWords(simple) {
  let words = shellWords(simple);
  const comment = words.findIndex((w) => w.startsWith('#'));
  if (comment >= 0) words = words.slice(0, comment);
  let k = 0;
  while (k < words.length) {
    const w = words[k];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || SHELL_KEYWORDS.has(w)) k++;
    else if (COMMAND_PREFIXES.has(w)) {
      // The prefix's own options (and their values), then timeout's duration.
      for (k++; k < words.length && words[k].startsWith('-'); k++) if (PREFIX_VALUE_OPTS[w]?.includes(words[k])) k++;
      if (w === 'timeout') k++;
    } else break;
  }
  return words.slice(k);
}

// Output redirections (`> f`, `2>>f`, `&>f`) with their targets: a written file is not read or run.
const stripOutputRedirects = (text) => text.replace(/\d*>>?&?\s*\S*/g, ' ');

/**
 * The text of a Bash command whose files a read verb prints: for each simple
 * command whose verb (after `VAR=…` / `sudo`) is a read verb, its arguments
 * without output redirection targets (`> f`, `2>>f`; `<f` is kept). So a
 * write is not a read: `cat > SKILL.md <<'EOF'` (create-skill's way of
 * writing a skill — the redirect target is dropped and the heredoc body is
 * skipped through its terminator, splitShellCommands) and an in-place edit (`-i…`,
 * `--in-place`: `sed -i`, the whole simple command is skipped).
 */
function bashReadArgs(simple) {
  const words = commandWords(simple);
  if (!BASH_READ_VERBS.has(words[0])) return [];
  const args = words.slice(1);
  if (args.some((a) => /^-i/.test(a) || a === '--in-place' || a.startsWith('--in-place='))) return [];
  return [stripOutputRedirects(args.join(' '))];
}

/**
 * The files a Bash command runs: for each simple command, its verb when that
 * is a path (`~/…/scripts/x.sh arg`), or the first operand of an interpreter
 * (`node …/y.js`, `python3 -u …/z.py`, `bash …/r.sh`; `deno run` / `bun run`
 * skip `run`; options that take a value skip it, `-X utf8`, `-r dotenv/config`),
 * or the file an interpreter reads on stdin (`python3 < a.py`). Output
 * redirection targets are not run; nor is anything an interpreter gets
 * inline (`bash -c '…'`, `node -e …`) or a later argument (`node /tmp/x.js
 * skills/a/data.json` runs /tmp/x.js). { text, loose }: `loose` when an
 * option this code does not know came first, so the operand may be its value.
 */
function bashRunArgs(simple) {
  const words = commandWords(stripOutputRedirects(simple));
  const verb = words[0];
  if (!verb) return [];
  if (verb.includes('/')) return [{ text: verb }];
  if ((verb === 'source' || verb === '.') && words[1]) return [{ text: words[1] }];
  if (!SCRIPT_RUNNERS.has(verb)) return [];
  let k = 1;
  let loose = false;
  if ((verb === 'deno' || verb === 'bun') && words[k] === 'run') k++;
  while (k < words.length && words[k].startsWith('-') && words[k] !== '-' && !words[k].startsWith('<')) {
    if (/^-(c|e|m|p|-eval|-print)$/.test(words[k]) && !(verb === 'bash' && words[k] === '-e')) return []; // inline code or a module, no script
    const valueOpts = runnerValueOpts(verb);
    if (valueOpts?.includes(words[k])) k++;
    else if (!valueOpts || !RUNNER_FLAG_RE.test(words[k])) loose = true;
    k++;
  }
  // The script on stdin: `python3 < scripts/a.py` (a heredoc body is handled by the caller).
  const stdin = /(?:^|\s)<(?![<&])\s*(\S+)/.exec(simple);
  if ((k >= words.length || words[k] === '-' || words[k].startsWith('<')) && stdin) return [{ text: stdin[1] }];
  return k < words.length && words[k] !== '-' && !words[k].startsWith('<') ? [{ text: words[k], loose }] : [];
}

// A shell given inline code that changes dir: `bash -c 'cd X; python3 scripts/a.py'`.
const inlineShellCd = (command) => splitShellCommands(command).some((simple) => {
  const w = commandWords(simple);
  return ['bash', 'sh', 'zsh'].includes(w[0]) && w.slice(1).some((x) => /^-\w*c$/.test(x)) && /\b(cd|pushd)\b/.test(simple);
});

const unquote = (w) => w.replace(/^(["'])(.*)\1$/, '$2');
const expandHome = (p, homeDir) => p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, homeDir);

/**
 * The shell's dir after `cd` / `pushd` (words from the verb on), from `cwd`;
 * null when it cannot be told (`cd -`, a variable or glob, `popd`, a
 * relative move from an unknown dir, or a dir that does not exist: the cd fails).
 */
function cdTarget(words, cwd, homeDir) {
  if (words[0] === 'popd') return null;
  const args = words.slice(1).filter((w) => !/^-[LPe@]+$/.test(w) && w !== '--');
  const raw = expandHome(unquote(args[0] ?? '~'), homeDir);
  if (raw === '-' || /[$`*?[]/.test(raw)) return null;
  const to = path.isAbsolute(raw) ? path.normalize(raw) : cwd ? path.join(cwd, raw) : null;
  // A cd that fails leaves the shell where it was (`cd x; …` still runs): unknown.
  try { return to && fs.statSync(to).isDirectory() ? to : null; } catch { return null; }
}

// A separator after which the shell's dir cannot be told: a subshell or
// command substitution (the split does not track where it ends), `||` or a
// pipe (each side of a pipe runs in a subshell). After a background `&` the
// shell goes on in its own dir (`sleep 1 & cd P` moves it); the `&` list
// itself runs in a subshell (bgSep).
const UNTRACKED_SEP_RE = /[(`|]/;
// The separator joins a pipe (`|`, not `||`).
const pipeSep = (sep) => /(^|[^|])\|($|[^|])/.test(sep);
// The separator ends a list in the background (`&`, not `&&`).
const bgSep = (sep) => /(^|[^&])&($|[^&])/.test(sep);
// Longest variable value followed (a value built from values can double each time).
const MAX_VAR_LENGTH = 4096;
// Commands that run a command with arguments read from their input, and their options that take a value.
const ARG_FEEDERS = new Set(['xargs', 'parallel']);
const FEEDER_VALUE_OPTS = {
  // (GNU xargs's -l / -e take their value only attached: `-l` alone is `-l1`.)
  xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--replace', '--eof'],
  parallel: ['-j', '--jobs', '-I', '-N', '-n', '-a', '--arg-file', '-d', '--delimiter', '--colsep', '-C', '--joblog', '--results', '--tmpdir', '--workdir', '--wd', '-S', '--sshlogin'],
};
/**
 * The command xargs / parallel runs (its options and their values skipped):
 * its first word, '' when there is none (xargs's echo).
 */
function fedVerb(words) {
  const opts = FEEDER_VALUE_OPTS[words[0]] || [];
  let k = 1;
  while (k < words.length && words[k].startsWith('-')) k += opts.includes(words[k]) ? 2 : 1;
  if (k >= words.length) return '';
  // A quoted template (`parallel 'python3 {}'`) is no known non-use either way.
  return unquote(words[k]);
}
// Flags with which a script runner only prints its version or help.
const VERSION_FLAGS = new Set(['-v', '-V', '--version', '-h', '--help']);
// Compound commands whose body runs conditionally or repeatedly, and their ends.
const BLOCK_OPEN = new Set(['if', 'case', 'while', 'until', 'for', 'select']);
const BLOCK_CLOSE = new Set(['fi', 'esac', 'done']);

/**
 * The texts of a Bash command whose files are read (bashReadArgs) or run
 * (bashRunArgs), each with the shell's dir at that point: `cwd` (the
 * record's, where the command starts), moved by each `cd` / `pushd` in it.
 * The dir is unknown (null) from a `cd` on that comes after a subshell,
 * command substitution, `||` or pipe (UNTRACKED_SEP_RE),
 * from a `cd` joined to a pipe or in a list run in the background, and from
 * a `cd` to a variable whose value cannot be told: one assigned inside
 * if / case / a loop, after `&&` / `||`, or twice with different values.
 * `preCd`: the use comes before the command's first `cd`, so the record's
 * cwd may be where the command ended; `loose`: a run operand after an
 * unknown option (bashRunArgs) — skillFilesUsed. A runner's heredoc body is
 * an `others` text (inline code); xargs / parallel feeding anything but a
 * known non-use is `unknown`.
 */
function bashFileArgs(command, cwd, homeDir) {
  const uses = [];
  const others = [];
  const parts = splitShellParts(command);
  let tainted = false;
  let depth = 0; // inside if / case / a loop
  const isCd = (p) => ['cd', 'pushd', 'popd'].includes(commandWords(p.text)[0]);
  // The last part of the list (joined by && / ||) each part is in.
  const listEnd = new Array(parts.length);
  for (let j = parts.length - 1; j >= 0; j--) {
    listEnd[j] = j < parts.length - 1 && /^\s*(&&|\|\|)\s*$/.test(parts[j].after) ? listEnd[j + 1] : j;
  }
  const firstCd = parts.findIndex(isCd);
  let pipeWalked = -1; // the last part a pipe walk-back reached
  const vars = {}; // NAME → value set earlier in the command (null: not known)
  const setVar = (name, value, conditional) => {
    // A value built from values can double each time (`A=$B$B`): a long one is not followed.
    const tooLong = typeof value === 'string' && value.length > MAX_VAR_LENGTH;
    vars[name] = conditional || tooLong || (name in vars && vars[name] !== value) ? null : value;
  };
  const expand = (text) => text.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => (typeof vars[name] === 'string' ? vars[name] : m));
  for (let i = 0; i < parts.length; i++) {
    const { text: raw, before, after, heredoc } = parts[i];
    if (UNTRACKED_SEP_RE.test(before)) tainted = true;
    const first = shellWords(raw)[0];
    if (BLOCK_OPEN.has(first)) depth++;
    const conditional = depth > 0 || /&&|\|\|/.test(before);
    const simple = expand(raw);
    const words = commandWords(simple);
    // `T="node …/td.js"`, `export D=…`: remembered for `$T add`, `cd "$D"`.
    const assigns = words.length === 0 ? simple.split(/\s+/)
      : ['export', 'local', 'declare', 'readonly'].includes(words[0]) ? words.slice(1) : [];
    if (assigns.length && words.length === 0 && /^([A-Za-z_][A-Za-z0-9_]*)=(["'])(.*)\2$/.test(simple.trim())) {
      // `X="a b"` is one value, not split on its spaces.
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(["'])(.*)\2$/.exec(simple.trim());
      setVar(m[1], m[3], conditional);
    } else {
      for (const w of assigns) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
        if (m) setVar(m[1], m[2] === '' ? null : unquote(m[2]), conditional);
      }
    }
    if (BLOCK_CLOSE.has(first)) depth = Math.max(0, depth - 1);
    if (!words[0]) continue;
    if (['cd', 'pushd', 'popd'].includes(words[0])) {
      // The list this cd is in (joined by && / ||) runs in the background.
      const subshell = pipeSep(before) || pipeSep(after) || bgSep(parts[listEnd[i]].after);
      cwd = tainted || subshell ? null : cdTarget(words, cwd, homeDir);
      continue;
    }
    const preCd = firstCd > i;
    const found = [...bashReadArgs(simple).map((text) => ({ text })), ...bashRunArgs(simple)];
    for (const { text, loose } of found) uses.push({ text, cwd, preCd, loose: loose === true });
    // A command that is neither a read, a run nor a known non-use (ls, grep,
    // git, cp …): `uv run scripts/x.py`, `make`, `npx …`, `jq . data.json`,
    // `node -e "import('…')"`, `$CMD args`. `node -v`, `python3 --help` are no use.
    const plain = commandWords(stripOutputRedirects(simple));
    const nonUse = (NON_USE_VERBS.has(words[0]) && !words.some((w) => /^-(exec|execdir|ok)$/.test(w))) // find -exec runs
      || (SCRIPT_RUNNERS.has(plain[0]) && plain.length > 1 && plain.slice(1).every((w) => VERSION_FLAGS.has(w)));
    // A read or run whose operand comes from a command substitution (`python3 $(find …)`, `cat \`ls\``),
    // or xargs / parallel whose command does (`xargs $(which python3)`): which file is unknown.
    if (/^(\$\(|`)/.test(after) && (BASH_READ_VERBS.has(plain[0]) || SCRIPT_RUNNERS.has(plain[0]) || ['source', '.'].includes(plain[0]) || ARG_FEEDERS.has(plain[0]))) {
      others.push({ text: '', cwd, unknown: true });
      continue;
    }
    // An interpreter reading its script from a heredoc, or from a pipe, through
    // any number of hops (`cat <<'EOF' | sed … | python3`, `echo "…" | python3`): that text is inline code.
    if (!found.length && SCRIPT_RUNNERS.has(plain[0]) && typeof heredoc === 'string') others.push({ text: heredoc, cwd });
    // Each producer once: a later interpreter in the same pipe walks back only to the last one walked.
    for (let j = i; !found.length && SCRIPT_RUNNERS.has(plain[0]) && j > pipeWalked + 1 && pipeSep(parts[j].before); j--) {
      others.push({ text: `${parts[j - 1].text}\n${parts[j - 1].heredoc ?? ''}`, cwd });
    }
    if (!found.length && SCRIPT_RUNNERS.has(plain[0]) && pipeSep(before)) pipeWalked = Math.max(pipeWalked, i - 1);
    if (!found.length && !nonUse && !BASH_READ_VERBS.has(words[0])) {
      // xargs / parallel running anything but a known non-use: the file may
      // come from its input (`find … | xargs python3`, `… | xargs cat`), which cannot be told.
      const fed = ARG_FEEDERS.has(plain[0]) && fedVerb(plain) !== '' && !NON_USE_VERBS.has(fedVerb(plain));
      others.push({ text: stripOutputRedirects(words.join(' ')), cwd, unknown: fed });
    }
  }
  return { uses, others };
}

/**
 * Expand a path as the runtime's shell would see it (`~`, `$HOME`, relative
 * to the shell's dir `base` — the zylos dir, where the runtime runs, unless
 * given; null: unknown, so a relative path names nothing) and tell whether
 * it names this host's skills dir.
 */
function isHostSkillsDir(raw, { homeDir, zylosDir, skillsDir }, base = zylosDir) {
  let p = expandHome(raw, homeDir);
  if (!path.isAbsolute(p)) {
    if (!base) return false;
    p = path.join(base, p);
  }
  p = path.normalize(p);
  if (p === path.normalize(skillsDir)) return true;
  try { return fs.realpathSync(p) === fs.realpathSync(skillsDir); } catch { return false; }
}

/**
 * Whether a Bash call runs the 「不适用」 marker CLI: a simple command
 * `node …/src/cli/skills.js decline …` (the path and `decline` may be quoted).
 * Its operands are not read: what the CLI accepted is in its output
 * (cliDeclined).
 */
function runsDeclineCli(ev) {
  if (ev?.name !== 'Bash' || typeof ev.input?.command !== 'string') return false;
  return splitShellCommands(ev.input.command).some((simple) => {
    const w = commandWords(simple);
    return w[0] === 'node' && DECLINE_CLI_RE.test(unquote(w[1] || '')) && unquote(w[2] || '') === 'decline';
  });
}

/**
 * The skills the marker CLI declined in a Bash call (OPENM-1903): `start` (its
 * tool_start) runs the CLI (runsDeclineCli) and `end` (its tool_end) carries
 * the CLI's output line (declinedLines).
 */
export const cliDeclined = (start, end) => (runsDeclineCli(start) ? declinedLines(end) : []);

/**
 * The skills in the whole lines {"ok":true,"declined":"<skill>" | ["<skill>",
 * …]} of a tool_end's result, each a SKILL_RE word; several lines are a union.
 * The CLI prints such a line only for what it accepted and nothing when it
 * refuses or does not run, so the command text is never parsed for operands:
 * a loop or a variable declines exactly what the CLI accepted. A result
 * without such a line (none at all, cut off, garbled, a usage error, output
 * redirected away) declines nothing; a failed call (isError: a later command
 * of it failed) still declines what its line says. A line the same call
 * prints some other way (`echo`) is not told apart. At most
 * MAX_PREFERRED_SKILLS skills are taken, in order; the rest declines nothing.
 */
function declinedLines(end) {
  if (typeof end?.result?.text !== 'string') return [];
  const out = new Set();
  for (const line of end.result.text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let v;
    try { v = JSON.parse(line); } catch { continue; }
    if (v?.ok !== true) continue;
    const skills = typeof v.declined === 'string' ? [v.declined] : v.declined;
    if (!Array.isArray(skills) || !skills.every((x) => typeof x === 'string' && SKILL_RE.test(x))) continue;
    for (const x of skills) {
      if (out.size >= MAX_PREFERRED_SKILLS) break;
      out.add(x);
    }
  }
  return [...out];
}

/**
 * Skill dirs this tool call reads a file of (Read, or a Bash read: SKILL.md,
 * references/…, any file under skills/<dir>/) or runs a file of (a Bash
 * command running a script there, bashRunArgs), kept only where
 * `isLocal(skillsDir)` (this host's skills dir). Grep / Glob / Edit / Write,
 * ls, copies and other writes are not a use, nor is a file outside this
 * host's skills dir (a cloned repo, a user-level skill). The caller skips
 * system skills (system-skills.js — the runtime reads comm-bridge's SKILL.md
 * and runs its c4-send.js, Memory Sync reads zylos-memory's, the openmax
 * CLIs run under openmax/); create-skill is not a system skill (PRD §6.7
 * lists it), so reading its SKILL.md is a use of it.
 */
function skillFilesUsed(ev, isLocal, shellDirs) {
  // The shell's dir: the record's cwd (Claude Code keeps a `cd` of one
  // call for the next, within the working dir); unknown without one.
  const start = typeof ev.cwd === 'string' && path.isAbsolute(ev.cwd) ? ev.cwd : null;
  let uses = [];
  let others = [];
  // What could not be told, for the look-back: 'any' (any skill), { rel } (a
  // relative path from an unknown dir), { dir } (a skill dir touched).
  const maybe = [];
  if (ev.name === 'Read') uses = [{ text: ev.input?.file_path, cwd: start }];
  else if (ev.name === 'Bash' && typeof ev.input?.command === 'string') {
    ({ uses, others } = bashFileArgs(ev.input.command, start, shellDirs?.homeDir || '~'));
    // Inline shell code that moves the dir (`bash -c 'cd X; …'`) is not followed.
    if (shellDirs && inlineShellCd(ev.input.command)) maybe.push('any');
  }
  /**
   * The skill dirs a text names: a path naming this host's skills dir, or
   * (with shellDirs) a path relative to the shell's dir naming an existing
   * file or dir there — so `head -n 20` or an awk program names nothing.
   * `maybe` (unknown): a relative operand where the shell's dir is unknown,
   * (preCd) a relative path missing there before a `cd` in the command — the
   * record's cwd may be where the command ended, not where it started — or
   * (loose) a missing operand that may be an unknown option's value.
   */
  const named = (text, cwd, { preCd = false, loose = false } = {}) => {
    const out = { dirs: [], maybe: [] };
    const add = (dir) => { if (!out.dirs.includes(dir)) out.dirs.push(dir); };
    if (typeof text !== 'string') return out;
    for (const [skills, dir] of skillFilePaths(text)) if (isLocal(skills, cwd)) add(dir);
    if (!shellDirs) return out;
    for (const w of shellWords(text)) {
      const a = unquote(w);
      if (!a || a.startsWith('-')) continue;
      // A variable not set in the command (`node $f`): which file is unknown. `'$p'` is text.
      if (a.startsWith('$') && !w.startsWith("'") && !/^(\$HOME|\$\{HOME\})(\/|$)/.test(a)) { out.maybe.push('any'); continue; }
      if ((/^[~$]/.test(a) && !w.startsWith("'")) || path.isAbsolute(a)) {
        // A skill dir run by its absolute or home path (`node ~/zylos/.claude/skills/x/`): its entry file.
        const full = expandHome(a, shellDirs.homeDir);
        let isDir = false;
        try { isDir = path.isAbsolute(full) && fs.statSync(full).isDirectory(); } catch {}
        if (isDir) for (const [skills, dir] of skillFilePaths(path.join(full, '.x'))) if (isLocal(skills, cwd)) add(dir);
        continue;
      }
      if (!cwd) { out.maybe.push({ rel: a }); continue; }
      const glob = a.search(/[*?[]/);
      const abs = path.join(cwd, a);
      const probe = glob < 0 ? abs : path.dirname(path.join(cwd, `${a.slice(0, glob)}x`));
      if (!fs.existsSync(probe)) {
        if (loose || (preCd && /\/|\.\w+$/.test(a))) out.maybe.push({ rel: a });
        continue;
      }
      // A dir run or read (`node .`): its entry file, so a file of the skill it is in.
      let isDir = false;
      try { isDir = glob < 0 && fs.statSync(abs).isDirectory(); } catch {}
      for (const [skills, dir] of skillFilePaths(isDir ? path.join(abs, '.x') : abs)) if (isLocal(skills, cwd)) add(dir);
    }
    return out;
  };
  const dirs = [];
  for (const { text, cwd, preCd, loose } of uses) {
    const n = named(text, cwd, { preCd, loose });
    maybe.push(...n.maybe);
    for (const d of n.dirs) if (!dirs.includes(d)) dirs.push(d);
  }
  // Any other command touching a non-system skill (by a path, or run from
  // inside its dir) may be a use this code cannot tell: unsure, never 没用到.
  if (shellDirs) {
    for (const { text, cwd, unknown } of others) {
      const n = named(text, cwd);
      const inside = cwd ? named(path.join(cwd, '.x'), cwd).dirs : [];
      // From an unknown dir, a command whose file is not on its line (`make`,
      // `npm run x`, `node .`) may touch any skill, not only one with that word as a path.
      if (unknown || (!cwd && n.maybe.length)) maybe.push('any');
      else maybe.push(...n.maybe);
      for (const dir of [...n.dirs, ...inside]) if (!isSystemSkillDir(dir)) maybe.push({ dir });
    }
  }
  return { dirs, unsure: maybe.length > 0, maybe };
}

function parseLine(line, sessionId) {
  let rec;
  try { rec = JSON.parse(line); } catch { return [{ t: 'unknown' }]; }
  const res = parseClaudeRecord(rec, { sessionId });
  if (res.status === 'unknown') return [{ t: 'unknown' }];
  // A wake-up (task-notification) input: its tool-use ids are past the
  // input's head, so they are read from the record itself.
  for (const ev of res.events) {
    // Where the call's shell is (skillFilesUsed).
    if (ev.t === 'tool_start' && typeof rec.cwd === 'string') ev.cwd = rec.cwd;
    if (ev.t !== 'input') continue;
    const wake = taskNotifications(inputText(rec));
    if (wake) ev.wake = wake;
  }
  return res.events;
}

/** The full text of a record the adapter turned into an input. */
function inputText(rec) {
  if (rec.type === 'user') {
    const c = rec.message?.content;
    if (typeof c === 'string') return c;
    const t = Array.isArray(c) ? c.find((b) => b?.type === 'text') : null;
    return typeof t?.text === 'string' ? t.text : '';
  }
  if (rec.type === 'queue-operation') return typeof rec.content === 'string' ? rec.content : '';
  if (rec.type === 'attachment') return typeof rec.attachment?.prompt === 'string' ? rec.attachment.prompt : '';
  return '';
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
  const isLocalSkillsDir = (p, base) => isHostSkillsDir(p, { homeDir, zylosDir, skillsDir }, base);
  const shellDirs = { homeDir, zylosDir, skillsDir };
  const firstSight = (size) => ({ offset: Math.max(0, size - NEW_LOG_LOOKBACK_BYTES), skipping: size > NEW_LOG_LOOKBACK_BYTES });
  // The turn_end was seen: the look-back for picked skills already in context
  // (skill_in_context), then the turn is over.
  const endTurn = () => {
    try {
      bytes += advanceLookback(reg, { budget: budget - bytes, ctx: { resolve, resolveDir, known, isLocalSkillsDir, shellDirs, dir } });
    } catch {
      // An unreadable log is retried on the next tick.
    }
    if (scan.ctx?.status === 'reading') return { ended: false, bytes };
    scan.ended_at = now;
    return { ended: true, bytes };
  };
  if (scan.turn_ended) return endTurn();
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
        cur.pre_known = false;
        cur.pre_used = false;
      }
      const sessionId = path.basename(file, '.jsonl');
      while (bytes < budget && cur.offset < size) {
        const { lines, bytes: n, skippedLine } = readLines(file, cur, budget - bytes, size, { allowLong: bytes === 0 });
        if (n === 0) break;
        bytes += n;
        // pre_known / pre_used are this log's own (a turn_end in another log says nothing of this one).
        const state = {
          ...pickScanFields(scan), anchored: scan.anchor_log === file, ended: false, delegated: scan.delegated === true,
          pre_known: cur.pre_known === true, pre_used: cur.pre_used === true,
        };
        if (skippedLine && state.anchored) addReason(scan, 'unknown_record');
        let consumedBytes = 0;
        const chunkStart = cur.offset - n;
        for (const line of lines) {
          const lineStart = chunkStart + consumedBytes;
          consumedBytes += Buffer.byteLength(line, 'utf8') + 1;
          if (!line.trim()) continue;
          const wasAnchored = state.anchored;
          state.anchor_hit = false;
          feedTurnEvents(state, parseLine(line, sessionId), {
            sourceMessageId: reg.source_message_id, conversationId: reg.conversation_id, resolve, resolveDir, known, isLocalSkillsDir, shellDirs,
          });
          if (state.anchor_hit) scan.anchor_offset = lineStart; // a redelivery moves it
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
        Object.assign(scan, pickScanFields(state));
        // Each later message's picks are kept in the first message's scan as it
        // joins, so settling the turn never needs its registration later.
        for (const m of scan.members || []) {
          if (scan.member_picks?.[m]) continue;
          const picks = memberPicks(m, dir);
          if (picks) (scan.member_picks ||= {})[m] = picks;
        }
        cur.pre_known = state.pre_known === true;
        cur.pre_used = state.pre_used === true;
        if (state.ended) { scan.turn_ended = true; return endTurn(); }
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

// ── picked skills already in context (skill_in_context) ──────────────────────

/**
 * The picks that `turn` ({ ids, declined }) neither used nor
 * declined: the ones the session's context decides.
 */
function openPicks(picked, turn) {
  const ids = Array.isArray(turn?.ids) ? turn.ids : [];
  const declined = Array.isArray(turn?.declined) ? turn.declined : [];
  return picked.filter((id) => !ids.includes(id) && !declined.includes(id));
}

/**
 * Whether a pick `turn` did not use may still be in the session's context:
 * loaded earlier in the anchored log, or not known (no look-back, or a
 * partial one). False when every pick was used.
 */
function pickInContext(picked, turn, context) {
  const open = openPicks(picked, turn);
  if (open.length === 0) return false;
  const c = context;
  if (c?.status !== 'whole' || !Array.isArray(c.loaded) || c.unsure === true) return true;
  return open.some((id) => c.loaded.includes(id));
}

// Most entries walked in a picked skill's dir to match a relative path; past it, any path may match.
const PICK_WALK_LIMIT = 5000;

/** The dirs (absolute, with their files) of the skills `ids` in this host's skills dir. */
function pickDirs(ids, { resolveDir, shellDirs }) {
  const root = shellDirs?.skillsDir;
  const out = [];
  if (!root) return null;
  let names = [];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const name of names) {
    if (!ids.includes(resolveDir(name))) continue;
    const files = [];
    const stack = [path.join(root, name)];
    let full = false;
    while (stack.length && !full) {
      const dir = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (files.length >= PICK_WALK_LIMIT) { full = true; break; }
        const f = path.join(dir, e.name);
        files.push(f);
        if (e.isDirectory()) stack.push(f);
      }
    }
    out.push({ name, files, full });
  }
  return out;
}

/**
 * Whether what a call left unknown (skillFilesUsed's `maybe`) could touch one
 * of the picked skills' dirs (pickDirs; null: not known, so it could).
 */
function maybeTouches(maybe, picks) {
  if (!picks) return maybe.length > 0;
  for (const m of maybe) {
    if (m === 'any') return true;
    if (m.dir !== undefined && picks.some((p) => p.name === m.dir)) return true;
    if (m.rel === undefined) continue;
    const rel = path.normalize(m.rel).replace(/\/+$/, '');
    // `.` (`node .`), `..` or a glob may be any pick's.
    if (rel === '.' || rel.startsWith('..') || /[*?[]/.test(rel)) { if (picks.length) return true; continue; }
    if (picks.some((p) => p.full || p.files.some((f) => f.endsWith(`/${rel}`)))) return true;
  }
  return false;
}

/**
 * Read the anchored log back from its start to the anchor line, at most
 * `budget` bytes per call, for the skills loaded before the turn
 * (reg.scan.ctx: { status: 'reading' | 'whole' | 'partial' | 'skipped',
 * loaded, offset, end, unsure }). `unsure`: a call there could not be told and
 * could touch an open pick (maybeTouches). Skipped when no pick is left open by the turn; partial
 * when the anchor is further in than CONTEXT_LOOKBACK_BYTES, a record there
 * does not parse or is too long, or the log is now shorter than the anchor.
 * @returns {number} bytes read
 */
function advanceLookback(reg, { budget, ctx }) {
  const scan = reg.scan;
  const merged = mergedPicks(reg, ctx.dir);
  const picked = (merged?.withinLimits ? merged.picked : reg.selected_skill_ids) || [];
  if (!scan.ctx) {
    const end = scan.anchor_offset;
    if (reg.runtime !== 'claude' || !scan.anchor_log || openPicks(picked, scan).length === 0) scan.ctx = { status: 'skipped' };
    else if (!Number.isInteger(end) || end < 0 || end > CONTEXT_LOOKBACK_BYTES) scan.ctx = { status: 'partial', loaded: [] };
    else scan.ctx = { status: 'reading', loaded: [], offset: 0, end };
  }
  const c = scan.ctx;
  if (c.status !== 'reading') return 0;
  const file = scan.anchor_log;
  let size;
  try { size = fs.statSync(file).size; } catch { c.status = 'partial'; return 0; }
  if (size < c.end) { c.status = 'partial'; return 0; }
  const sessionId = path.basename(file, '.jsonl');
  let picks = null;
  const openDirs = () => (picks ||= pickDirs(openPicks(picked, scan), ctx));
  let bytes = 0;
  while (c.status === 'reading' && bytes < budget && c.offset < c.end) {
    const { lines, bytes: n, skippedLine } = readLines(file, c, budget - bytes, c.end, { allowLong: bytes === 0 });
    if (n === 0) break;
    bytes += n;
    if (skippedLine) { c.status = 'partial'; break; }
    for (const line of lines) {
      if (!line.trim()) continue;
      for (const ev of parseLine(line, sessionId)) {
        if (!ev || ev.t === 'unknown') { c.status = 'partial'; break; }
        if (ev.t !== 'tool_start') continue;
        const probe = { ids: [], reasons: [], bg_calls: [], bg_untracked: false, delegated: false };
        applyWorkEvent(probe, ev, ctx, { loadsOnly: true });
        for (const id of probe.ids) if (!c.loaded.includes(id)) c.loaded.push(id);
        // A read / run that cannot be told may have loaded a pick: only when
        // it could touch one (a relative path one of them has, its dir, or any).
        if (probe.cwd_unknown && maybeTouches(probe.maybe || [], openDirs())) c.unsure = true;
      }
      if (c.status !== 'reading') break;
    }
  }
  if (c.status === 'reading' && c.offset >= c.end) c.status = 'whole';
  if (c.status !== 'reading') { delete c.offset; delete c.end; delete c.skipping; }
  return bytes;
}

// The turn state advanceScan carries between ticks (feedTurnEvents works on a copy).
const SCAN_FIELDS = [
  'ids', 'reasons', 'delegated', 'bg_calls', 'bg_done', 'bg_tasks', 'bg_agents', 'bg_untracked', 'bg_failed', 'whole_turn',
  'members', 'merged', 'declined', 'decline_calls', 'cwd_unknown',
];
function pickScanFields(o) {
  const out = {};
  for (const k of SCAN_FIELDS) if (o[k] !== undefined) out[k] = o[k];
  return out;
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
      if (run.status_only === true && run.status_only_reason !== STATUS_ONLY_ACCESS_DENIED
        && !out.includes('status_only')) out.push('status_only');
      if (waiveMergedTurn) continue;
      if ((run.events || []).some((e) => e?.kind === 'notice' && e.code === 'merged_turn') && !out.includes('merged_turn')) out.push('merged_turn');
    }
  } catch {}
  return out;
}

/** Whether `reg` leads a merged turn by its own scan: the turn's first message, with later same-conversation ones. */
const headsMergedTurn = (reg) => reg.scan.merged !== true && (reg.scan.members || []).length > 0;

/**
 * The outcome of an ended turn: complete only with no reasons; an incomplete
 * one carries no skill ids. A turn that called a subagent is incomplete
 * (`delegated`) only when a skill the user picked was not seen used in the
 * main session (the subagent may have used it; its log is not read). A turn
 * another input entered (merged_input / merged_turn) is complete with no
 * skills when that is its only reason and the whole turn, read from its start
 * (whole_turn), used no skill (PRD v0.3.37 §6.5 ③) — never for a message
 * merged into another message's turn (Mia 12-10).
 * A message merged into another message's turn (`scan.merged`) is incomplete
 * (`merged_input`) unless that turn's verdict names it the lead (`verdict`,
 * readMergedVerdict): then the turn's skills and reasons are the verdict's,
 * checked against the turn's picks and this message's activity run.
 * @returns {{ complete: boolean, skillIds: string[], reasons: string[] }}
 */
export function finalizeScan(reg, { runStore, verdict } = {}) {
  const scan = reg.scan;
  const lead = verdict?.lead === true;
  const turn = lead && scan.merged === true ? verdict : scan;
  const coverage = lead ? verdict.coverage : null;
  const picked = coverage?.picked || reg.selected_skill_ids || [];
  const ids = Array.isArray(turn.ids) ? turn.ids : [];
  let reasons = [...(Array.isArray(turn.reasons) ? turn.reasons : [])];
  if (scan.merged === true && !lead && !reasons.includes('merged_input')) reasons.push('merged_input');
  if (scan.merged !== true && scan.merged_reason && !reasons.includes(scan.merged_reason)) reasons.push(scan.merged_reason);
  if (reg.runtime === 'claude') {
    for (const r of activityReasons({
      ...(runStore ? { runStore } : {}), convId: reg.conversation_id, sourceMessageId: reg.source_message_id,
      waiveMergedTurn: lead || headsMergedTurn(reg),
    })) {
      if (!reasons.includes(r)) reasons.push(r);
    }
    if (ids.length > MAX_SKILLS_USED_IDS && !reasons.includes('too_many')) reasons.push('too_many');
    // PRD v0.3.37 §6.5 ③: another input in the turn is no reason when the
    // whole turn used no skill at all — whichever input it was for, nothing
    // can be listed wrongly. Only when that is the turn's only reason, and
    // never for a message merged into another message's turn.
    if (scan.merged !== true && scan.whole_turn === true && ids.length === 0 && reasons.length > 0
      && reasons.every((r) => MERGED_REASONS.has(r))) {
      reasons = [];
    }
    if (turn.delegated === true && picked.some((id) => !ids.includes(id)) && !reasons.includes('delegated')) {
      reasons.push('delegated');
    }
    // PRD v0.3.46 §6.5 ① (wsb#1053): a relative path read or run where the
    // shell's dir was unknown may be a picked skill's; one not seen used
    // (and not declined) is 已指定, never 没用到.
    if (turn.cwd_unknown === true && openPicks(picked, { ids, declined: turn.declined }).length > 0 && !reasons.includes('cwd_unknown')) {
      reasons.push('cwd_unknown');
    }
    // A pick not used this turn but loaded earlier in the session (or not
    // known not to be): 已指定, never 没用到. Only
    // added to an otherwise complete turn (another reason already says 已指定).
    if (reasons.length === 0 && pickInContext(picked, { ids, declined: turn.declined }, verdict?.context || scan.ctx)) reasons.push('skill_in_context');
  }
  const complete = reasons.length === 0;
  return { complete, skillIds: complete ? [...ids] : [], reasons, ...(complete && coverage ? { coverage } : {}) };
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

function mergedPicks(reg, dir) {
  const members = reg.scan.members || [];
  if (!members.length) return null;
  const picksOf = (id) => (id === reg.source_message_id
    ? reg.selected_skill_ids
    : reg.scan.member_picks?.[id] || memberPicks(id, dir)) || [];
  const messages = [reg.source_message_id, ...members];
  const picked = [...new Set(messages.flatMap(picksOf))];
  return { messages, picked, picksOf, withinLimits: members.length <= 20 && picked.length <= MAX_PREFERRED_SKILLS };
}

/** Pick the first message with a delivered reply, waiting for the head's reply first.
 * Within the limits, carry the turn's picks and merged IDs to the lead.
 * A followable background turn keeps coverage on its head for the later report while its lead is still null.
 * Beyond the limits, picks outside the lead's own selection make the report incomplete (merged_picks).
 * For legacy Core, the reporter re-evaluates completeness before sending the fallback body.
 */
function settleMergedHead(reg, { dir, now }) {
  const scan = reg.scan;
  if (scan.merged_settled) return true;
  const { messages, picked, picksOf, withinLimits } = mergedPicks(reg, dir);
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
  const judge = lead || (turnReasons.length > 0 ? reg.source_message_id : null);
  const legacyComplete = judge && picked.every((id) => picksOf(judge).includes(id));
  const background = !lead && turnReasons.includes('deferred_work') && turnReasons.every((r) => FOLLOWABLE_REASONS.has(r));
  const coverage = withinLimits && (lead || background) ? {
    picked,
    mergedMessageIds: messages.filter((id) => id !== judge),
    legacyComplete: Boolean(legacyComplete),
  } : null;
  if (!coverage && judge && !legacyComplete) {
    lead = null;
    scan.merged_reason = 'merged_picks';
  }
  if (coverage && judge === reg.source_message_id) scan.merged_coverage = coverage;
  for (const m of scan.members) {
    if (!fs.existsSync(regPath(dir, m))) continue;
    const verdict = m === lead
      ? { lead: true, head: reg.source_message_id, ids: [...scan.ids], reasons: [], delegated: scan.delegated === true, cwd_unknown: scan.cwd_unknown === true, declined: [...(scan.declined || [])], coverage, ...(coverage ? { context: scan.ctx } : {}) }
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
  const verdict = scan.merged_coverage && { lead: true, coverage: scan.merged_coverage };
  return { action: 'go', outcome: finalizeScan(reg, { ...opts, verdict }) };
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
  const selected = (outcome.coverage?.picked || reg.scan.merged_coverage?.picked || reg.selected_skill_ids || []).length > 0;
  // Without a selection an incomplete turn shows nothing: stop reading early.
  if (!selected && reg.scan.reasons.length > 0) return { action: 'drop', why: 'incomplete_no_selection' };
  if (!reg.scan.ended_at) return { action: 'wait' };
  if (!selected && (!outcome.complete || outcome.skillIds.length === 0)) {
    return { action: 'drop', why: outcome.complete ? 'no_skills' : 'incomplete_no_selection' };
  }
  if (!replyMessageId) {
    // Codex: the end of its turn is not read here, so its reply may come late.
    // A turn waiting for its background calls may first reply with their
    // result (OPENM-1734): wait as long as the registration lives.
    const awaitsBackground = (reg.scan.bg_calls || []).length > 0 && reg.scan.bg_untracked !== true;
    const waitMs = reg.runtime === 'claude' && !awaitsBackground ? REPLY_WAIT_MS : SKILL_TURN_RETENTION_MS;
    if (now - reg.scan.ended_at < waitMs) return { action: 'wait' };
    return { action: 'drop', why: 'no_reply' };
  }
  const coverage = outcome.coverage;
  return {
    action: 'report', complete: outcome.complete, skillIds: outcome.skillIds, replyMessageId, reasons: outcome.reasons,
    ...(coverage ? { mergedMessageIds: coverage.mergedMessageIds, legacyComplete: coverage.legacyComplete } : {}),
  };
}

// ── follow-up after background work (OPENM-1734, wsb#988, PRD §6.5 ④) ─────────
//
// A first turn that started background calls (a Bash or a subagent run in the
// background) is reported incomplete (「已指定」). When each such call ends the
// runtime wakes the Agent with a task-notification naming the call's tool-use
// id; the Agent goes on in that wake-up turn. The registration is kept after
// that first report and the anchored log is read on, turn by turn:
//   - a turn none of whose inputs is a wake-up of one of the message's calls
//     is another input's turn: skipped (its skills are never credited);
//   - a call that already ended notifying again was woken anew (SendMessage,
//     possibly from another message): that notification is not a wake-up of
//     this message — a turn with only such ones is skipped, one that also
//     wakes a still-pending call of this message gives the follow up;
//   - a skipped turn that sends one of the message's still-running calls more
//     work (SendMessage to its task-id) gives the follow up: that call's later
//     rounds may be the other input's work;
//   - a turn with such a wake-up is a follow-up turn. It counts only when all
//     its other inputs are other messages AND it used no skill, started no
//     background work and had no degrading case (③: nothing can be credited
//     wrongly), or when it has no other input at all and no degrading case.
//     A wake-up of a task not of this message, a status other than completed,
//     deferred work with no completion wake-up (Monitor …), or any degrading
//     case (interrupt, unknown record, unrecognized skill) gives the follow up;
//   - background calls a follow-up turn starts are waited for as well, up to
//     MAX_FOLLOWUP_TURNS follow-up turns.
//   A notification is tied to a call by its tool-use id or, failing that, by
//   its task-id (from the call's result — agentId / backgroundTaskId — or an
//   earlier notification naming both): a background agent's final
//   notification often has no tool-use-id. An Agent call ends only on its
//   final-format notification (endsCall): a mid-run one, or one in wording not
//   recognized as final, makes its turn a follow-up turn without ending the
//   call — it stays pending (已指定).
// Once every call has ended (its final wake-up) and those turns ended, the message is
// re-reported to the SAME first reply, complete, with the skills of the first
// and follow-up turns — only when every skill the user picked is among them
// (a subagent's own skills are not seen). Otherwise nothing more is reported:
// only incomplete → complete, never back, never "not used" (cws-core keeps a
// complete row against a later incomplete one anyway). A task that never
// wakes (Agent restart, /clear, lost task) leaves the registration to expire
// at SKILL_TURN_RETENTION_MS, silently; a session group whose pointer moves to
// another session gives up at once.

const pendingCalls = (scan) => (scan.bg_calls || []).filter((id) => !(scan.bg_done || []).includes(id));

/**
 * After the first report: whether the turn is followed — a v3 registration
 * with a selection, whose only reasons are its background calls (and a
 * synchronous subagent, judged at the end), all of which can wake the Agent.
 * A missing groups.read grant alone does not block the follow-up.
 */
export function followable(reg, { runStore } = {}) {
  try {
    const scan = reg?.scan;
    if (!(reg.v >= 3) || reg.runtime !== 'claude' || !scan?.ended_at || !scan.anchor_log) return false;
    const picked = scan.merged_coverage?.picked || reg.selected_skill_ids || [];
    if (picked.length === 0) return false;
    // A message merged into another message's turn is never its lead's follow-up (Mia 12-10).
    if (scan.merged === true) return false;
    if (!Array.isArray(scan.bg_calls) || scan.bg_calls.length === 0 || scan.bg_untracked || scan.bg_failed) return false;
    if (scan.ids.length > MAX_SKILLS_USED_IDS) return false;
    const raw = [...scan.reasons, ...(scan.merged_reason ? [scan.merged_reason] : []), ...activityReasons({
      ...(runStore ? { runStore } : {}), convId: reg.conversation_id, sourceMessageId: reg.source_message_id,
      waiveMergedTurn: headsMergedTurn(reg),
    }), ...(pickInContext(picked, scan, scan.ctx) ? ['skill_in_context'] : [])];
    return raw.includes('deferred_work') && raw.every((r) => FOLLOWABLE_REASONS.has(r));
  } catch {
    return false;
  }
}

/** Start following a reported turn (mutates `reg`; the caller writes it). */
export function startFollow(reg, {
  replyMessageId, now = Date.now(),
  homeDir = process.env.HOME || '/tmp',
  zylosDir = path.join(homeDir, 'zylos'),
} = {}) {
  reg.follow = {
    reply_message_id: replyMessageId,
    started_at: now,
    // The session the group's pointer named then: a later other one is a new session.
    group_log: reg.session_group ? groupSessionLog(reg.session_group, { homeDir, zylosDir }) : null,
    turns: 0, ids: [], turn: null, result: null, abandoned: null,
    ...(reg.scan.merged_coverage ? { coverage: reg.scan.merged_coverage } : {}),
  };
  reg.report = { attempts: 0, next_at: 0 };
  return reg;
}

function newFollowTurn() {
  return {
    ours: [], done: [], foreign_wake: false, foreign_input: false, failed: false, reawoken: false, sent_to: [],
    ids: [], reasons: [], bg_calls: [], bg_tasks: {}, bg_agents: [], bg_untracked: false, delegated: false,
  };
}

/** All calls woke the Agent: decide the re-report (complete) or give up. */
function finishFollow(reg) {
  const f = reg.follow;
  const ids = [...reg.scan.ids];
  for (const id of f.ids) if (!ids.includes(id)) ids.push(id);
  if (ids.length > MAX_SKILLS_USED_IDS) { f.abandoned = 'too_many'; return; }
  if ((f.coverage?.picked || reg.selected_skill_ids || []).some((id) => !ids.includes(id))) { f.abandoned = 'picked_not_seen'; return; }
  f.result = { complete: true, skillIds: ids };
}

/** A turn of the anchored log after the first one ended. */
function closeFollowTurn(reg) {
  const f = reg.follow;
  const scan = reg.scan;
  const t = f.turn;
  f.turn = null;
  const give = (why) => { f.abandoned = why; };
  if (t.ours.length === 0) {
    // Another input's turn (or a re-woken call's only) — unless it handed one
    // of this message's still-running calls more work (SendMessage to its
    // task-id): that call's later rounds may then be the other input's work.
    const pending = pendingCalls(scan);
    const tasks = { ...(scan.bg_tasks || {}), ...t.bg_tasks };
    const target = (to) => Object.hasOwn(tasks, to) && pending.includes(tasks[to]);
    if ((t.sent_to || []).some(target)) return give('sent_to_pending');
    return;
  }
  // A re-woken ended call's round mixed with this message's own: not separable.
  if (t.reawoken) return give('woken_after_end');
  if (t.foreign_wake) return give('foreign_wake');
  if (t.failed) return give('task_not_completed');
  if (t.bg_untracked) return give('deferred_untracked');
  if (t.foreign_input) {
    // ③: shared with other input — counts only if nothing could be credited wrongly.
    const used = t.ids.length > 0 || t.reasons.length > 0 || t.bg_calls.length > 0 || t.delegated;
    if (used) return give('merged_input');
  }
  const degrading = t.reasons.filter((r) => r !== 'deferred_work');
  if (degrading.length > 0) return give(degrading.join(','));
  for (const id of t.ids) if (!f.ids.includes(id)) f.ids.push(id);
  for (const id of t.bg_calls) if (!scan.bg_calls.includes(id)) scan.bg_calls.push(id);
  Object.assign(scan.bg_tasks ||= {}, t.bg_tasks);
  for (const id of t.bg_agents) if (!(scan.bg_agents ||= []).includes(id)) scan.bg_agents.push(id);
  // Only a notification that ends its call (endsCall) is in t.done; the rest stay pending.
  for (const id of t.done) if (!scan.bg_done.includes(id)) scan.bg_done.push(id);
  f.turns += 1;
  if (pendingCalls(scan).length === 0) return finishFollow(reg);
  if (f.turns >= MAX_FOLLOWUP_TURNS) return give('too_many_followups');
}

/** Feed parsed events of the anchored log, after the first turn, into the follow. */
function feedFollowEvents(reg, events, ctx) {
  const f = reg.follow;
  const scan = reg.scan;
  for (const ev of events) {
    if (f.result || f.abandoned) return;
    if (!ev || ev.t === 'unknown') {
      if (f.turn) addReason(f.turn, 'unknown_record');
      continue;
    }
    if (ev.t === 'input') {
      if (!TURN_INPUT_FORMS.has(ev.form)) continue;
      f.turn ||= newFollowTurn();
      const t = f.turn;
      if (Array.isArray(ev.wake)) {
        for (const n of ev.wake) {
          const tasks = { ...(scan.bg_tasks ||= {}), ...t.bg_tasks };
          const mine = wakeCall(n, [...scan.bg_calls, ...t.bg_calls], tasks);
          if (!mine) { t.foreign_wake = true; continue; }
          // A call that already ended (in an earlier turn) notifying again was
          // woken anew — by SendMessage, possibly from another message's turn:
          // that round is not this message's work.
          if (scan.bg_done.includes(mine)) { t.reawoken = true; continue; }
          Object.assign(t.bg_tasks, tasks);
          if (!t.ours.includes(mine)) t.ours.push(mine);
          if (n.status !== 'completed') t.failed = true;
          else if (endsCall(n, mine, [...(scan.bg_agents || []), ...t.bg_agents]) && !t.done.includes(mine)) t.done.push(mine);
        }
      } else if (INTERRUPT_RE.test(ev.head || '')) {
        addReason(t, 'interrupted');
      } else {
        t.foreign_input = true;
      }
      continue;
    }
    if (ev.t === 'turn_end') {
      if (f.turn) {
        if (ev.interrupted === true) addReason(f.turn, 'interrupted');
        closeFollowTurn(reg);
      }
      continue;
    }
    if (!f.turn) continue;
    if (ev.t === 'tool_start' && ev.name === 'SendMessage' && typeof ev.input?.to === 'string') {
      (f.turn.sent_to ||= []).push(ev.input.to.trim());
    }
    applyWorkEvent(f.turn, ev, ctx);
  }
}

/**
 * Advance a followed registration by at most `budget` bytes of its anchored
 * log, from where the first turn ended. Sets reg.follow.result (re-report)
 * or reg.follow.abandoned (why not). Mutates `reg`. Never throws.
 * @returns {{ bytes: number }}
 */
export function advanceFollow(reg, {
  homeDir = process.env.HOME || '/tmp',
  zylosDir = path.join(homeDir, 'zylos'),
  skillsDir = path.join(zylosDir, '.claude/skills'),
  budget = SCAN_BYTES_PER_TICK,
} = {}) {
  const f = reg?.follow;
  let bytes = 0;
  if (!f || f.result || f.abandoned) return { bytes };
  const scan = reg.scan;
  try {
    if (!f.turn && pendingCalls(scan).length === 0) { finishFollow(reg); return { bytes }; }
    if (reg.session_group) {
      // Restart / new session of the group: the background tasks went with the old one.
      const g = groupSessionLog(reg.session_group, { homeDir, zylosDir });
      if (g && g !== scan.anchor_log && g !== f.group_log) { f.abandoned = 'session_changed'; return { bytes }; }
    }
    const file = scan.anchor_log;
    const cur = scan.logs?.[file];
    if (!file || !cur) { f.abandoned = 'log_missing'; return { bytes }; }
    let size;
    try { size = fs.statSync(file).size; } catch { return { bytes }; }
    if (size < cur.offset) { f.abandoned = 'log_rewritten'; return { bytes }; }
    let resolver = null;
    const map = () => (resolver ||= buildSkillIdMap({ skillsDir }));
    const ctx = {
      resolve: (name) => map().resolve(name),
      resolveDir: (dir) => map().resolveDir(dir),
      known: (name) => map().known(name),
      isLocalSkillsDir: (p, base) => isHostSkillsDir(p, { homeDir, zylosDir, skillsDir }, base),
      shellDirs: { homeDir, zylosDir, skillsDir },
    };
    const sessionId = path.basename(file, '.jsonl');
    while (bytes < budget && cur.offset < size && !f.result && !f.abandoned) {
      const { lines, bytes: n, skippedLine } = readLines(file, cur, budget - bytes, size, { allowLong: bytes === 0 });
      if (n === 0) break;
      bytes += n;
      if (skippedLine && f.turn) addReason(f.turn, 'unknown_record');
      for (const l of lines) {
        if (!l.trim()) continue;
        feedFollowEvents(reg, parseLine(l, sessionId), ctx);
        if (f.result || f.abandoned) break;
      }
    }
  } catch {
    // Retried on the next tick.
  }
  return { bytes };
}
