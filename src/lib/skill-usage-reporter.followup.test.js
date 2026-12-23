import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSkillUsageReporter } from './skill-usage-reporter.js';
import { registerSkillTurn, planFirstReply, readSkillTurn, SKILL_TURN_RETENTION_MS } from './activity/skills-used.js';
import { encodeProjectDir } from './activity/collector.js';
import { createRunStore } from './activity/run-store.js';

// OPENM-1734 (wsb#988): the reporter keeps a registration whose first turn
// left background work, PUTs once more to the SAME first reply when the
// follow-up proves the list complete, and drops it otherwise — never a
// complete:false re-report, never a second re-report.

const S = '781234500000000171';
const REPLY = '791234500000000171';
const CONV = 'cv-dm-1734r';
const ORG = 'org-1734r';
const AGENT = 'agent-1734r';
const PICK = 'local:trip-planner-cn';
const BG = 'toolu_01ReporterBgTask';

let clock = Date.parse('2026-12-07T10:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const inbound = (id = S) => `[OPENMAX DM]\n<message-context conversation-id="${CONV}" source-message-id="${id}"/>\nhi\n---- reply via: node c4-send.js "openmax" "${CONV}|type:dm|msg:${id}"`;
const userRec = (content, extra = {}) => ({ type: 'user', timestamp: ts(), message: { content }, ...extra });
const toolRec = (name, input, id = `toolu_${clock}`) => ({ type: 'assistant', timestamp: ts(), message: { content: [{ type: 'tool_use', id, name, input }] } });
const turnEnd = () => ({ type: 'system', subtype: 'turn_duration', timestamp: ts() });
const wake = (id, status = 'completed') => userRec(`<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>Agent "x" finished</summary>\n</task-notification>`, { origin: { kind: 'task-notification' } });

function makeHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-usage-followup-'));
  const zylosDir = path.join(home, 'zylos');
  const sk = path.join(zylosDir, '.claude/skills/trip-planner-cn');
  fs.mkdirSync(sk, { recursive: true });
  fs.writeFileSync(path.join(sk, 'SKILL.md'), '---\nname: 行程方案规划\n---\n');
  const weekly = path.join(zylosDir, '.claude/skills/weekly-report');
  fs.mkdirSync(weekly, { recursive: true });
  fs.writeFileSync(path.join(weekly, 'SKILL.md'), '---\nname: weekly-report\n---\n');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ runtime: 'claude' }));
  const projDir = path.join(home, '.claude/projects', encodeProjectDir(fs.realpathSync(zylosDir)));
  fs.mkdirSync(projDir, { recursive: true });
  return { home, zylosDir, projDir, dir: path.join(home, 'state'), runsDir: path.join(home, 'runs') };
}

const log = (host, recs) => fs.appendFileSync(path.join(host.projDir, 's1734.jsonl'), recs.map((r) => `${JSON.stringify(r)}\n`).join(''));

/** A turn that answered「我去查一下」and started a background subagent. */
function bgTurn(host, { t = Date.now(), selected = [PICK] } = {}) {
  assert.ok(registerSkillTurn({
    sourceMessageId: S, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: selected,
    dir: host.dir, homeDir: host.home, zylosDir: host.zylosDir, now: t,
  }));
  log(host, [userRec(inbound()), toolRec('Agent', { description: '攻略', prompt: 'p', run_in_background: true }, BG), turnEnd()]);
  planFirstReply({ sourceMessageId: S, convId: CONV, dir: host.dir }).settle('ok', REPLY);
}

function reporter(host, { responses = [], clockRef = { t: Date.now() }, ...opts } = {}) {
  const puts = [];
  const logs = [];
  const warns = [];
  const r = createSkillUsageReporter({
    log: (m) => logs.push(m), warn: (m) => warns.push(m),
    dir: host.dir,
    scanDeps: { homeDir: host.home, zylosDir: host.zylosDir },
    runStore: createRunStore({ dir: host.runsDir }),
    apiPath: (p) => `/api/v1${p}`,
    putForOrg: async (orgId, p, body) => {
      puts.push({ orgId, path: p, body });
      const next = responses.shift();
      if (next == null || next === 200) return {};
      throw Object.assign(new Error(`HTTP ${next}`), next === 'net' ? {} : { status: next });
    },
    now: () => clockRef.t,
    ...opts,
  });
  return { r, puts, logs, warns, clockRef };
}

const exists = (host) => fs.existsSync(path.join(host.dir, `${S}.json`));

test('first PUT complete:false keeps the registration; the follow-up PUT goes to the same reply complete:true, once; then removed', async () => {
  const host = makeHost();
  bgTurn(host);
  const { r, puts, logs } = reporter(host);
  await r.tick();
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, { source_message_id: S, reply_message_id: REPLY, complete: false, skill_ids: [] });
  assert.equal(exists(host), true, 'kept: waiting for the background task');
  assert.equal(readSkillTurn(S, { dir: host.dir }).follow.reply_message_id, REPLY);
  await r.tick();
  assert.equal(puts.length, 1, 'nothing new while the task is out');
  log(host, [wake(BG), toolRec('Skill', { skill: '行程方案规划' }), turnEnd()]);
  await r.tick();
  assert.equal(puts.length, 2);
  assert.deepEqual(puts[1].body, { source_message_id: S, reply_message_id: REPLY, complete: true, skill_ids: [PICK] });
  assert.equal(exists(host), false);
  assert.equal(fs.existsSync(path.join(host.dir, `${S}.reply`)), false);
  assert.equal(logs.filter((m) => m.includes(`msg=${S}`) && m.includes('complete=true')).length, 1, logs.join('\n'));
  // A late repeat notification of the same task: nothing left to report.
  log(host, [wake(BG), turnEnd()]);
  await r.tick();
  assert.equal(puts.length, 2);
});

test('follow-up given up (picked skill not seen) → no second PUT, registration removed, logged as staying incomplete', async () => {
  const host = makeHost();
  bgTurn(host);
  const { r, puts, logs } = reporter(host);
  await r.tick();
  log(host, [wake(BG), turnEnd()]);
  await r.tick();
  assert.equal(puts.length, 1, 'never re-reported incomplete');
  assert.equal(exists(host), false);
  assert.ok(logs.some((m) => m.includes(`msg=${S}`) && /follow-up given up \(picked_not_seen\)/.test(m)), logs.join('\n'));
});

test('background task never back → removed at retention, no second PUT, no warning', async () => {
  const host = makeHost();
  const clockRef = { t: Date.now() };
  bgTurn(host, { t: clockRef.t });
  const { r, puts, warns } = reporter(host, { clockRef });
  await r.tick();
  assert.equal(puts.length, 1);
  clockRef.t += SKILL_TURN_RETENTION_MS + 1;
  await r.tick();
  assert.equal(puts.length, 1);
  assert.equal(exists(host), false);
  assert.deepEqual(warns, []);
});

test('the follow-up PUT failing with 503 is retried with backoff; the follow state is kept', async () => {
  const host = makeHost();
  const clockRef = { t: Date.now() };
  bgTurn(host, { t: clockRef.t });
  const { r, puts } = reporter(host, { responses: [200, 503, 200], clockRef, retryBaseMs: 1000 });
  await r.tick();
  log(host, [wake(BG), toolRec('Skill', { skill: '行程方案规划' }), turnEnd()]);
  await r.tick();
  assert.equal(puts.length, 2);
  assert.equal(exists(host), true);
  assert.equal(readSkillTurn(S, { dir: host.dir }).report.attempts, 1);
  clockRef.t += 1001;
  await r.tick();
  assert.equal(puts.length, 3);
  assert.equal(puts[2].body.complete, true);
  assert.equal(exists(host), false);
});

test('a first turn without background work is reported and removed exactly as before', async () => {
  const host = makeHost();
  assert.ok(registerSkillTurn({
    sourceMessageId: S, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: [PICK],
    dir: host.dir, homeDir: host.home, zylosDir: host.zylosDir,
  }));
  log(host, [userRec(inbound()), toolRec('Skill', { skill: '行程方案规划' }), turnEnd()]);
  planFirstReply({ sourceMessageId: S, convId: CONV, dir: host.dir }).settle('ok', REPLY);
  const { r, puts } = reporter(host);
  await r.tick();
  assert.deepEqual(puts.map((p) => p.body.complete), [true]);
  assert.equal(exists(host), false);
});

test('a v2 registration still in flight from the previous version is reported (not dropped as unknown)', async () => {
  const host = makeHost();
  bgTurn(host);
  const p = path.join(host.dir, `${S}.json`);
  const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
  reg.v = 2;
  for (const k of ['bg_calls', 'bg_done', 'bg_untracked', 'bg_failed', 'pre_known', 'pre_used', 'whole_turn']) delete reg.scan[k];
  fs.writeFileSync(p, JSON.stringify(reg));
  const { r, puts } = reporter(host);
  await r.tick();
  assert.deepEqual(puts.map((x) => x.body.complete), [false]);
  assert.equal(exists(host), false, 'not followed: written before follow-ups existed');
});

test('the Agent replies only after the background work: first PUT (incomplete) once the reply exists, then the re-report to that same reply', async () => {
  const host = makeHost();
  const clockRef = { t: Date.now() };
  assert.ok(registerSkillTurn({
    sourceMessageId: S, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: [PICK],
    dir: host.dir, homeDir: host.home, zylosDir: host.zylosDir, now: clockRef.t,
  }));
  log(host, [userRec(inbound()), toolRec('Agent', { description: '攻略', prompt: 'p', run_in_background: true }, BG), turnEnd()]);
  const { r, puts } = reporter(host, { clockRef });
  await r.tick();
  clockRef.t += 20 * 60 * 1000; // the subagent takes 20 min
  await r.tick();
  assert.equal(puts.length, 0);
  assert.equal(exists(host), true, 'still waiting for a reply');
  log(host, [wake(BG), toolRec('Skill', { skill: '行程方案规划' }), turnEnd()]);
  planFirstReply({ sourceMessageId: S, convId: CONV, dir: host.dir }).settle('ok', REPLY);
  await r.tick();
  await r.tick();
  assert.deepEqual(puts.map((p) => [p.body.reply_message_id, p.body.complete, p.body.skill_ids]),
    [[REPLY, false, []], [REPLY, true, [PICK]]]);
  assert.equal(exists(host), false);
});

// OPENM-1734 R6: a later message of a merged turn that has its own background
// work reports complete:false at once and is removed; whatever order the
// reporter handles the messages in, the first message must still see its picks.
for (const [label, later, headPicks = [PICK]] of [
  ['only the inserted message has picks', [['781234500000000172', ['local:weekly-report']]], []],
  ['msg2 (extra pick) handled first in the tick', [['781234500000000170', [PICK, 'local:weekly-report']]]],
  ['msg2 handled after msg1', [['781234500000000172', [PICK, 'local:weekly-report']]]],
  ['three messages, msg3 (extra pick) handled first', [['781234500000000173', [PICK]], ['781234500000000169', ['local:weekly-report']]]],
]) {
  test(`merged turn with background work, ${label}: follow-up carries the same merged message IDs`, async () => {
    const host = makeHost();
    const t = Date.now();
    const reg = (id, sel) => assert.ok(registerSkillTurn({
      sourceMessageId: id, conversationId: CONV, orgId: ORG, memberId: AGENT, selectedSkillIds: sel,
      dir: host.dir, homeDir: host.home, zylosDir: host.zylosDir, now: t,
    }));
    reg(S, headPicks);
    for (const [id, sel] of later) reg(id, sel);
    const queuedOf = (id) => ({ type: 'attachment', timestamp: ts(), uuid: `q${clock}`, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: inbound(id) } });
    log(host, [userRec(inbound()), ...later.map(([id]) => queuedOf(id)),
      toolRec('Agent', { description: '攻略', prompt: 'p', run_in_background: true }, BG), turnEnd()]);
    planFirstReply({ sourceMessageId: S, convId: CONV, dir: host.dir }).settle('ok', REPLY);
    for (const [id] of later) planFirstReply({ sourceMessageId: id, convId: CONV, dir: host.dir }).settle('ok', `79${id.slice(2)}`);
    const { r, puts } = reporter(host);
    await r.tick();
    await r.tick();
    const head = puts.filter((p) => p.body.source_message_id === S);
    assert.equal(head.length, 1);
    assert.equal(head[0].body.complete, false);
    assert.equal(Object.hasOwn(head[0].body, 'merged_message_ids'), false);
    assert.equal(exists(host), true, 'msg1 kept for a follow-up');
    log(host, [wake(BG), toolRec('Skill', { skill: '行程方案规划' }), toolRec('Skill', { skill: 'weekly-report' }), turnEnd()]);
    await r.tick();
    const completed = puts.filter((p) => p.body.complete === true);
    assert.equal(completed.length, 1, JSON.stringify(puts.map((p) => p.body)));
    assert.equal(completed[0].body.source_message_id, S);
    assert.deepEqual(completed[0].body.merged_message_ids, later.map(([id]) => id));
  });
}
