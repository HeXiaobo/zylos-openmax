import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  registerSkillTurn, readSkillTurn, writeSkillTurn, advanceScan, finalizeScan, resolveTurnOutcome, planFirstReply,
  followable, CONTEXT_LOOKBACK_BYTES, declinedArgs,
} from './skills-used.js';
import { encodeProjectDir } from './collector.js';
import { createRunStore } from './run-store.js';
import { MAX_LINE_BYTES } from './constants.js';

// OPENM-1396, PRD v0.3.43 §6.5 (Mia 12-15): a picked skill loaded in an
// earlier turn of the same session may be answered from context without a
// new load. Per picked skill: loaded earlier + used → listed; loaded earlier +
// not used → 已指定 (skill_in_context); not loaded + not used → 没用到
// (complete); not loaded + used → listed.

const S = '781396000000000101';
const S2 = '781396000000000102';
const CONV = 'cv-dm-ctx';
const ORG = 'org-ctx';
const AGENT = 'agent-member-ctx';
const WEATHER = 'sk_mkt_weather_7';
const FAQ = 'local:openmax-product-faq';

function makeHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-ctx-'));
  const zylosDir = path.join(home, 'zylos');
  const skills = path.join(zylosDir, '.claude/skills');
  const mk = (dir, name, extra = {}) => {
    fs.mkdirSync(path.join(skills, dir), { recursive: true });
    fs.writeFileSync(path.join(skills, dir, 'SKILL.md'), `---\nname: ${name}\n---\n# ${name}\n`);
    for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(skills, dir, f), c);
  };
  mk('market--weather', '天气查询', { '.market-managed': JSON.stringify({ skill_id: WEATHER }) });
  mk('openmax-product-faq', 'openmax-product-faq');
  mk('weekly-report', 'weekly-report');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ runtime: 'claude' }));
  const projDir = path.join(home, '.claude/projects', encodeProjectDir(fs.realpathSync(zylosDir)));
  fs.mkdirSync(projDir, { recursive: true });
  return { home, zylosDir, projDir, stateDir: path.join(home, 'state'), runsDir: path.join(home, 'runs') };
}

let clock = Date.parse('2026-12-15T08:26:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();

function inbound(id = S) {
  return `[OPENMAX DM]\n<message-context conversation-id="${CONV}" source-message-id="${id}"/>\n<current-message>\n知予 said: 今天上海天气\n</current-message>\n---- reply via: node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "openmax" "${CONV}|type:dm|msg:${id}"`;
}
const userRec = (content, extra = {}) => ({ type: 'user', timestamp: ts(), uuid: `u${clock}`, message: { content }, ...extra });
const toolRec = (name, input, extra = {}) => ({ type: 'assistant', timestamp: ts(), uuid: `a${clock}`, message: { content: [{ type: 'tool_use', id: `toolu_${clock}`, name, input }] }, ...extra });
const skillRec = (skill, extra) => toolRec('Skill', { skill }, extra);
const sendRec = (id = S) => toolRec('Bash', { command: `node c4-send.js "openmax" "${CONV}|type:dm|msg:${id}" "晴"` });
const turnEnd = () => ({ type: 'system', subtype: 'turn_duration', timestamp: ts() });
const queued = (prompt) => ({ type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });
// Claude Code 2.1.280's compaction records (shape from this host's logs; ids made up).
const compactBoundary = () => ({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', isMeta: false, timestamp: ts(), uuid: `c${clock}`,
  level: 'info', compactMetadata: { trigger: 'auto', preTokens: 167818, postTokens: 13976 },
});
const compactSummary = () => userRec('This session is being continued from a previous conversation that ran out of context. …', { isCompactSummary: true, isVisibleInTranscriptOnly: true });
const line = (r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`;
// Claude Code records carry the shell's dir (`cwd`); a test record without the key starts in the zylos dir.
const withHostCwd = (host, r) => (r && typeof r === 'object' && !('cwd' in r) ? { ...r, cwd: host.zylosDir } : r);
const LOG = 'sess-ctx.jsonl';

function appendLog(host, records, name = LOG) {
  const p = path.join(host.projDir, name);
  fs.appendFileSync(p, records.flat().map((r) => line(withHostCwd(host, r))).join(''));
  return p;
}

function register(host, { id = S, selected = [WEATHER] } = {}) {
  return registerSkillTurn({
    sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected,
    dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now: clock,
  });
}

function advance(host, id = S, extra = {}) {
  const reg = readSkillTurn(id, { dir: host.stateDir });
  const r = advanceScan(reg, { dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now: clock, ...extra });
  writeSkillTurn(reg, { dir: host.stateDir });
  return { reg, ...r };
}

const outcomeOf = (host, reg) => finalizeScan(reg, { runStore: createRunStore({ dir: host.runsDir }) });

/** Earlier turns (`before`), then register and write this turn; scan to its end. */
function turnAfter(host, before, records, { selected = [WEATHER] } = {}) {
  appendLog(host, before);
  assert.equal(register(host, { selected }), true);
  appendLog(host, records);
  const { reg, ended } = advance(host);
  assert.equal(ended, true, 'turn ended');
  return { reg, out: outcomeOf(host, reg) };
}

const EARLIER_WEATHER = [userRec('16:26 上海天气?'), skillRec('天气查询'), turnEnd()];
const COMPLETE_NONE = { complete: true, skillIds: [], reasons: [] };
const IN_CONTEXT = { complete: false, skillIds: [], reasons: ['skill_in_context'] };

test('case 1: loaded in an earlier turn and used again this turn → listed, complete', () => {
  const host = makeHost();
  const { out } = turnAfter(host, EARLIER_WEATHER, [userRec(inbound()), skillRec('天气查询'), sendRec(), turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] });
});

test('case 2: loaded in an earlier turn, answered from context (no new load) → 已指定 (skill_in_context), no ids', () => {
  const host = makeHost();
  const { reg, out } = turnAfter(host, EARLIER_WEATHER, [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(out, IN_CONTEXT);
  assert.deepEqual(reg.scan.ctx, { status: 'whole', loaded: [WEATHER] });
  // An earlier SKILL.md read is a load too (the topic's openmax-product-faq case).
  const host2 = makeHost();
  const readFaq = toolRec('Read', { file_path: path.join(host2.zylosDir, '.claude/skills/openmax-product-faq/SKILL.md') });
  assert.deepEqual(turnAfter(host2, [userRec('积分怎么算'), readFaq, turnEnd()], [userRec(inbound()), sendRec(), turnEnd()], { selected: [FAQ] }).out, IN_CONTEXT);
});

test('case 3: not loaded earlier, not used → 没用到 stays complete with no ids', () => {
  const host = makeHost();
  // An earlier turn used another skill only.
  const { reg, out } = turnAfter(host, [userRec('周报'), skillRec('weekly-report'), turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(out, COMPLETE_NONE);
  assert.deepEqual(reg.scan.ctx, { status: 'whole', loaded: ['local:weekly-report'] });
});

test('case 4: not loaded earlier, used this turn → listed, complete; no look-back is read when every pick was used', () => {
  const host = makeHost();
  const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), skillRec('天气查询'), turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] });
  assert.deepEqual(reg.scan.ctx, { status: 'skipped' });
});

test('mixed picks: one in context and unused makes the whole turn 已指定; an unpicked skill loaded earlier does not matter', () => {
  const host = makeHost();
  assert.deepEqual(turnAfter(host, EARLIER_WEATHER, [userRec(inbound()), skillRec('openmax-product-faq'), turnEnd()], { selected: [WEATHER, FAQ] }).out, IN_CONTEXT);
  const host2 = makeHost();
  assert.deepEqual(turnAfter(host2, EARLIER_WEATHER, [userRec(inbound()), sendRec(), turnEnd()], { selected: [FAQ] }).out, COMPLETE_NONE);
});

test('an earlier read of a skill\'s reference or run of its script is a load too (PRD v0.3.43 §6.5)', () => {
  for (const rec of [
    toolRec('Bash', { command: 'python3 ~/zylos/.claude/skills/market--weather/scripts/fetch.py 上海' }),
    toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/market--weather/references/cities.md' }),
  ]) {
    const host = makeHost();
    assert.deepEqual(turnAfter(host, [userRec('x'), rec, turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]).out, IN_CONTEXT, JSON.stringify(rec.message.content[0].input));
  }
  // An earlier write into the skill's dir is not a load.
  const host = makeHost();
  const write = toolRec('Bash', { command: 'echo x > ~/zylos/.claude/skills/market--weather/references/cities.md' });
  assert.deepEqual(turnAfter(host, [userRec('x'), write, turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]).out, COMPLETE_NONE);
  // This turn running the skill's script is a use (case 1).
  const host2 = makeHost();
  const run = toolRec('Bash', { command: 'python3 ~/zylos/.claude/skills/market--weather/scripts/fetch.py 上海' });
  assert.deepEqual(turnAfter(host2, EARLIER_WEATHER, [userRec(inbound()), run, turnEnd()]).out, { complete: true, skillIds: [WEATHER], reasons: [] });
});

test('a load inside a subagent (sidechain record) earlier is not the main session\'s context', () => {
  const host = makeHost();
  const { out } = turnAfter(host, [userRec('x'), skillRec('天气查询', { isSidechain: true }), turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(out, COMPLETE_NONE);
});

test('another session\'s log: a load there is not this session\'s context', () => {
  const host = makeHost();
  appendLog(host, EARLIER_WEATHER, 'other-session.jsonl');
  const { out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(out, COMPLETE_NONE);
});

test('compaction: a load before a compact_boundary still counts as in context (Claude Code re-attaches invoked skills)', () => {
  const host = makeHost();
  const before = [
    ...EARLIER_WEATHER, compactBoundary(), compactSummary(),
    { type: 'attachment', timestamp: ts(), uuid: `i${clock}`, attachment: { type: 'invoked_skills', skills: [{ name: '天气查询', path: '/x', content: '…' }] } },
    userRec('别的问题'), turnEnd(),
  ];
  assert.deepEqual(turnAfter(host, before, [userRec(inbound()), sendRec(), turnEnd()]).out, IN_CONTEXT);
  // A boundary with nothing loaded before or after it: still 没用到.
  const host2 = makeHost();
  assert.deepEqual(turnAfter(host2, [userRec('hi'), turnEnd(), compactBoundary(), compactSummary()], [userRec(inbound()), sendRec(), turnEnd()]).out, COMPLETE_NONE);
});

test('look-back failure → 已指定, never 没用到: an unreadable record before the anchor, an anchor too far in, the log rewritten', () => {
  // A record before the anchor that does not parse (it may have hidden a load).
  let host = makeHost();
  let r = turnAfter(host, [userRec('hi'), '{not json', turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, IN_CONTEXT);
  assert.equal(r.reg.scan.ctx.status, 'partial');
  // The anchor further into the log than CONTEXT_LOOKBACK_BYTES: nothing is read back.
  host = makeHost();
  const p = path.join(host.projDir, LOG);
  fs.writeFileSync(p, line(userRec('x'.repeat(1024))).repeat(Math.ceil(CONTEXT_LOOKBACK_BYTES / 1024) + 1));
  assert.equal(register(host), true);
  appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
  const a = advance(host);
  assert.equal(a.ended, true);
  assert.ok(a.bytes < 4096, `read ${a.bytes} bytes`);
  assert.deepEqual(outcomeOf(host, a.reg), IN_CONTEXT);
  assert.equal(a.reg.scan.ctx.status, 'partial');
  // The log rewritten (shorter than the anchor) while the look-back is read over ticks.
  host = makeHost();
  turnAfterTicks(host, (file) => fs.writeFileSync(file, ''));
});

test('look-back failure → 已指定: an over-long line before the anchor (skipped, it may have hidden a load)', () => {
  const host = makeHost();
  const p = appendLog(host, [userRec('hi'), turnEnd()]);
  fs.appendFileSync(p, line(userRec('x'.repeat(MAX_LINE_BYTES + 16))));
  appendLog(host, [userRec('again'), turnEnd()]);
  assert.equal(register(host), true);
  appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
  let r;
  for (let i = 0; i < 10 && !r?.ended; i++) r = advance(host);
  assert.equal(r.ended, true);
  assert.equal(r.reg.scan.ctx.status, 'partial');
  assert.deepEqual(outcomeOf(host, r.reg), IN_CONTEXT, 'not a complete 没用到');
});

test('look-back failure → 已指定: the log deleted while the look-back is read over ticks (cannot stat it)', () => {
  turnAfterTicks(makeHost(), (file) => fs.unlinkSync(file));
});

/** Earlier turns, then this turn, with a tiny budget so the look-back spans ticks; `between` runs after the first tick. */
function turnAfterTicks(host, between) {
  const before = Array.from({ length: 20 }, (_, i) => [userRec(`q${i}`), turnEnd()]).flat();
  appendLog(host, before);
  assert.equal(register(host), true);
  const turn = [userRec(inbound()), sendRec(), turnEnd()];
  const file = appendLog(host, turn);
  let r = advance(host, S, { budget: Buffer.byteLength(turn.map(line).join('')) });
  assert.equal(r.ended, false, 'turn_end seen, look-back not started within the budget yet');
  r = advance(host, S, { budget: 300 });
  assert.equal(r.ended, false);
  between(file);
  r = advance(host, S, { budget: 1 << 20 });
  assert.equal(r.ended, true);
  assert.equal(r.reg.scan.ctx.status, 'partial');
  assert.deepEqual(outcomeOf(host, r.reg), IN_CONTEXT);
}

test('cost: the look-back reads only the anchored log up to the anchor, within the per-tick budget, then the turn ends', () => {
  const host = makeHost();
  const before = [...EARLIER_WEATHER, ...Array.from({ length: 30 }, (_, i) => [userRec(`q${i}`), turnEnd()]).flat()];
  const p = appendLog(host, before);
  const prefix = fs.statSync(p).size;
  assert.equal(register(host), true);
  const turn = [userRec(inbound()), sendRec(), turnEnd()];
  appendLog(host, turn);
  const budget = 1000;
  let total = 0;
  let r;
  let ticks = 0;
  do {
    r = advance(host, S, { budget });
    assert.ok(r.bytes <= budget + 1024, `tick read ${r.bytes}`);
    total += r.bytes;
    ticks++;
  } while (!r.ended && ticks < 100);
  assert.equal(r.ended, true);
  assert.ok(ticks > 3, `${ticks} ticks`);
  assert.equal(total, prefix + Buffer.byteLength(turn.map((r) => line(withHostCwd(host, r))).join('')), 'each byte once: the prefix by the look-back, the turn by the scan');
  assert.deepEqual(outcomeOf(host, r.reg), IN_CONTEXT);
  // A turn with no pick never reads back.
  const host2 = makeHost();
  const p2 = appendLog(host2, EARLIER_WEATHER);
  assert.equal(register(host2, { selected: [] }), true);
  appendLog(host2, turn);
  const r2 = advance(host2);
  assert.equal(r2.ended, true);
  assert.equal(r2.bytes, Buffer.byteLength(turn.map((r) => line(withHostCwd(host2, r))).join('')), `the turn only, not the ${fs.statSync(p2).size}-byte log`);
  assert.deepEqual(r2.reg.scan.ctx, { status: 'skipped' });
});

test('a registration that ended with no look-back result (older plugin) → a pick left open is 已指定', () => {
  const host = makeHost();
  const { reg } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  delete reg.scan.ctx;
  assert.deepEqual(outcomeOf(host, reg), IN_CONTEXT);
});

test('a redelivered message: the look-back runs up to the last delivery, so the first delivery\'s load is context', () => {
  const host = makeHost();
  appendLog(host, [userRec('hi'), turnEnd()]);
  assert.equal(register(host), true);
  appendLog(host, [userRec(inbound()), skillRec('天气查询'), userRec(inbound()), sendRec(), turnEnd()]);
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.deepEqual(outcomeOf(host, reg), IN_CONTEXT);
});

test('skill_in_context is not followable: a background turn with a pick left in context is not followed', () => {
  const host = makeHost();
  const bg = toolRec('Bash', { command: 'sleep 5', run_in_background: true });
  const { reg, out } = turnAfter(host, EARLIER_WEATHER, [userRec(inbound()), sendRec(), bg, turnEnd()]);
  assert.deepEqual(out.reasons, ['deferred_work'], 'another reason already says 已指定');
  assert.equal(followable(reg, { runStore: createRunStore({ dir: host.runsDir }) }), false);
  // The same turn without the earlier load is followed as before.
  const host2 = makeHost();
  const r2 = turnAfter(host2, [userRec('hi'), turnEnd()], [userRec(inbound()), sendRec(), bg, turnEnd()]);
  assert.equal(followable(r2.reg, { runStore: createRunStore({ dir: host2.runsDir }) }), true);
});

test('merged turn: the lead\'s own picks decide skill_in_context (msg2 leads, its pick loaded in an earlier turn)', () => {
  const run = (msg1Used) => {
    const host = makeHost();
    appendLog(host, EARLIER_WEATHER);
    for (const [id, selected] of [[S, []], [S2, [WEATHER]]]) assert.equal(register(host, { id, selected }), true);
    appendLog(host, [userRec(inbound()), ...msg1Used, queued(inbound(S2)), skillRec('weekly-report'), sendRec(S2), turnEnd()]);
    for (const id of [S, S2]) assert.equal(advance(host, id).ended, true, id);
    planFirstReply({ sourceMessageId: S2, convId: CONV, dir: host.stateDir }).settle('ok', '7913960000000000002');
    const runStore = createRunStore({ dir: host.runsDir });
    const head = readSkillTurn(S, { dir: host.stateDir });
    // msg1 has no reply: msg2 leads once REPLY_WAIT_MS has passed.
    assert.equal(resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at + 6 * 60 * 1000, runStore }).action, 'go');
    const lead = readSkillTurn(S2, { dir: host.stateDir });
    return resolveTurnOutcome(lead, { dir: host.stateDir, now: lead.scan.ended_at, runStore }).outcome;
  };
  // msg2's pick, loaded in the earlier turn, not used in the merged turn → 已指定.
  assert.deepEqual(run([]), IN_CONTEXT);
  // Used in msg1's part of the turn (before msg2 was inserted): the turn's skills are the lead's → listed.
  assert.deepEqual(run([skillRec('天气查询')]), { complete: true, skillIds: [WEATHER, 'local:weekly-report'], reasons: [] });
});

// d518 「不适用」: the Agent read a picked skill, found it does not apply, said so and ran the marker.
const decline = (skill, cli = '~/zylos/.claude/skills/openmax/src/cli/skills.js') => toolRec('Bash', { command: `node ${cli} decline ${skill}` });
// A read in the host's own skills dir (a /home/x path is no host path, so it would not be a use and the mark would remove nothing).
const readWeather = (h) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills/market--weather/SKILL.md') });

test('decline: a read then the mark → the skill leaves the list (没用到, complete); other skills stay', () => {
  for (const arg of [WEATHER, 'market--weather', '"market--weather"']) {
    const host = makeHost();
    const read = toolRec('Read', { file_path: path.join(host.zylosDir, '.claude/skills/market--weather/SKILL.md') });
    const { out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), read, skillRec('weekly-report'), decline(arg), sendRec(), turnEnd()]);
    assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] }, arg);
  }
});

test('decline: a formal Skill call after the mark lists it again; a read or a script run after it does not', () => {
  let host = makeHost();
  let r = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), readWeather(host), decline(WEATHER), skillRec('天气查询'), turnEnd()]);
  assert.deepEqual(r.out, { complete: true, skillIds: [WEATHER], reasons: [] });
  host = makeHost();
  const run = toolRec('Bash', { command: 'python3 ~/zylos/.claude/skills/market--weather/scripts/fetch.py' });
  r = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), skillRec('天气查询'), decline('market--weather'), run, turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
});

test('decline: only removes — a decline of an unused or unknown skill adds nothing; unmarked turns are unchanged', () => {
  const host = makeHost();
  const { out } = turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), skillRec('weekly-report'), decline('openmax-product-faq'), decline('no-such-skill'), turnEnd()], { selected: [WEATHER, FAQ] });
  assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
  // Not the marker: another CLI's decline, a mention in an echo.
  // Nor a name the CLI refuses (not one shell-safe word): no decline ran (OPENM-1903).
  for (const command of ['node /tmp/other.js decline market--weather', 'echo "node src/cli/skills.js decline market--weather"',
    'node ~/zylos/.claude/skills/openmax/src/cli/skills.js decline 天气查询']) {
    const h = makeHost();
    const recs = [userRec(inbound()), skillRec('天气查询'), toolRec('Bash', { command }), turnEnd()];
    assert.deepEqual(turnAfter(h, [userRec('hi'), turnEnd()], recs).out, { complete: true, skillIds: [WEATHER], reasons: [] }, command);
  }
});

test('decline: a pick loaded in an earlier turn and marked this turn is a definite 没用到, not skill_in_context; an earlier turn\'s mark does not count', () => {
  let host = makeHost();
  let r = turnAfter(host, EARLIER_WEATHER, [userRec(inbound()), decline(WEATHER), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
  assert.deepEqual(r.reg.scan.ctx, { status: 'skipped' }, 'nothing to look back for');
  host = makeHost();
  r = turnAfter(host, [...EARLIER_WEATHER.slice(0, 2), decline(WEATHER), turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, IN_CONTEXT);
});

test('decline: an earlier turn\'s single command that reads the skill and marks it still leaves it loaded (marks of earlier turns do not count)', () => {
  const host = makeHost();
  const both = toolRec('Bash', { command: `cat ~/zylos/.claude/skills/market--weather/SKILL.md && node ~/zylos/.claude/skills/openmax/src/cli/skills.js decline ${WEATHER}` });
  const r = turnAfter(host, [userRec('16:26 上海天气?'), both, turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, IN_CONTEXT);
  assert.deepEqual(r.reg.scan.ctx, { status: 'whole', loaded: [WEATHER] });
});

// OPENM-1903 / wsb#1053: several picks that do not apply are declined in one call, ids written out.
const DECLINE_CLI = '~/zylos/.claude/skills/openmax/src/cli/skills.js';
const declineMany = (...skills) => toolRec('Bash', { command: `node ${DECLINE_CLI} decline ${skills.join(' ')}` });
const readSkill = (h, dir) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills', dir, 'SKILL.md') });
// X1 / X2: three more local picks besides the host's own two (five in all).
const PICK_DIRS = ['weekly-report', 'openmax-product-faq', 'price-watch', 'trip-plan', 'doc-lint'];
const PICKS = PICK_DIRS.map((d) => `local:${d}`);
function withPicks(host) {
  for (const d of PICK_DIRS.slice(2)) {
    fs.mkdirSync(path.join(host.zylosDir, '.claude/skills', d), { recursive: true });
    fs.writeFileSync(path.join(host.zylosDir, '.claude/skills', d, 'SKILL.md'), `---\nname: ${d}\n---\n# ${d}\n`);
  }
  return host;
}

test('decline a b c (OPENM-1903): every operand is declined', () => {
  const host = withPicks(makeHost());
  const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), ...PICK_DIRS.slice(0, 3).map((d) => readSkill(host, d)), declineMany('weekly-report', '"local:openmax-product-faq"', "'price-watch'"), sendRec(), turnEnd()],
    { selected: PICKS.slice(0, 3) });
  assert.deepEqual(out, COMPLETE_NONE);
  assert.deepEqual(reg.scan.declined, PICKS.slice(0, 3));
});

test('X1 / X2 (OPENM-1903): five picks read and declined in one call, the Agent used the weather skill → none used + Agent also used', () => {
  // X1: the picks read this turn. X2: loaded in an earlier turn, declined this turn (no skill_in_context).
  for (const [label, before, reads] of [
    ['X1 read this turn', () => [userRec('hi'), turnEnd()], (h) => PICK_DIRS.map((d) => readSkill(h, d))],
    ['X2 loaded earlier', (h) => [userRec('older turn'), ...PICK_DIRS.map((d) => readSkill(h, d)), turnEnd()], () => []],
  ]) {
    const host = withPicks(makeHost());
    const { out } = turnAfter(host, before(host),
      [userRec(inbound()), ...reads(host), declineMany(...PICK_DIRS), skillRec('天气查询'), sendRec(), turnEnd()], { selected: PICKS });
    assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] }, label);
  }
});

test('decline in a loop (`for s in a b; do … decline $s; done`, wsb#1053) declines nothing: no false 没用到, still 已指定', () => {
  const loop = (q = '') => toolRec('Bash', { command: `for s in weekly-report openmax-product-faq; do node ${DECLINE_CLI} decline ${q}$s${q}; done` });
  for (const q of ['', '"']) {
    // Loaded in an earlier turn, answered from context: skill_in_context as before.
    let host = makeHost();
    let r = turnAfter(host, [userRec('older turn'), readSkill(host, 'weekly-report'), readSkill(host, 'openmax-product-faq'), turnEnd()],
      [userRec(inbound()), loop(q), skillRec('天气查询'), sendRec(), turnEnd()], { selected: PICKS.slice(0, 2) });
    assert.deepEqual(r.out, IN_CONTEXT, `in context ${q}`);
    assert.deepEqual(r.reg.scan.declined, [], `$s is no id ${q}`);
    // Read through the same loop variable: unrecognized_skill as before.
    host = makeHost();
    const loopRead = toolRec('Bash', { command: 'for s in weekly-report openmax-product-faq; do cat ~/zylos/.claude/skills/$s/SKILL.md; done' });
    r = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), loopRead, loop(q), skillRec('天气查询'), sendRec(), turnEnd()], { selected: PICKS.slice(0, 2) });
    assert.deepEqual(r.out, { complete: false, skillIds: [], reasons: ['unrecognized_skill'] }, `loop read ${q}`);
    assert.deepEqual(r.reg.scan.declined, [], `$s is no id ${q}`);
  }
});

// Run `decline weekly-report <rest>` after reading weekly-report and faq (both picked); return the scan.
function declineWithRest(rest) {
  const host = makeHost();
  const cmd = `node ${DECLINE_CLI} decline weekly-report ${rest}`;
  return turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), readSkill(host, 'weekly-report'), readSkill(host, 'openmax-product-faq'), toolRec('Bash', { command: cmd }), sendRec(), turnEnd()],
    { selected: PICKS.slice(0, 2) });
}

test('decline: one operand that is not a skill word written out voids the whole command (expansion, glob, refused word, unknown redirect)', () => {
  for (const rest of ['$x', '"$y"', '${s}', '"$UNSET"', "$'openmax-product-faq'", '$(echo openmax-product-faq)', '`echo openmax-product-faq`',
    'price-watch$(echo -v2)', 'fa"$(echo q)"', '<(echo x)', 'openmax-product-fa?', 'openmax-product-faq*', 'fa[q]', 'openmax-product-{faq,x}',
    '天气查询', "''", '""', 'skills/x', "'$s'", '"openmax-product-faq*"', '~/x', 'a\\ b', "'openmax-product-'faq", 'faq>/dev/null',
    '<&0 天气查询', '0<&- 天气查询', '3<&0', '>|/dev/null 天气查询', '{fd}>openmax-product-faq']) {
    const { reg, out } = declineWithRest(`${rest} openmax-product-faq`);
    // Nothing declined: both reads stay uses.
    assert.deepEqual(out, { complete: true, skillIds: PICKS.slice(0, 2), reasons: [] }, rest);
    assert.deepEqual(reg.scan.declined || [], [], rest);
  }
  // A redirect without its target.
  assert.deepEqual(declineWithRest('openmax-product-faq >').reg.scan.declined || [], []);
});

test('decline with a redirect the scan knows: the redirect and its target word are no operand (output, input, here-string, heredoc; fd-prefixed, attached, spaced)', () => {
  for (const rest of ['2>/dev/null', '> openmax-product-faq', '>>openmax-product-faq', '>> openmax-product-faq', '10> openmax-product-faq',
    '2>&1', '>& openmax-product-faq', '>&openmax-product-faq', '2>&-', '&> openmax-product-faq', '&>> openmax-product-faq',
    '< openmax-product-faq', '<openmax-product-faq', '0< openmax-product-faq', '0<openmax-product-faq', '<> openmax-product-faq', '3<>openmax-product-faq',
    '<<< openmax-product-faq', '<<<openmax-product-faq', '0<<< openmax-product-faq',
    '<<openmax-product-faq\nx\nopenmax-product-faq', '<< openmax-product-faq\nx\nopenmax-product-faq',
    '<<- openmax-product-faq\nx\nopenmax-product-faq', "<<'openmax-product-faq'\nx\nopenmax-product-faq", '<<-openmax-product-faq\nx\nopenmax-product-faq']) {
    const { reg, out } = declineWithRest(rest);
    // weekly-report written out → 没用到; faq is only a redirect target or heredoc delimiter: still listed as used.
    assert.deepEqual(out, { complete: true, skillIds: [FAQ], reasons: [] }, rest);
    assert.deepEqual(reg.scan.declined, ['local:weekly-report'], rest);
  }
  // Quoted skill words are written out too.
  const { reg } = declineWithRest(`'openmax-product-faq'`);
  assert.deepEqual(reg.scan.declined, PICKS.slice(0, 2));
});

test('decline: the CLI path and the subcommand may be quoted', () => {
  for (const cmd of [`node "$HOME/zylos/.claude/skills/openmax/src/cli/skills.js" decline weekly-report`,
    `node '/home/x/zylos/.claude/skills/openmax/src/cli/skills.js' "decline" weekly-report`, `node ${DECLINE_CLI} 'decline' weekly-report`]) {
    const host = makeHost();
    const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()],
      [userRec(inbound()), readSkill(host, 'weekly-report'), toolRec('Bash', { command: cmd }), sendRec(), turnEnd()], { selected: PICKS.slice(0, 1) });
    assert.deepEqual(out, COMPLETE_NONE, cmd);
    assert.deepEqual(reg.scan.declined, ['local:weekly-report'], cmd);
  }
});

// Real bash runs each command against a stand-in for the CLI at …/src/cli/skills.js that logs what the real CLI
// declined (its main()); the scan must never decline a skill the CLI did not (a false 没用到), and for the
// commands marked exact it must decline just what the CLI did. CLI = the stand-in's path; files a, b, weekly
// and faq exist in the cwd (globs match), $s / $x hold faq.
const BASH_CASES = [
  ["node CLI decline weekly faq", true],
  ["node CLI decline weekly \\faq", false],
  ["node CLI decline weekly fa\\q", false],
  ["node CLI decline weekly 'fa'\"q\"", false],
  ["node CLI decline weekly $'faq'", false],
  ["node CLI decline weekly $\"faq\"", false],
  ["node CLI decline weekly \"fa\\q\"", false],
  ["node CLI decline weekly \"fa\\\"q\"", false],
  ["node CLI decline weekly faq\\\n more", false],
  ["node CLI decline weekly >faq", true],
  ["node CLI decline weekly 1>faq", true],
  ["node CLI decline weekly 2> faq", true],
  ["node CLI decline weekly 10> faq", true],
  ["node CLI decline weekly {fd}> faq", false],
  ["node CLI decline weekly >| faq", false],
  ["node CLI decline weekly &>> faq", true],
  ["node CLI decline weekly >& faq", true],
  ["node CLI decline weekly 2>&- faq", true],
  ["node CLI decline weekly <&- faq", false],
  ["node CLI decline weekly <& 0 faq", false],
  ["node CLI decline weekly >& 2 faq", true],
  ["node CLI decline weekly < faq b", true],
  ["node CLI decline weekly <<< 'faq x' b", true],
  ["node CLI decline weekly <<<\"faq\" b", true],
  ["node CLI decline weekly <(echo faq) b", false],
  ["node CLI decline weekly >(cat) b", false],
  ["node CLI decline weekly faq; echo b", true],
  ["node CLI decline weekly && node CLI decline faq", true],
  ["node CLI decline weekly | cat", true],
  ["echo x | node CLI decline weekly faq", true],
  ["env node CLI decline weekly faq", true],
  ["command node CLI decline weekly faq", true],
  ["FOO=1 node CLI decline weekly faq", true],
  ["node --no-warnings CLI decline weekly faq", false],
  ["node CLI decline weekly faq #comment", true],
  ["node CLI decline weekly faq#x", true],
  ["node CLI decline weekly 'faq b'", true],
  ["node CLI decline weekly \"faq b\"", true],
  ["node CLI decline weekly ''faq", false],
  ["node CLI decline weekly ~faq", false],
  ["node CLI decline weekly fa~q", false],
  ["node CLI decline weekly faq=1", true],
  ["node CLI decline weekly a,b", true],
  ["node CLI decline weekly [faq]", false],
  ["node CLI decline weekly fa[q]", false],
  ["node CLI decline weekly \"fa[q]\"", true],
  ["node CLI decline weekly fa{q}", false],
  ["node CLI decline weekly fa!q", true],
  ["node CLI decline weekly -- faq", true],
  ["node CLI decline weekly -faq", true],
  ["node CLI decline 'weekly faq'", true],
  ["node CLI decline weekly 2>/dev/null faq", true],
  ["node CLI decline <<EOF weekly faq\nbody\nEOF", true],
  ["node CLI decline weekly <<EOF faq\nfaq\nEOF", true],
  ["node CLI decline weekly <<\"EOF\" faq\nx\nEOF", true],
  ["node CLI decline weekly <<\\EOF faq\nx\nEOF", true],
  ["node CLI decline weekly <<EOF;node CLI decline faq\nx\nEOF", true],
  ["node CLI decline weekly & node CLI decline faq; wait", true],
  ["(node CLI decline weekly faq)", true],
  ["{ node CLI decline weekly faq; }", true],
  ["if true; then node CLI decline weekly faq; fi", true],
  ["node CLI decline weekly faq || true", true],
  ["x=$(node CLI decline weekly faq)", true],
  ["echo \"$(node CLI decline weekly faq)\"", true],
  ["node CLI decline weekly \"$(echo faq)\"", false],
  ["node CLI decline weekly fa\"$(echo q)\"", false],
  ["for s in weekly faq; do node CLI decline $s; done", false],
  ["for s in weekly faq; do node CLI decline \"$s\"; done", false],
  ["node CLI decline weekly faq $EMPTY", false],
  ["node CLI decline weekly faq \"\"", true],
  ["node CLI decline weekly $'\\x66aq'", false],
  ["node CLI decline weekly fa\\\nq", false],
  ["time node CLI decline weekly faq", true],
  ["nice -n 5 node CLI decline weekly faq", true],
  ["timeout 30 node CLI decline weekly faq", true],
  ["exec node CLI decline weekly faq", true],
  ["node \"CLI\" decline weekly faq", true],
  ["node CLI \"decline\" weekly faq", true],
  ["node CLI decline weekly faq 3<&0", false],
  ["node CLI decline weekly faq 3<>faq", true],
  ["node CLI decline weekly faq >/dev/null 2>&1", true],
  ["node CLI decline weekly faq &>/dev/null", true],
  ["node CLI decline weekly faq&>/dev/null", false],
  ["node CLI decline weekly faq>/dev/null", false],
  ["node CLI decline weekly faq<faq", false],
  ["node CLI decline weekly a&&echo", false],
  ["node CLI decline weekly a;b", false],
  ["node CLI decline weekly a|cat", false],
  ["node CLI decline weekly <&0 天气查询", true],
  ["node CLI decline weekly 0<&- 天气查询", true],
  ["node CLI decline weekly <&0 faq", false],
  ["node CLI decline weekly \"$UNSET_Y\"", false],
  ["node CLI decline weekly zz-nomatch*", false],
  ["node CLI decline weekly zz-nomatch?", false],
  ["node CLI decline weekly $'天气查询'", true],
  ["node CLI decline weekly $(echo 天气查询)", true],
  ["node CLI decline weekly {fd}>faq", false],
  ["node CLI decline weekly price-watch$(echo -v2)", false],
  ["node CLI decline weekly 2>&1 faq", true],
  ["node CLI decline weekly |& cat", true],
  ["node CLI decline weekly >|/dev/null 天气查询", true],
  ["node CLI decline weekly 2>&1 天气查询", true],
  ["node CLI decline weekly >> /dev/null 天气查询", true],
  ["node CLI decline weekly 3>&- 天气查询", true],
  ["node \"$HOME/src/cli/skills.js\" decline weekly faq", true],
  ["node 'CLI' 'decline' weekly faq", true],
  ["node CLI decline weekly faq(x)", true],
  ["node CLI decline weekly (x)", true],
];

test('decline scan against real bash and the real CLI: never a skill the CLI did not decline; exact where every operand is written out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decline-bash-'));
  const cli = path.join(dir, 'src/cli/skills.js');
  const log = path.join(dir, 'log');
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.mkdirSync(cwd);
  for (const f of ['a', 'b', 'weekly', 'faq']) fs.writeFileSync(path.join(cwd, f), '');
  const real = new URL('../../cli/skills.js', import.meta.url).href;
  fs.writeFileSync(cli, `import fs from 'node:fs';\nimport { main } from ${JSON.stringify(real)};\nlet out = null;\n`
    + `const rc = main(process.argv.slice(2), { print: (l) => { out = JSON.parse(l); }, printErr: () => {} });\n`
    + `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(rc === 0 ? [].concat(out.declined) : []) + '\\n');\n`);
  for (const [raw, exact] of BASH_CASES) {
    const command = raw.replaceAll('CLI', cli);
    fs.rmSync(log, { force: true });
    spawnSync('bash', ['-c', command], { cwd, input: '', env: { ...process.env, HOME: dir, s: 'faq', x: 'faq' }, timeout: 10000 });
    const truth = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').flatMap((l) => JSON.parse(l)) : [];
    const scan = declinedArgs({ name: 'Bash', input: { command } });
    assert.deepEqual(scan.filter((x) => !truth.includes(x)), [], `false decline: ${raw} (CLI ${JSON.stringify(truth)})`);
    // Sorted: a background `&` may log out of order.
    if (exact) assert.deepEqual([...scan].sort(), [...truth].sort(), `exact: ${raw}`);
  }
});

test('decline in a merged turn: the head\'s mark goes to the lead with the turn\'s skills', () => {
  const host = makeHost();
  appendLog(host, EARLIER_WEATHER);
  for (const [id, selected] of [[S, []], [S2, [WEATHER]]]) assert.equal(register(host, { id, selected }), true);
  appendLog(host, [userRec(inbound()), readWeather(host), decline(WEATHER), queued(inbound(S2)), skillRec('weekly-report'), sendRec(S2), turnEnd()]);
  for (const id of [S, S2]) assert.equal(advance(host, id).ended, true, id);
  planFirstReply({ sourceMessageId: S2, convId: CONV, dir: host.stateDir }).settle('ok', '7913960000000000002');
  const runStore = createRunStore({ dir: host.runsDir });
  const head = readSkillTurn(S, { dir: host.stateDir });
  resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at + 6 * 60 * 1000, runStore });
  const lead = readSkillTurn(S2, { dir: host.stateDir });
  assert.deepEqual(resolveTurnOutcome(lead, { dir: host.stateDir, now: lead.scan.ended_at, runStore }).outcome,
    { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('wsb#1053 merged turn: a cwd_unknown in msg1\'s part reaches the lead (msg2 leads, its pick not seen used) → 已指定', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  for (const [id, selected] of [[S, []], [S2, [WEATHER]]]) assert.equal(register(host, { id, selected }), true);
  appendLog(host, [userRec(inbound()), toolRec('Bash', { command: 'cd "$D"; python3 scripts/weather.py' }), queued(inbound(S2)), sendRec(S2), turnEnd()]);
  for (const id of [S, S2]) assert.equal(advance(host, id).ended, true, id);
  planFirstReply({ sourceMessageId: S2, convId: CONV, dir: host.stateDir }).settle('ok', '7913960000000000002');
  const runStore = createRunStore({ dir: host.runsDir });
  const head = readSkillTurn(S, { dir: host.stateDir });
  assert.equal(resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at + 6 * 60 * 1000, runStore }).action, 'go');
  const lead = readSkillTurn(S2, { dir: host.stateDir });
  assert.deepEqual(resolveTurnOutcome(lead, { dir: host.stateDir, now: lead.scan.ended_at, runStore }).outcome, { complete: false, skillIds: [], reasons: ['cwd_unknown'] });
});
