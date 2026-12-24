/**
 * Multi-session step source (#497): steps come only from Core's events of the
 * run's own session group. A fake Core keeps one event store for every group
 * (event_seq allocated across groups, as Core does), serves the plain and the
 * technical view with signed-like cursors, and can invalidate them (a
 * Dashboard restart) or fail.
 *
 * Tool steps and thinking text of another session group
 * must never show on a run.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createActivity, resolveStepSource } from './index.js';
import { cmpKey, classifyEventTool } from './session-events.js';
import { createRunStore } from './run-store.js';
import {
  NO_REPLY_GRACE_MS, QUEUED_NO_START_TIMEOUT_MS, ACTIVE_IDLE_TIMEOUT_MS, SESSION_EVENTS_POLL_MS,
} from './constants.js';

const ORG = 'org-1';
const GA = 'openmax:group-aaaa:topic-1111';     // this message's session group
const GB = 'openmax:group-bbbb';                // another session on the same host
const CONV = '019f0000-aaaa-7bbb-8ccc-00000000000a';
const NO_GRANT = { ok: false, reason: 'forbidden', status: 403, code: 'API_NOT_ALLOWED' };

// Core 1.1.x plain view: labelled types + transcript tools + commentary turn boundaries.
const PLAIN_TYPES = new Set([
  'session_start', 'session_end', 'user_prompt_submit', 'pre_tool_use', 'post_tool_use', 'post_tool_failure',
  'permission_request', 'stop', 'idle', 'turn_complete', 'assistant_message', 'subagent_start', 'subagent_stop',
  'reclaim_done', 'crash_detected', 'rotate_done', 'manual_restart_done', 'restart_done', 'wait_health',
  'no_response_nudge', 'no_response_restart', 'tool_timeout_nudge', 'tool_timeout_restart',
  'tool_call', 'tool_result', 'input_dequeue', 'dashboard_interrupt',
]);

function fakeCore(clock) {
  let seq = 5000;
  let epoch = 1;
  const rows = [];
  const reads = [];
  let failWith = null;
  let gate = null;
  const key = (r) => [r.event_seq, r.id];
  const enc = (level, group, k) => JSON.stringify({ epoch, level, group, k });

  function add(group, type, { summary = null, metadata = {}, activity = null, role } = {}) {
    seq += 1;
    const row = {
      id: `0000-${String(seq).padStart(8, '0')}`, event_seq: seq, timestamp: new Date(clock.now()).toISOString(),
      runtime: 'claude', session_id: 's', session_group: group, run_id: 'core-run', event_type: type,
      category: 'x', summary, duration_ms: null, metadata, source: 'hook', confidence: 'actual', activity,
      ...(role ? { commentaryRole: role } : {}),
    };
    rows.push(row);
    return row;
  }

  async function read(group, { level = 'plain', cursor = null, direction = null, limit = 100 } = {}) {
    reads.push({ group, level, cursor: cursor != null, direction, limit });
    if (gate) await gate;
    if (failWith) {
      // A function may fail only some reads: it returns nothing for the others.
      const res = typeof failWith === 'function' ? failWith({ group, level, cursor, direction, limit }) : failWith;
      if (res) return res;
    }
    const view = rows.filter((r) => r.session_group === group && (level === 'technical' || PLAIN_TYPES.has(r.event_type)))
      .map((r) => {
        if (level !== 'technical') return { ...r };
        const { activity, commentaryRole, ...rest } = r;
        return rest;
      });
    const page = (items, hasOlder) => ({
      ok: true,
      items,
      nextCursor: hasOlder && items.length ? enc(level, group, key(items[0])) : null,
      afterCursor: enc(level, group, items.length ? key(items.at(-1)) : (cursor ? JSON.parse(cursor).k : [0, ''])),
    });
    if (!cursor) {
      const items = view.slice(-limit);
      return page(items, view.length > items.length);
    }
    const c = JSON.parse(cursor);
    if (c.epoch !== epoch || c.level !== level || c.group !== group) return { ok: false, reason: 'invalid_cursor', status: 400 };
    if (direction === 'before') {
      const older = view.filter((r) => cmpKey(key(r), c.k) < 0);
      const items = older.slice(-limit);
      return page(items, older.length > items.length);
    }
    const items = view.filter((r) => cmpKey(key(r), c.k) > 0).slice(0, limit);
    return { ...page(items, false), nextCursor: null };
  }

  return {
    rows, reads, read, add,
    restartDashboard() { epoch += 1; },
    fail(res) { failWith = res; },
    heal() { failWith = null; },
    /** Reads answer only once the returned function is called (a slow Core). */
    slow() {
      let release;
      gate = new Promise((r) => { release = r; });
      return () => { gate = null; release(); };
    },
    // Claude-shaped rows
    deliver: (g, c4Id, extra = {}) => add(g, 'deliver', { summary: 'deliver', metadata: { v: 1, decision: 'deliver', pasted_at: clock.now(), conversation_id: c4Id, ...extra } }),
    prompt: (g) => add(g, 'user_prompt_submit', { summary: 'Prompt received', role: 'boundary' }),
    dequeue: (g) => add(g, 'input_dequeue', { role: 'boundary' }),
    text: (g, summary) => add(g, 'assistant_message', { summary, role: 'candidate' }),
    tool: (g, id, detail, name = 'Bash') => add(g, 'pre_tool_use', {
      summary: `${name}: ${detail}`, role: 'tool',
      metadata: { tool_name: name, tool_use_id: id, tool_detail: detail, detail_source: 'description' },
      activity: { kind: 'tool', label: { key: 'described', arg: detail }, status: 'running', start: true, duration: null },
    }),
    toolEnd: (g, id, detail, { failed = false, name = 'Bash' } = {}) => add(g, failed ? 'post_tool_failure' : 'post_tool_use', {
      summary: `${name}: ${detail}`,
      metadata: { tool_name: name, tool_use_id: id, tool_detail: detail, detail_source: 'description' },
      activity: { kind: 'tool', label: { key: 'described', arg: detail }, status: failed ? 'failed' : 'done', start: false, duration: 5 },
    }),
    stop: (g) => add(g, 'stop', { summary: 'Stop', role: 'boundary' }),
    interrupt: (g) => add(g, 'dashboard_interrupt', { role: 'boundary' }),
    noise: (g) => add(g, 'runtime_health:prompt_submit', { summary: 'prompt_submit' }),
  };
}

function setup({ activityConfig = { enabled: true }, env = {}, onGroupsReadDenied } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'om-se-'));
  const runsDir = path.join(home, 'runs');
  let t = Date.now();
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const core = fakeCore(clock);
  const sent = [];
  const warns = [];
  const a = createActivity({
    config: { activity: activityConfig }, env, now: clock.now, runsDir, homeDir: home, zylosDir: home,
    stepSource: 'events', readGroupEvents: core.read, warn: (...x) => warns.push(x.join(' ')), onGroupsReadDenied,
  });
  a.bindOrgWs(ORG, { lastSentType: null, lastSentAt: 0, trySend(f) { sent.push(JSON.parse(JSON.stringify(f))); return true; } });
  a.onWsOpen(ORG);
  const store = createRunStore({ dir: runsDir });
  let c4 = 100;
  function newRun(group = GA, conv = CONV, msgId = '7383920118271') {
    const reg = a.registerRun({ orgId: ORG, conversationId: conv, contextConversationId: conv, sourceMessageId: msgId, endpoint: conv });
    const id = ++c4;
    a.confirmRun(reg.runId, `${JSON.stringify({ ok: true, action: 'queued', id, sessionGroup: group })}\n`);
    return { runId: reg.runId, c4Id: id, run: a.attribution.getRun(reg.runId) };
  }
  /** One poll after the read interval: claims, timers, then the group reads. */
  async function poll() {
    await a.attribution.idle();          // let a read already in flight (confirmRun starts one) finish
    clock.advance(SESSION_EVENTS_POLL_MS);
    a.pollNow();                         // starts the reads that are due
    await a.attribution.idle();
    a.emitter.tick();
  }
  function replied(runId) {
    store.createClaim(runId, { state: 'delivered', kind: 'text' });
  }
  const titles = (run) => (run.events || []).filter((e) => e.kind === 'tool').map((e) => e.title);
  const thoughts = (run) => (run.events || []).filter((e) => e.kind === 'commentary').map((e) => e.text);
  const wire = () => JSON.stringify(sent);
  return { a, core, clock, sent, warns, store, newRun, poll, replied, titles, thoughts, wire };
}

test('step source: multi-session (or an unreadable mode) reads session events; single-session 1.x and 0.9.x keep the runtime log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-se-mode-'));
  assert.equal(resolveStepSource(dir), 'log', '0.9.x: no .zylos/config.json');
  fs.mkdirSync(path.join(dir, '.zylos'));
  const cfg = (v) => fs.writeFileSync(path.join(dir, '.zylos/config.json'), v);
  cfg(JSON.stringify({ runtime: 'claude' }));
  assert.equal(resolveStepSource(dir), 'log', '0.9.x / 1.x not migrated: no session_mode');
  cfg(JSON.stringify({ session_mode: 'single' }));
  assert.equal(resolveStepSource(dir), 'log');
  cfg(JSON.stringify({ session_mode: 'multi' }));
  assert.equal(resolveStepSource(dir), 'events');
  cfg('{not json');
  assert.equal(resolveStepSource(dir), 'events', 'fail closed: never the shared logs when the mode is unknown');

  const multi = createActivity({ config: { activity: { enabled: true } }, env: {}, homeDir: dir, zylosDir: dir, runsDir: path.join(dir, 'r1') });
  assert.equal(multi.collector, null, 'multi-session: no runtime-log collector at all');
  assert.match(multi.statsLine(), /steps=events/);
  cfg(JSON.stringify({ session_mode: 'single' }));
  const single = createActivity({ config: { activity: { enabled: true } }, env: {}, homeDir: dir, zylosDir: dir, runsDir: path.join(dir, 'r2') });
  assert.ok(single.collector, 'single-session: the runtime-log collector as before');
  assert.match(single.statsLine(), /steps=log/);
});

test('step source: a host switched to multi-session after openmax started shows status only for new runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-se-switch-'));
  fs.mkdirSync(path.join(dir, '.zylos'));
  fs.writeFileSync(path.join(dir, '.zylos/config.json'), JSON.stringify({ session_mode: 'single' }));
  const warns = [];
  const a = createActivity({ config: { activity: { enabled: true } }, env: {}, homeDir: dir, zylosDir: dir, runsDir: path.join(dir, 'r'), warn: (...x) => warns.push(x.join(' ')) });
  const before = a.registerRun({ orgId: ORG, conversationId: CONV, endpoint: CONV });
  assert.equal(a.attribution.getRun(before.runId).status_only, false);
  fs.writeFileSync(path.join(dir, '.zylos/config.json'), JSON.stringify({ session_mode: 'multi' }));
  const after = a.registerRun({ orgId: ORG, conversationId: CONV, endpoint: CONV });
  assert.equal(a.attribution.getRun(after.runId).status_only, true);
  assert.ok(warns.some((w) => /restart openmax/.test(w)));
});

test('isolation: tool steps of another session group never reach the run', async () => {
  const h = setup();
  const { core } = h;
  const { runId, c4Id, run } = h.newRun();
  // The other session works at the same time; its rows interleave with ours in event_seq.
  core.tool(GB, 'tb1', 'Other session: inspect a table');
  core.prompt(GA);
  core.deliver(GA, c4Id);
  core.toolEnd(GB, 'tb1', 'Other session: inspect a table');
  core.tool(GA, 'ta1', 'Read current message');
  core.tool(GB, 'tb2', 'Other session: check an install');
  core.toolEnd(GA, 'ta1', 'Read current message');
  await h.poll();
  core.toolEnd(GB, 'tb2', 'Other session: check an install');
  await h.poll();
  assert.deepEqual(h.titles(run), ['Read current message']);
  assert.equal(run.step_count, 1);
  assert.equal(run.session_group, GA);
  h.replied(runId);
  await h.poll();
  assert.equal(run.state, 'closed');
  assert.equal(h.sent.at(-1).payload.state, 'done');
  assert.doesNotMatch(h.wire(), /Other session/);
  assert.ok(core.reads.every((r) => r.group === GA), 'only the run\'s own session group is ever read');
});

test('isolation: commentary written by another session never reaches the run; its own does', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.text(GB, 'Other session thinking: relay this elsewhere.');
  core.tool(GB, 'tb1', 'Other session relay step');
  core.text(GA, 'Checking the pricing doc first.');
  core.text(GB, 'Other session thinking: private notes.');
  core.tool(GA, 'ta1', 'Read pricing doc');
  core.toolEnd(GA, 'ta1', 'Read pricing doc');
  core.tool(GB, 'tb2', 'Other session notes step');
  await h.poll();
  await h.poll();
  assert.deepEqual(h.thoughts(run), ['Checking the pricing doc first.']);
  assert.deepEqual(h.titles(run), ['Read pricing doc']);
  assert.doesNotMatch(h.wire(), /Other session/);
});

test('isolation: another session\'s thinking and tool step stay out of a run that only reads and replies', async () => {
  const h = setup();
  const { core } = h;
  const { runId, run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.text(GB, 'Other session thinking: nothing running.');
  core.tool(GB, 'tb1', 'Other session ack step');
  core.tool(GA, 'ta1', 'Read current message', 'Read');
  core.toolEnd(GA, 'ta1', 'Read current message', { name: 'Read' });
  core.toolEnd(GB, 'tb1', 'Other session ack step');
  await h.poll();
  h.replied(runId);
  core.stop(GA);
  await h.poll();
  assert.equal(run.state, 'closed');
  assert.deepEqual((run.events || []).map((e) => e.kind), ['tool']);
  assert.equal(run.events[0].category, 'read');
  assert.doesNotMatch(h.wire(), /Other session/);
});

test('anchoring: only rows after the message\'s own delivery count (earlier work of the same session is not the run\'s)', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  // The previous turn of this session, before the delivery.
  core.prompt(GA);
  core.text(GA, 'Old turn thinking');
  core.tool(GA, 'old1', 'Previous message work');
  core.toolEnd(GA, 'old1', 'Previous message work');
  core.stop(GA);
  await h.poll();
  assert.equal(run.state, 'queued', 'not delivered yet: waits');
  assert.equal((run.events || []).length, 0);
  // Now the delivery (Core records it after the prompt it caused).
  core.prompt(GA);
  core.noise(GA);
  core.deliver(GA, run.c4_id + 1000);       // another message's delivery: not ours
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Our work');
  await h.poll();
  assert.equal(run.state, 'active');
  assert.ok(Number.isFinite(run.exec_started_at));
  assert.deepEqual(h.titles(run), ['Our work']);
  assert.doesNotMatch(h.wire(), /Previous message work|Old turn thinking/);
});

test('anchoring: a prompt recorded after the delivery does not end the run\'s own turn', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.deliver(GA, run.c4_id);
  core.prompt(GA);        // the prompt of this very delivery, recorded just after it
  core.tool(GA, 'a1', 'Work');
  await h.poll();
  assert.equal(run.state, 'active');
  assert.equal(run._awaitNoReply, false);
  assert.deepEqual(h.titles(run), ['Work']);
});

test('anchoring: a delivery older than the first read (already in Core when the group is first read) is still found', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  for (let i = 0; i < 150; i++) core.noise(GA);        // technical-only rows push it off the newest page
  core.tool(GA, 'a1', 'Work after a burst');
  await h.poll();
  assert.equal(run.state, 'active');
  assert.deepEqual(h.titles(run), ['Work after a burst']);
});

test('one read per session group per interval, shared by its runs; plain only once a run is anchored; idle groups are not read', async () => {
  const h = setup();
  const { core } = h;
  const r1 = h.newRun();
  const r2 = h.newRun();
  await h.poll();
  assert.deepEqual(core.reads.map((r) => r.level), ['technical', 'technical'],
    'nothing delivered yet: only the delivery lookup — once at the first confirm (shared by the second), once per interval');
  core.reads.length = 0;
  core.prompt(GA);
  core.deliver(GA, r1.c4Id);
  core.deliver(GA, r2.c4Id);
  core.tool(GA, 'a1', 'First');
  await h.poll();
  assert.deepEqual(core.reads.map((r) => r.level), ['technical', 'plain']);
  core.reads.length = 0;
  await h.poll();
  assert.deepEqual(core.reads.map((r) => r.level), ['plain'], 'all anchored: one plain read per poll for both runs');
  // A poll inside the interval reads nothing.
  core.reads.length = 0;
  h.a.pollNow();
  await h.a.attribution.idle();
  assert.equal(core.reads.length, 0);
  // Both runs answered and their turn ended: the group is no longer read.
  h.replied(r1.runId);
  h.replied(r2.runId);
  core.stop(GA);
  await h.poll();
  await h.poll();
  core.reads.length = 0;
  await h.poll();
  await h.poll();
  assert.equal(core.reads.length, 0, 'no open run: zero reads');
});

test('two messages in one session group: the earliest unanswered run takes the steps; after its reply the next one does', async () => {
  const h = setup();
  const { core } = h;
  const r1 = h.newRun(GA, CONV, '1');
  const r2 = h.newRun(GA, CONV, '2');
  core.prompt(GA);
  core.deliver(GA, r1.c4Id);
  core.deliver(GA, r2.c4Id);
  core.tool(GA, 'a1', 'For the first');
  await h.poll();
  h.replied(r1.runId);
  await h.poll();
  core.tool(GA, 'a2', 'For the second');
  await h.poll();
  assert.deepEqual(h.titles(r1.run), ['For the first']);
  assert.deepEqual(h.titles(r2.run), ['For the second']);
});

test('a message delivered while the session works on another is queued behind it: it starts at the next input', async () => {
  const h = setup();
  const { core } = h;
  const r1 = h.newRun(GA, CONV, '1');
  core.prompt(GA);
  core.deliver(GA, r1.c4Id);
  core.tool(GA, 'a1', 'Long work');
  await h.poll();
  h.clock.advance(10_000);
  const r2 = h.newRun(GA, CONV, '2');
  core.deliver(GA, r2.c4Id);
  core.toolEnd(GA, 'a1', 'Long work');
  await h.poll();
  h.replied(r1.runId);
  await h.poll();
  core.stop(GA);
  await h.poll();
  assert.equal(r1.run.state, 'closed');
  assert.equal(r2.run.state, 'active', 'waiting for its turn, not ended');
  core.dequeue(GA);
  core.tool(GA, 'b1', 'Second message work');
  await h.poll();
  assert.deepEqual(h.titles(r2.run), ['Second message work']);
  assert.equal(r2.run._awaitNoReply, false);
});

test('turn end: an answered run closes done; an unanswered one gets the no-reply grace, then done / no_reply', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Work');
  core.toolEnd(GA, 'a1', 'Work');
  core.stop(GA);
  await h.poll();
  assert.equal(run._awaitNoReply, true);
  assert.notEqual(run.state, 'closed');
  h.clock.advance(NO_REPLY_GRACE_MS);
  await h.poll();
  assert.equal(run.state, 'closed');
  assert.equal(h.sent.at(-1).payload.state, 'done');
  assert.equal(run.reason, 'no_reply');
});

test('continuation: steps after the reply in the same turn open a held continuation run', async () => {
  const h = setup();
  const { core } = h;
  const { runId, run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Acknowledge');
  core.toolEnd(GA, 'a1', 'Acknowledge');
  await h.poll();
  h.replied(runId);
  await h.poll();
  assert.equal(run.state, 'closed');
  core.tool(GA, 'a2', 'Keep working after the ack');
  await h.poll();
  const cont = [...h.a.attribution.runs.values()].find((r) => r.continues === runId);
  assert.ok(cont, 'a continuation of the answered run');
  assert.deepEqual(h.titles(cont), ['Keep working after the ack']);
  assert.equal(cont.session_group, GA);
  core.stop(GA);
  await h.poll();
  assert.equal(cont.state, 'closed');
  assert.equal(cont.discarded, true, 'ended unanswered while held: dropped, no orphan card');
});

test('stop / stop all (dashboard_interrupt) ends the turn\'s unanswered runs at once as interrupted (#499)', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Work');
  await h.poll();
  core.interrupt(GA);
  await h.poll();
  assert.equal(run.state, 'closed');
  assert.equal(run.reason, 'interrupted');
  assert.equal(h.sent.at(-1).payload.state, 'failed');
});

test('a restart lifecycle event ends the turn\'s runs failed / runtime_restarted; an answered one done', async () => {
  for (const type of ['crash_detected', 'no_response_restart', 'reclaim_done', 'session_end']) {
    const h = setup();
    const { core } = h;
    const r1 = h.newRun(GA, CONV, '1');
    const r2 = h.newRun(GA, CONV, '2');
    core.prompt(GA);
    core.deliver(GA, r1.c4Id);
    core.deliver(GA, r2.c4Id);
    core.tool(GA, 'a1', 'Work');
    await h.poll();
    h.store.createClaim(r1.runId, { state: 'pending' });
    await h.poll();
    core.add(GA, type, { summary: type });
    await h.poll();
    assert.equal(r1.run.state, 'closed', type);
    assert.equal(r1.run.reason, null, `${type}: answered → done`);
    assert.equal(r2.run.state, 'closed', type);
    assert.equal(r2.run.reason, 'runtime_restarted', type);
  }
});

/** [terminal state, end reason] of a run, and its terminal frames on the wire. */
const ending = (r) => [r.run.state === 'closed' ? r.run._terminalState : 'open', r.run.reason ?? null];
const terminalFrames = (h, r) => h.sent.filter((f) => f.payload?.run_id === r.runId && ['done', 'failed'].includes(f.payload.state));

test('a restart lifecycle event ends the group\'s runs waiting for their no-reply grace failed / interrupted at once; other groups untouched', async () => {
  const h = setup();
  const { core } = h;
  const waiting = h.newRun(GA, CONV, '1');
  const running = h.newRun(GA, CONV, '2');
  const other = h.newRun(GB, '019f0000-aaaa-7bbb-8ccc-00000000000b', '3');
  core.prompt(GB);
  core.deliver(GB, other.c4Id);
  core.tool(GB, 'b1', 'Other group work');
  core.stop(GB);                          // waits for its grace in another group
  core.prompt(GA);
  core.deliver(GA, waiting.c4Id);
  core.tool(GA, 'w1', 'Waiting work');
  core.stop(GA);                          // its turn ended unanswered
  h.clock.advance(10_000);
  core.prompt(GA);
  core.deliver(GA, running.c4Id);
  core.tool(GA, 'r1', 'Running work');
  await h.poll();
  await h.poll();
  assert.equal(waiting.run._awaitNoReply, true);
  assert.equal(other.run._awaitNoReply, true);
  core.add(GA, 'manual_restart_done', { summary: 'manual_restart_done' });
  await h.poll();
  assert.deepEqual(ending(waiting), ['failed', 'interrupted']);
  assert.deepEqual(ending(running), ['failed', 'runtime_restarted'], 'the running turn keeps runtime_restarted');
  assert.deepEqual(ending(other), ['open', null], 'another group: untouched');
  h.clock.advance(NO_REPLY_GRACE_MS);
  await h.poll();
  assert.equal(terminalFrames(h, waiting).length, 1, 'no later done / no_reply');
  assert.deepEqual(ending(other), ['done', 'no_reply'], 'the other group keeps its grace');
});

test('three long tasks in a row, then stop all, then a restart: all three end interrupted, never done / no_reply', async () => {
  // With the stop recorded (dashboard_interrupt), and without it (only the restart is seen).
  for (const withStop of [true, false]) {
    const h = setup();
    const { core } = h;
    const runs = ['1', '2', '3'].map((m) => h.newRun(GA, CONV, m));
    for (const [i, r] of runs.entries()) {
      if (i === 0) core.prompt(GA);
      else core.dequeue(GA);              // the next message cuts the turn before
      core.deliver(GA, r.c4Id);
      core.tool(GA, `t${i}`, `Long task ${i + 1}`);
      h.clock.advance(10_000);
      await h.poll();
    }
    const label = `with stop: ${withStop}`;
    assert.equal(runs[0].run._awaitNoReply, true, label);
    assert.equal(runs[1].run._awaitNoReply, true, label);
    assert.deepEqual(h.titles(runs[2].run), ['Long task 3'], label);
    if (withStop) {
      core.interrupt(GA);
      await h.poll();
      for (const r of runs) assert.deepEqual(ending(r), ['failed', 'interrupted'], `${label}: stopped at the stop`);
    } else {
      core.stop(GA);                      // the turn ends; no stop recorded
      await h.poll();
      for (const r of runs) assert.deepEqual(ending(r), ['open', null], label);
    }
    h.clock.advance(5_000);
    core.add(GA, 'manual_restart_done', { summary: 'manual_restart_done' });
    await h.poll();
    h.clock.advance(NO_REPLY_GRACE_MS + 30_000);
    await h.poll();
    for (const r of runs) {
      assert.deepEqual(ending(r), ['failed', 'interrupted'], label);
      assert.equal(terminalFrames(h, r).length, 1, `${label}: one terminal frame`);
    }
  }
});

test('restart: a run answered while waiting for its grace still ends done; runs not started yet keep their timers', async () => {
  for (const withStop of [false, true]) {
    const h = setup();
    const { core } = h;
    const answered = h.newRun(GA, CONV, '1');
    const queued = h.newRun(GA, CONV, '2');
    const undelivered = h.newRun(GA, CONV, '3');
    core.prompt(GA);
    core.deliver(GA, answered.c4Id);
    core.tool(GA, 'a1', 'Work');
    h.clock.advance(10_000);
    core.deliver(GA, queued.c4Id);        // delivered while the turn runs: queued in the runtime
    await h.poll();
    await h.poll();
    if (withStop) core.interrupt(GA);
    else core.stop(GA);
    await h.poll();
    const label = `with stop: ${withStop}`;
    assert.equal(queued.run._awaitStart, true, label);
    if (!withStop) {
      assert.equal(answered.run._awaitNoReply, true, label);
      h.replied(answered.runId);
      await h.poll();
      assert.deepEqual(ending(answered), ['done', null], `${label}: replied in its grace → done`);
    }
    core.add(GA, 'restart_done', { summary: 'restart_done' });
    await h.poll();
    assert.deepEqual(ending(queued), ['open', null], `${label}: delivered, not started → untouched`);
    assert.deepEqual(ending(undelivered), ['open', null], `${label}: never delivered → untouched`);
    if (!withStop) assert.equal(terminalFrames(h, answered).length, 1, label);
    // Their own timers still apply: the queued one's wait (stopped if a stop all reached it).
    h.clock.advance(NO_REPLY_GRACE_MS);
    await h.poll();
    assert.deepEqual(ending(queued), withStop ? ['failed', 'interrupted'] : ['done', 'no_reply'], label);
  }
});

test('timeouts: a message never delivered ends done / no_reply after QUEUED_NO_START; an idle started run ends interrupted', async () => {
  const h = setup();
  const { core } = h;
  const never = h.newRun(GA, CONV, '1');
  h.clock.advance(QUEUED_NO_START_TIMEOUT_MS);
  await h.poll();
  assert.equal(never.run.state, 'closed');
  assert.equal(never.run.reason, 'no_reply');

  const idle = h.newRun(GA, CONV, '2');
  core.prompt(GA);
  core.deliver(GA, idle.c4Id);
  core.tool(GA, 'a1', 'Hangs');
  await h.poll();
  assert.equal(idle.run.state, 'active');
  h.clock.advance(ACTIVE_IDLE_TIMEOUT_MS);
  await h.poll();
  assert.equal(idle.run.state, 'closed');
  assert.equal(idle.run.reason, 'interrupted');
});

test('fail closed: 401 / 403 / 404 / other 4xx / unknown shape → status only for good, no steps, read retried with backoff', async () => {
  for (const res of [
    { ok: false, reason: 'forbidden', status: 401 },
    { ok: false, reason: 'forbidden', status: 403 },
    { ok: false, reason: 'forbidden' },
    { ok: false, reason: 'not_found', status: 404 },
    { ok: false, reason: 'http_400', status: 400 },
    { ok: false, reason: 'unknown_shape', status: 200 },
  ]) {
    const h = setup();
    const { core } = h;
    const { runId, run } = h.newRun();
    core.prompt(GA);
    core.deliver(GA, run.c4_id);
    core.tool(GA, 'a1', 'Secret work title');
    core.fail(res);
    await h.poll();
    const label = res.reason + (res.status || '');
    assert.equal(run.status_only, true, label);
    assert.equal((run.events || []).length, 0, label);
    assert.ok(h.warns.some((w) => /status only/.test(w)), label);
    // Backoff: the next read waits longer than one interval.
    const n = core.reads.length;
    h.clock.advance(SESSION_EVENTS_POLL_MS);
    h.a.pollNow();
    await h.a.attribution.idle();
    assert.ok(core.reads.length - n <= 1, label);
    // Reads recover: the run stays status only (fail closed), and still ends on its reply.
    core.heal();
    h.clock.advance(60_000);
    await h.poll();
    await h.poll();
    assert.equal((run.events || []).length, 0, `${label}: no steps after recovery either`);
    h.replied(runId);
    await h.poll();
    assert.equal(run.state, 'closed', label);
    assert.equal(h.sent.at(-1).payload.state, 'done', label);
    assert.doesNotMatch(h.wire(), /Secret work title/, label);
    assert.equal(JSON.stringify(h.sent.at(-1).payload.steps || []), '[]', label);
  }
});

test('a slow or passing failure (timeout, unreachable, 5xx, throw) shows nothing new while it lasts, never the runtime logs; the next good read goes on from the same row', async () => {
  for (const res of [
    { ok: false, reason: 'timeout' },
    { ok: false, reason: 'unreachable' },
    { ok: false, reason: 'http_503', status: 503 },
    () => { throw new Error('socket hang up'); },
  ]) {
    const h = setup();
    const { core } = h;
    const { runId, run } = h.newRun();
    core.prompt(GA);
    core.deliver(GA, run.c4_id);
    core.tool(GA, 'a1', 'First step');
    await h.poll();
    assert.deepEqual(h.titles(run), ['First step']);
    core.tool(GA, 'a2', 'Second step');
    core.tool(GB, 'b1', 'Other session step');
    core.fail(res);
    await h.poll();
    const label = typeof res === 'function' ? 'throws' : res.reason;
    assert.equal(run.status_only, false, label);
    assert.deepEqual(h.titles(run), ['First step'], `${label}: nothing new while reads fail`);
    assert.ok(h.warns.some((w) => /no new steps until a read succeeds/.test(w)), label);
    // Backoff.
    const n = core.reads.length;
    h.clock.advance(SESSION_EVENTS_POLL_MS);
    h.a.pollNow();
    await h.a.attribution.idle();
    assert.ok(core.reads.length - n <= 1, label);
    core.heal();
    h.clock.advance(60_000);
    await h.poll();
    assert.deepEqual(h.titles(run), ['First step', 'Second step'], `${label}: the cursor was kept`);
    h.replied(runId);
    core.stop(GA);
    await h.poll();
    assert.equal(run.state, 'closed', label);
    assert.doesNotMatch(h.wire(), /Other session step/, label);
  }
});

test('a read still in flight is never doubled: the group\'s next polls are skipped until it ends', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  await h.a.attribution.idle();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Own step');
  // Core answers slowly: the next read hangs until released.
  const release = core.slow();
  h.clock.advance(SESSION_EVENTS_POLL_MS);
  h.a.pollNow();
  const reads = core.reads.length;
  assert.ok(reads > 0);
  for (let i = 0; i < 5; i++) {
    h.clock.advance(SESSION_EVENTS_POLL_MS);
    h.a.pollNow();                   // the service's poll tick
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(core.reads.length, reads, 'one read in flight, the polls meanwhile skipped');
  assert.match(h.a.statsLine(), /group_read_busy=5/);
  release();
  await h.a.attribution.idle();
  h.clock.advance(SESSION_EVENTS_POLL_MS);
  await h.poll();
  assert.deepEqual(h.titles(run), ['Own step'], 'after the slow read, reading goes on');
});

test('fail closed: a run whose group cannot be read is not ended by the 5-minute no-start rule; its reply ends it', async () => {
  const h = setup();
  const { core } = h;
  core.fail({ ok: false, reason: 'forbidden', status: 403 });
  const { runId, run } = h.newRun();
  await h.poll();
  h.clock.advance(QUEUED_NO_START_TIMEOUT_MS + 1000);
  await h.poll();
  assert.notEqual(run.state, 'closed', 'still being worked on, as far as anyone can tell');
  h.replied(runId);
  await h.poll();
  assert.equal(run.state, 'closed');
  assert.equal(run.reason, null);
  // Never answered: done / no_reply after ACTIVE_IDLE_TIMEOUT_MS.
  const lost = h.newRun(GA, CONV, '9');
  h.clock.advance(ACTIVE_IDLE_TIMEOUT_MS);
  await h.poll();
  assert.equal(lost.run.state, 'closed');
  assert.equal(lost.run.reason, 'no_reply');
});

test('fail closed: a C4 answer without a session group → status only, nothing read', async () => {
  const h = setup();
  const reg = h.a.registerRun({ orgId: ORG, conversationId: CONV, endpoint: CONV });
  h.a.confirmRun(reg.runId, '{"ok":true,"id":5}\n');
  await h.poll();
  assert.equal(h.store.readRun(reg.runId).status_only, true);
  assert.equal(h.store.readRun(reg.runId).status_only_reason, 'no_session_group');
  assert.equal(h.core.reads.length, 0);
});

test('cursor invalidation (Dashboard restart): the stream is read again past the anchor and rows are not handled twice', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Before restart');
  core.toolEnd(GA, 'a1', 'Before restart');
  await h.poll();
  core.restartDashboard();
  core.tool(GA, 'a2', 'After restart');
  await h.poll();
  core.tool(GA, 'a3', 'Later');
  await h.poll();
  assert.deepEqual(h.titles(run), ['Before restart', 'After restart', 'Later']);
  assert.equal(run.step_count, 3);
  assert.equal(run.status_only, false, 'an invalidated cursor is not an error');
  assert.match(h.a.statsLine(), /group_reanchored=1/);
});

test('cursor invalidation while waiting for the delivery: the delivery is still found', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  await h.poll();
  core.restartDashboard();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Work');
  await h.poll();
  assert.equal(run.state, 'active');
  assert.deepEqual(h.titles(run), ['Work']);
});

test('subagent rows and wait / poll calls are not steps; a failed tool ends as error', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.add(GA, 'pre_tool_use', {
    metadata: { tool_name: 'Bash', tool_use_id: 'sub1', tool_detail: 'Subagent command', detail_source: 'description', agent_id: 'a01' },
    activity: { kind: 'tool', label: { key: 'described', arg: 'Subagent command' }, status: 'running', start: true, duration: null }, role: 'tool',
  });
  core.add(GA, 'pre_tool_use', {
    metadata: { tool_name: 'TaskOutput', tool_use_id: 'w1' },
    activity: { kind: 'tool', label: { key: 'tool' }, status: 'running', start: true, duration: null }, role: 'tool',
  });
  core.tool(GA, 'a1', 'Breaks');
  core.toolEnd(GA, 'a1', 'Breaks', { failed: true });
  await h.poll();
  assert.deepEqual(h.titles(run), ['Breaks']);
  assert.equal(run.events[0].error, true);
  assert.doesNotMatch(h.wire(), /Subagent command/);
});

test('commentary shows only before a step of the same turn (as Core\'s own page): a final text with no step after it is not shown', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.text(GA, 'Looking it up.');
  core.tool(GA, 'a1', 'Look up');
  core.toolEnd(GA, 'a1', 'Look up');
  core.text(GA, 'Here is the final answer text.');
  core.stop(GA);
  await h.poll();
  assert.deepEqual(h.thoughts(run), ['Looking it up.']);
});

test('classifyEventTool: Core\'s tool detail gives the log path\'s categories, titles and objects', () => {
  const row = (tool_name, tool_detail, extra = {}) => ({ metadata: { tool_name, tool_detail, ...extra } });
  assert.deepEqual(classifyEventTool(row('Bash', 'List files', { detail_source: 'description' })), { category: 'command', signals: classifyEventTool(row('Bash', 'List files', { detail_source: 'description' })).signals, title: 'List files' });
  assert.equal(classifyEventTool(row('Bash', 'rm -rf /secret', { detail_source: 'command' })).title, undefined, 'only the agent\'s own description is a title');
  assert.equal(classifyEventTool(row('Read', 'src/lib/confirm-params.js')).object, 'confirm-params.js');
  assert.equal(classifyEventTool(row('Read', 'src/lib/confirm-params.js')).category, 'read');
  assert.equal(classifyEventTool(row('Edit', 'workspace/x/build.py')).category, 'edit');
  assert.equal(classifyEventTool(row('WebFetch', 'docs.composio.dev/toolkits/outlook')).object, 'docs.composio.dev');
  assert.equal(classifyEventTool(row('WebSearch', '"error 105001"')).category, 'search_web');
  assert.equal(classifyEventTool(row('Skill', 'openmax-product-faq')).category, 'kb');
  assert.equal(classifyEventTool(row('Agent', 'Fix findings')).title, 'Fix findings');
  assert.equal(classifyEventTool(row('TaskOutput', '')).category, 'waiting');
  assert.equal(classifyEventTool({ metadata: { tool_name: 'apply_patch' }, activity: { label: { key: 'edit', arg: 'src/a/b.js' } } }).object, 'b.js');
});

test('no groups.read grant: only explicit activity notifies, once even across groups and retries', async () => {
  for (const [activityConfig, env, expected] of [
    [{}, {}, 0],
    [{ enabled: true }, {}, 1],
    [{}, { OPENMAX_ACTIVITY: 'on' }, 1],
  ]) {
    let denied = 0;
    const h = setup({ activityConfig, env, onGroupsReadDenied: () => { denied += 1; } });
    h.core.fail(NO_GRANT);
    const runs = [h.newRun(GA, CONV, '1'), h.newRun(GB, CONV, '2')];
    await h.poll();
    const reads = h.core.reads.length;
    h.clock.advance(SESSION_EVENTS_POLL_MS * 4);
    await h.poll();
    assert.ok(h.core.reads.length > reads, 'retried the failed reads');
    assert.equal(denied, expected);
    assert.match(h.a.statsLine(), /group_read_errors=\{forbidden:[1-9]\d*\}/);
    for (const { runId } of runs) {
      const saved = h.store.readRun(runId);
      assert.equal(saved.status_only, true);
      assert.equal(saved.status_only_reason, 'access_denied');
      h.replied(runId);
    }
    await h.poll();
    for (const { runId } of runs) {
      const frames = h.sent.filter((f) => f.payload.run_id === runId);
      assert.ok(frames.some((f) => f.payload.state === 'queued'), 'queued frame');
      assert.equal(frames.at(-1).payload.state, 'done');
      assert.ok(frames.every((f) => !f.payload.events?.length), 'status frames have no steps');
    }
  }
});

test('read failures other than 403 API_NOT_ALLOWED never notify or get the exemption', async () => {
  for (const res of [
    { ok: false, reason: 'forbidden', status: 403, code: 'CROSS_CHANNEL_FORBIDDEN' },
    { ok: false, reason: 'forbidden', status: 403 },
    { ok: false, reason: 'forbidden', status: 401 },
    { ok: false, reason: 'forbidden' },
    { ok: false, reason: 'not_found', status: 404 },
    { ok: false, reason: 'http_500', status: 500 },
    { ok: false, reason: 'unknown_shape', status: 200 },
  ]) {
    let calls = 0;
    const o = setup({ onGroupsReadDenied: () => { calls += 1; } });
    o.core.fail(res);
    const { runId } = o.newRun();
    await o.poll();
    assert.equal(calls, 0, JSON.stringify(res));
    if (res.status !== 500) {
      const saved = o.store.readRun(runId);
      assert.equal(saved.status_only, true);
      assert.equal(saved.status_only_reason, res.reason);
    }
  }
});

test('reads stay small: a stream starts from the 20 newest rows (back only as far as the run), then reads only after its cursor', async () => {
  const h = setup();
  const { core, clock } = h;
  // A busy group: lots of history before the message.
  for (let i = 0; i < 300; i++) core.noise(GA);
  clock.advance(10_000);
  for (let i = 0; i < 30; i++) core.noise(GA);   // newer than the run's creation minus the lag
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 'a1', 'Own step');
  await h.poll();
  await h.poll();
  core.tool(GA, 'a2', 'Next step');
  await h.poll();
  assert.deepEqual(h.titles(run), ['Own step', 'Next step']);
  const starts = core.reads.filter((r) => !r.cursor);
  assert.ok(starts.length >= 1);
  for (const r of starts) assert.equal(r.limit, 20, 'a start read asks for 20 rows');
  const back = core.reads.filter((r) => r.direction === 'before');
  for (const r of back) assert.equal(r.limit, 20);
  assert.ok(back.filter((r) => r.level === 'technical').length <= 1,
    'paging back stops once the rows reach the run: the 300 older rows are never read');
  const rest = core.reads.slice(core.reads.indexOf(starts.at(-1)) + 1).filter((r) => r.direction !== 'before');
  assert.ok(rest.length >= 2);
  for (const r of rest) assert.deepEqual([r.cursor, r.direction], [true, 'after'], 'after the start: only rows after the cursor');
});


test('a multi-page read that fails on a later page moves no cursor: no row of the earlier pages is lost', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.tool(GA, 's0', 'Step 0');
  await h.poll();
  await h.poll();
  assert.deepEqual(h.titles(run), ['Step 0']);
  // 130 rows after the cursor: two pages of 100; the second fails once.
  for (let i = 1; i <= 65; i++) {
    core.tool(GA, `s${i}`, `Step ${i}`);
    core.toolEnd(GA, `s${i}`, `Step ${i}`);
  }
  let pages = 0;
  core.fail(({ level, direction }) => {
    if (level !== 'plain' || direction !== 'after') return null;
    pages += 1;
    return pages === 2 ? { ok: false, reason: 'timeout' } : null;
  });
  await h.poll();
  assert.equal(pages, 2, 'the first page was read, the second failed');
  core.heal();
  h.clock.advance(60_000);
  await h.poll();
  const want = Array.from({ length: 66 }, (_, i) => `Step ${i}`);
  assert.deepEqual(h.titles(run), want, 'every row of both pages handled once, in order');
  assert.equal(run.status_only, false);
});

test('a plain read with no cursor whose read-back page fails moves no cursor and shows nothing; the next good read finds the run\'s delivery', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  // More than one 20-row start page after the delivery: the delivery is only reached by paging back.
  for (let i = 0; i < 30; i++) core.tool(GA, `t${i}`, `Step ${i}`);
  core.fail(({ level, direction, cursor }) => (
    level === 'plain' && direction === 'before' && cursor ? { ok: false, reason: 'timeout' } : null));
  await h.poll();
  await h.poll();
  assert.ok(core.reads.some((r) => r.level === 'plain' && r.direction === 'before'), 'the read-back page was tried');
  assert.deepEqual(h.titles(run), [], 'nothing shown while the page fails');
  assert.equal(run.state === 'closed', false);
  core.heal();
  h.clock.advance(60_000);
  await h.poll();
  await h.poll();
  assert.deepEqual(h.titles(run), Array.from({ length: 30 }, (_, i) => `Step ${i}`), 'every row after the delivery, once, in order');
  assert.equal(run.status_only, false);
});

test('a stop of group A does not touch group B\'s queued run that has no reply; it still ends by the no-reply rule', async () => {
  const h = setup();
  const { core } = h;
  const bRunning = h.newRun(GB, '019f0000-aaaa-7bbb-8ccc-00000000000b', '1');
  const bQueued = h.newRun(GB, '019f0000-aaaa-7bbb-8ccc-00000000000b', '2');
  const a = h.newRun(GA, CONV, '3');
  core.prompt(GB);
  core.deliver(GB, bRunning.c4Id);
  core.tool(GB, 'b1', 'B work');
  core.deliver(GB, bQueued.c4Id);       // queued behind B's running turn
  core.prompt(GA);
  core.deliver(GA, a.c4Id);
  core.tool(GA, 'a1', 'A work');
  await h.poll();
  await h.poll();
  core.stop(GB);                         // B's turn ends unanswered: both runs wait / are queued
  await h.poll();
  core.interrupt(GA);
  await h.poll();
  assert.equal(a.run.state, 'closed');
  assert.equal(a.run.reason, 'interrupted');
  for (const r of [bRunning, bQueued]) assert.notEqual(r.run.state, 'closed', 'group B untouched by A\'s stop');
  h.clock.advance(NO_REPLY_GRACE_MS + 1000);
  await h.poll();
  assert.equal(bRunning.run.state, 'closed');
  assert.notEqual(bRunning.run.reason, 'interrupted');
  assert.equal(bQueued.run.reason === 'interrupted', false, 'B\'s queued run is never ended by A\'s stop');
});

test('a re-read after an invalidated cursor covers a backlog of up to 4 full pages; a larger one shows status only (explicit gap)', async () => {
  for (const [backlog, gap] of [[150, false], [700, true]]) {
    const h = setup();
    const { core } = h;
    const { run } = h.newRun();
    core.prompt(GA);
    core.deliver(GA, run.c4_id);
    core.tool(GA, 'a1', 'Before the restart');
    await h.poll();
    await h.poll();
    core.restartDashboard();
    core.tool(GA, 'a2', 'Right after the restart');
    for (let i = 0; i < backlog; i++) core.text(GA, `Thinking ${i}`);
    core.tool(GA, 'a3', 'Latest');
    await h.poll();
    const label = `backlog ${backlog}`;
    assert.equal(run.status_only, gap, label);
    if (gap) {
      assert.ok(h.warns.some((w) => /more rows than a re-read covers/.test(w)), label);
      assert.deepEqual(h.titles(run), ['Before the restart'], `${label}: nothing after the gap`);
    } else {
      assert.deepEqual(h.titles(run), ['Before the restart', 'Right after the restart', 'Latest'], label);
      const back = core.reads.filter((r) => r.direction === 'before' && r.level === 'plain');
      assert.ok(back.length >= 1 && back.length <= 4, label);
    }
  }
});

test('a Core event gap overrides a missing grant in either order and stays on disk', async () => {
  for (const grantFirst of [true, false]) {
    const h = setup();
    const { runId, c4Id } = h.newRun();
    h.core.prompt(GA);
    h.core.deliver(GA, c4Id);
    h.core.tool(GA, 'a1', 'Before gap');
    await h.poll();
    await h.poll();

    async function deny() {
      h.core.fail(NO_GRANT);
      await h.poll();
      h.core.heal();
    }

    if (grantFirst) {
      await deny();
      assert.equal(h.store.readRun(runId).status_only_reason, 'access_denied');
    }
    h.core.restartDashboard();
    for (let i = 0; i < 700; i++) h.core.text(GA, `Thinking ${i}`);
    await h.poll();
    assert.equal(h.store.readRun(runId).status_only_reason, 'gap');
    if (!grantFirst) await deny();
    assert.equal(h.store.readRun(runId).status_only_reason, 'gap');
  }
});

test('a continuation inherits and persists the parent run’s status-only reason', async () => {
  for (const [failure, expected] of [
    [NO_GRANT, 'access_denied'],
    [{ ok: false, reason: 'not_found', status: 404 }, 'not_found'],
  ]) {
    const h = setup();
    const { runId, c4Id } = h.newRun();
    h.core.prompt(GA);
    h.core.deliver(GA, c4Id);
    h.core.tool(GA, 'a1', 'Before reply');
    await h.poll();
    await h.poll();
    h.core.fail(failure);
    await h.poll();
    assert.equal(h.store.readRun(runId).status_only_reason, expected);
    h.core.heal();
    h.replied(runId);
    h.core.tool(GA, 'a2', 'After reply');
    await h.poll();
    const cont = [...h.a.attribution.runs.values()].find((run) => run.continues === runId);
    assert.ok(cont, 'created a continuation');
    const saved = h.store.readRun(cont.run_id);
    assert.equal(saved.status_only, true);
    assert.equal(saved.status_only_reason, expected);
  }
});

test('two session groups with open runs at once: each run gets only its own group\'s steps', async () => {
  const h = setup();
  const { core } = h;
  const a = h.newRun(GA, CONV, '1');
  const b = h.newRun(GB, '019f0000-aaaa-7bbb-8ccc-00000000000b', '2');
  core.prompt(GA);
  core.deliver(GA, a.c4Id);
  core.prompt(GB);
  core.deliver(GB, b.c4Id);
  core.tool(GA, 'a1', 'A one');
  core.tool(GB, 'b1', 'B one');
  core.text(GB, 'B thinks');
  core.tool(GB, 'b2', 'B two');
  core.text(GA, 'A thinks');
  core.tool(GA, 'a2', 'A two');
  await h.poll();
  await h.poll();
  assert.deepEqual(h.titles(a.run), ['A one', 'A two']);
  assert.deepEqual(h.titles(b.run), ['B one', 'B two']);
  assert.deepEqual(h.thoughts(a.run), ['A thinks']);
  assert.deepEqual(h.thoughts(b.run), ['B thinks']);
  // A stop in one group leaves the other group's run running.
  core.interrupt(GB);
  await h.poll();
  assert.equal(b.run.state, 'closed');
  assert.notEqual(a.run.state, 'closed');
});

test('another message\'s delivery and steps before the run\'s own delivery are not the run\'s', async () => {
  const h = setup();
  const { core } = h;
  const { run } = h.newRun();
  core.prompt(GA);
  core.deliver(GA, run.c4_id + 1000);     // another message of the same group, not tracked
  core.text(GA, 'Thinking about the other message');
  core.tool(GA, 'o1', 'Other message work');
  core.toolEnd(GA, 'o1', 'Other message work');
  core.stop(GA);
  core.prompt(GA);
  core.deliver(GA, run.c4_id);
  core.text(GA, 'Own thinking');
  core.tool(GA, 'a1', 'Own work');
  await h.poll();
  await h.poll();
  assert.deepEqual(h.titles(run), ['Own work']);
  assert.deepEqual(h.thoughts(run), ['Own thinking']);
  assert.doesNotMatch(h.wire(), /Other message work|Thinking about the other message/);
});

test('stop all: the group\'s unanswered runs in flight end interrupted (in the turn, in the no-reply wait, queued); replies end done; later runs and other groups untouched', async () => {
  for (const queuedReplies of [false, true]) {
    const h = setup();
    const { core } = h;
    const running = h.newRun(GA, CONV, '1');
    const waiting = h.newRun(GA, CONV, '2');
    const queued = h.newRun(GA, CONV, '3');
    const other = h.newRun(GB, '019f0000-aaaa-7bbb-8ccc-00000000000b', '4');
    core.prompt(GB);
    core.deliver(GB, other.c4Id);
    core.tool(GB, 'b1', 'Other group work');
    // `waiting`: its turn ended unanswered just before the stop (the runtime
    // logged the next prompt's dequeue before the interrupt).
    core.prompt(GA);
    core.deliver(GA, waiting.c4Id);
    core.tool(GA, 'w1', 'Waiting work');
    h.clock.advance(10_000);
    core.dequeue(GA);
    core.deliver(GA, running.c4Id);
    core.tool(GA, 'r1', 'Running work');
    h.clock.advance(10_000);
    core.deliver(GA, queued.c4Id);        // delivered while the turn runs: queued in the runtime
    await h.poll();
    await h.poll();
    assert.equal(waiting.run._awaitNoReply, true);
    assert.deepEqual(h.titles(running.run), ['Running work']);
    core.interrupt(GA);
    await h.poll();
    for (const r of [running, waiting]) {
      assert.equal(r.run.state, 'closed');
      assert.equal(r.run.reason, 'interrupted');
    }
    assert.notEqual(queued.run.state, 'closed', 'queued: the runtime still takes it after the stop');
    assert.notEqual(other.run.state, 'closed', 'another group: untouched');
    // A run delivered after the stop is not touched.
    const later = h.newRun(GA, CONV, '5');
    // The runtime takes the queued prompt, then the later one.
    h.clock.advance(10_000);
    core.prompt(GA);
    core.tool(GA, 'q1', 'Queued work');
    await h.poll();
    if (queuedReplies) h.replied(queued.runId);
    core.stop(GA);
    h.clock.advance(10_000);
    core.prompt(GA);
    core.deliver(GA, later.c4Id);
    core.tool(GA, 'l1', 'Later work');
    await h.poll();
    await h.poll();
    const label = `queued replies: ${queuedReplies}`;
    assert.equal(queued.run.state, 'closed', label);
    assert.equal(queued.run.reason, queuedReplies ? null : 'interrupted', label);
    assert.deepEqual(h.titles(later.run), ['Later work'], label);
    assert.notEqual(later.run.state, 'closed', label);
    h.replied(later.runId);
    core.stop(GA);
    await h.poll();
    assert.equal(later.run.state, 'closed', label);
    assert.notEqual(later.run.reason, 'interrupted', label);
  }
});

test('stop: a run still waiting in the runtime queue that never starts ends interrupted when its wait runs out', async () => {
  const h = setup();
  const { core } = h;
  const a = h.newRun(GA, CONV, '1');
  const q = h.newRun(GA, CONV, '2');
  core.prompt(GA);
  core.deliver(GA, a.c4Id);
  core.tool(GA, 'a1', 'Work');
  h.clock.advance(10_000);
  core.deliver(GA, q.c4Id);             // queued in the runtime behind the running turn
  await h.poll();
  await h.poll();
  core.interrupt(GA);
  await h.poll();
  assert.equal(a.run.reason, 'interrupted');
  assert.notEqual(q.run.state, 'closed');
  h.clock.advance(NO_REPLY_GRACE_MS);
  await h.poll();
  assert.equal(q.run.state, 'closed');
  assert.equal(q.run.reason, 'interrupted');
});

test('sandbox: the step source is always the session events (no host config there), never the runtime logs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-se-sbx-'));
  assert.equal(resolveStepSource(dir, { sandboxed: true }), 'events', 'no .zylos/config.json in the sandbox');
  fs.mkdirSync(path.join(dir, '.zylos'));
  fs.writeFileSync(path.join(dir, '.zylos/config.json'), JSON.stringify({ session_mode: 'single' }));
  assert.equal(resolveStepSource(dir, { sandboxed: true }), 'events');
  assert.equal(resolveStepSource(dir, { sandboxed: false }), 'log');
});

test('single-session host: an unreadable config at registration does not make runs status only (only a definite multi does)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-se-bad-'));
  fs.mkdirSync(path.join(dir, '.zylos'));
  const cfg = (v) => fs.writeFileSync(path.join(dir, '.zylos/config.json'), v);
  cfg(JSON.stringify({ session_mode: 'single' }));
  const a = createActivity({ config: { activity: { enabled: true } }, env: {}, homeDir: dir, zylosDir: dir, runsDir: path.join(dir, 'r') });
  assert.equal(a.stepSource, 'log');
  cfg('{being rewritten');
  const r1 = a.registerRun({ orgId: ORG, conversationId: CONV, endpoint: CONV });
  assert.equal(a.attribution.getRun(r1.runId).status_only, false);
  cfg(JSON.stringify({ session_mode: 'multi' }));
  const r2 = a.registerRun({ orgId: ORG, conversationId: CONV, endpoint: CONV });
  assert.equal(a.attribution.getRun(r2.runId).status_only, true);
});
