import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createActivity, resolveActivityEnabled, resolveActivitySetting, resolveContinuationHoldMs, shouldRegisterRun, replyConversationOf, ACTIVITY_TASKS,
} from './index.js';
import TaskRegistry from '../task-registry.js';

test('activity defaults to off, with explicit choices from env before config', () => {
  const cases = [
    [undefined, undefined, 'default'],
    [{}, undefined, 'default'],
    [{ activity: {} }, undefined, 'default'],
    [{ activity: { enabled: false } }, ' ON ', 'explicit'],
    [{ activity: { enabled: true } }, ' NO ', 'off'],
    [{ activity: { enabled: false } }, 'maybe', 'off'],
    [{ activity: { enabled: true } }, '', 'explicit'],
  ];
  for (const value of [true, 1, ' yes ', 'ON', 'true', '1']) {
    cases.push([{ activity: { enabled: value } }, undefined, 'explicit']);
  }
  for (const value of [false, 0, ' OFF ', 'No', 'false', '0']) {
    cases.push([{ activity: { enabled: value } }, undefined, 'off']);
  }
  for (const value of [null, '', 'invalid', 2, -1, 0.5, [0], [1], {}]) {
    cases.push([{ activity: { enabled: value } }, undefined, 'default']);
  }
  for (const value of ['1', 'true', 'on', 'YES']) cases.push([{}, value, 'explicit']);
  for (const value of ['0', 'false', 'OFF', 'no']) cases.push([{}, value, 'off']);
  for (const [config, value, setting] of cases) {
    const label = JSON.stringify({ config, value });
    const options = { config, env: { OPENMAX_ACTIVITY: value } };
    assert.equal(resolveActivitySetting(options), setting, label);
    assert.equal(resolveActivityEnabled(options), setting === 'explicit', label);
  }
});

test('fork: a missing or unrecognized activity setting leaves the factory disabled', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-default-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [config, value] of [
    [undefined, undefined], [{}, undefined], [{ activity: {} }, undefined],
    [{ activity: { continuation_hold_seconds: 30 } }, undefined],
    [{ activity: { enabled: 'maybe' } }, 'maybe'], [{}, ''],
  ]) {
    const label = JSON.stringify({ config, value });
    const runsDir = path.join(dir, 'runs');
    const tasks = new TaskRegistry();
    let reads = 0;
    const a = createActivity({
      config, env: { OPENMAX_ACTIVITY: value }, runsDir, homeDir: dir, zylosDir: dir, tasks,
      stepSource: 'events', readGroupEvents: async () => { reads += 1; return { ok: false }; },
    });
    a.start();
    assert.equal(a.enabled, false, label);
    assert.equal(a.registerRun({ orgId: 'o', conversationId: 'c', endpoint: 'c', sourceMessageId: '42' }), null, label);
    assert.deepEqual(tasks.list(), [], label);
    assert.equal(reads, 0, label);
    assert.equal(fs.existsSync(runsDir), false, label);
    a.stop();
  }
});

test('an explicitly enabled activity setting registers a run and returns its marker', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-on-'));
  const a = createActivity({ config: { activity: { enabled: true } }, env: {}, runsDir: dir, homeDir: dir, zylosDir: dir });
  t.after(() => {
    a.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { runId, marker } = a.registerRun({ orgId: 'o', conversationId: 'c', endpoint: 'c', sourceMessageId: '42' });
  assert.equal(a.enabled, true);
  assert.equal(marker.trim(), `[OM-RUN ${runId}]`);
  assert.equal(a.store.readRun(runId).source_message_id, '42');
});

test('OPENM-1545: continuation hold — 60 s by default; activity.continuation_hold_seconds overrides it, clamped to 0 … 600 s', () => {
  const hold = (activity) => resolveContinuationHoldMs({ config: activity === undefined ? {} : { activity } });
  assert.equal(resolveContinuationHoldMs(), 60_000);
  assert.equal(hold(undefined), 60_000);
  assert.equal(hold({}), 60_000);
  assert.equal(hold({ continuation_hold_seconds: 30 }), 30_000);
  assert.equal(hold({ continuation_hold_seconds: '90' }), 90_000);
  assert.equal(hold({ continuation_hold_seconds: 2.5 }), 2_500);
  assert.equal(hold({ continuation_hold_seconds: 0 }), 0, '0 turns the hold off');
  assert.equal(hold({ continuation_hold_seconds: 3600 }), 600_000, 'clamped to 10 minutes');
  for (const bad of [-1, 'soon', '', null, NaN, Infinity, true, {}]) {
    assert.equal(hold({ continuation_hold_seconds: bad }), 60_000, String(bad));
  }
});

test('disabled: an inert stub — no run, no marker, no files, no stats line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-off-'));
  const runsDir = path.join(dir, 'runs');
  const a = createActivity({ config: { activity: { enabled: false } }, env: {}, runsDir });
  assert.equal(a.enabled, false);
  assert.equal(a.registerRun({ orgId: 'o', conversationId: 'c', endpoint: 'c' }), null);
  assert.equal(a.onServerError('o', { code: 'UNKNOWN_FRAME_TYPE', message: 'agent_activity' }), false);
  assert.equal(a.statsLine(), null);
  a.start();
  a.stop();
  assert.equal(fs.existsSync(runsDir), false, 'nothing written while off');
});

test('disabled: a run index left from an enabled period is removed so send.js stops attaching', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-off-'));
  fs.writeFileSync(path.join(dir, 'active.json'), '{"v":1,"by_conversation":{},"gate":{"o":"open"}}');
  createActivity({ config: {}, env: { OPENMAX_ACTIVITY: '0' }, runsDir: dir });
  assert.equal(fs.existsSync(path.join(dir, 'active.json')), false);
});

// Decisions in the exact shapes shouldHandleMessage returns (src/comm-bridge.js).
test('run registration rule (DM always; group only when @-mentioned)', () => {
  const cases = [
    ['dm', { handle: true, reason: 'dm:owner-exempt' }, true],
    ['dm', { handle: true, reason: 'system-sender' }, true],
    ['group', { handle: true, reason: 'group:allowlist/smart', mode: 'smart', mentioned: true }, true],
    ['group', { handle: true, reason: 'group:allowlist/smart', mode: 'smart', mentioned: false }, false],
    ['group', { handle: true, reason: 'group:allowlist/mention [owner-mention-bypass]', mode: 'mention', mentioned: true }, true],
    ['group', { handle: true, reason: 'system-sender' }, false],
  ];
  for (const [convType, decision, want] of cases) {
    assert.equal(shouldRegisterRun({ enabled: true, convType, decision }), want, `${convType} ${decision.reason} ${decision.mentioned}`);
    assert.equal(shouldRegisterRun({ enabled: false, convType, decision }), false);
  }
});

test('replyConversationOf: the leading conversation, with or without |type: (a legacy thread part is ignored)', () => {
  assert.equal(replyConversationOf('c1|reply:9'), 'c1');
  assert.equal(replyConversationOf('c1|type:group|msg:9'), 'c1');
  assert.equal(replyConversationOf('c1|thread:t1|parent:9'), 'c1');
  assert.equal(replyConversationOf(''), null);
});

// ── timers on TaskRegistry, hot ones only while a run is open ──────────────
const HOT = [ACTIVITY_TASKS.emit, ACTIVITY_TASKS.poll, ACTIVITY_TASKS.discovery];
const running = (tasks) => tasks.list().filter((t) => t.running).map((t) => t.name).sort();

function lazyHarness({ runsDir } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-lazy-'));
  let t = Date.now();
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const tasks = new TaskRegistry();
  const sent = [];
  const a = createActivity({
    config: { activity: { enabled: true } }, env: {}, now: clock.now, tasks,
    runsDir: runsDir || path.join(dir, 'runs'), homeDir: dir, zylosDir: dir, runtime: 'claude',
  });
  a.bindOrgWs('org', { trySend: (f) => { sent.push(f); return true; } });
  return { a, tasks, clock, sent };
}

test('timers: at boot only activity-cleanup runs; registerRun starts emit / poll / discovery', () => {
  const { a, tasks } = lazyHarness();
  assert.deepEqual(tasks.list().map((x) => x.name).sort(), Object.values(ACTIVITY_TASKS).sort());
  assert.deepEqual(running(tasks), []);
  a.start();
  assert.deepEqual(running(tasks), [ACTIVITY_TASKS.cleanup]);
  assert.equal(a.timersActive, false);
  a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  assert.deepEqual(running(tasks), [...HOT, ACTIVITY_TASKS.cleanup].sort());
  assert.match(a.statsLine(), /timers=on/);
  a.stop();
  assert.deepEqual(running(tasks), []);
});

test('timers: they stop on the 2nd idle emit tick after the run closed and its done frame went out; a new run restarts them', async () => {
  const { a, tasks, sent } = lazyHarness();
  a.start();
  const reg = a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  a.confirmRun(reg.runId, '{"ok":true,"id":1}');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, true, 'an open run keeps them');
  let idleMarks = 0;
  const markIdle = a.collector.markIdle;
  a.collector.markIdle = () => { idleMarks += 1; markIdle(); };
  a.attribution.closeRun(a.attribution.getRun(reg.runId), 'done');
  assert.equal(sent.at(-1).payload.state, 'done', 'the terminal frame is sent at close');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, true, 'idle seen once: not yet (no thrash)');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, false);
  assert.deepEqual(running(tasks), [ACTIVITY_TASKS.cleanup]);
  assert.equal(idleMarks, 1, 'the collector skips the idle gap on the next start');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(idleMarks, 1, 'stopping is idempotent');
  a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  assert.equal(a.timersActive, true);
  a.stop();
});

test('timers: a run arriving between the two idle ticks cancels the stop', async () => {
  const { a, tasks } = lazyHarness();
  a.start();
  const r1 = a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  a.dropRun(r1.runId);
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, true);
  a.stop();
});

test('timers: a sent probe awaiting confirmation keeps the emit tick until the gate opens', async () => {
  const { a, tasks, clock } = lazyHarness();
  a.onWsOpen('org');
  a.start();
  const reg = a.registerRun({ orgId: 'org', conversationId: 'c1', endpoint: 'c1' });
  a.confirmRun(reg.runId, '{"ok":true,"id":1}');      // first frame = probe
  a.attribution.closeRun(a.attribution.getRun(reg.runId), 'done');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, true, 'gate still pending');
  assert.equal(a.emitter.gateOf('org'), 'pending');
  clock.advance(2_100);
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.emitter.gateOf('org'), 'open');
  await tasks.tickNow(ACTIVITY_TASKS.emit);
  assert.equal(a.timersActive, false);
  a.stop();
});

test('timers: open runs recovered at boot start the hot timers', () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-rec-'));
  fs.writeFileSync(path.join(runsDir, 'r_0000abcd.json'), JSON.stringify({
    v: 1, run_id: 'r_0000abcd', org_id: 'org', conversation_id: 'c1', created_at: Date.now() - 1000,
    state: 'queued', events: [], dropped: 0, next_event: 1, seq: 1,
  }));
  const { a, tasks } = lazyHarness({ runsDir });
  a.start();
  assert.deepEqual(running(tasks), [...HOT, ACTIVITY_TASKS.cleanup].sort());
  a.stop();
  // Only closed runs on disk: nothing hot.
  const closedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-rec-'));
  fs.writeFileSync(path.join(closedDir, 'r_0000abce.json'), JSON.stringify({
    v: 1, run_id: 'r_0000abce', org_id: 'org', conversation_id: 'c1', created_at: Date.now() - 1000,
    state: 'closed', ended_at: Date.now() - 500, events: [], dropped: 0, next_event: 1, seq: 2,
  }));
  const h2 = lazyHarness({ runsDir: closedDir });
  h2.a.start();
  assert.deepEqual(running(h2.tasks), [ACTIVITY_TASKS.cleanup]);
  h2.a.stop();
});

test('timers: disabled registers nothing on the registry', () => {
  const tasks = new TaskRegistry();
  const a = createActivity({ config: {}, env: { OPENMAX_ACTIVITY: '0' }, tasks, runsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'om-act-off-')) });
  a.start();
  a.registerRun({ orgId: 'o', conversationId: 'c', endpoint: 'c' });
  assert.deepEqual(tasks.list(), []);
});
