import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  registerSkillTurn, dropSkillTurn, readSkillTurn, buildSkillIdMap, feedTurnEvents, advanceScan, finalizeScan,
  decideReport, planFirstReply, readFirstReply, listSkillTurns, sweepOrphans,
  noteSkillTurnSessionGroup, groupSessionLog, postRecordingFirstReply, resolveTurnOutcome, readMergedVerdict,
  MERGE_WAIT_MS, SCRIPT_RUNNERS, runnerValueOpts,
  MAX_SKILLS_USED_IDS, TURN_END_WAIT_MS, REPLY_WAIT_MS, SKILL_TURN_RETENTION_MS,
} from './skills-used.js';
import { encodeProjectDir } from './collector.js';
import { createRunStore } from './run-store.js';

// OPENM-1396 (wsb#830, tech-plan-delta 11-27 §3.3): every Web DM turn is
// registered; after its turn_end the skills it called are reported to
// cws-core (K3). Complete only with a turn_end and no degrading case.

const S = '700000000000000001';
const CONV = 'cv-dm-1';
const ORG = 'org-1';
const AGENT = 'agent-member-1';
const EP = `${CONV}|type:dm|msg:${S}`;

// Every temp dir this file makes, removed when it ends.
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-used-'));
  tmpDirs.push(d);
  return d;
}

/** A zylos home: skills dir with a market skill, a local skill, a kb skill. */
function makeHost({ runtime = 'claude', marketFile = JSON.stringify({ skill_id: 'sk_mkt_1', version_no: 3, package_sha256: 'ab' }) } = {}) {
  const home = tmp();
  const zylosDir = path.join(home, 'zylos');
  const skills = path.join(zylosDir, '.claude/skills');
  const mk = (dir, name, extra = {}) => {
    fs.mkdirSync(path.join(skills, dir), { recursive: true });
    fs.writeFileSync(path.join(skills, dir, 'SKILL.md'), `---\nname: ${name}\nversion: 1.0.0\n---\n# ${name}\n`);
    for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(skills, dir, f), c);
  };
  mk('market--price-grab', 'price-grab', marketFile == null ? {} : { '.market-managed': marketFile });
  mk('weekly-report', 'weekly-report');
  mk('openmax-product-faq', 'openmax-product-faq');
  mk('openmax', 'openmax');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ runtime }));
  const projDir = path.join(home, '.claude/projects', encodeProjectDir(fs.realpathSync(zylosDir)));
  fs.mkdirSync(projDir, { recursive: true });
  return { home, zylosDir, projDir, stateDir: path.join(home, 'state'), runsDir: path.join(home, 'runs') };
}

let clock = Date.parse('2026-11-27T10:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();

function inbound(id = S, conv = CONV) {
  return `[OPENMAX DM]\n<message-context conversation-id="${conv}" source-message-id="${id}"/>\n<current-message>\nAlice said: 查一下\n</current-message>\n---- reply via: node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "openmax" "${conv}|type:dm|msg:${id}"`;
}
const userRec = (content) => ({ type: 'user', timestamp: ts(), uuid: `u${clock}`, message: { content } });
const toolRec = (name, input, id = `t${clock}`) => ({ type: 'assistant', timestamp: ts(), uuid: `a${clock}`, message: { content: [{ type: 'tool_use', id, name, input }] } });
const skillRec = (skill) => toolRec('Skill', { skill });
const sendRec = () => toolRec('Bash', { command: `node c4-send.js "openmax" "${EP}" "收到"` });
const turnEnd = () => ({ type: 'system', subtype: 'turn_duration', timestamp: ts() });
const line = (r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`;

// Claude Code records carry the shell's dir (`cwd`); a test record without the key starts in the zylos dir.
const withHostCwd = (host, r) => (r && typeof r === 'object' && !('cwd' in r) ? { ...r, cwd: host.zylosDir } : r);

function appendLog(host, records, name = 'sess-1.jsonl') {
  const p = path.join(host.projDir, name);
  fs.appendFileSync(p, records.map((r) => line(withHostCwd(host, r))).join(''));
  return p;
}

function register(host, { selected = [], id = S, now = Date.now() } = {}) {
  return registerSkillTurn({
    sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected,
    dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now,
  });
}

function advance(host, id = S, extra = {}) {
  const reg = readSkillTurn(id, { dir: host.stateDir });
  const r = advanceScan(reg, { dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, ...extra });
  fs.writeFileSync(path.join(host.stateDir, `${id}.json`), JSON.stringify(reg));
  return { reg, ...r };
}

function outcome(host, reg) {
  return finalizeScan(reg, { runStore: createRunStore({ dir: host.runsDir }) });
}

/** Register, write the turn, advance until it ends; returns the finalized outcome. */
function runTurn(host, records, { selected = [] } = {}) {
  appendLog(host, [userRec('older turn'), skillRec('weekly-report'), turnEnd()]);
  assert.equal(register(host, { selected }), true);
  appendLog(host, records);
  const { reg, ended } = advance(host);
  return { reg, ended, out: ended ? outcome(host, reg) : null };
}

// --- skill name → skill_id -------------------------------------------------------

test('skill map: market dir → .market-managed skill_id; local dir → local:<dir>; kb skills count', () => {
  const host = makeHost();
  const map = buildSkillIdMap({ skillsDir: path.join(host.zylosDir, '.claude/skills') });
  assert.equal(map.resolve('price-grab'), 'sk_mkt_1');
  assert.equal(map.resolve('market--price-grab'), 'sk_mkt_1');
  assert.equal(map.resolve('weekly-report'), 'local:weekly-report');
  assert.equal(map.resolve('openmax-product-faq'), 'local:openmax-product-faq');
  assert.equal(map.resolve('nope'), null);
});

test('skill map: a market dir without a readable .market-managed resolves to nothing; key=value form is read', () => {
  const host = makeHost({ marketFile: null });
  assert.equal(buildSkillIdMap({ skillsDir: path.join(host.zylosDir, '.claude/skills') }).resolve('price-grab'), null);
  const host2 = makeHost({ marketFile: 'skill_id=sk_kv_9\nversion_no=1\n' });
  assert.equal(buildSkillIdMap({ skillsDir: path.join(host2.zylosDir, '.claude/skills') }).resolve('price-grab'), 'sk_kv_9');
});

// --- registration -----------------------------------------------------------------

test('register: records each recent log\'s end; a redelivery keeps the first registration; bad input → false', () => {
  const host = makeHost();
  const p = appendLog(host, [userRec('older'), turnEnd()]);
  assert.equal(register(host, { selected: [] }), true);
  const reg = readSkillTurn(S, { dir: host.stateDir });
  assert.deepEqual(reg.scan.logs, { [p]: { offset: fs.statSync(p).size } });
  assert.equal(reg.org_id, ORG);
  assert.equal(reg.member_id, AGENT);
  assert.deepEqual(reg.selected_skill_ids, []);
  // Redelivered: kept as is (not reset to the new log end).
  appendLog(host, [userRec('more')]);
  assert.equal(register(host, { selected: ['x'] }), true);
  assert.deepEqual(readSkillTurn(S, { dir: host.stateDir }).selected_skill_ids, []);
  assert.equal(registerSkillTurn({ sourceMessageId: '../x', conversationId: CONV, orgId: ORG, memberId: AGENT, dir: host.stateDir }), false);
  assert.equal(registerSkillTurn({ sourceMessageId: '2', conversationId: CONV, orgId: ORG, dir: host.stateDir }), false, 'no member id');
});

test('register on Codex: only a turn with a selection (nothing to report without one)', () => {
  const host = makeHost({ runtime: 'codex' });
  assert.equal(register(host, { selected: [] }), false);
  assert.equal(register(host, { selected: ['local:weekly-report'] }), true);
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.deepEqual(outcome(host, reg), { complete: false, skillIds: [], reasons: ['runtime_unsupported'] });
});

// --- the turn: completeness ---------------------------------------------------------

test('skills called after the inbound, then turn_end → complete, first-use order, deduped, kb counted', () => {
  const host = makeHost();
  const { ended, out } = runTurn(host, [
    userRec(inbound()),
    skillRec('openmax'), skillRec('price-grab'), skillRec('weekly-report'), skillRec('price-grab'),
    skillRec('openmax-product-faq'), sendRec(), turnEnd(),
  ]);
  assert.equal(ended, true);
  assert.deepEqual(out, { complete: true, skillIds: ['local:openmax', 'sk_mkt_1', 'local:weekly-report', 'local:openmax-product-faq'], reasons: [] });
});

test('early ack: a skill called AFTER the first reply (「收到」) is still in the list — complete at turn_end', () => {
  const host = makeHost();
  const { out } = runTurn(host, [userRec(inbound()), sendRec(), skillRec('weekly-report'), sendRec(), turnEnd()], { selected: ['local:weekly-report'] });
  assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('no turn_end yet → not ended (nothing decided); the turn_end ends it on a later tick', () => {
  const host = makeHost();
  const { ended } = runTurn(host, [userRec(inbound()), skillRec('weekly-report'), sendRec()]);
  assert.equal(ended, false);
  appendLog(host, [skillRec('price-grab'), turnEnd(), userRec('next turn'), skillRec('openmax'), turnEnd()]);
  const { reg, ended: ended2 } = advance(host);
  assert.equal(ended2, true);
  assert.deepEqual(outcome(host, reg).skillIds, ['local:weekly-report', 'sk_mkt_1'], 'the next turn is not counted');
});

test('a turn_end before the inbound (the previous turn) does not end this one', () => {
  const host = makeHost();
  assert.equal(register(host), true);
  appendLog(host, [skillRec('price-grab'), turnEnd(), userRec(inbound()), skillRec('weekly-report')]);
  const { reg, ended } = advance(host);
  assert.equal(ended, false);
  assert.deepEqual(reg.scan.ids, ['local:weekly-report']);
});

test('a queued message (enqueue) is anchored where it is delivered, not where it was queued', () => {
  const host = makeHost();
  assert.equal(register(host), true);
  appendLog(host, [
    userRec(inbound('700000000000000002')),
    { type: 'queue-operation', operation: 'enqueue', timestamp: ts(), content: inbound() },
    skillRec('price-grab'), turnEnd(),
    { type: 'queue-operation', operation: 'dequeue', timestamp: ts() },
    userRec(inbound()), skillRec('weekly-report'), turnEnd(),
  ]);
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.deepEqual(outcome(host, reg), { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('interrupted turn → incomplete (Claude interrupt input, interrupted tool result)', () => {
  let host = makeHost();
  let r = runTurn(host, [userRec(inbound()), skillRec('weekly-report'), userRec([{ type: 'text', text: '[Request interrupted by user]' }]), turnEnd()]);
  assert.deepEqual(r.out.reasons, ['interrupted']);
  assert.deepEqual(r.out.skillIds, [], 'incomplete never carries ids');
  host = makeHost();
  r = runTurn(host, [
    userRec(inbound()), toolRec('Bash', { command: 'sleep 100' }, 'tb1'),
    { type: 'user', timestamp: ts(), message: { content: [{ type: 'tool_result', tool_use_id: 'tb1', is_error: true, content: '[Request interrupted by user for tool use]' }] } },
    turnEnd(),
  ]);
  assert.deepEqual(r.out.reasons, ['interrupted']);
});

test('a Codex-shaped interrupted turn_end (codex-rollout.js) → incomplete; the Claude turn_end carries no flag', () => {
  const scan = { anchored: true, ids: [], reasons: [], ended: false };
  feedTurnEvents(scan, [{ t: 'turn_end', interrupted: true }], { sourceMessageId: S, resolve: () => null });
  assert.equal(scan.ended, true);
  assert.deepEqual(scan.reasons, ['interrupted']);
});

test('merged / injected input: a same-conversation message queued into the turn is one unit with it; other merges stay incomplete', () => {
  // A same-conversation message queued mid-turn: the turn's first message keeps the whole turn's skills.
  let host = makeHost();
  let r = runTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()]);
  assert.deepEqual(r.out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
  assert.deepEqual(r.reg.scan.members, [S2]);
  // A second user-form input before the turn_end: a turn boundary the log did not close — unchanged.
  host = makeHost();
  assert.deepEqual(runTurn(host, [userRec(inbound()), skillRec('weekly-report'), userRec(inbound(S2)), turnEnd()]).out.reasons, ['merged_input']);
  // This message batched behind another one, or queued into another message's turn: a member, incomplete by itself.
  host = makeHost();
  assert.deepEqual(runTurn(host, [userRec(`${inbound(S2)}\n${inbound()}`), skillRec('weekly-report'), turnEnd()]).out.reasons, ['merged_input']);
  host = makeHost();
  r = runTurn(host, [userRec(inbound(S2)), queued(inbound()), skillRec('weekly-report'), turnEnd()]);
  assert.deepEqual(r.out.reasons, ['merged_input']);
  assert.equal(r.reg.scan.merged, true);
});

const S2 = '700000000000000002';
const S3 = '700000000000000003';
const OTHER_CONV = 'cv-dm-other';
const queued = (prompt) => ({ type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });
const absorbed = (content) => ({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content });
const reply = (host, id, rid) => planFirstReply({ sourceMessageId: id, convId: CONV, dir: host.stateDir }).settle('ok', rid);

/** Register every id (before the turn), write the turn, advance each to its end. */
function mergedTurn(host, records, { ids = [S, S2], selected = {}, conv = {} } = {}) {
  appendLog(host, [userRec('older turn'), turnEnd()]);
  for (const id of ids) {
    assert.equal(registerSkillTurn({
      sourceMessageId: id, conversationId: conv[id] || CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected[id] || [],
      dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir,
    }), true);
  }
  appendLog(host, records);
  const regs = {};
  for (const id of ids) {
    const { reg, ended } = advance(host, id);
    assert.equal(ended, true, id);
    regs[id] = reg;
  }
  return regs;
}

function resolveOf(host, id, now) {
  const reg = readSkillTurn(id, { dir: host.stateDir });
  return resolveTurnOutcome(reg, { dir: host.stateDir, now: now ?? reg.scan.ended_at, runStore: createRunStore({ dir: host.runsDir }) });
}

function assertCompleteMerged(outcome, skills, covered) {
  assert.equal(outcome.complete, true, JSON.stringify(outcome));
  assert.deepEqual(outcome.skillIds, skills);
  assert.deepEqual(outcome.reasons, []);
  assert.deepEqual(outcome.coverage.mergedMessageIds, covered);
}

test('merged turn: skills before and after the insertion land on the first message, first-use order; the inserted one is incomplete', () => {
  const host = makeHost();
  mergedTurn(host, [
    userRec(inbound()), skillRec('weekly-report'), absorbed(inbound(S2)), skillRec('price-grab'), skillRec('weekly-report'), turnEnd(),
  ], { selected: { [S]: ['sk_mkt_1'], [S2]: ['sk_mkt_1'] } });
  reply(host, S, '7400000000000000001');
  reply(host, S2, '7400000000000000002');
  assertCompleteMerged(resolveOf(host, S).outcome, ['local:weekly-report', 'sk_mkt_1'], [S2]);
  const m = resolveOf(host, S2);
  assert.deepEqual(m, { action: 'go', outcome: { complete: false, skillIds: [], reasons: ['merged_input'] } });
});

test('merged turn: batched input [msg1, msg2] → msg1 complete with the turn\'s skills, msg2 incomplete', () => {
  const host = makeHost();
  mergedTurn(host, [userRec(`${inbound()}\n${inbound(S2)}`), skillRec('weekly-report'), turnEnd()]);
  reply(host, S, '7400000000000000001');
  reply(host, S2, '7400000000000000002');
  assertCompleteMerged(resolveOf(host, S).outcome, ['local:weekly-report'], [S2]);
  assert.deepEqual(resolveOf(host, S2).outcome, { complete: false, skillIds: [], reasons: ['merged_input'] });
});

test('merged turn: a message of another conversation (or a spilled one whose file cannot be read) in the turn → the whole turn incomplete', () => {
  for (const rec of [
    queued(inbound(S2, OTHER_CONV)),
    userRec(`${inbound()}\n${inbound(S2, OTHER_CONV)}`),
    queued('[C4] ⚠️ TRUNCATED long message; message file: /home/x/zylos/comm-bridge/attachments/conv-12/message.txt\n---- reply via: node c4-send.js "openmax" "cv-dm-1|type:dm|msg:700000000000000002"'),
    queued('[Scheduled task] something else'),
  ]) {
    const host = makeHost();
    const recs = rec.type === 'user' ? [rec, skillRec('weekly-report'), turnEnd()] : [userRec(inbound()), skillRec('weekly-report'), rec, turnEnd()];
    mergedTurn(host, recs, { ids: [S] });
    reply(host, S, '7400000000000000001');
    assert.deepEqual(resolveOf(host, S).outcome, { complete: false, skillIds: [], reasons: ['merged_input'] }, JSON.stringify(rec).slice(0, 80));
  }
});

// OPENM-1740: C4 spills every input over 800 characters and leaves a
// 100-character preview, so a real OpenMax DM (its <openmax-instruction> alone
// is longer) always reaches the log spilled: the <message-context> is only in
// the spill file. Shape as c4-utils.js truncateForDelivery writes it.
let spillSeq = 100;
const toolResultOf = (id) => ({ type: 'user', timestamp: ts(), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
function spilled(host, id = S, { conv = CONV, fileId = id, file = true, viaMsg = true } = {}) {
  const dir = path.join(host.zylosDir, 'comm-bridge/attachments', `conv-${spillSeq++}`);
  const p = path.join(dir, 'message.txt');
  const via = ` ---- reply via: node /home/agent/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "openmax" "${conv}${viaMsg ? `|msg:${id}` : ''}"`;
  const mc = fileId == null ? `<message-context conversation-id="${conv}"/>` : `<message-context conversation-id="${conv}" source-message-id="${fileId}"/>`;
  const body = `[OPENMAX DM] (org: openmax_test)\n<org-context org-id="01a0a8f5-6333-747f-85bf-db4f171d258d"/>\n${mc}\n<openmax-instruction>\n${'x'.repeat(900)}\n</openmax-instruction>\n<current-message>\nAlice said: 查一下\n</current-message>`;
  if (file) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(p, body + via);
  }
  return `${body.slice(0, 100)}...\n\n[C4] ⚠️ TRUNCATED — the text above is only a preview (0.1KB of 1.2KB). Before acting or replying you MUST read the complete message file: ${p}${via}`;
}

test('OPENM-1740: same picks, the second DM inserted mid-turn after the Skill call (both spilled) → msg1 complete with the turn\'s skills, msg2 已指定 only', () => {
  const both = ['sk_mkt_1', 'local:weekly-report'];
  for (const dropFirst of [false, true]) {
    const host = makeHost();
    const late = spilled(host, S2);
    // The 杨柳堤 log (session 80e0d667, 14:48:58–14:49:30): msg1 as a user input,
    // the agent reads its spill file; msg2 is enqueued and absorbed, the Skill
    // call runs, its body is injected (isMeta), then msg2's queued_command
    // attachment (timestamp of its enqueue) is logged; msg2's file is read, both replied.
    const readSpill = (n) => toolRec('Bash', { command: `f=/home/agent/zylos/comm-bridge/attachments/conv-${n}/message.txt; tail -c 400 "$f"` });
    const enqueue = { type: 'queue-operation', operation: 'enqueue', timestamp: ts(), content: late };
    mergedTurn(host, [
      userRec(spilled(host, S)), readSpill(560), toolResultOf('t-read-1'),
      enqueue, absorbed(late), skillRec('price-grab'), { type: 'user', isMeta: true, timestamp: ts(), message: { content: [{ type: 'text', text: 'Base directory for this skill: …' }] } },
      queued(late), readSpill(561), skillRec('weekly-report'), sendRec(), turnEnd(),
    ], { selected: { [S]: both, [S2]: both } });
    assert.deepEqual(readSkillTurn(S, { dir: host.stateDir }).scan.members, [S2]);
    // The inserted message is answered first (tester's 杨柳堤 run: reply 306 before 307).
    reply(host, S2, '7400000000000000006');
    reply(host, S, '7400000000000000007');
    // Reported (and dropped) in either order: msg2's picks survive in its .picks file / the head's scan.
    if (dropFirst) dropSkillTurn(S2, { dir: host.stateDir });
    assertCompleteMerged(resolveOf(host, S).outcome, both, [S2]);
    if (!dropFirst) assert.deepEqual(resolveOf(host, S2).outcome, { complete: false, skillIds: [], reasons: ['merged_input'] });
  }
});

test('spilled insertion — msg1 picks, msg2 none → msg1 complete; msg1 none, msg2 picks → both covered by msg1', () => {
  for (const pickedBy of [S, S2]) {
    const selected = { [pickedBy]: ['sk_mkt_1'] };
    const host = makeHost();
    const late = spilled(host, S2);
    mergedTurn(host, [userRec(spilled(host, S)), skillRec('price-grab'), absorbed(late), queued(late), turnEnd()], { selected });
    reply(host, S, '7400000000000000001');
    const outcome = resolveOf(host, S).outcome;
    assertCompleteMerged(outcome, ['sk_mkt_1'], [S2]);
    assert.equal(outcome.coverage.legacyComplete, pickedBy === S);
    assert.deepEqual(resolveOf(host, S2).outcome, { complete: false, skillIds: [], reasons: ['merged_input'] });
  }
});

test('OPENM-1740: a spilled insertion whose file names another conversation, another message or no message, is gone, or whose reply-via has no msg: id → merged_input', () => {
  const cases = [{ conv: OTHER_CONV }, { fileId: S3 }, { fileId: null }, { file: false }, { viaMsg: false }];
  // Every case is checked (no early stop), so each one has to hold on its own.
  const got = cases.map((opts) => {
    const host = makeHost();
    const late = spilled(host, S2, opts);
    mergedTurn(host, [userRec(spilled(host, S)), skillRec('weekly-report'), queued(late), turnEnd()], { ids: [S] });
    reply(host, S, '7400000000000000001');
    return [JSON.stringify(opts), resolveOf(host, S).outcome];
  });
  const want = { complete: false, skillIds: [], reasons: ['merged_input'] };
  assert.deepEqual(got, cases.map((opts) => [JSON.stringify(opts), want]));
});

test('merged turn: interrupt / deferred work / delegated / unknown record / too many keep the whole turn incomplete, for msg1 and for a msg2 lead', () => {
  const many = Array.from({ length: MAX_SKILLS_USED_IDS + 1 }, (_, i) => `m${i}`);
  const cases = [
    ['interrupted', [userRec([{ type: 'text', text: '[Request interrupted by user]' }])]],
    ['deferred_work', [toolRec('Bash', { command: 'sleep 9', run_in_background: true })]],
    ['delegated', [toolRec('Task', { prompt: 'x' })], { [S]: ['sk_mkt_1'], [S2]: ['sk_mkt_1'] }],
    ['unknown_record', ['{not json']],
  ];
  for (const [why, recs, selected = {}] of cases) {
    for (const lead of [S, S2]) {
      const host = makeHost();
      mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), ...recs, turnEnd()], { selected });
      if (lead === S) reply(host, S, '7400000000000000001');
      reply(host, S2, '7400000000000000002');
      const later = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at + REPLY_WAIT_MS + 1;
      const head = resolveOf(host, S, later);
      assert.equal(head.outcome.complete, false, `${why} head`);
      assert.ok(head.outcome.reasons.includes(why), `${why}: ${head.outcome.reasons}`);
      assert.equal(resolveOf(host, S2, later).outcome.complete, false, `${why} msg2 (${lead === S ? 'msg1 replied' : 'msg2 only'})`);
    }
  }
  // Too many: the turn's list is too long, so nobody leads it.
  const host = makeHost();
  const skillsDir = path.join(host.zylosDir, '.claude/skills');
  for (const n of many) {
    fs.mkdirSync(path.join(skillsDir, n), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, n, 'SKILL.md'), `---\nname: ${n}\n---\n`);
  }
  mergedTurn(host, [userRec(inbound()), queued(inbound(S2)), ...many.map(skillRec), turnEnd()]);
  reply(host, S2, '7400000000000000002');
  const later = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at + REPLY_WAIT_MS + 1;
  assert.deepEqual(resolveOf(host, S, later).outcome.reasons, ['too_many']);
  assert.equal(readMergedVerdict(S2, { dir: host.stateDir }).lead, false);
  assert.equal(resolveOf(host, S2, later).outcome.complete, false);
});

test('merged turn: the activity run\'s merged_turn notice is waived only for the lead', () => {
  const host = makeHost();
  mergedTurn(host, [userRec(`${inbound()}\n${inbound(S2)}`), skillRec('weekly-report'), turnEnd()]);
  reply(host, S, '7400000000000000001');
  reply(host, S2, '7400000000000000002');
  const store = createRunStore({ dir: host.runsDir });
  store.writeActive({ v: 1, by_conversation: { [CONV]: ['r_0000000a', 'r_0000000b'] }, gate: {}, unregistered: {} });
  store.writeRun({ run_id: 'r_0000000a', source_message_id: S, status_only: false, events: [{ kind: 'notice', code: 'merged_turn' }] });
  store.writeRun({ run_id: 'r_0000000b', source_message_id: S2, status_only: false, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assertCompleteMerged(resolveOf(host, S).outcome, ['local:weekly-report'], [S2]);
  assert.deepEqual(resolveOf(host, S2).outcome.reasons, ['merged_input', 'merged_turn']);
  // status_only is not waived for the lead.
  const again = makeHost();
  mergedTurn(again, [userRec(`${inbound()}\n${inbound(S2)}`), skillRec('weekly-report'), turnEnd()]);
  reply(again, S, '7400000000000000001');
  const st = createRunStore({ dir: again.runsDir });
  st.writeActive({ v: 1, by_conversation: { [CONV]: ['r_0000000a'] }, gate: {}, unregistered: {} });
  st.writeRun({ run_id: 'r_0000000a', source_message_id: S, status_only: true, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assert.deepEqual(resolveOf(again, S).outcome.reasons, ['status_only']);
});

test('merged turn: the lead is the earliest same-conversation message that has a reply', () => {
  // msg1 replied → msg1 lead at once, msg2 incomplete.
  let host = makeHost();
  mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), skillRec('price-grab'), turnEnd()]);
  reply(host, S, '7400000000000000001');
  assert.equal(resolveOf(host, S2).action, 'wait', 'msg2 waits for msg1\'s decision');
  assert.equal(resolveOf(host, S).outcome.complete, true);
  assert.equal(resolveOf(host, S2).outcome.complete, false);
  // Only msg2 replied → msg1 waits REPLY_WAIT_MS for its own reply, then msg2 is the lead with the whole turn.
  host = makeHost();
  mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), skillRec('price-grab'), turnEnd()]);
  reply(host, S2, '7400000000000000002');
  const end = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at;
  assert.equal(resolveOf(host, S, end + REPLY_WAIT_MS - 1).action, 'wait');
  assert.equal(resolveOf(host, S2, end + REPLY_WAIT_MS - 1).action, 'wait');
  assert.equal(resolveOf(host, S, end + REPLY_WAIT_MS + 1).action, 'go');
  assertCompleteMerged(resolveOf(host, S2, end + REPLY_WAIT_MS + 1).outcome, ['local:weekly-report', 'sk_mkt_1'], [S]);
  // Three messages, only msg3 replied → msg3 lead; msg2 (no reply) is not.
  host = makeHost();
  mergedTurn(host, [userRec(inbound()), queued(inbound(S2)), skillRec('weekly-report'), queued(inbound(S3)), turnEnd()], { ids: [S, S2, S3] });
  reply(host, S3, '7400000000000000003');
  const e3 = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at + REPLY_WAIT_MS + 1;
  resolveOf(host, S, e3);
  assert.equal(resolveOf(host, S2, e3).outcome.complete, false);
  assertCompleteMerged(resolveOf(host, S3, e3).outcome, ['local:weekly-report'], [S, S2]);
  // Three messages, msg2 and msg3 both replied (msg1 not) → msg2, the earliest with a reply, is the lead; msg3 is not.
  host = makeHost();
  mergedTurn(host, [userRec(inbound()), queued(inbound(S2)), skillRec('weekly-report'), queued(inbound(S3)), turnEnd()], { ids: [S, S2, S3] });
  reply(host, S3, '7400000000000000003');
  reply(host, S2, '7400000000000000002');
  const e4 = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at + REPLY_WAIT_MS + 1;
  resolveOf(host, S, e4);
  assertCompleteMerged(resolveOf(host, S2, e4).outcome, ['local:weekly-report'], [S, S3]);
  assert.equal(resolveOf(host, S3, e4).outcome.complete, false, 'msg3 replied too, but msg2 is earlier');
});

test('merged turn: msg2 inserted into a turn no registered message started (scheduler / other channel) → incomplete without waiting', () => {
  const host = makeHost();
  mergedTurn(host, [userRec('[Scheduled task] tidy up'), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()], { ids: [S2] });
  reply(host, S2, '7400000000000000002');
  assert.deepEqual(resolveOf(host, S2), { action: 'go', outcome: { complete: false, skillIds: [], reasons: ['merged_input'] } });
});

test('merged turn: an earlier same-conversation registration that never anchors holds msg2 at most MERGE_WAIT_MS', () => {
  const host = makeHost();
  // S is registered but its turn never runs; msg2 is queued into an unregistered turn.
  mergedTurn(host, [userRec('[Scheduled task] tidy up'), queued(inbound(S2)), turnEnd()], { ids: [S2] });
  registerSkillTurn({ sourceMessageId: S, conversationId: CONV, orgId: ORG, memberId: AGENT, dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now: 0 });
  reply(host, S2, '7400000000000000002');
  const end = readSkillTurn(S2, { dir: host.stateDir }).scan.ended_at;
  assert.equal(resolveOf(host, S2, end + 1).action, 'wait');
  assert.equal(resolveOf(host, S2, end + MERGE_WAIT_MS + 1).outcome.complete, false);
});

test('merged turn: msg2 with a reason of its own (another conversation next to it) does not wait for any lead', () => {
  const host = makeHost();
  registerSkillTurn({ sourceMessageId: S, conversationId: CONV, orgId: ORG, memberId: AGENT, dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir });
  mergedTurn(host, [userRec(`${inbound(S3, OTHER_CONV)}\n${inbound(S2)}`), skillRec('weekly-report'), turnEnd()], { ids: [S2] });
  const end = readSkillTurn(S2, { dir: host.stateDir }).scan.ended_at;
  assert.deepEqual(resolveOf(host, S2, end + 1).outcome.reasons, ['merged_input']);
});

test('merged turn: a verdict file goes with its registration; an orphan one is swept after retention', () => {
  const host = makeHost();
  mergedTurn(host, [userRec(inbound()), queued(inbound(S2)), turnEnd()]);
  reply(host, S, '7400000000000000001');
  resolveOf(host, S);
  assert.deepEqual(readMergedVerdict(S2, { dir: host.stateDir }), { lead: false, head: S });
  dropSkillTurn(S2, { dir: host.stateDir });
  assert.equal(fs.existsSync(path.join(host.stateDir, `${S2}.merged`)), false);
  fs.writeFileSync(path.join(host.stateDir, '9.merged'), '{}');
  const old = (Date.now() - SKILL_TURN_RETENTION_MS - 1000) / 1000;
  fs.utimesSync(path.join(host.stateDir, '9.merged'), old, old);
  sweepOrphans({ dir: host.stateDir });
  assert.equal(fs.existsSync(path.join(host.stateDir, '9.merged')), false);
});

test('merged turn picks: all selections count, with legacy completeness based on the lead’s own picks', () => {
  const A = 'local:weekly-report';
  const B = 'sk_mkt_1';
  const run = (pick1, pick2, { used = ['weekly-report', 'price-grab'], replied = [S, S2] } = {}) => {
    const host = makeHost();
    mergedTurn(host, [userRec(inbound()), skillRec(used[0]), queued(inbound(S2)), ...used.slice(1).map(skillRec), turnEnd()],
      { selected: { [S]: pick1, [S2]: pick2 } });
    for (const id of replied) reply(host, id, id === S ? '7400000000000000001' : '7400000000000000002');
    const later = readSkillTurn(S, { dir: host.stateDir }).scan.ended_at + REPLY_WAIT_MS + 1;
    return { head: resolveOf(host, S, later).outcome, member: resolveOf(host, S2, later).outcome };
  };
  // A then A+B, A then B (B used or unused): the lead covers both picks.
  for (const [pick2, used] of [[[A, B], undefined], [[B], undefined], [[B], ['weekly-report']]]) {
    const r = run([A], pick2, { used });
    assertCompleteMerged(r.head, used ? [A] : [A, B], [S2]);
    assert.deepEqual(r.head.coverage.picked, [A, B]);
    assert.equal(r.head.coverage.legacyComplete, false);
    assert.deepEqual(r.member, { complete: false, skillIds: [], reasons: ['merged_input'] });
  }
  // A then A, A then none: msg1 leads with every skill of the turn.
  for (const pick2 of [[A], []]) {
    const r = run([A], pick2);
    assertCompleteMerged(r.head, [A, B], [S2]);
    assert.equal(r.head.coverage.legacyComplete, true);
    assert.deepEqual(r.member.complete, false);
  }
  // With only msg2 replied, its record covers msg1 too.
  let r = run([A], [], { replied: [S2] });
  assertCompleteMerged(r.member, [A, B], [S]);
  assert.equal(r.member.coverage.legacyComplete, false);
  r = run([A], [A], { replied: [S2] });
  assertCompleteMerged(r.member, [A, B], [S]);
  assert.equal(r.member.coverage.legacyComplete, true);
  // The lead picked more than a later message: unchanged.
  r = run([A, B], [B]);
  assert.equal(r.head.complete, true);
});

test('merged turn coverage limits retain the legacy result', () => {
  const A = 'local:weekly-report';
  const B = 'sk_mkt_1';
  for (const [members, extraPicks] of [[20, 0], [21, 0], [1, 49]]) {
    const host = makeHost();
    const ids = Array.from({ length: members }, (_, i) => String(700000000000000100n + BigInt(i)));
    const picked = [B, ...Array.from({ length: extraPicks }, (_, i) => `local:extra-${i}`)];
    mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), ...ids.map((id) => queued(inbound(id))), turnEnd()],
      { ids: [S, ...ids], selected: { [S]: [A], [ids[0]]: picked } });
    reply(host, S, '7400000000000000001');
    const out = resolveOf(host, S).outcome;
    if (members === 20) assertCompleteMerged(out, [A], ids);
    else assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['merged_picks'] });
  }
});

test('merged turn with a synchronous subagent requires evidence for later picks', () => {
  const host = makeHost();
  const A = 'local:weekly-report';
  const B = 'sk_mkt_1';
  mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)),
    toolRec('Agent', { description: 'research', prompt: 'answer' }), turnEnd()],
  { selected: { [S]: [A], [S2]: [B] } });
  reply(host, S, '7400000000000000001');
  assert.deepEqual(resolveOf(host, S).outcome, { complete: false, skillIds: [], reasons: ['delegated'] });
});

test('merged turn: a redelivery of msg1 restarts its turn and forgets the members of the first delivery', () => {
  const host = makeHost();
  mergedTurn(host, [
    userRec(inbound()), queued(inbound(S2)), skillRec('price-grab'),
    userRec(inbound()), skillRec('weekly-report'), turnEnd(),
  ], { ids: [S] });
  const reg = readSkillTurn(S, { dir: host.stateDir });
  assert.deepEqual(reg.scan.members, []);
  reply(host, S, '7400000000000000001');
  assert.deepEqual(resolveOf(host, S).outcome, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('decide: an inserted msg2 is not dropped early without a selection; reported complete:false with a pick, dropped without', () => {
  const host = makeHost();
  mergedTurn(host, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()], { selected: { [S2]: ['sk_mkt_1'] } });
  // A later same-conversation message still waiting for its own turn does not hold msg2.
  registerSkillTurn({ sourceMessageId: S3, conversationId: CONV, orgId: ORG, memberId: AGENT, dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir });
  reply(host, S, '7400000000000000001');
  reply(host, S2, '7400000000000000002');
  const m = readSkillTurn(S2, { dir: host.stateDir });
  assert.deepEqual(m.scan.reasons, [], 'no reason before the lead is known: no early drop');
  resolveOf(host, S);
  const o = resolveOf(host, S2).outcome;
  const d = decideReport({ reg: m, outcome: o, replyMessageId: '7400000000000000002', now: m.scan.ended_at });
  assert.deepEqual(d, { action: 'report', complete: false, skillIds: [], replyMessageId: '7400000000000000002', reasons: ['merged_input'] });
  const noPick = { ...m, selected_skill_ids: [] };
  assert.deepEqual(decideReport({ reg: noPick, outcome: o, replyMessageId: '7400000000000000002', now: m.scan.ended_at }), { action: 'drop', why: 'incomplete_no_selection' });
});

test('unknown record / unparsable line, unrecognized Skill → incomplete', () => {
  const cases = [
    [[{ type: 'assistant', timestamp: ts(), message: { content: 'not-an-array' } }], 'unknown_record'],
    [['{"type":"assistant", broken'], 'unknown_record'],
    [[toolRec('Skill', { skill: 42 })], 'unrecognized_invocation'],
  ];
  for (const [recs, reason] of cases) {
    const host = makeHost();
    const r = typeof recs === 'function' ? recs(host) : recs;
    assert.deepEqual(runTurn(host, [userRec(inbound()), ...r, turnEnd()]).out.reasons, [reason], reason);
  }
  // Running a skill's own CLI is not reading the skill.
  const host = makeHost();
  assert.equal(runTurn(host, [userRec(inbound()), toolRec('Bash', { command: 'node ~/zylos/.claude/skills/openmax/src/cli/kb.js search {}' }), turnEnd()]).out.complete, true);
});

test('a host skill whose name maps to no skill_id → unrecognized_skill; a name no host skill claims is ignored', () => {
  // price-grab is a market dir without a readable .market-managed: a real
  // skill of this host the report cannot name.
  let host = makeHost({ marketFile: null });
  assert.deepEqual(runTurn(host, [userRec(inbound()), skillRec('price-grab'), turnEnd()]).out.reasons, ['unrecognized_skill']);
  // Claude Code built-ins, plugin-namespaced and user-level skills are not
  // skills of this host: ignored, the turn stays complete with the others.
  host = makeHost();
  const { out } = runTurn(host, [
    userRec(inbound()), skillRec('simplify'), skillRec('code-review:code-review'), skillRec('weekly-report'),
    skillRec('my-personal-skill'), turnEnd(),
  ]);
  assert.equal(out.complete, true, JSON.stringify(out.reasons));
  assert.deepEqual(out.skillIds, ['local:weekly-report']);
});

test('buildSkillIdMap.isId — a skill_id some skill dir maps to (market id, local:<dir>); readable — the dir was listed (OPENM-1933 / wsb#1062)', () => {
  const host = makeHost();
  const map = buildSkillIdMap({ skillsDir: path.join(host.zylosDir, '.claude/skills') });
  assert.equal(map.readable, true);
  assert.equal(map.isId('sk_mkt_1'), true);
  assert.equal(map.isId('local:weekly-report'), true);
  assert.equal(map.isId('local:openmax'), true);
  // A dir name or skill name is not an id; nor is an id no dir maps to.
  assert.equal(map.isId('market--price-grab'), false);
  assert.equal(map.isId('weekly-report'), false);
  assert.equal(map.isId('local:market--price-grab'), false);
  assert.equal(map.isId('sk_mkt_2'), false);
  assert.equal(map.isId(null), false);
  const gone = buildSkillIdMap({ skillsDir: path.join(host.zylosDir, 'no-such-dir') });
  assert.equal(gone.readable, false);
  assert.equal(gone.isId('sk_mkt_1'), false);
});

test('buildSkillIdMap.known — any name a skill dir claims, mapped or not', () => {
  const host = makeHost({ marketFile: null });
  const map = buildSkillIdMap({ skillsDir: path.join(host.zylosDir, '.claude/skills') });
  assert.equal(map.known('price-grab'), true);
  assert.equal(map.known('market--price-grab'), true);
  assert.equal(map.known('weekly-report'), true);
  assert.equal(map.known('simplify'), false);
});

/** A path in `h`'s own skills dir (a host path, so only the tool / system-skill rules decide). */
const hostSkillPath = (h, rel) => path.join(h.zylosDir, '.claude/skills', rel);

/** A turn whose only tool call is `rec`: complete, listing exactly `ids` (PRD v0.3.35 §6.5: a direct SKILL.md read is a use). */
function assertListed(host, rec, ids, label) {
  const { out } = runTurn(host, [userRec(inbound()), rec, turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: ids, reasons: [] }, label);
}

test('only Read / Bash reads of a non-system SKILL.md are a use of that skill', () => {
  // Paths in this host's skills dir (hostSkillPath), so the tool / system-skill rule decides, not the host check.
  const complete = [
    // system skills: read by the runtime itself (comm-bridge before a send, Memory Sync)
    (h) => toolRec('Read', { file_path: hostSkillPath(h, 'comm-bridge/SKILL.md') }),
    (h) => toolRec('Read', { file_path: hostSkillPath(h, 'zylos-memory/SKILL.md') }),
    () => toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/scheduler/SKILL.md' }),
    (h) => toolRec('Read', { file_path: hostSkillPath(h, 'openmax/SKILL.md') }),
    (h) => toolRec('Read', { file_path: hostSkillPath(h, 'Restart-Claude/SKILL.md') }),
    () => toolRec('Bash', { command: 'head -40 ~/zylos/.claude/skills/upgrade-claude/SKILL.md' }),
    // not reads of a skill's content
    (h) => toolRec('Grep', { pattern: 'name:', path: hostSkillPath(h, 'weekly-report/SKILL.md') }),
    (h) => toolRec('Glob', { pattern: hostSkillPath(h, 'weekly-report/SKILL.md') }),
    () => toolRec('Bash', { command: 'ls -la ~/zylos/.claude/skills/weekly-report/SKILL.md' }),
    (h) => toolRec('Edit', { file_path: hostSkillPath(h, 'weekly-report/SKILL.md'), old_string: 'a', new_string: 'b' }),
  ];
  for (const mk of complete) {
    const host = makeHost();
    const rec = mk(host);
    assertListed(host, rec, [], JSON.stringify(rec.message.content[0].input));
  }
  const reads = [
    [(h) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills/weekly-report/SKILL.md') }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: 'sed -n 1,80p ~/zylos/.claude/skills/market--price-grab/SKILL.md' }), ['sk_mkt_1']],
    [() => toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/comm-bridge/SKILL.md ~/zylos/.claude/skills/weekly-report/SKILL.md' }), ['local:weekly-report']],
  ];
  for (const [mk, ids] of reads) {
    const host = makeHost();
    const rec = mk(host);
    assertListed(host, rec, ids, JSON.stringify(rec.message.content[0].input));
  }
});

test('feedTurnEvents without `known` keeps counting every unresolved name (conservative default)', () => {
  const scan = { anchored: true, ids: [], reasons: [], ended: false };
  feedTurnEvents(scan, [{ t: 'tool_start', name: 'Skill', input: { skill: 'whatever' } }], { sourceMessageId: S, resolve: () => null });
  assert.deepEqual(scan.reasons, ['unrecognized_skill']);
  const scan2 = { anchored: true, ids: [], reasons: [], ended: false };
  feedTurnEvents(scan2, [{ t: 'tool_start', name: 'Skill', input: { skill: 'plug:thing' } }], { sourceMessageId: S, resolve: () => null });
  assert.deepEqual(scan2.reasons, [], 'a plugin-namespaced name is never a host skill');
});

test('activity run of the message status_only / merged_turn → incomplete; another message\'s run does not matter', () => {
  const host = makeHost();
  const { reg } = runTurn(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()]);
  const store = createRunStore({ dir: host.runsDir });
  store.writeActive({ v: 1, by_conversation: { [CONV]: ['r_0000000a'] }, gate: {}, unregistered: {} });
  store.writeRun({ run_id: 'r_0000000a', source_message_id: S, status_only: true, events: [] });
  assert.deepEqual(outcome(host, reg).reasons, ['status_only']);
  store.writeRun({ run_id: 'r_0000000a', source_message_id: S, status_only: false, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assert.deepEqual(outcome(host, reg).reasons, ['merged_turn']);
  store.writeRun({ run_id: 'r_0000000a', source_message_id: '9', status_only: true, events: [] });
  assert.equal(outcome(host, reg).complete, true);
});

test('more than 50 distinct skills → incomplete', () => {
  const reg = {
    runtime: 'claude', conversation_id: CONV, source_message_id: S,
    scan: { ids: Array.from({ length: MAX_SKILLS_USED_IDS + 1 }, (_, i) => `local:s${i}`), reasons: [], ended_at: 1 },
  };
  assert.deepEqual(finalizeScan(reg, { runStore: createRunStore({ dir: tmp() }) }), { complete: false, skillIds: [], reasons: ['too_many'] });
});

test('no turn_end within TURN_END_WAIT_MS → ended incomplete (turn_end_not_seen)', () => {
  const host = makeHost();
  const t0 = Date.now();
  register(host, { now: t0 });
  appendLog(host, [userRec(inbound()), skillRec('weekly-report')]);
  assert.equal(advance(host, S, { now: t0 + 1000 }).ended, false);
  const { reg, ended } = advance(host, S, { now: t0 + TURN_END_WAIT_MS + 1 });
  assert.equal(ended, true);
  assert.deepEqual(outcome(host, reg).reasons, ['turn_end_not_seen']);
});

// --- incremental reading ------------------------------------------------------------

test('cost: only bytes written after the registration are read; each byte once across ticks', () => {
  const host = makeHost();
  // A large pre-existing log (the old 8 MiB tail read would read all of it).
  const filler = Array.from({ length: 2000 }, () => userRec('x'.repeat(500)));
  appendLog(host, filler);
  register(host);
  const part1 = [userRec(inbound()), skillRec('weekly-report')];
  appendLog(host, part1);
  const a = advance(host);
  assert.equal(a.bytes, Buffer.byteLength(part1.map((r) => line(withHostCwd(host, r))).join('')));
  const b = advance(host);
  assert.equal(b.bytes, 0, 'nothing new → nothing read');
  const part2 = [skillRec('price-grab'), turnEnd()];
  appendLog(host, part2);
  const c = advance(host);
  assert.equal(c.bytes, Buffer.byteLength(part2.map((r) => line(withHostCwd(host, r))).join('')));
  assert.equal(c.ended, true);
  assert.deepEqual(outcome(host, c.reg).skillIds, ['local:weekly-report', 'sk_mkt_1']);
});

test('a partial last line is left for the next tick; a per-tick budget spreads a long turn over ticks', () => {
  const host = makeHost();
  register(host);
  const p = appendLog(host, [userRec(inbound())]);
  const half = JSON.stringify(skillRec('weekly-report'));
  fs.appendFileSync(p, half.slice(0, 20));
  let r = advance(host);
  assert.equal(r.reg.scan.ids.length, 0);
  fs.appendFileSync(p, `${half.slice(20)}\n`);
  r = advance(host);
  assert.deepEqual(r.reg.scan.ids, ['local:weekly-report']);
  // Budget: 3 records per tick at most.
  appendLog(host, Array.from({ length: 9 }, () => skillRec('price-grab')).concat([turnEnd()]));
  let ticks = 0;
  do {
    r = advance(host, S, { budget: 3 * 200 });
    assert.ok(r.bytes <= 3 * 200, `tick read ${r.bytes} bytes`);
    ticks++;
  } while (!r.ended && ticks < 50);
  assert.ok(ticks > 2, `took ${ticks} ticks`);
  assert.deepEqual(outcome(host, r.reg).skillIds, ['local:weekly-report', 'sk_mkt_1']);
});

test('a line over the line limit after the inbound is skipped and makes the turn incomplete', () => {
  const host = makeHost();
  register(host);
  appendLog(host, [userRec(inbound()), skillRec('weekly-report')]);
  appendLog(host, [JSON.stringify({ type: 'user', timestamp: ts(), message: { content: 'y'.repeat(5 * 1024 * 1024) } }), turnEnd()]);
  let r;
  let ticks = 0;
  do { r = advance(host); ticks++; } while (!r.ended && ticks < 10);
  assert.equal(r.ended, true);
  assert.deepEqual(outcome(host, r.reg).reasons, ['unknown_record']);
});

test('a session log started after the registration (restart / new session) is read from its start', () => {
  const host = makeHost();
  appendLog(host, [userRec('old session'), turnEnd()], 'old.jsonl');
  register(host);
  appendLog(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()], 'new.jsonl');
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.equal(path.basename(reg.scan.anchor_log), 'new.jsonl');
  assert.deepEqual(Object.keys(reg.scan.logs).map((p) => path.basename(p)), ['new.jsonl'], 'other logs dropped once found');
  assert.deepEqual(outcome(host, reg).skillIds, ['local:weekly-report']);
});

test('the anchored log rewritten (shorter) under the scan → incomplete', () => {
  const host = makeHost();
  register(host);
  const p = appendLog(host, [userRec(inbound()), skillRec('weekly-report')]);
  advance(host);
  fs.writeFileSync(p, '');
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.ok(outcome(host, reg).reasons.includes('log_rewritten'));
});

// --- the first reply -----------------------------------------------------------------

test('planFirstReply: unregistered / other conversation → null; first delivered reply wins; failures record nothing', () => {
  const host = makeHost();
  const dir = host.stateDir;
  assert.equal(planFirstReply({ sourceMessageId: S, convId: CONV, dir }), null);
  register(host);
  assert.equal(planFirstReply({ sourceMessageId: S, convId: 'cv-other', dir }), null);
  assert.equal(planFirstReply({ sourceMessageId: null, convId: CONV, dir }), null);
  const p1 = planFirstReply({ sourceMessageId: S, convId: CONV, dir });
  p1.settle('rejected', '7400000000000000001');
  p1.settle('uncertain');
  p1.settle('ok', 'not-a-message-id');
  assert.equal(readFirstReply(S, { dir }), null);
  const p2 = planFirstReply({ sourceMessageId: S, convId: CONV, dir });
  const p3 = planFirstReply({ sourceMessageId: S, convId: CONV, dir }); // a concurrent sender
  p2.settle('ok', '7400000000000000002');
  p3.settle('ok', '7400000000000000003');
  assert.equal(readFirstReply(S, { dir }), '7400000000000000002');
  assert.equal(planFirstReply({ sourceMessageId: S, convId: CONV, dir }), null, 'recorded → no further plan');
});

// --- report decision ---------------------------------------------------------------------

const regOf = ({ selected = [], ended = 1000, reasons = [], runtime = 'claude' } = {}) => ({
  runtime, selected_skill_ids: selected, scan: { ended_at: ended, reasons, ids: [] },
});
const R = '7400000000000000009';

test('decide: turn not over → wait (even with the reply known)', () => {
  assert.deepEqual(decideReport({ reg: regOf({ ended: null }), outcome: { complete: false, skillIds: [], reasons: [] }, replyMessageId: R }), { action: 'wait' });
});

test('decide: no selection + complete + skills → report ④ (Agent 自己用了)', () => {
  const d = decideReport({ reg: regOf(), outcome: { complete: true, skillIds: ['local:a'], reasons: [] }, replyMessageId: R, now: 2000 });
  assert.deepEqual(d, { action: 'report', complete: true, skillIds: ['local:a'], replyMessageId: R, reasons: [] });
});

test('decide: no selection + zero Skill calls → not reported', () => {
  assert.equal(decideReport({ reg: regOf(), outcome: { complete: true, skillIds: [], reasons: [] }, replyMessageId: R }).action, 'drop');
});

test('decide: no selection + incomplete → not reported, dropped as soon as a reason appears (before turn_end)', () => {
  const d = decideReport({ reg: regOf({ ended: null, reasons: ['interrupted'] }), outcome: { complete: false, skillIds: [], reasons: ['interrupted'] }, replyMessageId: null });
  assert.deepEqual(d, { action: 'drop', why: 'incomplete_no_selection' });
});

test('decide: selection + incomplete → reported complete:false with no ids (UI falls back to ③)', () => {
  const d = decideReport({ reg: regOf({ selected: ['local:a'], reasons: ['interrupted'] }), outcome: { complete: false, skillIds: [], reasons: ['interrupted'] }, replyMessageId: R });
  assert.equal(d.action, 'report');
  assert.equal(d.complete, false);
  assert.deepEqual(d.skillIds, []);
});

test('decide: selection + complete + nothing used → reported (② 指定的技能这次都没用到)', () => {
  const d = decideReport({ reg: regOf({ selected: ['local:a'] }), outcome: { complete: true, skillIds: [], reasons: [] }, replyMessageId: R });
  assert.equal(d.action, 'report');
  assert.deepEqual(d.skillIds, []);
});

test('decide: no Web reply → wait REPLY_WAIT_MS after turn_end, then drop; Codex waits the whole retention', () => {
  const o = { complete: true, skillIds: ['local:a'], reasons: [] };
  assert.equal(decideReport({ reg: regOf({ ended: 1000 }), outcome: o, replyMessageId: null, now: 1000 + REPLY_WAIT_MS - 1 }).action, 'wait');
  assert.deepEqual(decideReport({ reg: regOf({ ended: 1000 }), outcome: o, replyMessageId: null, now: 1000 + REPLY_WAIT_MS + 1 }), { action: 'drop', why: 'no_reply' });
  const codex = regOf({ runtime: 'codex', selected: ['local:a'], reasons: ['runtime_unsupported'] });
  const oc = { complete: false, skillIds: [], reasons: ['runtime_unsupported'] };
  assert.equal(decideReport({ reg: codex, outcome: oc, replyMessageId: null, now: 1000 + REPLY_WAIT_MS + 1 }).action, 'wait');
  assert.equal(decideReport({ reg: codex, outcome: oc, replyMessageId: R }).action, 'report');
});

// --- housekeeping --------------------------------------------------------------------------

test('dropSkillTurn removes registration and reply; sweepOrphans removes only stale replies with no registration', () => {
  const host = makeHost();
  register(host);
  planFirstReply({ sourceMessageId: S, convId: CONV, dir: host.stateDir }).settle('ok', '7400000000000000001');
  assert.deepEqual(listSkillTurns({ dir: host.stateDir }), [S]);
  dropSkillTurn(S, { dir: host.stateDir });
  assert.deepEqual(fs.readdirSync(host.stateDir), []);
  fs.writeFileSync(path.join(host.stateDir, '5.reply'), '{}');
  const old = (Date.now() - SKILL_TURN_RETENTION_MS - 1000) / 1000;
  fs.utimesSync(path.join(host.stateDir, '5.reply'), old, old);
  fs.writeFileSync(path.join(host.stateDir, '6.reply'), '{}');
  // A stale reply of a LIVE registration stays (removed with the registration).
  register(host, { id: '7' });
  fs.writeFileSync(path.join(host.stateDir, '7.reply'), '{}');
  fs.utimesSync(path.join(host.stateDir, '7.reply'), old, old);
  sweepOrphans({ dir: host.stateDir });
  assert.deepEqual(fs.readdirSync(host.stateDir).sort(), ['6.reply', '7.json', '7.reply']);
});

// --- the session group's own log, not the newest N --------------------------------

function pointGroup(host, group, sessionId) {
  const d = path.join(host.zylosDir, 'activity-monitor/session-groups', group);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'current-session.json'), JSON.stringify({ runId: 'r1', sessionId, startupControlIds: [], ts: 1 }));
}

test('with the session group noted, its session log is read even when 6 busier logs are newer', () => {
  const host = makeHost();
  const GROUP = 'openmax:dm-cv-dm-1';
  // The group's session log is the oldest of seven being written.
  appendLog(host, [userRec('older turn'), turnEnd()], 'grp-sess.jsonl');
  const others = [1, 2, 3, 4, 5, 6].map((i) => `other-${i}.jsonl`);
  const bump = () => { for (const n of others) appendLog(host, [userRec(`noise ${clock}`), turnEnd()], n); };
  bump();
  assert.equal(register(host), true);
  pointGroup(host, GROUP, 'grp-sess');
  assert.equal(noteSkillTurnSessionGroup(S, GROUP, { dir: host.stateDir }), true);
  assert.equal(noteSkillTurnSessionGroup(S, 'openmax:other', { dir: host.stateDir }), false, 'kept once set');
  appendLog(host, [userRec(inbound()), skillRec('weekly-report')], 'grp-sess.jsonl');
  bump();
  appendLog(host, [turnEnd()], 'grp-sess.jsonl');
  bump();
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.deepEqual(outcome(host, reg), { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
  assert.equal(reg.scan.anchor_log, path.join(host.projDir, 'grp-sess.jsonl'));
});

test('without a group the same layout falls back to the newest logs (and misses it) — the case the group fixes', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()], 'grp-sess.jsonl');
  const others = [1, 2, 3, 4, 5, 6].map((i) => `other-${i}.jsonl`);
  const bump = () => { for (const n of others) appendLog(host, [userRec(`noise ${clock}`), turnEnd()], n); };
  const age = () => { const old = new Date(Date.now() - 60_000); fs.utimesSync(path.join(host.projDir, 'grp-sess.jsonl'), old, old); };
  bump();
  age();
  assert.equal(register(host), true);
  appendLog(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()], 'grp-sess.jsonl');
  // mtime order: every other log is newer.
  age();
  bump();
  assert.equal(advance(host).ended, false);
});

test('group pointer rotates to a new session before the turn is found — both sessions are read; other logs are dropped', () => {
  const host = makeHost();
  const GROUP = 'openmax:dm-cv-dm-1';
  appendLog(host, [userRec('older')], 'g-old.jsonl');
  appendLog(host, [userRec('noise')], 'other.jsonl');
  assert.equal(register(host), true);
  pointGroup(host, GROUP, 'g-old');
  noteSkillTurnSessionGroup(S, GROUP, { dir: host.stateDir });
  let r = advance(host);
  assert.equal(r.ended, false);
  assert.deepEqual(Object.keys(r.reg.scan.logs), [path.join(host.projDir, 'g-old.jsonl')], 'only the group\'s logs');
  pointGroup(host, GROUP, 'g-new');
  appendLog(host, [userRec(inbound()), skillRec('price-grab'), turnEnd()], 'g-new.jsonl');
  r = advance(host);
  assert.equal(r.ended, true);
  assert.deepEqual(r.reg.scan.group_logs, [path.join(host.projDir, 'g-old.jsonl'), path.join(host.projDir, 'g-new.jsonl')]);
  assert.deepEqual(outcome(host, r.reg).skillIds, ['sk_mkt_1']);
});

test('group pointer missing / invalid group / bad session id → no group log (newest-logs fallback)', () => {
  const host = makeHost();
  const dirs = { homeDir: host.home, zylosDir: host.zylosDir };
  assert.equal(groupSessionLog('openmax:dm-x', dirs), null, 'no pointer');
  pointGroup(host, 'openmax:dm-x', 'nope');
  assert.equal(groupSessionLog('openmax:dm-x', dirs), null, 'pointer names a log that is not there');
  appendLog(host, [userRec('x')], 'nope.jsonl');
  assert.equal(groupSessionLog('openmax:dm-x', dirs), path.join(host.projDir, 'nope.jsonl'));
  assert.equal(groupSessionLog('../etc', dirs), null);
  assert.equal(groupSessionLog('openmax:a/../../b', dirs), null);
  pointGroup(host, 'openmax:dm-y', '../../x');
  assert.equal(groupSessionLog('openmax:dm-y', dirs), null);
  assert.equal(noteSkillTurnSessionGroup(S, 'openmax:dm-x', { dir: host.stateDir }), false, 'no registration');
});

// --- log freshness, SKILL.md writes vs reads, deferred work ------------------------

const oneDayAgo = () => new Date(Date.now() - 24 * 60 * 60 * 1000);

test('a stale group pointer (log not written since the registration) is not trusted — the turn_end in a newer, other log is found → complete', () => {
  const host = makeHost();
  const GROUP = 'openmax:dm-cv-dm-1';
  // The group was reclaimed long ago: its pointer still names its last log.
  const dead = appendLog(host, [userRec('older turn'), turnEnd()], 'dead-sess.jsonl');
  fs.utimesSync(dead, oneDayAgo(), oneDayAgo());
  pointGroup(host, GROUP, 'dead-sess');
  assert.equal(register(host), true);
  // c4-receive still answers with the group (single-session Core / reclaimed group).
  assert.equal(noteSkillTurnSessionGroup(S, GROUP, { dir: host.stateDir }), true);
  appendLog(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()], 'live-sess.jsonl');
  const { reg, ended } = advance(host);
  assert.equal(ended, true, 'the newest-logs fallback is kept while the pointer is stale');
  assert.deepEqual(outcome(host, reg), { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
  assert.equal(reg.scan.anchor_log, path.join(host.projDir, 'live-sess.jsonl'));
  assert.equal(reg.scan.group_logs, undefined, 'a stale pointer never joins the group logs');
});

test('freshness is judged on every tick — an idle live session whose log is first written after the registration still anchors the turn', () => {
  const host = makeHost();
  const GROUP = 'openmax:dm-cv-dm-1';
  // The group's session is alive but idle: its log was last written a minute
  // before the registration, and six busier logs are newer.
  const grp = appendLog(host, [userRec('older turn'), turnEnd()], 'grp-sess.jsonl');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(grp, old, old);
  const others = [1, 2, 3, 4, 5, 6].map((i) => `other-${i}.jsonl`);
  const bump = () => { for (const n of others) appendLog(host, [userRec(`noise ${clock}`), turnEnd()], n); };
  bump();
  pointGroup(host, GROUP, 'grp-sess');
  assert.equal(register(host), true);
  noteSkillTurnSessionGroup(S, GROUP, { dir: host.stateDir });
  // Tick 1: the pointer's log has not been written since → not (yet) trusted.
  let r = advance(host);
  assert.equal(r.ended, false);
  assert.equal(r.reg.scan.group_logs, undefined);
  // The session takes the turn; the busier logs stay newer.
  appendLog(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()], 'grp-sess.jsonl');
  bump();
  r = advance(host);
  assert.equal(r.ended, true, 'tick 2 re-judges the pointer: now written since the registration');
  assert.deepEqual(r.reg.scan.group_logs, [grp]);
  assert.equal(r.reg.scan.anchor_log, grp);
  assert.deepEqual(outcome(host, r.reg), { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('a Bash command that writes a SKILL.md (heredoc, sed -i, redirect) is not a read; reads with redirects / pipes still are (a use)', () => {
  const complete = [
    "cat > ~/zylos/.claude/skills/weekly-report/SKILL.md <<'EOF'\n---\nname: weekly-report\n---\ncat ~/zylos/.claude/skills/weekly-report/SKILL.md\nEOF",
    'cat <<EOF > ~/zylos/.claude/skills/weekly-report/SKILL.md\nx\nEOF',
    "sed -i 's/a/b/' ~/zylos/.claude/skills/weekly-report/SKILL.md",
    "sed -i.bak -e 's/a/b/' ~/zylos/.claude/skills/weekly-report/SKILL.md",
    'cat /tmp/draft.md > ~/zylos/.claude/skills/weekly-report/SKILL.md',
    'head -5 /tmp/draft.md >> ~/zylos/.claude/skills/weekly-report/SKILL.md',
    'cat /tmp/draft.md &> ~/zylos/.claude/skills/weekly-report/SKILL.md',
    'echo hi | tee ~/zylos/.claude/skills/weekly-report/SKILL.md',
    'mkdir -p ~/zylos/.claude/skills/new && cat /tmp/x > ~/zylos/.claude/skills/new/SKILL.md',
  ];
  for (const command of complete) {
    assertListed(makeHost(), toolRec('Bash', { command }), [], command);
  }
  const reads = [
    'cat ~/zylos/.claude/skills/weekly-report/SKILL.md 2>/dev/null',
    'cat /tmp/a 2>&1 ~/zylos/.claude/skills/weekly-report/SKILL.md',
    'ls ~/zylos && cat ~/zylos/.claude/skills/weekly-report/SKILL.md | head -20',
    'echo "$(cat ~/zylos/.claude/skills/weekly-report/SKILL.md)"',
    'X=1 sed -n 1,20p "$HOME/zylos/.claude/skills/weekly-report/SKILL.md"',
    // stdin from a heredoc, the SKILL.md still printed
    'cat - ~/zylos/.claude/skills/weekly-report/SKILL.md <<EOF\nheader\nEOF',
    // create-skill is listed normally (PRD §6.7), not a system skill: reading
    // its SKILL.md is a use of it.
    'cat ~/zylos/.claude/skills/create-skill/SKILL.md',
  ];
  for (const command of reads) {
    const host = makeHost();
    fs.mkdirSync(path.join(host.zylosDir, '.claude/skills/create-skill'), { recursive: true });
    fs.writeFileSync(path.join(host.zylosDir, '.claude/skills/create-skill/SKILL.md'), '---\nname: create-skill\n---\n');
    const ids = command.includes('create-skill') ? ['local:create-skill'] : ['local:weekly-report'];
    assertListed(host, toolRec('Bash', { command }), ids, command);
  }
});

test('a heredoc body is skipped through its terminator, then parsing resumes — a read after it still counts', () => {
  const W = '~/zylos/.claude/skills/weekly-report/SKILL.md';
  const X = '~/zylos/.claude/skills/market--price-grab/SKILL.md';
  const reads = [
    // Write one skill with a heredoc, then read another
    `cat > ${W} <<'EOF'\n---\nname: weekly-report\n---\nEOF\ncat ${X}`,
    `cat > ${W} <<"EOF"\nbody\nEOF\nhead -5 ${X}`,
    `cat > ${W} <<EOF\nbody\nEOF\nsed -n 1,5p ${X}`,
    `cat > ${W} <<\\EOF\nbody\nEOF\ncat ${X}`,
    // <<- strips leading tabs from the terminator line
    `if true; then\n\tcat > ${W} <<-EOF\n\tbody\n\tEOF\n\tcat ${X}\nfi`,
    // two heredocs on one line: both bodies skipped in order
    `cat > /tmp/a <<A > /tmp/b <<B\na\nA\nb\nB\ncat ${X}`,
    // a line in the body that merely looks like the terminator does not end it
    `cat > ${W} <<EOF\n EOF\nEOFX\nEOF\ncat ${X}`,
    // a here-string is not a heredoc: the next line is a command, not a body
    `grep -c x <<< "abc"\ncat ${X}`,
  ];
  for (const command of reads) {
    assertListed(makeHost(), toolRec('Bash', { command }), ['sk_mkt_1'], command);
  }
  const complete = [
    // a read inside a body is not a command; nor after an unterminated body
    `cat > /tmp/a <<EOF\ncat ${X}\nEOF\necho done`,
    `cat > ${W} <<-EOF\n\tcat ${X}\n\tEOF\necho done`,
    `cat > /tmp/a <<EOF\ncat ${X}\n`,
    // the second heredoc of a line has its own body
    `cat > /tmp/a <<A > /tmp/b <<B\na\nA\ncat ${X}\nB\necho done`,
    // only the exact terminator line ends a body (` EOF` does not)
    `cat > /tmp/a <<EOF\n EOF\ncat ${X}\nEOF\necho done`,
  ];
  for (const command of complete) {
    assertListed(makeHost(), toolRec('Bash', { command }), [], command);
  }
});

test('only a SKILL.md of this host\'s skills dir counts — another repo\'s or a user-level one does not', () => {
  const complete = [
    toolRec('Read', { file_path: '/tmp/repo/skills/weekly-report/SKILL.md' }),
    toolRec('Read', { file_path: '/home/x/.claude/skills/weekly-report/SKILL.md' }),
    toolRec('Bash', { command: 'cat ~/.claude/skills/weekly-report/SKILL.md' }),
    toolRec('Bash', { command: 'cat ~/zylos/workspace/repo/skills/weekly-report/SKILL.md' }),
    toolRec('Bash', { command: 'cat workspace/repo/.claude/skills/weekly-report/SKILL.md' }),
  ];
  for (const rec of complete) {
    assertListed(makeHost(), rec, [], JSON.stringify(rec.message.content[0].input));
  }
  const reads = [
    (h) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills/weekly-report/SKILL.md') }),
    // relative to the zylos dir, where the runtime runs
    () => toolRec('Bash', { command: 'cat .claude/skills/weekly-report/SKILL.md' }),
    () => toolRec('Bash', { command: 'cat ${HOME}/zylos/.claude/skills/weekly-report/SKILL.md' }),
  ];
  for (const mk of reads) {
    const host = makeHost();
    const rec = mk(host);
    assertListed(host, rec, ['local:weekly-report'], JSON.stringify(rec.message.content[0].input));
  }
});

test('PRD v0.3.43: reading any file of a skill or running its script is a use; writes, edits, ls, grep and system skills are not', () => {
  const W = '~/zylos/.claude/skills/weekly-report';
  const P = '~/zylos/.claude/skills/market--price-grab';
  const uses = [
    [(h) => toolRec('Read', { file_path: path.join(h.zylosDir, '.claude/skills/weekly-report/references/format.md') }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `cat ${W}/references/*.md` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `sed -n 1,40p ${W}/scripts/gen.sh` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `node ${W}/scripts/gen.js --week 50` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `python3 -u ${P}/scripts/grab.py "iPhone 17" > /tmp/out.json` }), ['sk_mkt_1']],
    [() => toolRec('Bash', { command: `bash ${W}/scripts/run.sh` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `${W}/scripts/run.sh --dry-run 2>&1 | tail -5` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `cd /tmp && FOO=1 timeout 30 node "$HOME/zylos/.claude/skills/weekly-report/scripts/a.mjs"` }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: 'sh .claude/skills/weekly-report/x.sh' }), ['local:weekly-report']],
    [() => toolRec('Bash', { command: `deno run -A ${P}/main.ts && node ${W}/scripts/gen.js` }), ['sk_mkt_1', 'local:weekly-report']],
  ];
  for (const [mk, ids] of uses) {
    const host = makeHost();
    const rec = mk(host);
    assertListed(host, rec, ids, JSON.stringify(rec.message.content[0].input));
  }
  const notUses = [
    toolRec('Bash', { command: `ls -la ${W}/scripts/` }),
    toolRec('Bash', { command: `grep -rn week ${W}/references/` }),
    toolRec('Bash', { command: `cat > ${W}/references/new.md <<'EOF'\nbody\nEOF` }),
    toolRec('Bash', { command: `node /tmp/build.js > ${W}/references/out.md` }),
    toolRec('Bash', { command: `node /tmp/build.js ${W}/data.json` }),
    toolRec('Bash', { command: `cp /tmp/a.md ${W}/references/a.md && chmod +x ${W}/scripts/run.sh && mkdir -p ${W}/x/y` }),
    toolRec('Bash', { command: `sed -i 's/a/b/' ${W}/references/format.md` }),
    toolRec('Bash', { command: `bash -c "echo ${W}/scripts/run.sh"` }),
    (h) => toolRec('Edit', { file_path: hostSkillPath(h, 'weekly-report/references/format.md'), old_string: 'a', new_string: 'b' }),
    (h) => toolRec('Write', { file_path: hostSkillPath(h, 'weekly-report/scripts/new.sh'), content: 'x' }),
    // system skills: comm-bridge's sender, the openmax CLIs
    toolRec('Bash', { command: 'node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "openmax" "x" "hi"' }),
    toolRec('Bash', { command: 'node ~/zylos/.claude/skills/openmax/src/cli/tm.js task.list \'{}\'' }),
    (h) => toolRec('Read', { file_path: hostSkillPath(h, 'scheduler/references/cli.md') }),
    // not this host's skills dir; a dot dir is no skill
    toolRec('Bash', { command: 'node ~/zylos/workspace/repo/skills/weekly-report/scripts/gen.js' }),
    toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/.cache/x.json' }),
  ];
  for (const r of notUses) {
    const host = makeHost();
    const rec = typeof r === 'function' ? r(host) : r;
    assertListed(host, rec, [], JSON.stringify(rec.message.content[0].input));
  }
});

test('PRD v0.3.43: running a script of a host skill that maps to no skill_id → unrecognized_skill', () => {
  const host = makeHost({ marketFile: null });
  assert.deepEqual(runTurn(host, [userRec(inbound()), toolRec('Bash', { command: 'node ~/zylos/.claude/skills/market--price-grab/scripts/x.js' }), turnEnd()]).out.reasons,
    ['unrecognized_skill']);
});

test('work deferred past the turn_end (background Bash, Monitor, ScheduleWakeup, CronCreate, Workflow, SendMessage) → incomplete deferred_work', () => {
  const deferred = [
    toolRec('Bash', { command: 'sleep 60 && node check.js', run_in_background: true }),
    toolRec('Monitor', { command: 'tail -f x.log', description: 'x', timeout_ms: 1000 }),
    toolRec('ScheduleWakeup', { delay_ms: 60000, prompt: 'continue' }),
    toolRec('CronCreate', { schedule: '*/5 * * * *', prompt: 'poll' }),
    toolRec('Workflow', { script: 'x' }),
    toolRec('SendMessage', { to: 'worker', message: 'do it' }),
  ];
  for (const rec of deferred) {
    const host = makeHost();
    const { out } = runTurn(host, [userRec(inbound()), sendRec(), rec, turnEnd()], { selected: ['local:weekly-report'] });
    assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['deferred_work'] }, rec.message.content[0].name);
  }
  // A foreground Bash (run_in_background absent or false) is not deferred.
  for (const input of [{ command: 'node x.js' }, { command: 'node x.js', run_in_background: false }]) {
    const host = makeHost();
    assert.equal(runTurn(host, [userRec(inbound()), toolRec('Bash', input), turnEnd()]).out.complete, true, JSON.stringify(input));
  }
});

// --- card POST wrapper ------------------------------------------------------------

test('postRecordingFirstReply settles with the card\'s message id on success only; null plan → same fn', async () => {
  const settled = [];
  const plan = { settle: (o, id) => settled.push([o, id]) };
  const ok = postRecordingFirstReply(async () => ({ message_id: '7400000000000000009', action_ids: ['a'] }), plan);
  assert.deepEqual(await ok('/p', {}), { message_id: '7400000000000000009', action_ids: ['a'] });
  const nested = postRecordingFirstReply(async () => ({ data: { message_id: '7400000000000000010' } }), plan);
  await nested('/p', {});
  const bad = postRecordingFirstReply(async () => { throw Object.assign(new Error('x'), { status: 400 }); }, plan);
  await assert.rejects(bad('/p', {}));
  assert.deepEqual(settled, [['ok', '7400000000000000009'], ['ok', '7400000000000000010']]);
  const fn = async () => 1;
  assert.equal(postRecordingFirstReply(fn, null), fn);
});

// --- a direct SKILL.md read is a use; a subagent only degrades a picked skill not seen ---

test('a direct SKILL.md read of a picked skill → complete, that skill listed (no longer incomplete)', () => {
  const host = makeHost();
  const { out } = runTurn(host, [
    userRec(inbound()), sendRec(),
    toolRec('Read', { file_path: path.join(host.zylosDir, '.claude/skills/weekly-report/SKILL.md') }),
    toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/market--price-grab/SKILL.md' }),
    skillRec('weekly-report'), turnEnd(),
  ], { selected: ['local:weekly-report'] });
  assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report', 'sk_mkt_1'], reasons: [] });
  // A system skill's SKILL.md read is still not a use (nothing listed).
  const host2 = makeHost();
  assert.deepEqual(runTurn(host2, [userRec(inbound()), toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/comm-bridge/SKILL.md' }), turnEnd()]).out,
    { complete: true, skillIds: [], reasons: [] });
});

test('a SKILL.md read of a host skill that maps to no skill_id → unrecognized_skill (as a Skill call would)', () => {
  const host = makeHost({ marketFile: null });
  assert.deepEqual(runTurn(host, [userRec(inbound()), toolRec('Bash', { command: 'cat ~/zylos/.claude/skills/market--price-grab/SKILL.md' }), turnEnd()]).out.reasons,
    ['unrecognized_skill']);
});

test('subagent + every picked skill seen in the main session → complete, main-session skills listed', () => {
  const host = makeHost();
  const { out } = runTurn(host, [
    userRec(inbound()), skillRec('weekly-report'),
    toolRec('Task', { description: 'x', prompt: 'y' }),
    toolRec('Read', { file_path: path.join(host.zylosDir, '.claude/skills/market--price-grab/SKILL.md') }),
    toolRec('Agent', { description: 'x', prompt: 'y' }), turnEnd(),
  ], { selected: ['local:weekly-report', 'sk_mkt_1'] });
  assert.deepEqual(out, { complete: true, skillIds: ['local:weekly-report', 'sk_mkt_1'], reasons: [] });
  // No pick: nothing can be missing, so a subagent alone does not degrade.
  const host2 = makeHost();
  assert.deepEqual(runTurn(host2, [userRec(inbound()), skillRec('weekly-report'), toolRec('Task', { description: 'x', prompt: 'y' }), turnEnd()]).out,
    { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('subagent + a picked skill not seen in the main session → incomplete delegated, no ids', () => {
  for (const tool of ['Task', 'Agent']) {
    const host = makeHost();
    const { reg, out } = runTurn(host, [
      userRec(inbound()), skillRec('weekly-report'), toolRec(tool, { description: 'x', prompt: 'y' }), turnEnd(),
    ], { selected: ['local:weekly-report', 'sk_mkt_1'] });
    assert.equal(reg.scan.delegated, true);
    assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['delegated'] }, tool);
    // The registration decides: still reported (a pick), complete:false.
    const d = decideReport({ reg, outcome: out, replyMessageId: '700000000000000099' });
    assert.deepEqual([d.action, d.complete, d.skillIds], ['report', false, []]);
  }
  // Without a subagent the same turn is complete: the missing pick alone is not a reason.
  const host = makeHost();
  assert.deepEqual(runTurn(host, [userRec(inbound()), skillRec('weekly-report'), turnEnd()], { selected: ['local:weekly-report', 'sk_mkt_1'] }).out,
    { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('subagent flag survives ticks and is reset by a redelivery of the message', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { selected: ['sk_mkt_1', 'local:weekly-report'] }), true);
  appendLog(host, [userRec(inbound()), toolRec('Task', { description: 'x', prompt: 'y' })]);
  let r = advance(host);
  assert.equal(r.ended, false);
  assert.equal(readSkillTurn(S, { dir: host.stateDir }).scan.delegated, true, 'persisted between ticks');
  // Redelivery restarts the turn: the earlier subagent no longer counts (a
  // missing pick without a subagent is not a reason).
  appendLog(host, [userRec(inbound()), skillRec('price-grab'), turnEnd()]);
  r = advance(host);
  assert.equal(r.ended, true);
  assert.deepEqual(outcome(host, r.reg), { complete: true, skillIds: ['sk_mkt_1'], reasons: [] });
});

test('subagent flag set in one tick still degrades a missing pick when the turn_end arrives in a later tick', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { selected: ['sk_mkt_1', 'local:weekly-report'] }), true);
  appendLog(host, [userRec(inbound()), skillRec('weekly-report'), toolRec('Agent', { description: 'x', prompt: 'y' })]);
  let r = advance(host);
  assert.equal(r.ended, false);
  appendLog(host, [sendRec(), turnEnd()]);
  r = advance(host);
  assert.equal(r.ended, true);
  assert.deepEqual(outcome(host, r.reg), { complete: false, skillIds: [], reasons: ['delegated'] });
});

// A tool result record carrying Claude Code's structured toolUseResult.
const toolResultRec = (callId, toolUseResult) => ({
  type: 'user', timestamp: ts(), uuid: `r${clock}`,
  message: { content: [{ type: 'tool_result', tool_use_id: callId, content: 'Async agent launched successfully.' }] },
  toolUseResult,
});

test('background subagent (Task / Agent with run_in_background) → incomplete deferred_work, as background Bash, even with every pick seen', () => {
  for (const tool of ['Task', 'Agent']) {
    for (const selected of [[], ['local:weekly-report']]) {
      const host = makeHost();
      const { out } = runTurn(host, [
        userRec(inbound()), skillRec('weekly-report'), sendRec(),
        toolRec(tool, { description: 'x', prompt: 'y', run_in_background: true }), turnEnd(),
      ], { selected });
      assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['deferred_work'] }, `${tool} ${selected}`);
    }
  }
  // run_in_background false / absent: a synchronous subagent, the pick rule applies (all seen → complete).
  for (const input of [{ description: 'x', prompt: 'y' }, { description: 'x', prompt: 'y', run_in_background: false }]) {
    const host = makeHost();
    assert.deepEqual(runTurn(host, [userRec(inbound()), skillRec('weekly-report'), toolRec('Agent', input), turnEnd()],
      { selected: ['local:weekly-report'] }).out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] }, JSON.stringify(input));
  }
});

test('a subagent whose tool result is marked isAsync (launched in the background) → incomplete deferred_work', () => {
  for (const tool of ['Task', 'Agent']) {
    for (const selected of [[], ['local:weekly-report']]) {
      const host = makeHost();
      const { out } = runTurn(host, [
        userRec(inbound()), skillRec('weekly-report'),
        toolRec(tool, { description: 'x', prompt: 'y' }, 'call_bg'),
        toolResultRec('call_bg', { isAsync: true, status: 'async_launched', agentId: 'a1' }), sendRec(), turnEnd(),
      ], { selected });
      assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['deferred_work'] }, `${tool} ${selected}`);
    }
  }
  // A synchronous subagent's result (no isAsync) does not defer.
  const host = makeHost();
  assert.deepEqual(runTurn(host, [
    userRec(inbound()), skillRec('weekly-report'), toolRec('Task', { description: 'x', prompt: 'y' }, 'call_fg'),
    toolResultRec('call_fg', { status: 'completed', content: [] }), turnEnd(),
  ], { selected: ['local:weekly-report'] }).out, { complete: true, skillIds: ['local:weekly-report'], reasons: [] });
});

test('merged turn picks do not depend on the order the messages are handled in: a later message dropped before the first one scans or settles still counts', () => {
  const A = 'local:weekly-report';
  const B = 'sk_mkt_1';
  const setup = (ids, selected, records) => {
    const host = makeHost();
    appendLog(host, [userRec('older turn'), turnEnd()]);
    for (const id of ids) {
      registerSkillTurn({
        sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected[id] || [],
        dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir,
      });
    }
    appendLog(host, records);
    return host;
  };
  const headOutcome = (host) => {
    reply(host, S, '7400000000000000001');
    return resolveOf(host, S).outcome;
  };
  // msg2 (extra pick B) scanned and dropped before msg1 scans at all.
  let host = setup([S, S2], { [S]: [A], [S2]: [A, B] }, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()]);
  advance(host, S2);
  dropSkillTurn(S2, { dir: host.stateDir });
  advance(host, S);
  let outcome = headOutcome(host);
  assertCompleteMerged(outcome, [A], [S2]);
  assert.deepEqual(outcome.coverage.picked, [A, B]);
  // msg1 scanned first (picks kept in its scan), then msg2 dropped with nothing left behind.
  host = setup([S, S2], { [S]: [A], [S2]: [B] }, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()]);
  advance(host, S);
  assert.deepEqual(readSkillTurn(S, { dir: host.stateDir }).scan.member_picks, { [S2]: [B] });
  advance(host, S2);
  dropSkillTurn(S2, { dir: host.stateDir });
  fs.rmSync(path.join(host.stateDir, `${S2}.picks`), { force: true });
  outcome = headOutcome(host);
  assertCompleteMerged(outcome, [A], [S2]);
  assert.deepEqual(outcome.coverage.picked, [A, B]);
  // Three messages: msg2 the same pick, msg3 an extra one, msg3 dropped first.
  host = setup([S, S2, S3], { [S]: [A], [S2]: [A], [S3]: [B] },
    [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), queued(inbound(S3)), turnEnd()]);
  advance(host, S3);
  dropSkillTurn(S3, { dir: host.stateDir });
  advance(host, S2);
  advance(host, S);
  outcome = headOutcome(host);
  assertCompleteMerged(outcome, [A], [S2, S3]);
  assert.deepEqual(outcome.coverage.picked, [A, B]);
  // Same picks, msg2 dropped first: msg1 still leads.
  host = setup([S, S2], { [S]: [A], [S2]: [A] }, [userRec(inbound()), skillRec('weekly-report'), queued(inbound(S2)), turnEnd()]);
  advance(host, S2);
  dropSkillTurn(S2, { dir: host.stateDir });
  advance(host, S);
  assertCompleteMerged(headOutcome(host), [A], [S2]);
});

test('dropSkillTurn leaves a .picks file only for a merged message with picks; sweepOrphans removes it past retention', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  for (const [id, sel] of [[S, ['local:weekly-report']], [S2, ['sk_mkt_1']], [S3, []]]) {
    registerSkillTurn({ sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: sel, dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir });
  }
  appendLog(host, [userRec(inbound()), queued(inbound(S2)), queued(inbound(S3)), turnEnd()]);
  for (const id of [S, S2, S3]) { advance(host, id); dropSkillTurn(id, { dir: host.stateDir }); }
  assert.deepEqual(fs.readdirSync(host.stateDir).filter((n) => n.endsWith('.picks')), [`${S2}.picks`]);
  sweepOrphans({ dir: host.stateDir, now: Date.now() + 8 * 24 * 3600 * 1000 });
  assert.deepEqual(fs.readdirSync(host.stateDir).filter((n) => n.endsWith('.picks')), []);
});

test('wsb#1053: a relative path after a cd into a skill dir (same command, or the record cwd of an earlier cd) is a use', () => {
  const skills = (h) => path.join(h.zylosDir, '.claude/skills');
  const files = (h) => {
    for (const f of ['market--price-grab/scripts/grab.py', 'weekly-report/scripts/gen.sh', 'openmax/scripts/x.js']) {
      fs.mkdirSync(path.dirname(path.join(skills(h), f)), { recursive: true });
      fs.writeFileSync(path.join(skills(h), f), '');
    }
  };
  const withCwd = (rec, cwd) => ({ ...rec, cwd });
  const uses = [
    // cd and a relative run in one command
    [() => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/market--price-grab; python3 scripts/grab.py "iPhone 17"' }), ['sk_mkt_1']],
    [() => toolRec('Bash', { command: 'cd "$HOME/zylos/.claude/skills/market--price-grab" && ./scripts/grab.py; cd ~/zylos' }), ['sk_mkt_1']],
    // an earlier call's cd: the record's cwd is the skill dir
    [(h) => withCwd(toolRec('Bash', { command: 'python3 scripts/grab.py 广州 --days 3' }), path.join(skills(h), 'market--price-grab')), ['sk_mkt_1']],
    // a relative read
    [() => toolRec('Bash', { command: 'cd .claude/skills/weekly-report && cat SKILL.md' }), ['local:weekly-report']],
    // ../ to another skill: that skill
    [() => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/weekly-report; bash ../market--price-grab/scripts/grab.py' }), ['sk_mkt_1']],
  ];
  for (const [mk, ids] of uses) {
    const host = makeHost();
    files(host);
    const rec = mk(host);
    assertListed(host, rec, ids, JSON.stringify(rec.message.content[0].input));
  }
  const notUses = [
    // cd then only ls / grep / git
    () => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/market--price-grab; ls scripts; grep -rn x scripts; git status' }),
    // cd then writes and edits
    () => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/weekly-report && cat > scripts/new.sh <<\'EOF\'\nx\nEOF\ncp /tmp/a scripts/gen.sh && sed -i s/a/b/ scripts/gen.sh' }),
    // cd then a program elsewhere, or a flag / number that is no file there
    () => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/weekly-report; node /tmp/build.js scripts/gen.sh; head -n 20 /etc/hosts; python3 -m scripts' }),
    // a system skill's dir
    () => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/openmax && node scripts/x.js' }),
    // a relative path that does not exist there
    () => toolRec('Bash', { command: 'cd ~/zylos/.claude/skills/weekly-report; python3 scripts/missing.py' }),
    // after cd elsewhere a relative path is not the skill's; a cd that cannot be told counts nothing
    (h) => withCwd(toolRec('Bash', { command: 'cd /tmp && python3 scripts/grab.py' }), path.join(skills(h), 'market--price-grab')),
    () => toolRec('Bash', { command: 'cd "$D" && cat .claude/skills/weekly-report/SKILL.md' }),
    // a cd in a subshell: where the shell is after it cannot be told
    () => toolRec('Bash', { command: '(cd ~/zylos/.claude/skills/weekly-report && ls); bash scripts/gen.sh' }),
    () => toolRec('Bash', { command: 'X=$(cd ~/zylos/.claude/skills/weekly-report; pwd); bash scripts/gen.sh' }),
  ];
  for (const mk of notUses) {
    const host = makeHost();
    files(host);
    const rec = mk(host);
    assertListed(host, rec, [], JSON.stringify(rec.message.content[0].input));
  }
});

test('wsb#1053: a relative read / run after the dir became unknown leaves a picked skill not seen used 已指定 (cwd_unknown)', () => {
  const P = '~/zylos/.claude/skills/market--price-grab';
  const cases = [
    // picked, not loaded before, run after a cd to a variable → 已指定, not 没用到
    [['sk_mkt_1'], 'cd "$D"; python3 scripts/grab.py 广州', { complete: false, skillIds: [], reasons: ['cwd_unknown'] }],
    // a cd in a subshell, then a relative read
    [['sk_mkt_1'], '(cd ~/zylos/.claude/skills/market--price-grab); cat SKILL.md', { complete: false, skillIds: [], reasons: ['cwd_unknown'] }],
    // the picked skill has other evidence: complete
    [['sk_mkt_1'], `cat ${P}/SKILL.md; cd "$D"; python3 scripts/grab.py`, { complete: true, skillIds: ['sk_mkt_1'], reasons: [] }],
    // nothing picked: nothing can be shown as 没用到
    [[], 'cd "$D"; python3 scripts/grab.py', { complete: true, skillIds: [], reasons: [] }],
    // the dir is unknown but no relative path is read or run
    [['sk_mkt_1'], 'cd "$D"; ls; git status', null],
  ];
  for (const [selected, command, want] of cases) {
    const host = makeHost();
    const { out } = runTurn(host, [userRec(inbound()), toolRec('Bash', { command }), turnEnd()], { selected });
    if (want) assert.deepEqual(out, want, command);
    else assert.ok(!out.reasons.includes('cwd_unknown'), command);
  }
});

test('wsb#1053 full table (PRD v0.3.46 §6.5 ①): every way a skill is used, and its verdict', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const files = (h) => {
    for (const f of ['market--price-grab/scripts/grab.py', 'market--price-grab/scripts/env.sh', 'market--price-grab/data.json',
      'weekly-report/scripts/gen.sh', 'openmax/scripts/x.js']) {
      fs.mkdirSync(path.dirname(path.join(SK(h), f)), { recursive: true });
      fs.writeFileSync(path.join(SK(h), f), '');
    }
  };
  const bash = (command, cwd) => (cwd === undefined ? toolRec('Bash', { command }) : { ...toolRec('Bash', { command }), cwd });
  const USED = (ids) => ({ complete: true, skillIds: ids, reasons: [] });
  const SPECIFIED = (r) => ({ complete: false, skillIds: [], reasons: [r] });
  const NOT_USED = USED([]);
  // The marker call and its result: the CLI's own line (OPENM-1903).
  const DECLINE = 'node ~/zylos/.claude/skills/openmax/src/cli/skills.js decline market--price-grab';
  const decline = () => { const start = bash(DECLINE); return [start, { type: 'user', timestamp: ts(), message: { content: [{ type: 'tool_result', tool_use_id: start.message.content[0].id, content: '{"ok":true,"declined":"market--price-grab"}' }] } }]; };
  // [label, records (host → records of the turn), picked, verdict]
  const rows = [
    // Alex 1 / 11: cd and the run in two calls — the second record's cwd is the skill dir
    ['cd, then run in the next call', (h) => [bash(`cd ${P(h)}`), bash('python3 scripts/grab.py 广州', P(h))], ['sk_mkt_1'], USED(['sk_mkt_1'])],
    ['cwd reset to the working dir, then a relative run', (h) => [bash('cd /tmp'), bash('python3 scripts/grab.py', h.zylosDir)], ['sk_mkt_1'], NOT_USED],
    // Alex 4: a subdir of the skill
    ['cd into the skill\'s scripts/, run', (h) => [bash(`cd ${P(h)}/scripts; python3 grab.py`)], [], USED(['sk_mkt_1'])],
    // Alex 5: ../ to another skill counts that one only
    ['cd skill A, run ../B', (h) => [bash(`cd ${SK(h)}/weekly-report; python3 ../market--price-grab/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    // Alex 6: pushd counts, popd / bash -c cd are unknown
    ['pushd, run', (h) => [bash(`pushd ${P(h)} && python3 scripts/grab.py && popd`)], [], USED(['sk_mkt_1'])],
    ['popd, then a relative run', (h) => [bash(`pushd ${P(h)}; popd; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    ['bash -c with a cd inside', (h) => [bash(`bash -c 'cd ${P(h)}; python3 scripts/grab.py'`)], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    // Alex 7: the ways a script is run
    ['./scripts/x', (h) => [bash('./scripts/grab.py', P(h))], [], USED(['sk_mkt_1'])],
    ['bash scripts/x', (h) => [bash('bash scripts/env.sh', P(h))], [], USED(['sk_mkt_1'])],
    ['source scripts/x', (h) => [bash('source scripts/env.sh && echo ok', P(h))], [], USED(['sk_mkt_1'])],
    ['. scripts/x', (h) => [bash('. scripts/env.sh', P(h))], [], USED(['sk_mkt_1'])],
    // Alex 8 / 9: not a use
    ['cd into a system skill, run', (h) => [bash(`cd ${SK(h)}/openmax && node scripts/x.js`)], [], NOT_USED],
    ['cd, ls / grep / write a new file / a missing script', (h) => [bash(`cd ${P(h)}; ls; grep -rn x .; cat > notes.md <<'EOF'\nx\nEOF\npython3 scripts/missing.py`)], [], NOT_USED],
    // Alex 10: declined stays 没用到, also with a relative run, also with the dir unknown
    ['decline, then a relative run', (h) => [...decline(), bash('python3 scripts/grab.py', P(h))], ['sk_mkt_1'], NOT_USED],
    ['decline, then a run from an unknown dir', () => [...decline(), bash('cd "$D"; python3 scripts/grab.py')], ['sk_mkt_1'], NOT_USED],
    // no cwd in the record: the dir is unknown
    ['a record without cwd, a relative run', () => [{ ...toolRec('Bash', { command: 'python3 scripts/grab.py' }), cwd: undefined }], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    // commands this code cannot classify, touching a picked skill: 已指定, never 没用到
    ['uv run in the skill dir', (h) => [bash('uv run scripts/grab.py', P(h))], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    ['make in the skill dir', (h) => [bash('make', P(h))], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    ['jq on a skill\'s data file', (h) => [bash(`jq . ${P(h)}/data.json`)], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    ['find -exec a skill script', (h) => [bash(`find ${P(h)}/scripts -name '*.py' -exec python3 {} \;`)], ['sk_mkt_1'], SPECIFIED('cwd_unknown')],
    // …but not when nothing is picked (nothing can be shown wrong), and not for ls / git
    ['uv run, nothing picked', (h) => [bash('uv run scripts/grab.py', P(h))], [], NOT_USED],
    ['git status in the skill dir', (h) => [bash('git status; ls -la', P(h))], ['sk_mkt_1'], NOT_USED],
    // a symlink to the skills dir is the skills dir
    ['a path through a symlink to the skills dir', (h) => {
      const link = path.join(h.home, '.claude/skills'); // e.g. ~/.claude/skills → ~/zylos/.claude/skills
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(SK(h), link);
      return [bash(`python3 ${link}/market--price-grab/scripts/grab.py`)];
    }, [], USED(['sk_mkt_1'])],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    files(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
});

test('wsb#1053 look-back (Alex 2 / 3): an earlier cd + relative run is a load; an earlier relative run from an unknown dir may be one', () => {
  const P = (h) => path.join(h.zylosDir, '.claude/skills/market--price-grab');
  const cases = [
    // run earlier by cd + a relative path, answered from context now → 已指定
    [(h) => [{ ...toolRec('Bash', { command: 'python3 scripts/grab.py' }), cwd: P(h) }], 'skill_in_context'],
    [(h) => [toolRec('Bash', { command: `cd ${P(h)} && python3 scripts/grab.py` })], 'skill_in_context'],
    // earlier relative run from an unknown dir → may have been loaded → 已指定
    [() => [toolRec('Bash', { command: 'cd "$D"; python3 scripts/grab.py' })], 'skill_in_context'],
  ];
  for (const [mk, reason] of cases) {
    const host = makeHost();
    fs.mkdirSync(path.join(P(host), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(P(host), 'scripts/grab.py'), '');
    appendLog(host, [userRec('older turn'), ...mk(host), turnEnd()]);
    assert.equal(register(host, { selected: ['sk_mkt_1'] }), true);
    appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
    const { reg, ended } = advance(host);
    assert.equal(ended, true);
    assert.deepEqual(outcome(host, reg), { complete: false, skillIds: [], reasons: [reason] }, JSON.stringify(mk(host)));
  }
  // not loaded earlier at all → a definite 没用到
  const host = makeHost();
  appendLog(host, [userRec('older turn'), toolRec('Bash', { command: 'ls' }), turnEnd()]);
  assert.equal(register(host, { selected: ['sk_mkt_1'] }), true);
  appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
  const { reg } = advance(host);
  assert.deepEqual(outcome(host, reg), { complete: true, skillIds: [], reasons: [] });
});

test('wsb#1053 log sample (24 real session logs): the shapes found there', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const files = (h) => {
    for (const f of ['market--price-grab/scripts/grab.py', 'market--price-grab/src/cli/x.js', 'weekly-report/agent-skills/intake/SKILL.md',
      'weekly-report/scripts/gen.sh']) {
      fs.mkdirSync(path.dirname(path.join(SK(h), f)), { recursive: true });
      fs.writeFileSync(path.join(SK(h), f), '');
    }
  };
  const bash = (command, cwd) => (cwd === undefined ? toolRec('Bash', { command }) : { ...toolRec('Bash', { command }), cwd });
  const USED = (ids) => ({ complete: true, skillIds: ids, reasons: [] });
  const SPECIFIED = { complete: false, skillIds: [], reasons: ['cwd_unknown'] };
  const rows = [
    ['cd ~/zylos; a path relative to it as the run', () => [bash('cd ~/zylos; node .claude/skills/market--price-grab/src/cli/x.js list')], [], USED(['sk_mkt_1'])],
    ['a relative path as the command, no ./', () => [bash('.claude/skills/market--price-grab/src/cli/x.js done 1')], [], USED(['sk_mkt_1'])],
    ['a variable as the command', () => [bash('T="node .claude/skills/market--price-grab/src/cli/x.js"; $T add --id 1')], [], USED(['sk_mkt_1'])],
    ['a variable holding the skill dir', () => [bash('D=~/zylos/.claude/skills/market--price-grab; python3 $D/scripts/grab.py; cd "$D" && python3 scripts/grab.py')], [], USED(['sk_mkt_1'])],
    ['an earlier cd left the shell in the skill: a bare relative entrypoint', (h) => [bash('node src/cli/x.js', path.join(SK(h), 'market--price-grab'))], [], USED(['sk_mkt_1'])],
    ['cd to the skills root, then <dir>/…', (h) => [bash('node market--price-grab/src/cli/x.js', SK(h))], [], USED(['sk_mkt_1'])],
    ['.. in the path', () => [bash('cat components/openmax/../../.claude/skills/market--price-grab/src/cli/x.js')], [], USED(['sk_mkt_1'])],
    ['a skill nested in a skill credits the installed one', () => [bash('cat ~/zylos/.claude/skills/weekly-report/agent-skills/intake/SKILL.md')], [], USED(['local:weekly-report'])],
    ['for … do <run>; done', () => [bash('for i in 1 2; do node .claude/skills/market--price-grab/src/cli/x.js; done')], [], USED(['sk_mkt_1'])],
    ['a # comment line first', () => [bash('# grab the price\npython3 ~/zylos/.claude/skills/market--price-grab/scripts/grab.py')], [], USED(['sk_mkt_1'])],
    // cannot be told → 已指定 for a picked skill without other evidence
    ['a path found at run time', () => [bash('f=$(find .claude/skills -name grab.py); python3 $f')], ['sk_mkt_1'], SPECIFIED],
    ['node -e importing a skill file', (h) => [bash(`node -e "import('${SK(h)}/market--price-grab/src/cli/x.js')"`)], ['sk_mkt_1'], SPECIFIED],
    ['xargs running a skill script', () => [bash('echo 1 | xargs python3 ~/zylos/.claude/skills/market--price-grab/scripts/grab.py')], ['sk_mkt_1'], SPECIFIED],
    ['cd A || cd B', () => [bash('cd ~/.claude/skills/market--price-grab || cd ~/zylos/.claude/skills/market--price-grab; python3 scripts/grab.py')], ['sk_mkt_1'], SPECIFIED],
    // not a use
    ['grep on SKILL.md', () => [bash('grep -n flag ~/zylos/.claude/skills/market--price-grab/SKILL.md')], ['sk_mkt_1'], USED([])],
    ['a comment naming a skill', () => [bash('cat /etc/hostname # see ~/zylos/.claude/skills/market--price-grab/SKILL.md')], [], USED([])],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    files(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
});


test('wsb#1053 edge cases: a quoted path with a space, a cd that fails, a pathological command stays fast', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const prep = (h) => { fs.mkdirSync(path.join(P(h), 'scripts'), { recursive: true }); fs.writeFileSync(path.join(P(h), 'scripts/my script.py'), ''); };
  const rows = [
    ['a quoted relative path with a space', (h) => [{ ...toolRec('Bash', { command: 'python3 "scripts/my script.py" 广州' }), cwd: P(h) }], [], { complete: true, skillIds: ['sk_mkt_1'], reasons: [] }],
    // the shell stays in the skill dir when the cd fails, so the run may be the skill's
    ['a cd to a dir that does not exist', (h) => [{ ...toolRec('Bash', { command: 'cd ./nope; python3 "scripts/my script.py"' }), cwd: P(h) }], ['sk_mkt_1'], { complete: false, skillIds: [], reasons: ['cwd_unknown'] }],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    prep(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
  // 200 KB tokens with no path end and many skills/ fragments: linear, not quadratic.
  // ~1–2 s here (~4 s with 6 suites in parallel); the old regex took ~156 s. Loose so a busy CI box does not flake.
  const host = makeHost();
  const big = [`cat ${'skill'.repeat(40000)}`, `cat ${'x/'.repeat(100000)}`, `cat ${'skills/a'.repeat(25000)}`, `cat ${Array.from({ length: 20000 }, (_, i) => `f${i}`).join(' ')}`];
  const t0 = Date.now();
  const { out } = runTurn(host, [userRec(inbound()), ...big.map((command) => toolRec('Bash', { command })), turnEnd()]);
  const ms = Date.now() - t0;
  assert.ok(ms < 20000, `${ms} ms`);
  assert.equal(out.complete, true);
});

test('wsb#1053 (PRD v0.3.48 §6.5 ①): branch-set variables, cds before / after a subshell, pipe or &, version flags', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const B = (h) => path.join(SK(h), 'weekly-report');
  const prep = (h) => {
    for (const d of [P(h), B(h)]) {
      fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(d, 'scripts/grab.py'), '');
      fs.writeFileSync(path.join(d, 'SKILL.md'), '');
    }
  };
  const bash = (command, cwd) => (cwd === undefined ? toolRec('Bash', { command }) : { ...toolRec('Bash', { command }), cwd });
  const USED = (ids) => ({ complete: true, skillIds: ids, reasons: [] });
  const SPECIFIED = { complete: false, skillIds: [], reasons: ['cwd_unknown'] };
  const rows = [
    // ① variables whose value depends on a branch, or that change
    ['if / else sets the dir', (h) => [bash(`if [ -f ${P(h)}/SKILL.md ]; then D=${B(h)}; else D=${P(h)}; fi; cd "$D"; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['if sets the dir once', (h) => [bash(`if [ -f ${P(h)}/SKILL.md ]; then D=${P(h)}; fi; cd "$D"; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['case sets the dir', (h) => [bash(`case "$X" in a) D=${B(h)};; *) D=${P(h)};; esac; cd "$D"; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['a dir set after &&', (h) => [bash(`test -n "$X" && D=${P(h)}; cd "$D"; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['a dir set twice, differently', (h) => [bash(`D=${P(h)}; D=${B(h)}; cd "$D"; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['a dir set twice, the same', (h) => [bash(`D=${P(h)}; D=${P(h)}; cd "$D"; python3 scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    // ② a relative path missing in the record's cwd, before a cd: that cwd may be where the command ended
    ['a missing relative run before a cd', (h) => [bash(`python3 scripts/other.py; cd ${P(h)}`, P(h))], ['sk_mkt_1'], SPECIFIED],
    ['a missing relative run, no cd', (h) => [bash('python3 scripts/other.py', P(h))], ['sk_mkt_1'], USED([])],
    // ③ only a cd after a subshell, substitution, ||, pipe or & is unknown; quoted ( ) are text
    ['cd; run || echo', (h) => [bash(`cd ${P(h)}; python3 scripts/grab.py 广州 || echo failed`)], [], USED(['sk_mkt_1'])],
    ['cd && run "广州 (明天)"', (h) => [bash(`cd ${P(h)} && python3 scripts/grab.py "广州 (明天)"`)], [], USED(['sk_mkt_1'])],
    ['cd && echo "广州 (明天)", nothing run', (h) => [bash(`cd ${P(h)} && echo "广州 (明天)"`)], ['sk_mkt_1'], USED([])],
    ['cd; $(…); run', (h) => [bash(`cd ${P(h)}; echo "$(date)"; python3 scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    ['… | …; cd; run', (h) => [bash(`ls | head; cd ${P(h)}; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    // ③b a cd joined to a pipe, or in a list run in the background, is in a subshell
    ['cd A | cat; run', (h) => [bash(`cd ${P(h)} | cat; python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['cd A & run', (h) => [bash(`cd ${P(h)} & python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    ['cd A && foo & run', (h) => [bash(`cd ${P(h)} && true & python3 scripts/grab.py`)], ['sk_mkt_1'], SPECIFIED],
    // a script path fed to xargs / parallel by a pipe cannot be seen (zylos-alex)
    ['echo <path> | xargs python3', (h) => [bash(`echo ${P(h)}/scripts/grab.py | xargs python3`)], ['sk_mkt_1'], SPECIFIED],
    ['find <skill> | xargs python3', () => [bash('find .claude/skills/market--price-grab -name grab.py | xargs python3')], ['sk_mkt_1'], SPECIFIED],
    ['find | parallel python3', () => [bash('find . -name "*.py" | parallel python3 {}')], ['sk_mkt_1'], SPECIFIED],
    ['xargs rm is no run', () => [bash('find /tmp -name "*.log" | xargs rm')], ['sk_mkt_1'], USED([])],
    // ④ a runner printing its version or help is no use
    ['node -v in the skill dir', (h) => [bash('node -v; python3 --version 2>&1; python3 -h', P(h))], ['sk_mkt_1'], USED([])],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    prep(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
});

test('wsb#1053 (0T review): a read or run found but not recognized is unknown, never 没用到', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const prep = (h) => {
    fs.mkdirSync(path.join(P(h), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(P(h), 'scripts/grab.py'), '');
    fs.writeFileSync(path.join(P(h), 'SKILL.md'), '');
    fs.writeFileSync(path.join(h.zylosDir, 'notes.txt'), '');
  };
  const bash = (command, cwd) => (cwd === undefined ? toolRec('Bash', { command }) : { ...toolRec('Bash', { command }), cwd });
  const USED = (ids) => ({ complete: true, skillIds: ids, reasons: [] });
  const SPECIFIED = { complete: false, skillIds: [], reasons: ['cwd_unknown'] };
  const rows = [
    // xargs / parallel feeding anything but a known non-use
    ['find | xargs cat', (h) => [bash(`find ${P(h)} -name SKILL.md | xargs cat`)], ['sk_mkt_1'], SPECIFIED],
    ['ls | parallel \'python3 {}\'', () => [bash("ls | parallel 'python3 {}'")], ['sk_mkt_1'], SPECIFIED],
    ['ls | xargs ./scripts/x', () => [bash('ls | xargs ./scripts/grab.py')], ['sk_mkt_1'], SPECIFIED],
    ['find | xargs -I{} echo {} is no use', () => [bash('find /tmp -name "*.log" | xargs -I{} echo {}')], ['sk_mkt_1'], USED([])],
    // the script on stdin, interpreter options with a value
    ['python3 < scripts/x', (h) => [bash('python3 < scripts/grab.py', P(h))], [], USED(['sk_mkt_1'])],
    ['python3 -X utf8 scripts/x', (h) => [bash('python3 -X utf8 scripts/grab.py', P(h))], [], USED(['sk_mkt_1'])],
    ['node -r dotenv/config scripts/x', (h) => [bash('node -r dotenv/config scripts/grab.py', P(h))], [], USED(['sk_mkt_1'])],
    ['an unknown option with a value', (h) => [bash('python3 --frob val scripts/grab.py', P(h))], ['sk_mkt_1'], SPECIFIED],
    // an interpreter heredoc is inline code (table row 24)
    ['python3 heredoc naming a skill file', (h) => [bash(`python3 <<'EOF'\nimport runpy\nrunpy.run_path('${P(h)}/scripts/grab.py')\nEOF`)], ['sk_mkt_1'], SPECIFIED],
    ['python3 - heredoc in the skill dir', (h) => [bash("python3 - <<'EOF'\nprint(1)\nEOF", P(h))], ['sk_mkt_1'], SPECIFIED],
    ['python3 heredoc elsewhere', () => [bash("python3 <<'EOF'\nprint(1)\nEOF")], ['sk_mkt_1'], USED([])],
    // a comment with an apostrophe opens no quote (table row 38)
    ['# Let\'s … then a run', (h) => [bash(`# Let's grab the price\npython3 ${P(h)}/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    // '$p' in single quotes is text, not a variable
    ['sed -n \'$p\' a file elsewhere', () => [bash("sed -n '$p' notes.txt")], ['sk_mkt_1'], USED([])],
    // prefixes with options (table row 44)
    ['nice -n 10', (h) => [bash(`nice -n 10 python3 ${P(h)}/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    ['sudo -u bob', (h) => [bash(`sudo -u bob python3 ${P(h)}/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    ['timeout -s KILL 30', (h) => [bash(`timeout -s KILL 30 python3 ${P(h)}/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    ['env -u X', (h) => [bash(`env -u X python3 ${P(h)}/scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    // an operand from a command substitution
    ['python3 $(find …)', () => [bash('python3 $(find .claude/skills -name grab.py)')], ['sk_mkt_1'], SPECIFIED],
    ['cat `ls …`', () => [bash('cat `ls .claude/skills/market--price-grab/SKILL.md`')], ['sk_mkt_1'], SPECIFIED],
    // the block depth ends at fi: a variable set after it is followed
    ['D set after if … fi', (h) => [bash(`if true; then :; fi; D=${P(h)}; cd "$D"; python3 scripts/grab.py`)], [], USED(['sk_mkt_1'])],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    prep(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
  // Constructed inputs stay fast: many simple commands (the first-cd look-ahead), and variables doubling each other.
  const host = makeHost();
  const many = `${Array.from({ length: 8000 }, () => 'true').join('; ')}; cd /tmp`;
  const doubling = ['A0=xx', ...Array.from({ length: 40 }, (_, i) => `A${i + 1}=$A${i}$A${i}`), 'cd "$A40"'].join('; ');
  const t0 = Date.now();
  const { out } = runTurn(host, [userRec(inbound()), toolRec('Bash', { command: many }), toolRec('Bash', { command: doubling }), turnEnd()]);
  const ms = Date.now() - t0;
  assert.ok(ms < 20000, `${ms} ms`);
  assert.equal(out.complete, true);
});

test('wsb#1053 look-back: what could not be told counts only when it could touch a picked skill', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const cases = [
    // a relative run from an unknown dir that the picked skill has → may have loaded it
    ['the pick has scripts/grab.py', () => [toolRec('Bash', { command: 'cd "$D"; python3 scripts/grab.py' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    // …one it does not have → cannot be its file → a definite 没用到
    ['the pick has no scripts/other.py', () => [toolRec('Bash', { command: 'cd "$D"; python3 scripts/other.py' })], { complete: true, skillIds: [], reasons: [] }],
    // an unclassified command run inside another (not picked) skill
    ['make inside another skill', (h) => [{ ...toolRec('Bash', { command: 'make' }), cwd: path.join(SK(h), 'weekly-report') }], { complete: true, skillIds: [], reasons: [] }],
    // …inside the picked one
    ['make inside the pick', (h) => [{ ...toolRec('Bash', { command: 'make' }), cwd: P(h) }], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    // a variable path: any skill
    ['node $f', () => [toolRec('Bash', { command: 'node $f' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    // a path that cannot be seen: piped to xargs, or from a command substitution (Mia, PRD v0.3.49)
    ['find … | xargs python3', () => [toolRec('Bash', { command: 'find .claude/skills -name grab.py | xargs python3' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['python3 $(find …)', () => [toolRec('Bash', { command: 'python3 $(find .claude/skills -name grab.py)' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['find … | xargs $(which python3)', () => [toolRec('Bash', { command: 'find .claude/skills/market--price-grab -name grab.py | xargs $(which python3)' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    // a skill dir run by its absolute or home path (Alex R4); a dir in no skill is no use
    ['node <abs skill dir>/', (h) => [toolRec('Bash', { command: `node ${P(h)}/` })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['node ~/<skill dir>', (h) => [toolRec('Bash', { command: `node ~/${path.relative(h.home, P(h))}` })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['node /tmp', () => [toolRec('Bash', { command: 'node /tmp' })], { complete: true, skillIds: [], reasons: [] }],
    // 0T R4: perl -I, xargs -l, two pipe hops
    ['perl -I lib <skill script>', (h) => [toolRec('Bash', { command: `perl -I lib ${P(h)}/scripts/grab.py` })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['find … | xargs -l python3', () => [toolRec('Bash', { command: 'find .claude/skills/market--price-grab -name grab.py | xargs -l python3' })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
    ['cat <<EOF | sed … | python3', (h) => [toolRec('Bash', { command: `cat <<'EOF' | sed 's/a/a/' | python3\nimport runpy\nrunpy.run_path('${P(h)}/scripts/grab.py')\nEOF` })], { complete: false, skillIds: [], reasons: ['skill_in_context'] }],
  ];
  for (const [label, mk, want] of cases) {
    const host = makeHost();
    fs.mkdirSync(path.join(P(host), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(P(host), 'scripts/grab.py'), '');
    fs.mkdirSync(path.join(SK(host), 'weekly-report'), { recursive: true });
    appendLog(host, [userRec('older turn'), ...mk(host), turnEnd()]);
    assert.equal(register(host, { selected: ['sk_mkt_1'] }), true);
    appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
    const { reg, ended } = advance(host);
    assert.equal(ended, true);
    assert.deepEqual(outcome(host, reg), want, label);
  }
});

test('wsb#1053 look-back: a skills dir that cannot be read leaves an earlier relative run 已指定 (m34)', () => {
  const host = makeHost();
  const SK = path.join(host.zylosDir, '.claude/skills');
  fs.mkdirSync(path.join(SK, 'market--price-grab/scripts'), { recursive: true });
  fs.writeFileSync(path.join(SK, 'market--price-grab/scripts/grab.py'), '');
  appendLog(host, [userRec('older turn'), toolRec('Bash', { command: 'cd "$D"; python3 scripts/grab.py' }), turnEnd()]);
  assert.equal(register(host, { selected: ['sk_mkt_1'] }), true);
  appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
  fs.chmodSync(SK, 0o000);
  try {
    const { reg, ended } = advance(host);
    assert.equal(ended, true);
    assert.deepEqual(outcome(host, reg), { complete: false, skillIds: [], reasons: ['skill_in_context'] });
  } finally {
    fs.chmodSync(SK, 0o755);
  }
});

test('wsb#1053 (0T R3): xargs commands with ordinary words, code piped to an interpreter, python3 -I / -E / -O, comments, $(…) for source', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const prep = (h) => {
    fs.mkdirSync(path.join(P(h), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(P(h), 'scripts/grab.py'), '');
    fs.writeFileSync(path.join(P(h), 'scripts/env.sh'), '');
  };
  const bash = (command, cwd) => (cwd === undefined ? toolRec('Bash', { command }) : { ...toolRec('Bash', { command }), cwd });
  const USED = (ids) => ({ complete: true, skillIds: ids, reasons: [] });
  const SPECIFIED = { complete: false, skillIds: [], reasons: ['cwd_unknown'] };
  const run = (h) => `${P(h)}/scripts/grab.py`;
  const rows = [
    // xargs / parallel: only the command they run counts, not a later ordinary word
    ['xargs -I{} python3 {} --since date', (h) => [bash(`find ${P(h)} -name '*.py' | xargs -I{} python3 {} --since date`)], ['sk_mkt_1'], SPECIFIED],
    ['xargs -I{} sh -c \'echo {}; python3 {}\'', (h) => [bash(`find ${P(h)} -name '*.py' | xargs -I{} sh -c 'echo {}; python3 {}'`)], ['sk_mkt_1'], SPECIFIED],
    ['xargs -n 1 rm is no use', () => [bash('find /tmp -name "*.log" | xargs -n 1 rm')], ['sk_mkt_1'], USED([])],
    // code piped to an interpreter without a script is inline code (table row 24)
    ['cat <<EOF | python3', (h) => [bash(`cat <<'EOF' | python3\nimport runpy\nrunpy.run_path('${run(h)}')\nEOF`)], ['sk_mkt_1'], SPECIFIED],
    ['echo "…" | python3', (h) => [bash(`echo "import runpy; runpy.run_path('${run(h)}')" | python3`)], ['sk_mkt_1'], SPECIFIED],
    ['curl … | python3 elsewhere', () => [bash('curl -s https://example.com/x.py | python3')], ['sk_mkt_1'], USED([])],
    // python3 -I / -E / -O take no value
    ['python3 -I', (h) => [bash(`python3 -I ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['python3 -E', (h) => [bash(`python3 -E ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['python3 -O', (h) => [bash(`python3 -O ${run(h)}`)], [], USED(['sk_mkt_1'])],
    // a # inside a word is no comment (table row 38)
    ['echo ${#x}; run', (h) => [bash(`echo \${#x}; python3 ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['echo a#b; run', (h) => [bash(`echo a#b; python3 ${run(h)}`)], [], USED(['sk_mkt_1'])],
    // xargs whose command comes from a command substitution (Mia)
    ['xargs $(which python3)', (h) => [bash(`find ${P(h)} -name '*.py' | xargs $(which python3)`)], ['sk_mkt_1'], SPECIFIED],
    // source / . of a file from a command substitution
    ['source $(find …)', (h) => [bash(`source $(find ${P(h)} -name env.sh)`)], ['sk_mkt_1'], SPECIFIED],
    // a cd after a background & runs in the shell itself
    ['sleep 1 & cd P; run', (h) => [bash(`sleep 1 & cd ${P(h)}; python3 scripts/grab.py`)], [], USED(['sk_mkt_1'])],
    // cd with no argument goes home
    ['cd; a path relative to home', (h) => [bash(`cd; python3 ${path.relative(h.home, run(h))}`)], [], USED(['sk_mkt_1'])],
    // a dir run: its entry file, a file of the skill
    ['node . in the skill dir', (h) => [bash('node .', P(h))], [], USED(['sk_mkt_1'])],
    // …by its absolute or home path (Alex R4)
    ['node <abs skill dir>', (h) => [bash(`node ${P(h)}`)], [], USED(['sk_mkt_1'])],
    ['node <abs skill dir>/', (h) => [bash(`node ${P(h)}/`)], [], USED(['sk_mkt_1'])],
    ['node ~/<skill dir>', (h) => [bash(`node ~/${path.relative(h.home, P(h))}`)], [], USED(['sk_mkt_1'])],
    ['node $HOME/<skill dir>', (h) => [bash(`node $HOME/${path.relative(h.home, P(h))}`)], [], USED(['sk_mkt_1'])],
    ['python3 <abs skill dir> (__main__.py)', (h) => { fs.writeFileSync(path.join(P(h), '__main__.py'), ''); return [bash(`python3 ${P(h)}`)]; }, [], USED(['sk_mkt_1'])],
    ['cd /tmp && node <abs skill dir>', (h) => [bash(`cd /tmp && node ${P(h)}`)], [], USED(['sk_mkt_1'])],
    ['node /tmp is no use', () => [bash('node /tmp')], ['sk_mkt_1'], USED([])],
    // …nor a skill dir of a cloned repo, not this host's skills dir (0T R5 p13)
    ['node <cloned repo skill dir>', (h) => {
      const clone = path.join(h.home, 'repo/.claude/skills/market--price-grab');
      fs.mkdirSync(clone, { recursive: true });
      return [bash(`node ${clone}`)];
    }, [], USED([])],
    // options that take a value, per interpreter (0T R4): perl / ruby -I, php -d, sh = bash -o
    ['perl -I lib', (h) => [bash(`perl -I lib ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['ruby -I lib', (h) => [bash(`ruby -I lib ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['php -d x=1', (h) => [bash(`php -d x=1 ${run(h)}`)], [], USED(['sk_mkt_1'])],
    ['sh -o errexit', (h) => [bash(`sh -o errexit ${run(h)}`)], [], USED(['sk_mkt_1'])],
    // xargs -l / -e take no separate value: -l alone is -l1 (0T R4)
    ['xargs -l python3', (h) => [bash(`find ${P(h)} -name '*.py' | xargs -l python3`)], ['sk_mkt_1'], SPECIFIED],
    ['xargs -e python3', (h) => [bash(`find ${P(h)} -name '*.py' | xargs -e python3`)], ['sk_mkt_1'], SPECIFIED],
    // xargs alone runs echo
    ['xargs alone is no use', (h) => [bash(`find ${P(h)} -name '*.py' | xargs`)], ['sk_mkt_1'], USED([])],
    // code reaching an interpreter through two pipe hops (0T R4)
    ['cat <<EOF | sed … | python3', (h) => [bash(`cat <<'EOF' | sed 's/a/a/' | python3\nimport runpy\nrunpy.run_path('${run(h)}')\nEOF`)], ['sk_mkt_1'], SPECIFIED],
    ['printf … | tee x | python3', (h) => [bash(`printf "import runpy; runpy.run_path('${run(h)}')" | tee /tmp/x | python3`)], ['sk_mkt_1'], SPECIFIED],
    // the walk-back mark stops only at what was walked: a second pipe, a runner with its own script (0T R6 w03 / w04)
    ['echo a | python3; cat <<EOF | python3', (h) => [bash(`echo a | python3; cat <<'EOF' | python3\nimport runpy\nrunpy.run_path('${run(h)}')\nEOF`)], ['sk_mkt_1'], SPECIFIED],
    ['echo "<script>" | python3 /tmp/x.py | python3', (h) => [bash(`echo "import runpy; runpy.run_path('${run(h)}')" | python3 /tmp/x.py | python3`)], ['sk_mkt_1'], SPECIFIED],
    // a missing relative path after a known cd: not a file of the pick (m14)
    ['cd P; cat nosuch.txt', (h) => [bash(`cd ${P(h)}; cat nosuch.txt`)], ['sk_mkt_1'], USED([])],
    // a relative glob
    ['cat scripts/*.py in the skill dir', (h) => [bash('cat scripts/*.py', P(h))], [], USED(['sk_mkt_1'])],
    // the fallback leaves system skills out: an unclassified command inside one is no use
    ['uv run inside a system skill', (h) => [bash('uv run scripts/x.py', path.join(SK(h), 'openmax'))], ['sk_mkt_1'], USED([])],
  ];
  for (const [label, mk, selected, want] of rows) {
    const host = makeHost();
    prep(host);
    const { out } = runTurn(host, [userRec(inbound()), ...mk(host), turnEnd()], { selected });
    assert.deepEqual(out, want, label);
  }
  // A long cd && chain stays linear (each cd's list end is precomputed).
  const host = makeHost();
  const chain = Array.from({ length: 40000 }, () => 'cd /tmp').join(' && ');
  const t0 = Date.now();
  const { out } = runTurn(host, [userRec(inbound()), toolRec('Bash', { command: chain }), turnEnd()]);
  const ms = Date.now() - t0;
  assert.ok(ms < 20000, `${ms} ms`);
  assert.equal(out.complete, true);
  // A long pipe of interpreters stays linear: each producer is walked back once (0T R5).
  const pipeHost = makeHost();
  const pipe = Array.from({ length: 3000 }, () => 'python3').join(' | ');
  const p0 = Date.now();
  runTurn(pipeHost, [userRec(inbound()), toolRec('Bash', { command: pipe }), turnEnd()]);
  const pipeMs = Date.now() - p0;
  assert.ok(pipeMs < 20000, `${pipeMs} ms`);
});

test('wsb#1053 (0T R5): every script runner has a table of options that take a value', () => {
  for (const verb of SCRIPT_RUNNERS) assert.ok(Array.isArray(runnerValueOpts(verb)), verb);
});

test('wsb#1053 (0T R3) look-back: a command whose file is not on its line, .., a large pick', () => {
  const SK = (h) => path.join(h.zylosDir, '.claude/skills');
  const P = (h) => path.join(SK(h), 'market--price-grab');
  const IN_CONTEXT = { complete: false, skillIds: [], reasons: ['skill_in_context'] };
  const cases = [
    // from an unknown dir, make / npm run / node . may touch any skill (PRD v0.3.49)
    ['cd "$D" && make', () => [toolRec('Bash', { command: 'cd "$D" && make' })], IN_CONTEXT],
    ['cd "$D" && npm run grab', () => [toolRec('Bash', { command: 'cd "$D" && npm run grab' })], IN_CONTEXT],
    ['cd "$D" && node .', () => [toolRec('Bash', { command: 'cd "$D" && node .' })], IN_CONTEXT],
    // .. from an unknown dir may reach any skill
    ['cd "$D"; cat ../<skill>/SKILL.md', () => [toolRec('Bash', { command: 'cd "$D"; cat ../market--price-grab/SKILL.md' })], IN_CONTEXT],
    // a pick too large to walk: any relative path may be its
    ['a pick with more than 5000 files', (h) => {
      const many = path.join(P(h), 'data');
      fs.mkdirSync(many, { recursive: true });
      for (let i = 0; i <= 5000; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
      return [toolRec('Bash', { command: 'cd "$D"; python3 scripts/nothere.py' })];
    }, IN_CONTEXT],
  ];
  for (const [label, mk, want] of cases) {
    const host = makeHost();
    fs.mkdirSync(path.join(P(host), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(P(host), 'scripts/grab.py'), '');
    appendLog(host, [userRec('older turn'), ...mk(host), turnEnd()]);
    assert.equal(register(host, { selected: ['sk_mkt_1'] }), true);
    appendLog(host, [userRec(inbound()), sendRec(), turnEnd()]);
    const { reg, ended } = advance(host);
    assert.equal(ended, true);
    assert.deepEqual(outcome(host, reg), want, label);
  }
});

