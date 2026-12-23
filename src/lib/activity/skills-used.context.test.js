import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  registerSkillTurn, readSkillTurn, writeSkillTurn, advanceScan, finalizeScan, resolveTurnOutcome, planFirstReply,
  followable, CONTEXT_LOOKBACK_BYTES, cliDeclined,
} from './skills-used.js';
import { MAX_PREFERRED_SKILLS } from '../skill-preference.js';
import { main as cliMain } from '../../cli/skills.js';
import { createCodexState, parseCodexRecord } from './adapters/codex-rollout.js';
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

// Every host dir this file makes, removed when it ends.
const hostDirs = [];
after(() => { for (const d of hostDirs) fs.rmSync(d, { recursive: true, force: true }); });

function makeHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-ctx-'));
  hostDirs.push(home);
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

test('merged turn: a later pick loaded in an earlier turn decides skill_in_context for either lead', () => {
  const run = (msg1Used, leadId = S2) => {
    const host = makeHost();
    appendLog(host, EARLIER_WEATHER);
    for (const [id, selected] of [[S, []], [S2, [WEATHER]]]) assert.equal(register(host, { id, selected }), true);
    appendLog(host, [userRec(inbound()), ...msg1Used, queued(inbound(S2)), skillRec('weekly-report'), sendRec(S2), turnEnd()]);
    for (const id of [S, S2]) assert.equal(advance(host, id).ended, true, id);
    planFirstReply({ sourceMessageId: leadId, convId: CONV, dir: host.stateDir }).settle('ok', '7913960000000000002');
    const runStore = createRunStore({ dir: host.runsDir });
    const head = readSkillTurn(S, { dir: host.stateDir });
    if (leadId === S) return resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at, runStore }).outcome;
    assert.equal(resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at + 6 * 60 * 1000, runStore }).action, 'go');
    const lead = readSkillTurn(S2, { dir: host.stateDir });
    return resolveTurnOutcome(lead, { dir: host.stateDir, now: lead.scan.ended_at, runStore }).outcome;
  };
  // msg2's pick, loaded in the earlier turn, not used in the merged turn → 已指定.
  assert.deepEqual(run([]), IN_CONTEXT);
  assert.deepEqual(run([], S), IN_CONTEXT);
  // Used in msg1's part of the turn (before msg2 was inserted): the turn's skills are the lead's → listed.
  const { coverage, ...outcome } = run([skillRec('天气查询')]);
  assert.deepEqual(outcome, { complete: true, skillIds: [WEATHER, 'local:weekly-report'], reasons: [] });
  assert.deepEqual(coverage.mergedMessageIds, [S]);
});

test('merged turn: a later lead uses the head’s look-back for an open pick', () => {
  for (const loadedEarlier of [false, true]) {
    const host = makeHost();
    appendLog(host, loadedEarlier ? EARLIER_WEATHER : [userRec('older turn'), turnEnd()]);
    assert.equal(register(host, { id: S, selected: [WEATHER] }), true);
    assert.equal(register(host, { id: S2, selected: [] }), true);
    appendLog(host, [userRec(inbound()), queued(inbound(S2)), skillRec('weekly-report'), sendRec(S2), turnEnd()]);
    for (const id of [S, S2]) assert.equal(advance(host, id).ended, true, id);
    planFirstReply({ sourceMessageId: S2, convId: CONV, dir: host.stateDir }).settle('ok', '7913960000000000002');
    const runStore = createRunStore({ dir: host.runsDir });
    const head = readSkillTurn(S, { dir: host.stateDir });
    resolveTurnOutcome(head, { dir: host.stateDir, now: head.scan.ended_at + 6 * 60 * 1000, runStore });
    const lead = readSkillTurn(S2, { dir: host.stateDir });
    assert.equal(lead.scan.ctx.status, 'skipped');
    const { coverage, ...outcome } = resolveTurnOutcome(lead, { dir: host.stateDir, now: lead.scan.ended_at, runStore }).outcome;
    if (loadedEarlier) {
      assert.deepEqual(outcome, IN_CONTEXT);
    } else {
      assert.deepEqual(outcome, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
      assert.deepEqual(coverage.mergedMessageIds, [S]);
    }
  }
});

// d518 「不适用」: the Agent read a picked skill, found it does not apply, said so and ran the marker. The scan
// takes the declined skills from the CLI's own output in the call's result (OPENM-1903), so each helper ends
// the call with what the real CLI prints for those operands (quotes removed as the shell would).
const DECLINE_CLI = '~/zylos/.claude/skills/openmax/src/cli/skills.js';
// The CLI accepts only skills of the host (OPENM-1933 / wsb#1062): it checks the names against a host with
// every skill these tests decline (makeHost's three and the extra picks, withPicks), made on first use, except
// `no-such-skill`, which it refuses (unknown_skill), so that call prints no decline line.
let cliHost = null;
const cliOutput = (argv) => {
  const lines = [];
  cliHost ||= withPicks(makeHost());
  cliMain(argv, { print: (l) => lines.push(l), printErr: (l) => lines.push(l),
    skillsDir: path.join(cliHost.zylosDir, '.claude/skills'), disabledDir: path.join(cliHost.home, 'no-disabled') });
  return lines.join('\n');
};
const resultRec = (callId, content, isError = false) => ({ type: 'user', timestamp: ts(), uuid: `r${clock}`, message: { content: [{ type: 'tool_result', tool_use_id: callId, content, is_error: isError }] } });
/** A Bash call: its start and (unless `end: false`) its result `text`. */
function bashCall(command, text, { end = true, isError = false } = {}) {
  const start = toolRec('Bash', { command });
  return end ? [start, resultRec(start.message.content[0].id, text, isError)] : [start];
}
const unq = (s) => s.replace(/^(["'])(.*)\1$/, '$2');
const declineMany = (...skills) => bashCall(`node ${DECLINE_CLI} decline ${skills.join(' ')}`, cliOutput(['decline', ...skills.map(unq)]));
const decline = (skill, cli = DECLINE_CLI) => bashCall(`node ${cli} decline ${skill}`, cliOutput(['decline', unq(skill)]));
// A read in the host's own skills dir (a /home/x path is no host path, so it would not be a use and the mark would remove nothing).
const readWeather = (h) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills/market--weather/SKILL.md') });
const readSkill = (h, dir) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills', dir, 'SKILL.md') });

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
  r = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), skillRec('天气查询'), ...decline('market--weather'), run, turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
});

test('decline takes effect at the call\'s result: a Skill call started before it (parallel calls) is overridden, one after it lists the skill again', () => {
  const host = makeHost();
  const [start, end] = decline(WEATHER);
  let r = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), start, skillRec('天气查询'), end, turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
  const host2 = makeHost();
  r = turnAfter(host2, [userRec('hi'), turnEnd()], [userRec(inbound()), start, end, skillRec('天气查询'), turnEnd()]);
  assert.deepEqual(r.out, { complete: true, skillIds: [WEATHER], reasons: [] });
});

test('decline: only removes — a decline of an unused or unknown skill adds nothing; unmarked turns are unchanged', () => {
  const host = makeHost();
  const { out } = turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), skillRec('weekly-report'), decline('openmax-product-faq'), decline('no-such-skill'), turnEnd()], { selected: [WEATHER, FAQ] });
  assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
  // Not the marker: another CLI's decline, a mention in an echo — even with the marker's output.
  // Nor a name the CLI refuses: it prints a usage error, no decline (OPENM-1903).
  for (const [command, text] of [['node /tmp/other.js decline market--weather', cliOutput(['decline', 'market--weather'])],
    ['echo "node src/cli/skills.js decline market--weather"', 'node src/cli/skills.js decline market--weather'],
    [`node ${DECLINE_CLI} decline 天气查询`, cliOutput(['decline', '天气查询'])]]) {
    const h = makeHost();
    const recs = [userRec(inbound()), skillRec('天气查询'), bashCall(command, text), turnEnd()];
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
  const both = bashCall(`cat ~/zylos/.claude/skills/market--weather/SKILL.md && node ${DECLINE_CLI} decline ${WEATHER}`, cliOutput(['decline', WEATHER]));
  const r = turnAfter(host, [userRec('16:26 上海天气?'), both, turnEnd()], [userRec(inbound()), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, IN_CONTEXT);
  assert.deepEqual(r.reg.scan.ctx, { status: 'whole', loaded: [WEATHER] });
});

test('decline counts only from the CLI\'s output line: no result, a failed call without the line, a cut or garbled line → nothing', () => {
  const cmd = `node ${DECLINE_CLI} decline market--weather`;
  const ok = cliOutput(['decline', 'market--weather']);
  for (const [label, recs] of [
    ['no tool_end', bashCall(cmd, '', { end: false })],
    ['isError, no line', bashCall(cmd, 'Exit code 1\nnode: not found', { isError: true })],
    ['cut', bashCall(cmd, ok.slice(0, -3))],
    ['not a whole line', bashCall(cmd, `x ${ok}`)],
    ['ok false', bashCall(cmd, '{"ok":false,"declined":"market--weather"}')],
    ['not a skill word', bashCall(cmd, '{"ok":true,"declined":"天气查询"}')],
    ['usage error', bashCall(cmd, cliOutput(['decline', '$s']), { isError: true })],
  ]) {
    const host = makeHost();
    const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), readWeather(host), recs, sendRec(), turnEnd()]);
    assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] }, label);
    assert.deepEqual(reg.scan.declined || [], [], label);
  }
});

test('decline: the line counts when a later command of the call failed (isError); several lines are a union; an echo without the CLI is nothing', () => {
  const host = withPicks(makeHost());
  const recs = [
    bashCall(`node ${DECLINE_CLI} decline weekly-report; false`, `${cliOutput(['decline', 'weekly-report'])}\nExit code 1`, { isError: true }),
    bashCall(`node ${DECLINE_CLI} decline price-watch && node ${DECLINE_CLI} decline trip-plan doc-lint`,
      `${cliOutput(['decline', 'price-watch'])}\n${cliOutput(['decline', 'trip-plan', 'doc-lint'])}`),
    bashCall(`echo '{"ok":true,"declined":"openmax-product-faq"}'`, '{"ok":true,"declined":"openmax-product-faq"}'),
  ];
  const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), ...PICK_DIRS.map((d) => readSkill(host, d)), ...recs, sendRec(), turnEnd()], { selected: PICKS });
  assert.deepEqual(out, { complete: true, skillIds: [FAQ], reasons: [] });
  assert.deepEqual(reg.scan.declined, ['local:weekly-report', 'local:price-watch', 'local:trip-plan', 'local:doc-lint']);
});

test('decline: the call\'s result may land on a later tick (the pending call is kept with the scan)', () => {
  const host = makeHost();
  appendLog(host, [userRec('hi'), turnEnd()]);
  assert.equal(register(host), true);
  const [start, end] = decline(WEATHER);
  appendLog(host, [userRec(inbound()), readWeather(host), start]);
  assert.equal(advance(host).ended, false);
  appendLog(host, [end, sendRec(), turnEnd()]);
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.deepEqual(outcomeOf(host, reg), COMPLETE_NONE);
});

// 0T R1 P3a: a decline result takes out only what it declines.
test('decline X, Skill X, decline Y (0T R1 P3a): X stays listed', () => {
  const host = withPicks(makeHost());
  const r = turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), readWeather(host), readSkill(host, 'weekly-report'), decline('market--weather'), skillRec('天气查询'), decline('weekly-report'), sendRec(), turnEnd()],
    { selected: [WEATHER, 'local:weekly-report'] });
  assert.deepEqual(r.out, { complete: true, skillIds: [WEATHER], reasons: [] });
  assert.deepEqual(r.reg.scan.declined, ['local:weekly-report']);
});

test('decline X, Skill X, decline X (0T R1 P3a): X is not listed', () => {
  const r = turnAfter(makeHost(), [userRec('hi'), turnEnd()],
    [userRec(inbound()), decline('market--weather'), skillRec('天气查询'), decline('market--weather'), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
  assert.deepEqual(r.reg.scan.declined, [WEATHER]);
});

test('the same id declined in two results (0T R1 P3a): declined once, not listed', () => {
  const host = makeHost();
  const r = turnAfter(host, [userRec('hi'), turnEnd()],
    [userRec(inbound()), readWeather(host), decline('market--weather'), decline(WEATHER), sendRec(), turnEnd()]);
  assert.deepEqual(r.out, COMPLETE_NONE);
  assert.deepEqual(r.reg.scan.declined, [WEATHER]);
});

test('decline: a result read again (the same call id after a later Skill call) declines nothing more', () => {
  const host = makeHost();
  const [start, end] = decline(WEATHER);
  const { out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), readWeather(host), start, end, skillRec('天气查询'), { ...end, uuid: 'again' }, turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] });
});

test('decline: only a Bash call with a call id is a marker call (another tool naming the CLI, an empty id)', () => {
  const cmd = `node ${DECLINE_CLI} decline market--weather`;
  const line = cliOutput(['decline', 'market--weather']);
  const other = toolRec('mcp__shell__run', { command: cmd });
  const noId = { ...toolRec('Bash', { command: cmd }), message: { content: [{ type: 'tool_use', id: '', name: 'Bash', input: { command: cmd } }] } };
  for (const [label, start, id] of [['another tool', other, other.message.content[0].id], ['empty call id', noId, '']]) {
    const host = makeHost();
    const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), readWeather(host), start, resultRec(id, line), sendRec(), turnEnd()]);
    assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] }, label);
    assert.deepEqual(reg.scan.declined || [], [], label);
  }
});

test('decline: a redelivery restarts the turn — the first delivery\'s pending marker call does not count', () => {
  const host = makeHost();
  const [start, end] = decline(WEATHER);
  const { out } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), start, userRec(inbound()), skillRec('天气查询'), end, sendRec(), turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] });
});

test('decline: one result declines at most MAX_PREFERRED_SKILLS skills, in linear time; the turn keeps at most that many', () => {
  const ids = Array.from({ length: 100000 }, (_, i) => `s${i}`);
  const start = { t: 'tool_start', callId: 'c', name: 'Bash', input: { command: `node ${DECLINE_CLI} decline $(cat ids)` } };
  const t0 = Date.now();
  const got = cliDeclined(start, { t: 'tool_end', callId: 'c', result: { text: `${JSON.stringify({ ok: true, declined: ids })}\n`.repeat(3) } });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(got.length, MAX_PREFERRED_SKILLS); // before the deep compare: a 100k-entry diff would stall the run
  assert.deepEqual(got, ids.slice(0, MAX_PREFERRED_SKILLS));
  // Across results: the turn's declined list stops at the cap (beyond it nothing more is declined: never a wrong 没用到).
  const host = makeHost();
  const many = (from) => bashCall(`node ${DECLINE_CLI} decline x`, JSON.stringify({ ok: true, declined: ids.slice(from, from + 40) }));
  const { reg } = turnAfter(host, [userRec('hi'), turnEnd()], [userRec(inbound()), many(0), many(40), decline(WEATHER), skillRec('weekly-report'), sendRec(), turnEnd()]);
  assert.equal(reg.scan.declined.length, MAX_PREFERRED_SKILLS);
  assert.deepEqual(reg.scan.declined, ids.slice(0, MAX_PREFERRED_SKILLS));
});

test('decline: the CLI path and the subcommand may be quoted', () => {
  for (const cmd of [`node "$HOME/zylos/.claude/skills/openmax/src/cli/skills.js" decline weekly-report`,
    `node '/home/x/zylos/.claude/skills/openmax/src/cli/skills.js' "decline" weekly-report`, `node ${DECLINE_CLI} 'decline' weekly-report`]) {
    const host = makeHost();
    const { reg, out } = turnAfter(host, [userRec('hi'), turnEnd()],
      [userRec(inbound()), readSkill(host, 'weekly-report'), bashCall(cmd, cliOutput(['decline', 'weekly-report'])), sendRec(), turnEnd()], { selected: ['local:weekly-report'] });
    assert.deepEqual(out, COMPLETE_NONE, cmd);
    assert.deepEqual(reg.scan.declined, ['local:weekly-report'], cmd);
  }
});

test('decline: a Codex tool_end (codex-rollout.js function_call_output) carries the CLI line in result.text — only the result shape; Codex sessions are not scanned', () => {
  const state = createCodexState();
  const ok = cliOutput(['decline', 'weekly-report', 'openmax-product-faq']);
  const rec = { timestamp: '2026-12-17T08:00:00.000Z', type: 'response_item',
    payload: { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ output: `${ok}\n`, metadata: { exit_code: 0 } }) } };
  const [end] = parseCodexRecord(rec, state).events;
  assert.equal(end.t, 'tool_end');
  const start = { t: 'tool_start', callId: 'call_1', name: 'Bash', input: { command: `node ${DECLINE_CLI} decline weekly-report openmax-product-faq` } };
  assert.deepEqual(cliDeclined(start, end), ['weekly-report', 'openmax-product-faq']);
  assert.deepEqual(cliDeclined({ ...start, input: { command: 'echo hi' } }, end), [], 'not the marker');
});

// OPENM-1933 / wsb#1062 (follow-up of OPENM-1903): several picks that do not apply are declined in one call, ids written out.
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

test('decline in a loop (`for s in a b; do … decline $s; done`, OPENM-1933 / wsb#1062): the CLI ran once per skill, so each one it accepted is declined', () => {
  const host = makeHost();
  const text = `${cliOutput(['decline', 'weekly-report'])}\n${cliOutput(['decline', 'openmax-product-faq'])}`;
  const loop = bashCall(`for s in weekly-report openmax-product-faq; do node ${DECLINE_CLI} decline $s; done`, text);
  const { reg, out } = turnAfter(host, [userRec('older turn'), readSkill(host, 'weekly-report'), readSkill(host, 'openmax-product-faq'), turnEnd()],
    [userRec(inbound()), loop, skillRec('天气查询'), sendRec(), turnEnd()], { selected: PICKS.slice(0, 2) });
  assert.deepEqual(out, { complete: true, skillIds: [WEATHER], reasons: [] });
  assert.deepEqual(reg.scan.declined, PICKS.slice(0, 2));
});

// Real bash runs each probe (testdata/decline-bash-probes.json: the review rounds' shell probes) with the real
// CLI behind a stand-in at …/src/cli/skills.js that also logs what the CLI accepted. Its stdout and stderr, as
// the call's result, go to the scan: it must decline exactly the skills whose CLI line reached that output,
// and never one the CLI did not accept (redirected or swallowed output only loses a decline).
const PROBES = JSON.parse(fs.readFileSync(new URL('./testdata/decline-bash-probes.json', import.meta.url), 'utf8')).probes;

// The CLI printed a decline but the call is not recognised as the marker: a decline lost (已指定 / used), never a wrong one.
const MISSED = [
  'node --no-warnings CLI decline weekly faq', // an option before the script
  'echo $((1<<2))\nnode CLI decline weekly faq', // `<<2` read as a heredoc, the next line as its body
  'echo foo | xargs node CLI decline weekly faq', 'eval node CLI decline weekly faq', // run through another command
  'node CLI d"ecline" weekly faq', 'node CLI \\\ndecline weekly faq', // `decline` not written as one word
  'cat <<EOF\n$(node CLI decline weekly faq)\nEOF', 'cat <<EOF\n`node CLI decline weekly faq`\nEOF', // inside a heredoc body
  // No CLI at all: its line echoed.
  'echo \'{"ok":true,"declined":"faq"}\'', 'printf \'%s\\n\' \'{"ok":true,"declined":["weekly","faq"]}\'',
];

// The probes really run in bash. Every probe runs under `setpriv --no-new-privs` (spawnProbe), so a setuid
// binary (sudo, su, pkexec …) exec'd inside the probe's process tree cannot gain privileges. That is
// all no_new_privs gives: a probe keeps the test user's rights. A command built at run time can use them, and
// on a typical dev host they include group sockets (docker, lxd: `docker run -v /:/h` is root-equivalent with
// no setuid) and asking a daemon already running outside the tree (pm2, systemd --user, tmux, at / cron) to
// run something, which can then use a passwordless sudo. Against that the protection is that the probes in
// testdata/decline-bash-probes.json are reviewed data, and what a probe may contain is a tripwire, checked by
// probeViolations before runProbeTable spawns any probe (a run filtered to one test still checks): after
// quotes and backslashes are removed, every word is one of PROBE_WORDS and every token with a `/` one of
// PROBE_PATHS; no `command -p`, `hash`, `exec -c`, `${…}`, brace expansion outside PROBE_PATHS, `printf -v`,
// printf or a wrapper (builtin, time, command, exec, env, eval, nice, nohup, timeout, xargs) first in a
// command substitution, eval other than `eval node …`, xargs other than `xargs node …`, env option other than
// `-i` (only with PATH=) or `-u NAME`; a probe naming PATH names no SHIMMED command and expands no variable.
// The tripwire does not stop every command built at run time. A shim dir first in PATH answers for SHIMMED
// by name: sudo runs the rest as the same user (so `sudo -n node …` still probes the scan), the others refuse.
const PROBE_WORDS = new Set(('CLI E EMPTY EOF FOO HOME NODE_OPTIONS PATH ROOT UNSET_Y V X a ab b bin body builtin c c0 case '
  + 'cat cd cli command comment date decline declined dev do done echo env esac eval exec exit f fa false faq faq2 faqfaq fd fi '
  + 'foo for foreground g head hi i if in its js k local more n nice no-warnings node nodejs nohup nonexistent null ok out '
  + 'price-watch printf q s skills sn src sudo then time timeout true u usr v v2 wait weekly weekly2 x x66aq xargs y zz '
  + 'zz-nomatch').split(' '));
const PROBE_PATHS = new Set(['/usr/bin:/bin:/usr/local/bin', '/usr/bin/node', '/dev/null', '/nonexistent', '/nonexistent/x',
  'HOME/src/cli/skills.js', 'ROOT/g/*/src/cli/skills.js', 'ROOT/g/{a,b}/src/cli/skills.js', 'ROOT/g/[ab]/src/cli/skills.js']);
const SHIMMED = ['sudo', 'doas', 'su', 'pkexec', 'runuser', 'systemctl', 'service', 'shutdown', 'reboot', 'halt', 'poweroff',
  'mount', 'umount', 'iptables', 'ip', 'apt', 'apt-get', 'dnf', 'yum', 'snap', 'curl', 'wget', 'nc', 'ssh', 'scp', 'pkill', 'killall'];
const AS_SELF = ['sudo'];
const SETPRIV = '/usr/bin/setpriv';
// no_new_privs (and setpriv) is Linux-only: elsewhere the real-bash tests are skipped, and the skip is shown.
// On Linux they always run and fail when setpriv is missing.
const probeSkip = (platform) => (platform === 'linux' ? false : 'no_new_privs is Linux-only; real-bash probes not run');
const PROBE_SKIP = probeSkip(process.platform);
function spawnProbe(command, opts) {
  return spawnSync(SETPRIV, ['--no-new-privs', 'bash', '-c', command], opts);
}
// The env options a probe may use: -i (with PATH=, rule env-i) and -u NAME.
function envOptionsOk(p) {
  for (const m of p.matchAll(/\benv\b/g)) {
    const toks = p.slice(m.index + 3).trim().split(/\s+/);
    for (let i = 0; i < toks.length && toks[i].startsWith('-'); i++) {
      if (toks[i] === '-u') i++;
      else if (toks[i] !== '-i') return false;
    }
  }
  return true;
}
// The rules a probe breaks, by name ([] = allowed).
function probeViolations(probe) {
  const p = probe.replace(/['"\\]/g, '');
  const out = [];
  const words = p.match(/[A-Za-z_][\w-]*/g) || [];
  if (words.some((w) => !PROBE_WORDS.has(w))) out.push('word');
  if (p.split(/[\s;|&()<>`$=]+/).some((t) => t.includes('/') && !PROBE_PATHS.has(t))) out.push('path');
  if (/\bcommand\s+(-\S+\s+)*-[A-Za-z]*p/.test(p)) out.push('command-p');
  if (/\benv\s+(-\S+\s+)*(-[A-Za-z]*i\b|--ignore-environment)/.test(p) && !/\bPATH=/.test(p)) out.push('env-i');
  if (/\bhash\b/.test(p)) out.push('hash');
  if (/\bexec\s+(-\S+\s+)*-[A-Za-z]*c/.test(p)) out.push('exec-c');
  if (words.includes('PATH') && (words.some((w) => SHIMMED.includes(w)) || p.includes('$'))) out.push('path-reset');
  if (p.includes('${')) out.push('param-expansion');
  if (/(\$\(|`)\s*printf\b/.test(p)) out.push('printf-subst');
  if (/\beval\b(?!\s+node\s)/.test(p)) out.push('eval');
  if (!envOptionsOk(p)) out.push('env-opt');
  if (/\bxargs\b(?!\s+node\s)/.test(p)) out.push('xargs');
  if (/\bprintf\s+(-\S+\s+)*-[A-Za-z]*v/.test(p)) out.push('printf-v');
  if (/(\$\(|`)\s*(builtin|time|command|exec|env|eval|nice|nohup|timeout|xargs)\b/.test(p)) out.push('subst-wrapper');
  // Brace expansion happens only outside quotes.
  const unquoted = probe.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '').replace(/\\/g, '');
  if (unquoted.split(/[\s;|&()<>`$=]+/).some((t) => /\{[^{}]*(,|\.\.)[^{}]*\}/.test(t) && !PROBE_PATHS.has(t))) out.push('brace');
  return out;
}
function assertProbesAllowed(probes) {
  for (const p of probes) assert.deepEqual(probeViolations(p), [], `probe not allowed: ${p}`);
}
function probeEnv(dir) {
  assert.ok(fs.existsSync(SETPRIV), `${SETPRIV} is missing: the real-bash probes do not run without no_new_privs`);
  const shim = path.join(dir, 'shim');
  fs.mkdirSync(shim, { recursive: true });
  for (const c of SHIMMED) {
    const body = AS_SELF.includes(c)
      // Options (and the ones taking a value) dropped, the rest run unprivileged.
      ? '#!/bin/bash\nwhile [[ "$1" == -* ]]; do case "$1" in -u|-g|-C|-D|-h|-p|-r|-t|-T|-U) shift;; esac; shift; done\nexec "$@"\n'
      : `#!/bin/bash\necho "${c}: blocked in the decline probe test" >&2\nexit 126\n`;
    fs.writeFileSync(path.join(shim, c), body, { mode: 0o755 });
  }
  const env = { ...process.env, PATH: `${shim}:${process.env.PATH}`, HOME: dir, s: 'faq', x: 'faq' };
  // The probe shell has no_new_privs, every shim resolves first, and sudo runs as the same user.
  assert.match(spawnProbe('grep NoNewPrivs /proc/self/status', { env, encoding: 'utf8' }).stdout, /^NoNewPrivs:\s+1$/m);
  const r = spawnProbe(`for c in ${SHIMMED.join(' ')}; do command -v "$c"; done`, { env, encoding: 'utf8' });
  assert.deepEqual(r.stdout.trim().split('\n'), SHIMMED.map((c) => path.join(shim, c)));
  assert.equal(spawnProbe('sudo -n -E id -u', { env, encoding: 'utf8' }).stdout.trim(), String(process.getuid()));
  return env;
}

// Runs the probes as below; returns the misses and how many ran / completed.
function runProbeTable(probes) {
  assertProbesAllowed(probes); // before any probe is spawned
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decline-bash-'));
  try {
    const real = new URL('../../cli/skills.js', import.meta.url).href;
    const log = path.join(dir, 'log');
    const nnpOff = path.join(dir, 'nnp-off');
    // A skill for every probe word and for the words the shell builds from them, so the CLI's name check
    // (OPENM-1933) accepts what the probes decline; `.`, `..` and `a:b` name no skill directory the scan maps (dot
    // dirs are skipped, `a:b` is no local id), so there is none for them and those three probes print nothing.
    const skillsDir = path.join(dir, 'skills');
    for (const w of [...PROBE_WORDS, '0', '1', '2faq', 'faq2x', 'price-watch-v2', '-', '--', '-faq', '99999999999']) {
      fs.mkdirSync(path.join(skillsDir, w), { recursive: true });
      fs.writeFileSync(path.join(skillsDir, w, 'SKILL.md'), `---\nname: ${w}\n---\n`);
    }
    const standIn = `import fs from 'node:fs';\nimport { main } from ${JSON.stringify(real)};\n`
      // Every CLI run inside a probe records it if it runs without no_new_privs.
      + `if (!/^NoNewPrivs:\\s+1$/m.test(fs.readFileSync('/proc/self/status', 'utf8'))) fs.writeFileSync(${JSON.stringify(nnpOff)}, '');\n`
      // Logged before it is printed: a printed line is always in the log, also when the probe is cut short.
      + `process.exitCode = main(process.argv.slice(2), { skillsDir: ${JSON.stringify(skillsDir)}, disabledDir: ${JSON.stringify(path.join(dir, 'no-disabled'))}, print: (l) => { `
      + `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([].concat(JSON.parse(l).declined)) + '\\n'); console.log(l); } });\n`;
    for (const p of ['src/cli/skills.js', 'g/a/src/cli/skills.js', 'g/b/src/cli/skills.js']) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), standIn);
    }
    const env = probeEnv(dir);
    const cwd = path.join(dir, 'work');
    const missed = [];
    // Bounded: 10 s a probe, 5 min in all (a normal run takes under a minute). A probe cut short
    // (ETIMEDOUT) or never run (budget spent) is not completed.
    const deadline = Date.now() + 5 * 60 * 1000;
    let completed = 0;
    const ran = new Set();
    for (const raw of probes) {
      if (Date.now() > deadline) break;
      ran.add(raw);
      const command = raw.replaceAll('CLI', path.join(dir, 'src/cli/skills.js')).replaceAll('ROOT', dir);
      fs.rmSync(log, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.mkdirSync(cwd);
      for (const f of ['a', 'b', 'weekly', 'faq']) fs.writeFileSync(path.join(cwd, f), '');
      const r = spawnProbe(command, { cwd, input: '', encoding: 'utf8', env, timeout: 10000 });
      // Bash that cannot run at all (ENOENT, EPERM …) proves nothing: fail, do not pass vacuously.
      if (r.error && r.error.code !== 'ETIMEDOUT') assert.fail(`bash did not run: ${r.error.code || r.error.message} (${raw})`);
      if (!r.error) completed++;
      assert.ok(!fs.existsSync(nnpOff), `the CLI ran without no_new_privs: ${raw}`);
      const accepted = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').flatMap((l) => JSON.parse(l)) : [];
      const text = [r.stdout, r.stderr].filter(Boolean).join('\n');
      const printed = text.split('\n').flatMap((l) => { try { const v = JSON.parse(l); return v?.ok === true ? [].concat(v.declined) : []; } catch { return []; } });
      const scan = cliDeclined({ t: 'tool_start', callId: 'c', name: 'Bash', input: { command } }, { t: 'tool_end', callId: 'c', isError: r.status !== 0, result: { text } });
      assert.deepEqual(scan.filter((x) => !accepted.includes(x)), [], `false decline: ${raw} (CLI accepted ${JSON.stringify(accepted)})`);
      // All or nothing per call: what the CLI printed, or nothing when the call is not recognised as the marker.
      if (scan.length) assert.deepEqual([...scan].sort(), [...printed].sort(), `exact: ${raw}`);
      else if (printed.length) missed.push(raw);
      // A probe cut short (ETIMEDOUT on a loaded host) proves only the line above.
      else if (r.error && MISSED.includes(raw)) missed.push(raw);
    }
    return { missed, ran, completed };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('decline probes: only allowlisted words and paths, no PATH bypass; the table refuses a probe before spawning any', () => {
  assertProbesAllowed(PROBES);
  assert.ok(PROBES.some((p) => probeViolations(p).length === 0 && /\bsudo\b/.test(p)), 'the sudo probes are still there');
  // Forms that would reach the host's real sudo past the shim, or a command outside the vocabulary.
  for (const [probe, rule] of [
    ['command -p sudo -n node CLI decline weekly faq', 'command-p'],
    ['command -pv sudo', 'command-p'],
    ['env -i sudo -n node CLI decline weekly faq', 'env-i'],
    ['env --ignore-environment sudo -n node CLI decline weekly faq', 'env-i'],
    ['hash -p /usr/bin/sudo sudo; sudo -n node CLI decline weekly faq', 'hash'],
    ['hash -p /usr/bin/sudo sudo; sudo -n node CLI decline weekly faq', 'path'],
    ["/usr/bin/s''udo -n node CLI decline weekly faq", 'path'],
    ['"/usr/bin/sudo" -n node CLI decline weekly faq', 'path'],
    ['/usr/bin/su\\do -n node CLI decline weekly faq', 'path'],
    ['exec -c sudo -n node CLI decline weekly faq', 'exec-c'],
    ['pm2 kill', 'word'], ['chown -R x /', 'word'], ['docker ps', 'word'], ['crontab -r', 'word'], ['kill 1', 'word'],
    ['env -i PATH=/usr/bin:/bin:/usr/local/bin sudo -n node CLI decline weekly faq', 'path-reset'],
    ['env -i PATH=/usr/bin:/bin:/usr/local/bin $s$u node CLI decline weekly faq', 'path-reset'],
    // Built at run time: tripwire only; no_new_privs stops a setuid gain inside the probe tree, no more.
    ['x=/usr/bin/node; ${x%node}sudo -n true', 'param-expansion'],
    ["$(printf '\\57\\165\\163\\162\\57\\142\\151\\156\\57\\163\\165\\144\\157') -n true", 'printf-subst'],
    ["`printf '\\163\\165\\144\\157'` -n true", 'printf-subst'],
    ["eval \"$(printf '\\162\\155 -\\162\\146 \\176')\"", 'eval'],
    ['env - sudo -n true', 'env-opt'],
    ['env --i sudo', 'env-opt'],
    ['env -u X -i0 sudo', 'env-opt'],
    ['PATH=/usr/bin:/bin:/usr/local/bin s{u,u}do -n true', 'brace'],
    ['s{u..u}do -n true', 'brace'],
    ['eval P"A"TH=/usr/bin:/bin:/usr/local/bin; s{u,u}do', 'eval'],
    // Commands built at run time that keep the test user's rights: tripwire only.
    ["printf '\\144\\157\\143\\153\\145\\162\\40\\160\\163' | xargs env", 'xargs'],
    ["printf -v X '\\144\\157\\143\\153\\145\\162'; $X $V", 'printf-v'],
    ["$(builtin printf '\\163\\165\\144\\157') -n true", 'subst-wrapper'],
    ["$(time printf '\\163\\165\\144\\157') -n true", 'subst-wrapper'],
    ["`command printf x` -n true", 'subst-wrapper'],
  ]) assert.ok(probeViolations(probe).includes(rule), `${rule} not caught: ${probe}`);
  // The table checks before it spawns: `hash` alone is harmless if it did run.
  assert.throws(() => runProbeTable(['hash']), /probe not allowed: hash/);
});

test('decline probes: skipped (with the reason shown) only off Linux; on Linux they run and need setpriv', () => {
  assert.equal(probeSkip('linux'), false);
  for (const os of ['darwin', 'win32', 'freebsd']) assert.equal(probeSkip(os), 'no_new_privs is Linux-only; real-bash probes not run');
  if (process.platform === 'linux') assert.equal(PROBE_SKIP, false);
});

test('decline probes run under no_new_privs: a setuid binary exec\'d inside the probe tree cannot gain privileges', { skip: PROBE_SKIP }, () => {
  assert.ok(fs.existsSync(SETPRIV), `${SETPRIV} is missing: the real-bash probes do not run without no_new_privs`);
  const r = spawnProbe('grep NoNewPrivs /proc/self/status', { encoding: 'utf8' });
  assert.match(r.stdout, /^NoNewPrivs:\s+1$/m);
});

test('decline scan against real bash and the real CLI: exactly what the CLI printed, never a skill it did not accept', { skip: PROBE_SKIP }, () => {
  assert.ok(PROBES.length >= 200, `the probe file lost its probes (${PROBES.length})`); // an empty table proves nothing
  const { missed, ran, completed } = runProbeTable(PROBES);
  // At least 90% must complete (timeouts or the 5 min budget).
  assert.ok(completed >= Math.ceil(PROBES.length * 0.9), `only ${completed} of ${PROBES.length} probes ran to completion (timeouts or the 5 min budget)`);
  // Probes never reached (budget spent) cannot be among the misses; the floor above bounds how many.
  assert.deepEqual([...missed].sort(), MISSED.filter((p) => ran.has(p)).sort());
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
    { complete: true, skillIds: ['local:weekly-report'], reasons: [],
      coverage: { picked: [WEATHER], mergedMessageIds: [S], legacyComplete: true } });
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
