import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  registerSkillTurn, readSkillTurn, writeSkillTurn, advanceScan, finalizeScan, decideReport,
  followable, startFollow, advanceFollow, taskNotifications, MAX_FOLLOWUP_TURNS, resolveTurnOutcome, dropSkillTurn,
} from './skills-used.js';
import { encodeProjectDir } from './collector.js';
import { createRunStore } from './run-store.js';
import { createActivity } from './index.js';
import { createGroupEventsReader } from './group-events.js';

// OPENM-1734 (wsb#988, PRD v0.3.37 §6.5 ③ ④): a turn that started background
// work is first reported incomplete (「已指定」); once every background call it
// started has woken the Agent and those wake-up turns ended, the same source
// message is re-reported ONCE, complete, when every picked skill was seen in
// the main session. Anything that cannot be tied to the message → no re-report.
// ③: a merged turn that used no skill at all is complete with 0 skills.

// Non-default fixture values throughout: a market skill id, a second message
// id far from the first, tool-use ids in the runtime's own toolu_ shape.
const S = '781234500000000071';
const S2 = '781234500000000099';
const S3 = '781234500000000098';
const CONV = 'cv-dm-1734';
const ORG = 'org-1734';
const AGENT = 'agent-member-1734';
const REPLY = '791234500000000071';
const PICK = 'sk_mkt_trip_42';
const BG_A = 'toolu_01Bg7aTripResearchA';
const BG_B = 'toolu_01Bg7bTripResearchB';

// Every host dir this file makes, removed when it ends.
const hostDirs = [];
after(() => { for (const d of hostDirs) fs.rmSync(d, { recursive: true, force: true }); });

function makeHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-followup-'));
  hostDirs.push(home);
  const zylosDir = path.join(home, 'zylos');
  const skills = path.join(zylosDir, '.claude/skills');
  const mk = (dir, name, extra = {}) => {
    fs.mkdirSync(path.join(skills, dir), { recursive: true });
    fs.writeFileSync(path.join(skills, dir, 'SKILL.md'), `---\nname: ${name}\n---\n# ${name}\n`);
    for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(skills, dir, f), c);
  };
  mk('market--trip-planner', '行程方案规划', { '.market-managed': JSON.stringify({ skill_id: PICK }) });
  mk('weekly-report', 'weekly-report');
  mk('market--broken', 'broken-skill'); // no .market-managed: a host skill with no skill_id
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ runtime: 'claude' }));
  const projDir = path.join(home, '.claude/projects', encodeProjectDir(fs.realpathSync(zylosDir)));
  fs.mkdirSync(projDir, { recursive: true });
  return { home, zylosDir, projDir, stateDir: path.join(home, 'state'), runsDir: path.join(home, 'runs') };
}

let clock = Date.parse('2026-12-07T09:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();

function inbound(id = S) {
  return `[OPENMAX DM]\n<message-context conversation-id="${CONV}" source-message-id="${id}"/>\n<current-message>\n杨柳堤 said: 帮我做个巴塞罗那攻略\n</current-message>\n---- reply via: node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "openmax" "${CONV}|type:dm|msg:${id}"`;
}
const userRec = (content, extra = {}) => ({ type: 'user', timestamp: ts(), uuid: `u${clock}`, message: { content }, ...extra });
const toolRec = (name, input, id = `toolu_${clock}`) => ({ type: 'assistant', timestamp: ts(), uuid: `a${clock}`, message: { content: [{ type: 'tool_use', id, name, input }] } });
const skillRec = (skill) => toolRec('Skill', { skill });
const sendRec = (id = S) => toolRec('Bash', { command: `node c4-send.js "openmax" "${CONV}|type:dm|msg:${id}" "我去查一下"` });
const bgAgent = (id) => toolRec('Agent', { description: '巴塞罗那资料', prompt: 'research', run_in_background: true }, id);
const turnEnd = () => ({ type: 'system', subtype: 'turn_duration', timestamp: ts() });
const note = (id, status = 'completed') => `<task-notification>\n<task-id>a${id.slice(-6)}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<output-file>/tmp/claude/tasks/${id}.output</output-file>\n<status>${status}</status>\n<summary>Agent "巴塞罗那资料" finished</summary>\n<result>Done: 3 days plan</result>\n</task-notification>`;
/** The Agent was idle: the wake-up starts its own turn (a user record). */
const idleWake = (id, status) => userRec(note(id, status), { origin: { kind: 'task-notification' } });
/** The Agent was busy: the wake-up is absorbed into the running turn. */
const absorbedWake = (id, status) => [
  { type: 'queue-operation', operation: 'enqueue', timestamp: ts(), content: note(id, status) },
  { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: note(id, status) },
  { type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: note(id, status) } },
];
const line = (r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`;
// Claude Code records carry the shell's dir (`cwd`); a test record without the key starts in the zylos dir.
const withHostCwd = (host, r) => (r && typeof r === 'object' && !('cwd' in r) ? { ...r, cwd: host.zylosDir } : r);

function appendLog(host, records, name = 'sess-1734.jsonl') {
  const p = path.join(host.projDir, name);
  fs.appendFileSync(p, records.flat().map((r) => line(withHostCwd(host, r))).join(''));
  return p;
}

function register(host, { id = S, selected = [PICK], now = clock } = {}) {
  return registerSkillTurn({
    sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected,
    dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now,
  });
}

const deps = (host) => ({ homeDir: host.home, zylosDir: host.zylosDir });
const runStore = (host) => createRunStore({ dir: host.runsDir });

/** Advance the first-turn scan from disk and save it back, like a reporter tick. */
function advance(host, id = S) {
  const reg = readSkillTurn(id, { dir: host.stateDir });
  const r = advanceScan(reg, { ...deps(host), dir: host.stateDir, now: clock });
  writeSkillTurn(reg, { dir: host.stateDir });
  return { reg, ...r };
}

/** First turn of S: register, write `records`, scan to its turn_end. */
function firstTurn(host, records, { selected = [PICK] } = {}) {
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { selected }), true);
  appendLog(host, records);
  const { reg, ended } = advance(host);
  assert.equal(ended, true, 'first turn ended');
  return { reg, out: finalizeScan(reg, { runStore: runStore(host) }) };
}

/** First report sent: start following (as the reporter does after the PUT). */
function follow(host, reg, id = S) {
  startFollow(reg, { replyMessageId: REPLY, now: clock, ...deps(host) });
  writeSkillTurn(reg, { dir: host.stateDir });
  return reg;
}

/** One follow-up tick from disk (a reporter tick, possibly after a plugin restart). */
function tickFollow(host, id = S) {
  const reg = readSkillTurn(id, { dir: host.stateDir });
  advanceFollow(reg, { ...deps(host), now: clock });
  writeSkillTurn(reg, { dir: host.stateDir });
  return reg;
}

const BG_FIRST = [userRec(inbound()), sendRec(), bgAgent(BG_A), turnEnd()];

// The runtime's real notification shapes for a background agent (copied from
// this host's session logs, 2026-11/12). A mid-run one: `completed`, with a
// note that the agent still has background work of its own (newer runtimes
// also say so in the summary); the final one for the same task-id often has
// no tool-use-id.
const AGENT_TASK = 'a4768d02cea993368';
const INTERIM_NOTE = 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';
const FINAL_NOTE = 'A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.';
function realNote({ taskId, toolUseId = null, interim = null }) {
  const summary = interim === 'summary' ? 'Agent "巴塞罗那资料" is waiting on its own background work' : 'Agent "巴塞罗那资料" finished';
  return '<task-notification>\n'
    + `<task-id>${taskId}</task-id>\n`
    + (toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : '')
    + `<output-file>/tmp/claude-1001/-home-cocoai-zylos/5bcbf131/tasks/${taskId}.output</output-file>\n`
    + '<status>completed</status>\n'
    + `<summary>${summary}</summary>\n`
    + `<note>${interim === 'note' ? INTERIM_NOTE : FINAL_NOTE}</note>\n`
    + '<result>攻略初稿已写好，配图还在后台生成。</result>\n'
    + '<usage><subagent_tokens>172656</subagent_tokens><tool_uses>83</tool_uses><duration_ms>5013509</duration_ms></usage>\n'
    + '</task-notification>';
}
const realWake = (opts) => userRec(realNote(opts), { origin: { kind: 'task-notification' } });
const realAbsorbed = (opts) => [
  { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: realNote(opts) },
  { type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: realNote(opts) } },
];
/** The Agent tool's result for a background launch (toolUseResult.isAsync + agentId). */
const asyncLaunched = (callId, agentId = AGENT_TASK) => ({
  type: 'user', timestamp: ts(), uuid: `r${clock}`,
  message: { content: [{ type: 'tool_result', tool_use_id: callId, content: 'Async agent launched successfully.' }] },
  toolUseResult: { isAsync: true, status: 'async_launched', agentId, description: '巴塞罗那资料' },
});

// --- the wake-up record -------------------------------------------------------------

test('taskNotifications: the tool-use id, task-id and status of every notification; null for anything else', () => {
  const a = { toolUseId: BG_A, taskId: `a${BG_A.slice(-6)}`, status: 'completed', interim: false, final: true };
  assert.deepEqual(taskNotifications(note(BG_A)), [a]);
  assert.deepEqual(taskNotifications(`${note(BG_A)}\n${note(BG_B, 'failed')}`),
    [a, { toolUseId: BG_B, taskId: `a${BG_B.slice(-6)}`, status: 'failed', interim: false, final: false }]);
  // A Monitor-style notification without a tool-use id: no id (never ours by itself).
  assert.deepEqual(taskNotifications('<task-notification>\n<task-id>bmon1</task-id>\n<summary>Monitor event</summary>\n</task-notification>'),
    [{ toolUseId: null, taskId: 'bmon1', status: null, interim: false, final: false }]);
  // The runtime's real mid-run and final shapes (this host's session logs).
  assert.deepEqual(taskNotifications(realNote({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'note' })),
    [{ toolUseId: BG_A, taskId: AGENT_TASK, status: 'completed', interim: true, final: false }]);
  assert.deepEqual(taskNotifications(realNote({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'summary' })),
    [{ toolUseId: BG_A, taskId: AGENT_TASK, status: 'completed', interim: true, final: false }]);
  assert.deepEqual(taskNotifications(realNote({ taskId: AGENT_TASK })),
    [{ toolUseId: null, taskId: AGENT_TASK, status: 'completed', interim: false, final: true }]);
  assert.equal(taskNotifications(inbound()), null, 'a C4 message');
  assert.equal(taskNotifications(`${note(BG_A)}\n${inbound(S2)}`), null, 'a notification merged with a message is not a pure wake-up');
  assert.equal(taskNotifications(''), null);
  assert.equal(taskNotifications(undefined), null);
});

// The group-events reader sees an HTTP denial from the fake Dashboard and the
// normal activity path writes the run and its active index on disk.
async function registerDeniedActivity(host, config) {
  const readGroupEvents = createGroupEventsReader({
    dashboard: {
      get: async () => ({ status: 403, json: async () => ({ error: { code: 'API_NOT_ALLOWED' } }) }),
    },
  });
  const activity = createActivity({
    ...deps(host), config, env: {}, runsDir: host.runsDir, now: () => clock,
    stepSource: 'events', readGroupEvents, warn: () => {},
  });
  try {
    const { runId } = activity.registerRun({
      orgId: ORG, conversationId: CONV, sourceMessageId: S, endpoint: CONV,
    });
    activity.confirmRun(runId, { ok: true, id: 22, sessionGroup: 'openmax:dm-test' });
    await activity.attribution.idle();
    const saved = runStore(host).readRun(runId);
    assert.equal(saved.status_only, true);
    assert.equal(saved.status_only_reason, 'access_denied');
    return saved;
  } finally {
    activity.stop();
  }
}

test('a real missing-grant downgrade preserves skill usage from a completed Claude turn', async () => {
  for (const config of [{ activity: { enabled: true } }]) {
    const host = makeHost();
    const saved = await registerDeniedActivity(host, config);
    const { reg, out } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), sendRec(), turnEnd()], { selected: [] });
    assert.deepEqual(out, { complete: true, skillIds: [PICK], reasons: [] });

    const store = runStore(host);
    const result = () => finalizeScan(reg, { runStore: store });
    for (const reason of [undefined, 'gap', 'not_found', 'unknown_shape', 'no_session_group', 'forbidden']) {
      store.writeRun({ ...saved, status_only_reason: reason });
      assert.deepEqual(result(), { complete: false, skillIds: [], reasons: ['status_only'] }, String(reason));
    }
    store.writeRun(saved);
    const active = store.readActive();
    const other = 'r_00001734';
    store.writeRun({ run_id: other, source_message_id: S2, status_only: true, status_only_reason: 'gap' });
    store.writeActive({ ...active, by_conversation: { [CONV]: [saved.run_id, other] } });
    assert.deepEqual(result(), out, 'another message has no effect');
    store.writeRun({ ...store.readRun(other), source_message_id: S });
    for (const runs of [[saved.run_id, other], [other, saved.run_id]]) {
      store.writeActive({ ...active, by_conversation: { [CONV]: runs } });
      assert.deepEqual(result(), { complete: false, skillIds: [], reasons: ['status_only'] });
    }

    store.writeActive(active);
    store.writeRun({ ...saved, events: [{ kind: 'notice', code: 'merged_turn' }] });
    assert.deepEqual(result(), { complete: false, skillIds: [], reasons: ['merged_turn'] });
    store.writeRun(saved);
    const interrupted = { ...reg, scan: { ...reg.scan, reasons: ['interrupted'] } };
    assert.deepEqual(finalizeScan(interrupted, { runStore: store }), {
      complete: false, skillIds: [], reasons: ['interrupted'],
    });
  }
});

test('background skill usage can be completed after a missing grant, but a gap blocks follow-up', async () => {
  for (const reason of ['access_denied', 'gap']) {
    const host = makeHost();
    const saved = await registerDeniedActivity(host, { activity: { enabled: true } });
    const store = runStore(host);
    if (reason === 'gap') store.writeRun({ ...saved, status_only_reason: 'gap' });
    const records = [userRec(inbound()), sendRec(), bgAgent(BG_A), turnEnd()];
    const { reg, out } = firstTurn(host, records);
    const canFollow = reason === 'access_denied';
    assert.deepEqual(out, {
      complete: false, skillIds: [], reasons: canFollow ? ['deferred_work'] : ['deferred_work', 'status_only'],
    });
    assert.equal(followable(reg, { runStore: store }), canFollow);
    if (canFollow) {
      follow(host, reg);
      appendLog(host, [idleWake(BG_A), skillRec('行程方案规划'), sendRec(), turnEnd()]);
      assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
    }
  }
});

// --- the main path -----------------------------------------------------------

test('background subagent: first report incomplete; its wake-up turn uses the picked skill → re-report complete with it', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, BG_FIRST);
  assert.deepEqual(out, { complete: false, skillIds: [], reasons: ['deferred_work'] });
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  const d = decideReport({ reg, outcome: out, replyMessageId: REPLY, now: clock });
  assert.equal(d.action, 'report');
  assert.equal(d.complete, false, 'the first reply is reported 已指定 first');
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), skillRec('行程方案规划'), sendRec(), turnEnd()]);
  const after = tickFollow(host);
  assert.equal(after.follow.abandoned ?? null, null);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
  assert.equal(after.follow.reply_message_id, REPLY, 'same first reply');
});

test('picked skill seen in the first turn only; the wake-up turn uses none → re-report complete with the first turn\'s skills', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), sendRec(), bgAgent(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), sendRec(), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('the picked skill seen in neither the first nor a wake-up turn → no re-report (stays 已指定)', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), skillRec('weekly-report'), sendRec(), bgAgent(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), sendRec(), turnEnd()]);
  const after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null);
  assert.equal(after.follow.abandoned, 'picked_not_seen');
});

test('first turn and wake-up turns: skills combined in first-use order, deduplicated', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), skillRec('weekly-report'), bgAgent(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), skillRec('weekly-report'), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: ['local:weekly-report', PICK] });
});

// --- several tasks, repeats, failures ----------------------------------------

test('two background tasks: one back → still waiting; both back → ready once', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), bgAgent(BG_B), turnEnd()]);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), skillRec('行程方案规划'), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'B not back');
  assert.equal(after.follow.abandoned ?? null, null);
  appendLog(host, [idleWake(BG_B), sendRec(), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
  assert.equal(after.follow.turns, 2);
});

test('the same task notifying twice in one wake-up turn counts once', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), bgAgent(BG_B), turnEnd()]);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), absorbedWake(BG_A), turnEnd(), idleWake(BG_B), skillRec('行程方案规划'), turnEnd()]);
  const after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
  assert.equal(after.follow.turns, 2);
});

// A background agent woken again by SendMessage notifies in the runtime's real
// shapes: task-id only, or the SendMessage call's own tool-use id — never the
// original call's tool-use id.
const TASK_A = 'a1f0c3e9b27d4a5c8';
const TASK_B = 'a2e7d1b4c96f30a5d';
const SEND_ID = 'toolu_01SendMsgToTripAgentA';
const sendMessage = (to, id = SEND_ID) => toolRec('SendMessage', { to, message: '再补一份周报' }, id);
const REWAKE_SHAPES = {
  'task-id only': () => realWake({ taskId: TASK_A }),
  'SendMessage tool-use id': () => realWake({ taskId: TASK_A, toolUseId: SEND_ID }),
};
/** First turn of S: picked skill used, background agents A and B launched (their results carry the task-ids). */
const firstTurnAB = (host) => firstTurn(host, [
  userRec(inbound()), skillRec('行程方案规划'), sendRec(),
  bgAgent(BG_A), asyncLaunched(BG_A, TASK_A), bgAgent(BG_B), asyncLaunched(BG_B, TASK_B), turnEnd(),
]);

test('an ended task woken again from another message (SendMessage): its round is not credited to this message', () => {
  // S starts A and B; A ends; S2 wakes A again and A's round uses a skill; B
  // ends → S is complete WITHOUT that skill.
  for (const [shape, rewake] of Object.entries(REWAKE_SHAPES)) {
    const host = makeHost();
    const { reg } = firstTurnAB(host);
    follow(host, reg);
    appendLog(host, [
      realWake({ taskId: TASK_A, toolUseId: BG_A }), sendRec(), turnEnd(),
      userRec(inbound(S2)), sendMessage(TASK_A), sendRec(S2), turnEnd(),
      rewake(), skillRec('weekly-report'), sendRec(S2), turnEnd(),
    ]);
    let after = tickFollow(host);
    assert.equal(after.follow.result ?? null, null, `${shape}: B not back`);
    assert.equal(after.follow.abandoned ?? null, null, `${shape}: the re-woken round is skipped, not a reason to give up`);
    appendLog(host, [realWake({ taskId: TASK_B }), sendRec(), turnEnd()]);
    after = tickFollow(host);
    assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] }, `${shape}: weekly-report not credited to S`);
    assert.equal(after.follow.turns, 2, shape);
  }
});

test('an ended task woken again in the same round as a still-pending task of this message → given up (stays 已指定)', () => {
  const why = { 'task-id only': 'woken_after_end', 'SendMessage tool-use id': 'foreign_wake' };
  for (const [shape, rewake] of Object.entries(REWAKE_SHAPES)) {
    const host = makeHost();
    const { reg } = firstTurnAB(host);
    follow(host, reg);
    appendLog(host, [
      realWake({ taskId: TASK_A, toolUseId: BG_A }), turnEnd(),
      rewake(), realAbsorbed({ taskId: TASK_B }), skillRec('weekly-report'), turnEnd(),
    ]);
    const after = tickFollow(host);
    assert.equal(after.follow.result ?? null, null, shape);
    assert.equal(after.follow.abandoned, why[shape], shape);
  }
});

test('another message\'s round sends a still-running task of this message more work (SendMessage) → given up (stays 已指定)', () => {
  // A still runs; S2's round (skipped) hands A an extra task; A's final
  // notification (task-id only) then ends a round doing S2's work too.
  const host = makeHost();
  const { reg } = firstTurn(host, [
    userRec(inbound()), skillRec('行程方案规划'), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A, TASK_A), turnEnd(),
  ]);
  follow(host, reg);
  appendLog(host, [userRec(inbound(S2)), sendMessage(TASK_A), sendRec(S2), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null);
  assert.equal(after.follow.abandoned, 'sent_to_pending');
  // A SendMessage to some other agent in a skipped round changes nothing.
  const host2 = makeHost();
  const { reg: reg2 } = firstTurn(host2, [
    userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A, TASK_A), turnEnd(),
  ]);
  follow(host2, reg2);
  appendLog(host2, [
    userRec(inbound(S2)), sendMessage('a9999999999999999'), sendRec(S2), turnEnd(),
    realWake({ taskId: TASK_A }), skillRec('行程方案规划'), turnEnd(),
  ]);
  after = tickFollow(host2);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

test('a wake-up whose status is not completed (failed / killed) → given up', () => {
  for (const status of ['failed', 'killed']) {
    const host = makeHost();
    const { reg } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), bgAgent(BG_A), turnEnd()]);
    follow(host, reg);
    appendLog(host, [idleWake(BG_A, status), sendRec(), turnEnd()]);
    const after = tickFollow(host);
    assert.equal(after.follow.result ?? null, null, status);
    assert.equal(after.follow.abandoned, 'task_not_completed', status);
  }
});

// --- other inputs -------------------------------------------------------------

test('a new message\'s turn ends first; the old task wakes in its own turn → only the wake-up turn counts for the old message', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  // The new message's turn uses 行程方案规划 — it must NOT count for S.
  appendLog(host, [userRec(inbound(S2)), skillRec('行程方案规划'), sendRec(S2), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null);
  assert.equal(after.follow.abandoned ?? null, null, 'another message\'s turn is skipped, not a reason to give up');
  appendLog(host, [idleWake(BG_A), sendRec(), turnEnd()]);
  after = tickFollow(host);
  assert.equal(after.follow.abandoned, 'picked_not_seen', 'the new turn\'s skill was not credited to S');
});

test('the old wake-up merged into a new message\'s turn that used a skill → old given up; the new message is judged on its own (incomplete)', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  assert.equal(register(host, { id: S2, selected: [PICK] }), true);
  appendLog(host, [userRec(inbound(S2)), absorbedWake(BG_A), skillRec('行程方案规划'), sendRec(S2), turnEnd()]);
  const after = tickFollow(host);
  assert.equal(after.follow.abandoned, 'merged_input');
  const { reg: reg2, ended } = advance(host, S2);
  assert.equal(ended, true);
  assert.deepEqual(finalizeScan(reg2, { runStore: runStore(host) }), { complete: false, skillIds: [], reasons: ['merged_input'] });
});

test('a wake-up turn that also carries another task\'s notification (another message\'s, or a Monitor event) → given up', () => {
  const foreign = [
    idleWake('toolu_01OtherMessageTask'),
    userRec('<task-notification>\n<task-id>bmon1</task-id>\n<summary>Monitor event</summary>\n</task-notification>', { origin: { kind: 'task-notification' } }),
  ];
  for (const other of foreign) {
    const host = makeHost();
    const { reg } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), bgAgent(BG_A), turnEnd()]);
    follow(host, reg);
    appendLog(host, [idleWake(BG_A), other, turnEnd()]);
    assert.equal(tickFollow(host).follow.abandoned, 'foreign_wake');
  }
});

test('a turn that only carries another task\'s wake-up (not ours) is skipped', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [idleWake('toolu_01OtherMessageTask'), skillRec('weekly-report'), turnEnd(), idleWake(BG_A), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

// --- limits and degraded wake-up turns -----------------------------------------

test('a wake-up turn that starts more background work → keep waiting for it; past MAX_FOLLOWUP_TURNS → given up', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), bgAgent(BG_B), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null);
  appendLog(host, [idleWake(BG_B), skillRec('行程方案规划'), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });

  assert.equal(MAX_FOLLOWUP_TURNS, 3);
  const host2 = makeHost();
  const { reg: r2 } = firstTurn(host2, BG_FIRST);
  follow(host2, r2);
  const ids = ['toolu_01Chain1', 'toolu_01Chain2', 'toolu_01Chain3'];
  appendLog(host2, [
    idleWake(BG_A), bgAgent(ids[0]), turnEnd(),
    idleWake(ids[0]), bgAgent(ids[1]), turnEnd(),
    idleWake(ids[1]), bgAgent(ids[2]), turnEnd(),
  ]);
  assert.equal(tickFollow(host2).follow.abandoned, 'too_many_followups');
});

test('a wake-up turn interrupted, with an unknown record, or an unrecognized skill → given up', () => {
  const bad = [
    [userRec([{ type: 'text', text: '[Request interrupted by user]' }])],
    ['{"type":"assistant", broken'],
    [skillRec('broken-skill')],
  ];
  for (const recs of bad) {
    const host = makeHost();
    const { reg } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), bgAgent(BG_A), turnEnd()]);
    follow(host, reg);
    appendLog(host, [idleWake(BG_A), ...recs, turnEnd()]);
    const after = tickFollow(host);
    assert.equal(after.follow.result ?? null, null, JSON.stringify(recs));
    assert.ok(after.follow.abandoned, JSON.stringify(recs));
  }
});

// --- restarts --------------------------------------------------------------------

test('Agent restart / /clear without a session group: the old task never wakes → nothing re-reported; another process\'s new log is not taken for a restart', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [userRec('fresh session'), skillRec('行程方案规划'), turnEnd()], 'sess-after-restart.jsonl');
  const after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'the new session\'s skills are never credited');
  assert.equal(after.follow.abandoned ?? null, null, 'left to expire at retention');
});

test('with a session group: the group\'s pointer moving to another session → given up', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host), true);
  const reg0 = readSkillTurn(S, { dir: host.stateDir });
  reg0.session_group = 'openmax:dm-1734';
  writeSkillTurn(reg0, { dir: host.stateDir });
  const groupDir = path.join(host.zylosDir, 'activity-monitor/session-groups/openmax:dm-1734');
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(path.join(groupDir, 'current-session.json'), JSON.stringify({ sessionId: 'sess-1734' }));
  appendLog(host, BG_FIRST);
  const { reg } = advance(host);
  follow(host, reg);
  // Another group's new session does not matter…
  appendLog(host, [userRec('other group'), turnEnd()], 'sess-other-group.jsonl');
  assert.equal(tickFollow(host).follow.abandoned ?? null, null);
  // …this group's pointer naming a new session does.
  appendLog(host, [userRec('restarted'), turnEnd()], 'sess-1734-new.jsonl');
  fs.writeFileSync(path.join(groupDir, 'current-session.json'), JSON.stringify({ sessionId: 'sess-1734-new' }));
  assert.equal(tickFollow(host).follow.abandoned, 'session_changed');
});

test('state lives in the registration file: a wake-up turn split over ticks (plugin restart between) still completes', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), skillRec('行程方案规划')]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'turn not ended yet');
  appendLog(host, [sendRec(), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

// --- what is followed ---------------------------------------------------------

test('Monitor / ScheduleWakeup / CronCreate / Workflow / SendMessage → not followed (no completion wake-up to tie)', () => {
  const tools = [
    toolRec('Monitor', { command: 'tail -f x.log', description: 'x', timeout_ms: 1000 }),
    toolRec('ScheduleWakeup', { delay_ms: 60000, prompt: 'continue' }),
    toolRec('CronCreate', { schedule: '*/5 * * * *', prompt: 'poll' }),
    toolRec('Workflow', { script: 'x' }),
    toolRec('SendMessage', { to: 'worker', message: 'do it' }),
  ];
  for (const rec of tools) {
    const host = makeHost();
    const { reg, out } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), bgAgent(BG_A), rec, turnEnd()]);
    assert.deepEqual(out.reasons, ['deferred_work']);
    assert.equal(followable(reg, { runStore: runStore(host) }), false, rec.message.content[0].name);
  }
});

test('background Bash (run_in_background, or moved to the background: backgroundTaskId) follows the same rule', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [
    userRec(inbound()), sendRec(),
    toolRec('Bash', { command: 'node crawl.js', run_in_background: true }, BG_A),
    toolRec('Bash', { command: 'node slow.js' }, BG_B),
    { type: 'user', timestamp: ts(), message: { content: [{ type: 'tool_result', tool_use_id: BG_B, content: 'Command running in background with ID: b9x' }] }, toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'b9x' } },
    turnEnd(),
  ]);
  assert.deepEqual(out.reasons, ['deferred_work'], 'a Bash moved to the background defers work too');
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), turnEnd(), idleWake(BG_B), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('not followed: no selection, or the first turn has another reason (interrupted, merged, unknown record)', () => {
  let host = makeHost();
  let r = firstTurn(host, BG_FIRST, { selected: [] });
  assert.equal(followable(r.reg, { runStore: runStore(host) }), false, 'no selection');
  assert.equal(decideReport({ reg: r.reg, outcome: r.out, replyMessageId: REPLY, now: clock }).action, 'drop', 'unchanged: dropped');
  host = makeHost();
  r = firstTurn(host, [userRec(inbound()), bgAgent(BG_A), userRec([{ type: 'text', text: '[Request interrupted by user]' }]), turnEnd()]);
  assert.equal(followable(r.reg, { runStore: runStore(host) }), false, 'interrupted');
  host = makeHost();
  r = firstTurn(host, [userRec(inbound()), bgAgent(BG_A), userRec(inbound(S2)), turnEnd()]);
  assert.equal(followable(r.reg, { runStore: runStore(host) }), false, 'merged: whose background work is it?');
  host = makeHost();
  r = firstTurn(host, [userRec(inbound()), bgAgent(BG_A), '{"broken', turnEnd()]);
  assert.equal(followable(r.reg, { runStore: runStore(host) }), false, 'unknown record');
});

test('the task waking inside the first turn itself (absorbed) is its own, not merged_input; following then completes at once', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), absorbedWake(BG_A), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(out.reasons, ['deferred_work'], 'first report stays 已指定 (PRD: the first reply is reported incomplete)');
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  follow(host, reg);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('a sync subagent in a wake-up turn: complete only if every pick was seen (same as the first turn rule)', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), toolRec('Agent', { description: 'x', prompt: 'y' }), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('a v2 registration (written before this version) is never followed', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  for (const k of ['bg_calls', 'bg_done', 'bg_untracked', 'bg_failed']) delete reg.scan[k];
  reg.v = 2;
  assert.equal(followable(reg, { runStore: runStore(host) }), false);
});

// --- ③ merged turn with no skill used -----------------------------------------

test('merged turn (two messages of the conversation in one input) with no skill used → the first complete 0; the one batched behind it gets no ③ waiver', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S }), true);
  assert.equal(register(host, { id: S2 }), true);
  appendLog(host, [userRec(`${inbound(S2)}\n${inbound(S)}`), sendRec(S), turnEnd()]);
  const { reg: first } = advance(host, S2);
  assert.deepEqual(finalizeScan(first, { runStore: runStore(host) }), { complete: true, skillIds: [], reasons: [] });
  const { reg: batched } = advance(host, S);
  assert.deepEqual(finalizeScan(batched, { runStore: runStore(host) }), { complete: false, skillIds: [], reasons: ['merged_input'] });
});

test('the 17:32 case: a background notification absorbed into the user\'s turn, no skill used → complete, 0 skills', () => {
  const host = makeHost();
  const { out } = firstTurn(host, [userRec(inbound()), absorbedWake('toolu_01UnrelatedTest'), sendRec(), turnEnd()]);
  assert.deepEqual(out, { complete: true, skillIds: [], reasons: [] });
});

test('merged turn that used a skill (whichever input it was for), or an unrecognized one → stays incomplete', () => {
  let host = makeHost();
  let r = firstTurn(host, [userRec(inbound()), absorbedWake('toolu_01UnrelatedTest'), skillRec('weekly-report'), turnEnd()]);
  assert.deepEqual(r.out, { complete: false, skillIds: [], reasons: ['merged_input'] });
  host = makeHost();
  r = firstTurn(host, [userRec(inbound()), userRec(inbound(S2)), skillRec('broken-skill'), turnEnd()]);
  assert.equal(r.out.complete, false);
  assert.ok(r.out.reasons.includes('merged_input'));
});

test('a message absorbed mid-turn whose turn start was not read (skills before it unknown) → stays incomplete', () => {
  const host = makeHost();
  appendLog(host, [userRec(inbound(S2)), skillRec('weekly-report')]); // the other message's turn, before S registers
  assert.equal(register(host), true);
  appendLog(host, [
    { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: inbound() },
    sendRec(), turnEnd(),
  ]);
  const { reg } = advance(host);
  assert.deepEqual(finalizeScan(reg, { runStore: runStore(host) }).reasons, ['merged_input']);
});

test('a message absorbed mid-turn (start read): incomplete whether or not a skill was used before it — an inserted message gets no ③ waiver', () => {
  for (const [pre, complete] of [[[skillRec('weekly-report')], false], [[sendRec(S2)], false]]) {
    const host = makeHost();
    appendLog(host, [userRec('older turn'), turnEnd()]);
    assert.equal(register(host), true);
    appendLog(host, [
      userRec(inbound(S2)), ...pre,
      { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: inbound() },
      sendRec(), turnEnd(),
    ]);
    const { reg } = advance(host);
    assert.equal(finalizeScan(reg, { runStore: runStore(host) }).complete, complete, JSON.stringify(pre));
  }
});

test('merged, no skill, but also interrupted or background work → stays incomplete (③ only waives merged_input)', () => {
  let host = makeHost();
  let r = firstTurn(host, [userRec(inbound()), userRec(inbound(S2)), userRec([{ type: 'text', text: '[Request interrupted by user]' }]), turnEnd()]);
  assert.deepEqual(r.out.reasons, ['merged_input', 'interrupted']);
  assert.equal(r.out.complete, false);
  host = makeHost();
  r = firstTurn(host, [userRec(inbound()), userRec(inbound(S2)), bgAgent(BG_A), turnEnd()]);
  assert.equal(r.out.complete, false);
  assert.deepEqual(r.out.reasons, ['merged_input', 'deferred_work']);
});

test('the old wake-up merged into a new message\'s turn with no skill used → new message complete 0; old continues (empty follow-up)', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), skillRec('行程方案规划'), sendRec(), bgAgent(BG_A), turnEnd()]);
  follow(host, reg);
  // S2 picks a skill not loaded earlier (PICK, loaded in S's turn, would be skill_in_context).
  assert.equal(register(host, { id: S2, selected: ['local:weekly-report'] }), true);
  appendLog(host, [userRec(inbound(S2)), absorbedWake(BG_A), sendRec(S2), turnEnd()]);
  const { reg: reg2 } = advance(host, S2);
  assert.deepEqual(finalizeScan(reg2, { runStore: runStore(host) }), { complete: true, skillIds: [], reasons: [] });
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('the activity merged_turn notice with no skill used is waived like merged_input', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), turnEnd()]);
  const store = runStore(host);
  store.writeActive({ v: 1, by_conversation: { [CONV]: ['r_00001734'] }, gate: {}, unregistered: {} });
  store.writeRun({ run_id: 'r_00001734', source_message_id: S, status_only: false, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assert.deepEqual(finalizeScan(reg, { runStore: store }), { complete: true, skillIds: [], reasons: [] });
  // Not the only reason (status_only is not waived) → stays incomplete.
  store.writeRun({ run_id: 'r_00001734', source_message_id: S, status_only: true, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assert.deepEqual(finalizeScan(reg, { runStore: store }), { complete: false, skillIds: [], reasons: ['status_only', 'merged_turn'] });
});

test('no reply before the background work: the reply id is awaited (not dropped after REPLY_WAIT_MS), so the result reply can carry the line', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [userRec(inbound()), bgAgent(BG_A), turnEnd()]);
  const later = reg.scan.ended_at + 30 * 60 * 1000;
  assert.deepEqual(decideReport({ reg, outcome: out, replyMessageId: null, now: later }), { action: 'wait' });
  // Untracked deferred work keeps the old 5-minute wait.
  const host2 = makeHost();
  const r2 = firstTurn(host2, [userRec(inbound()), toolRec('Monitor', { command: 'tail -f x' }), turnEnd()]);
  assert.equal(decideReport({ reg: r2.reg, outcome: r2.out, replyMessageId: null, now: r2.reg.scan.ended_at + 30 * 60 * 1000 }).action, 'drop');
});

// --- a background agent's mid-run notification ------------------------------------

test('a mid-run notification (interim note) is not the end: the final one, task-id only, is; the skill used after it counts', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A), turnEnd()]);
  assert.deepEqual(out.reasons, ['deferred_work']);
  follow(host, reg);
  appendLog(host, [realWake({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'note' }), sendRec(), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'not re-reported on the mid-run notification');
  assert.equal(after.follow.abandoned ?? null, null);
  appendLog(host, [realWake({ taskId: AGENT_TASK }), skillRec('行程方案规划'), sendRec(), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
  assert.equal(after.follow.turns, 2);
});

test('mid-run notification in the summary shape; the task-id is learnt from it when the launch result carries none', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST); // no async-launch result: the task-id comes from the first notification
  follow(host, reg);
  appendLog(host, [realWake({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'summary' }), turnEnd()]);
  assert.equal(tickFollow(host).follow.result ?? null, null);
  appendLog(host, [realWake({ taskId: AGENT_TASK }), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('mid-run notification absorbed in the first turn: the call stays pending, not re-reported at once', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [
    userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A),
    realAbsorbed({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'note' }), sendRec(), turnEnd(),
  ]);
  assert.deepEqual(out.reasons, ['deferred_work'], 'its own notification, not merged_input');
  assert.deepEqual(reg.scan.bg_done, []);
  follow(host, reg);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'still waiting for the final notification');
  appendLog(host, [realWake({ taskId: AGENT_TASK }), skillRec('行程方案规划'), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

test('the picked skill used only after the real end, the final notification without a tool-use-id → still credited', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [realWake({ taskId: AGENT_TASK, toolUseId: BG_A, interim: 'note' }), turnEnd()]);
  appendLog(host, [realWake({ taskId: AGENT_TASK }), skillRec('行程方案规划'), turnEnd()]);
  const after = tickFollow(host);
  assert.equal(after.follow.abandoned ?? null, null, 'not picked_not_seen');
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

test('a task-id-only notification of a task not of this message is another task\'s wake-up', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [realWake({ taskId: 'a0000000000other1' }), skillRec('weekly-report'), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.abandoned ?? null, null, 'skipped, not ours');
  assert.equal(after.follow.result ?? null, null);
  appendLog(host, [realWake({ taskId: AGENT_TASK }), realWake({ taskId: 'a0000000000other1' }), turnEnd()]);
  after = tickFollow(host);
  assert.equal(after.follow.abandoned, 'foreign_wake');
});

// An Agent call ends only on its final-format notification: a notification in
// wording not recognized (a runtime that rewords its mid-run notice) is not the end.
function rewordedNote({ taskId, toolUseId = null, note = 'Paused: 1 background job of this agent is pending; output so far is partial.' }) {
  return '<task-notification>\n'
    + `<task-id>${taskId}</task-id>\n`
    + (toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : '')
    + '<status>completed</status>\n'
    + '<summary>Agent "巴塞罗那资料" paused for background jobs</summary>\n'
    + (note ? `<note>${note}</note>\n` : '')
    + '<result>攻略初稿已写好。</result>\n'
    + '</task-notification>';
}
const rewordedWake = (opts) => userRec(rewordedNote(opts), { origin: { kind: 'task-notification' } });
const rewordedAbsorbed = (opts) => [
  { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: rewordedNote(opts) },
  { type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: rewordedNote(opts) } },
];

test('taskNotifications: a completed Agent notification in unrecognized wording is not final', () => {
  assert.deepEqual(taskNotifications(rewordedNote({ taskId: AGENT_TASK, toolUseId: BG_A })),
    [{ toolUseId: BG_A, taskId: AGENT_TASK, status: 'completed', interim: false, final: false }]);
  // A note in new wording, even with a "finished" summary: not final.
  const finishedNewNote = realNote({ taskId: AGENT_TASK }).replace(FINAL_NOTE, 'The agent may continue later.');
  assert.equal(taskNotifications(finishedNewNote)[0].final, false);
  // No note, summary not "finished": not final.
  assert.equal(taskNotifications(rewordedNote({ taskId: AGENT_TASK, note: null }))[0].final, false);
});

test('a mid-run Agent notification in unrecognized wording → stays 已指定; the final-format one → complete', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [userRec(inbound()), sendRec(), bgAgent(BG_A), asyncLaunched(BG_A), turnEnd()]);
  follow(host, reg);
  appendLog(host, [rewordedWake({ taskId: AGENT_TASK, toolUseId: BG_A }), sendRec(), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'not re-reported complete on an unrecognized notification');
  assert.equal(after.follow.abandoned ?? null, null);
  assert.deepEqual(after.scan.bg_done, [], 'the Agent call is still pending');
  appendLog(host, [realWake({ taskId: AGENT_TASK }), skillRec('行程方案规划'), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

test('unrecognized wording absorbed in the first turn → the Agent call stays pending (not complete at once)', () => {
  const host = makeHost();
  const { reg, out } = firstTurn(host, [
    userRec(inbound()), sendRec(), bgAgent(BG_A),
    rewordedAbsorbed({ taskId: AGENT_TASK, toolUseId: BG_A }),
    sendRec(), turnEnd(),
  ]);
  assert.equal(out.complete, false);
  assert.deepEqual(out.reasons, ['deferred_work'], 'its own notification, not merged_input');
  assert.deepEqual(reg.scan.bg_done, []);
  follow(host, reg);
  assert.equal(tickFollow(host).follow.result ?? null, null);
});

test('an Agent started in a follow-up turn also ends only on its final-format notification', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), bgAgent(BG_B), turnEnd()]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null);
  appendLog(host, [rewordedWake({ taskId: 'a00000000000bbbb1', toolUseId: BG_B }), turnEnd()]);
  after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'unrecognized wording: still waiting');
  assert.equal(after.follow.abandoned ?? null, null);
  appendLog(host, [realWake({ taskId: 'a00000000000bbbb1' }), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

test('an Agent started in a follow-up turn, its unrecognized notification absorbed in that same turn → still pending', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  appendLog(host, [
    idleWake(BG_A), bgAgent(BG_B),
    rewordedAbsorbed({ taskId: 'a00000000000bbbb1', toolUseId: BG_B }),
    turnEnd(),
  ]);
  let after = tickFollow(host);
  assert.equal(after.follow.result ?? null, null, 'not complete: BG_B has not ended');
  assert.equal(after.follow.abandoned ?? null, null);
  appendLog(host, [realWake({ taskId: 'a00000000000bbbb1' }), skillRec('行程方案规划'), turnEnd()]);
  after = tickFollow(host);
  assert.deepEqual(after.follow.result, { complete: true, skillIds: [PICK] });
});

test('a background Bash notification (no mid-run form) ends its call in its own wording', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, [
    userRec(inbound()), sendRec(), toolRec('Bash', { command: 'node crawl.js', run_in_background: true }, BG_A), turnEnd(),
  ]);
  follow(host, reg);
  const bashNote = `<task-notification>\n<task-id>b7q2k</task-id>\n<tool-use-id>${BG_A}</tool-use-id>\n<status>completed</status>\n<summary>Background command "node crawl.js" completed (exit code 0)</summary>\n</task-notification>`;
  appendLog(host, [userRec(bashNote, { origin: { kind: 'task-notification' } }), skillRec('行程方案规划'), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] });
});

// --- no session group: the turn-start state is per log ------------------------------

test('without a session group, a turn_end in another log does not make this log\'s unread turn start "read"', () => {
  const host = makeHost();
  const other = appendLog(host, [userRec('another claude process'), turnEnd()], 'other-proc.jsonl');
  appendLog(host, [userRec(inbound(S2)), skillRec('weekly-report')]); // S joins this turn; its start is before registration
  assert.equal(register(host), true);
  appendLog(host, [userRec('next turn there'), turnEnd()], 'other-proc.jsonl');
  advance(host); // reads the other log's turn_end first
  appendLog(host, [
    { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: ts(), content: inbound() },
    sendRec(), turnEnd(),
  ]);
  const { reg, ended } = advance(host);
  assert.equal(ended, true);
  assert.ok(other);
  const out = finalizeScan(reg, { runStore: runStore(host) });
  assert.equal(out.complete, false, 'not waived as a whole turn with no skill');
  assert.deepEqual(out.reasons, ['merged_input']);
});

// --- merged turns (Mia 12-10) with ③ and follow-ups ---------------------------------

const OTHER_CONV = 'cv-dm-1734-other';
const inboundOther = (id) => inbound(id).replaceAll(CONV, OTHER_CONV);
const queued = (prompt) => ({ type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });

test('③ still waives the first message when another conversation\'s message entered a turn that used no skill; that message gets none', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S }), true);
  assert.equal(registerSkillTurn({
    sourceMessageId: S2, conversationId: OTHER_CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: [PICK],
    dir: host.stateDir, homeDir: host.home, zylosDir: host.zylosDir, now: clock,
  }), true);
  appendLog(host, [userRec(inbound()), sendRec(), queued(inboundOther(S2)), turnEnd()]);
  const { reg } = advance(host, S);
  assert.deepEqual(finalizeScan(reg, { runStore: runStore(host) }), { complete: true, skillIds: [], reasons: [] });
  const { reg: other } = advance(host, S2);
  assert.equal(other.scan.whole_turn, true, 'its turn\'s start was read');
  assert.deepEqual(resolveTurnOutcome(other, { dir: host.stateDir, now: other.scan.ended_at, runStore: runStore(host) }).outcome,
    { complete: false, skillIds: [], reasons: ['merged_input'] });
});

test('merged turn with background work: nobody leads the first report; the first message is followed and re-reported with every skill of the unit; the inserted one is never followed', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S }), true);
  assert.equal(register(host, { id: S2 }), true);
  appendLog(host, [userRec(inbound()), sendRec(), queued(inbound(S2)), bgAgent(BG_A), skillRec('行程方案规划'), sendRec(S2), turnEnd()]);
  const { reg } = advance(host, S);
  const { reg: reg2 } = advance(host, S2);
  fs.writeFileSync(path.join(host.stateDir, `${S}.reply`), JSON.stringify({ reply_message_id: REPLY }));
  fs.writeFileSync(path.join(host.stateDir, `${S2}.reply`), JSON.stringify({ reply_message_id: '791234500000000099' }));
  const first = resolveTurnOutcome(reg, { dir: host.stateDir, now: clock, runStore: runStore(host) });
  assert.deepEqual(first.outcome, { complete: false, skillIds: [], reasons: ['deferred_work'] });
  assert.deepEqual(reg.scan.members, [S2]);
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  const second = resolveTurnOutcome(reg2, { dir: host.stateDir, now: clock, runStore: runStore(host) });
  assert.deepEqual(second.outcome, { complete: false, skillIds: [], reasons: ['deferred_work', 'merged_input'] });
  assert.deepEqual(reg2.scan.reasons, ['deferred_work'], 'the background call started after it is in its own scan too');
  assert.equal(followable(reg2, { runStore: runStore(host) }), false, 'an inserted message is not followed');
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), sendRec(), turnEnd()]);
  assert.deepEqual(tickFollow(host).follow.result, { complete: true, skillIds: [PICK] }, 'the skill used after the insertion counts for the first message');
});

test('a batched first message is followed despite its run\'s merged_turn notice (waived for the lead)', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S }), true);
  appendLog(host, [userRec(`${inbound()}\n${inbound(S2)}`), sendRec(), bgAgent(BG_A), turnEnd()]);
  const { reg } = advance(host, S);
  const store = runStore(host);
  store.writeActive({ v: 1, by_conversation: { [CONV]: ['r_00001735'] }, gate: {}, unregistered: {} });
  store.writeRun({ run_id: 'r_00001735', source_message_id: S, status_only: false, events: [{ kind: 'notice', code: 'merged_turn' }] });
  assert.deepEqual(finalizeScan(reg, { runStore: store }).reasons, ['deferred_work']);
  assert.equal(followable(reg, { runStore: store }), true);
});

test('a same-conversation message queued into a later wake-up turn is not part of the first turn\'s unit: the follow-up treats it as another input, and it stays incomplete without waiting', () => {
  const host = makeHost();
  const { reg } = firstTurn(host, BG_FIRST);
  follow(host, reg);
  assert.equal(register(host, { id: S2, selected: [PICK] }), true);
  appendLog(host, [idleWake(BG_A), queued(inbound(S2)), skillRec('行程方案规划'), sendRec(S2), turnEnd()]);
  assert.equal(tickFollow(host).follow.abandoned, 'merged_input', 'a skill in a shared wake-up turn cannot be credited');
  const { reg: reg2 } = advance(host, S2);
  assert.equal(reg2.scan.merged, true);
  assert.deepEqual(resolveTurnOutcome(reg2, { dir: host.stateDir, now: reg2.scan.ended_at, runStore: runStore(host) }),
    { action: 'go', outcome: { complete: false, skillIds: [], reasons: ['merged_input'] } });
});

test('merged turn with background work where the inserted message picked a skill the first did not → the first message can follow coverage of both picks', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S, selected: [PICK] }), true);
  assert.equal(register(host, { id: S2, selected: [PICK, 'local:weekly-report'] }), true);
  appendLog(host, [userRec(inbound()), sendRec(), queued(inbound(S2)), bgAgent(BG_A), skillRec('行程方案规划'), sendRec(S2), turnEnd()]);
  const { reg } = advance(host, S);
  advance(host, S2);
  fs.writeFileSync(path.join(host.stateDir, `${S}.reply`), JSON.stringify({ reply_message_id: REPLY }));
  const first = resolveTurnOutcome(reg, { dir: host.stateDir, now: clock, runStore: runStore(host) });
  assert.deepEqual(first.outcome.reasons, ['deferred_work']);
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  assert.deepEqual(reg.scan.merged_coverage.picked, [PICK, 'local:weekly-report']);
  // Same picks: followed as before.
  const h2 = makeHost();
  appendLog(h2, [userRec('older turn'), turnEnd()]);
  register(h2, { id: S, selected: [PICK] });
  register(h2, { id: S2, selected: [PICK] });
  appendLog(h2, [userRec(inbound()), sendRec(), queued(inbound(S2)), bgAgent(BG_A), turnEnd()]);
  const { reg: r2 } = advance(h2, S);
  resolveTurnOutcome(r2, { dir: h2.stateDir, now: clock, runStore: runStore(h2) });
  assert.equal(followable(r2, { runStore: runStore(h2) }), true);
});

test('merged turn with background work: the later message with the extra pick reported and dropped before the first one scans → the first message still covers the extra pick', () => {
  for (const ids of [[S, S2], [S, S2, S3]]) {
    const host = makeHost();
    appendLog(host, [userRec('older turn'), turnEnd()]);
    register(host, { id: S, selected: [PICK] });
    const extra = ids[ids.length - 1];
    for (const id of ids.slice(1)) register(host, { id, selected: id === extra ? ['local:weekly-report'] : [PICK] });
    appendLog(host, [userRec(inbound()), sendRec(), ...ids.slice(1).map((id) => queued(inbound(id))), bgAgent(BG_A), turnEnd()]);
    // The later messages finish first: each has deferred_work of its own, so it reports at once and is removed.
    for (const id of ids.slice(1).reverse()) {
      const { reg: m } = advance(host, id);
      assert.equal(resolveTurnOutcome(m, { dir: host.stateDir, now: m.scan.ended_at, runStore: runStore(host) }).outcome.complete, false);
      dropSkillTurn(id, { dir: host.stateDir });
    }
    const { reg } = advance(host, S);
    fs.writeFileSync(path.join(host.stateDir, `${S}.reply`), JSON.stringify({ reply_message_id: REPLY }));
    const first = resolveTurnOutcome(reg, { dir: host.stateDir, now: clock, runStore: runStore(host) });
    assert.deepEqual(first.outcome.reasons, ['deferred_work']);
    assert.equal(followable(reg, { runStore: runStore(host) }), true, ids.join(','));
    assert.deepEqual(reg.scan.merged_coverage.mergedMessageIds, ids.slice(1));
    assert.deepEqual(reg.scan.merged_coverage.picked, [PICK, 'local:weekly-report']);
  }
});

test('merged turn: a follow-up is abandoned when only the head’s pick was seen', () => {
  const host = makeHost();
  appendLog(host, [userRec('older turn'), turnEnd()]);
  assert.equal(register(host, { id: S, selected: [PICK] }), true);
  assert.equal(register(host, { id: S2, selected: ['local:weekly-report'] }), true);
  appendLog(host, [userRec(inbound()), queued(inbound(S2)), sendRec(), bgAgent(BG_A), turnEnd()]);
  const { reg } = advance(host, S);
  resolveTurnOutcome(reg, { dir: host.stateDir, now: clock, runStore: runStore(host) });
  assert.equal(followable(reg, { runStore: runStore(host) }), true);
  follow(host, reg);
  appendLog(host, [idleWake(BG_A), skillRec('行程方案规划'), sendRec(), turnEnd()]);
  const after = tickFollow(host);
  assert.equal(after.follow.abandoned, 'picked_not_seen');
  assert.equal(after.follow.result, null);
});
