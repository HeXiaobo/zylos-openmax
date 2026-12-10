import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMarketSyncController, parseMarketSyncRequest, handleMarketSyncEvent, MARKET_SYNC_EVENT,
} from './market-sync.js';
import { MarketNotRunningError } from './market-supervisor.js';
import { classifySystemEvent } from './system-event-routing.js';

const SELF = 'm-self';

// runSync stub: each call returns a promise settled by the test.
function fakeRunSync() {
  const calls = [];
  const fn = (...args) => new Promise((resolve, reject) => {
    calls.push({ args, resolve, reject });
  });
  return { fn, calls };
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(overrides = {}) {
  const exec = fakeRunSync();
  const logs = [];
  const warns = [];
  const ctl = createMarketSyncController({
    runSync: exec.fn,
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    ...overrides,
  });
  return { ctl, exec, logs, warns };
}

beforeEach(() => { mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }); });
afterEach(() => { mock.timers.reset(); });

test('event is routed as a config update', () => {
  assert.equal(MARKET_SYNC_EVENT, 'agent.config.market_sync_requested');
  assert.equal(classifySystemEvent(MARKET_SYNC_EVENT), 'config_update');
});

test('parse: valid frame for self', () => {
  const r = parseMarketSyncRequest({ agent_member_id: SELF, request_id: 'r1', reason: 'hire', extra: { x: 1 } }, SELF);
  assert.deepEqual(r, { ok: true, requestId: 'r1', reason: 'hire' });
});

test('parse: other agent, missing member id, bad request id are rejected', () => {
  assert.equal(parseMarketSyncRequest({ agent_member_id: 'other', request_id: 'r1' }, SELF).ok, false);
  assert.equal(parseMarketSyncRequest({ request_id: 'r1' }, SELF).ok, false);
  assert.equal(parseMarketSyncRequest({ agent_member_id: SELF, request_id: '' }, SELF).ok, false);
  assert.equal(parseMarketSyncRequest({ agent_member_id: SELF, request_id: 7 }, SELF).ok, false);
  assert.equal(parseMarketSyncRequest({ agent_member_id: SELF, request_id: 'r1' }, '').ok, false);
  assert.equal(parseMarketSyncRequest(null, SELF).ok, false);
});

test('parse: unknown reason is not passed through', () => {
  const r = parseMarketSyncRequest({ agent_member_id: SELF, request_id: 'r1', reason: 'rm -rf /' }, SELF);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'unknown');
});

test('runSync is required', () => {
  assert.throws(() => createMarketSyncController({}), /runSync is required/);
});

test('a request calls runSync once with no arguments', async () => {
  const { ctl, exec } = setup();
  assert.equal(ctl.request('r1', { reason: 'hire' }), 'started');
  assert.equal(exec.calls.length, 1);
  assert.deepEqual(exec.calls[0].args, []);
});

test('frame contents never reach runSync', async () => {
  const { ctl, exec } = setup();
  const data = { agent_member_id: SELF, request_id: '--wait 0; touch /tmp/x', reason: 'update', changed_by: '$(id)', cmd: 'x' };
  assert.equal(parseMarketSyncRequest(data, SELF).ok, false);
  const parsed = parseMarketSyncRequest({ ...data, request_id: 'ok-1' }, SELF);
  ctl.request(parsed.requestId, { reason: parsed.reason });
  ctl.request(data.request_id, { reason: data.reason });
  exec.calls[0].resolve({ ok: true });
  await flush();
  assert.equal(exec.calls.length, 2);
  for (const c of exec.calls) assert.deepEqual(c.args, []);
});

test('dedupe by request id', async () => {
  const { ctl, exec } = setup();
  assert.equal(ctl.request('r1'), 'started');
  exec.calls[0].resolve({ ok: true });
  await flush();
  mock.timers.tick(5000);
  assert.equal(ctl.request('r1'), 'duplicate');
  assert.equal(exec.calls.length, 1);
});

test('dedupe memory expires after 10 minutes', async () => {
  const { ctl, exec } = setup();
  ctl.request('r1');
  exec.calls[0].resolve({ ok: true });
  await flush();
  mock.timers.tick(10 * 60 * 1000 + 1);
  assert.equal(ctl.request('r1'), 'started');
});

test('dedupe memory is bounded to 256 ids', async () => {
  const { ctl, exec } = setup();
  for (let i = 0; i < 257; i++) ctl.request(`r${i}`);
  // r0 was evicted; r256 is still remembered.
  assert.equal(ctl.request('r256'), 'duplicate');
  assert.notEqual(ctl.request('r0'), 'duplicate');
  assert.equal(exec.calls.length, 1);
});

test('coalescing: requests during a run queue exactly one follow-up', async () => {
  const { ctl, exec } = setup();
  assert.equal(ctl.request('a'), 'started');
  assert.equal(ctl.request('b'), 'queued');
  assert.equal(ctl.request('c'), 'coalesced');
  assert.equal(exec.calls.length, 1);
  exec.calls[0].resolve({ ok: true });
  await flush();
  assert.equal(exec.calls.length, 2, 'follow-up starts when the run ends');
  exec.calls[1].resolve({ ok: true });
  await flush();
  mock.timers.tick(5000);
  await flush();
  assert.equal(exec.calls.length, 2, 'no further runs');
});

test('coalescing: request within 2 s after a run starts at the end of the window', async () => {
  const { ctl, exec } = setup();
  ctl.request('a');
  exec.calls[0].resolve({ ok: true });
  await flush();
  mock.timers.tick(500);
  assert.equal(ctl.request('b'), 'queued');
  assert.equal(ctl.request('c'), 'coalesced');
  assert.equal(exec.calls.length, 1);
  mock.timers.tick(1499);
  await flush();
  assert.equal(exec.calls.length, 1);
  mock.timers.tick(1);
  await flush();
  assert.equal(exec.calls.length, 2);
});

test('coalescing: request after the 2 s window runs immediately', async () => {
  const { ctl, exec } = setup();
  ctl.request('a');
  exec.calls[0].resolve({ ok: true });
  await flush();
  mock.timers.tick(2000);
  await flush();
  assert.equal(ctl.request('b'), 'started');
  assert.equal(exec.calls.length, 2);
});

test('success logs info; module not running and failures warn', async () => {
  const { ctl, exec, logs, warns } = setup();
  ctl.request('a');
  exec.calls[0].resolve({ ok: true });
  await flush();
  assert.ok(logs.some((l) => /request=a .*done/.test(l)));
  assert.equal(warns.length, 0);
  mock.timers.tick(2000);
  ctl.request('b');
  exec.calls[1].reject(new MarketNotRunningError());
  await flush();
  assert.equal(warns.length, 1);
  assert.match(warns[0], /not running/);
  mock.timers.tick(2000);
  ctl.request('c');
  exec.calls[2].reject(new Error('market sync timed out after 60000 ms'));
  await flush();
  assert.equal(warns.length, 2);
  assert.match(warns[1], /failed \(market sync timed out/);
});

test('the controller keeps working after a failed run', async () => {
  const { ctl, exec } = setup();
  ctl.request('a');
  ctl.request('b');
  exec.calls[0].reject(new MarketNotRunningError());
  await flush();
  assert.equal(exec.calls.length, 2, 'queued follow-up still runs');
});

test('a throwing runSync never escapes request()', async () => {
  const { ctl, warns } = setup({ runSync: () => { throw new Error('sync throw'); } });
  assert.doesNotThrow(() => ctl.request('a'));
  await flush();
  assert.match(warns[0], /sync throw/);
});

test('synthetic reconnect ids are never deduped', async () => {
  const { ctl, exec } = setup();
  assert.equal(ctl.requestResync('ws-open'), 'started');
  exec.calls[0].resolve({ ok: true });
  await flush();
  mock.timers.tick(2000);
  assert.equal(ctl.requestResync('ws-open'), 'started');
  assert.equal(exec.calls.length, 2);
});

test('handler: other-agent frame is ignored, own frame runs once', async () => {
  const { ctl, exec, warns } = setup();
  handleMarketSyncEvent({ agent_member_id: 'other', request_id: 'r1' }, { selfMemberId: SELF, controller: ctl, slug: 'o', warn: (m) => warns.push(m) });
  handleMarketSyncEvent({ request_id: 'r1' }, { selfMemberId: SELF, controller: ctl, slug: 'o', warn: (m) => warns.push(m) });
  assert.equal(exec.calls.length, 0);
  assert.equal(warns.length, 2);
  handleMarketSyncEvent({ agent_member_id: SELF, request_id: 'r1', reason: 'hire' }, { selfMemberId: SELF, controller: ctl, slug: 'o' });
  handleMarketSyncEvent({ agent_member_id: SELF, request_id: 'r1', reason: 'hire' }, { selfMemberId: SELF, controller: ctl, slug: 'o' });
  assert.equal(exec.calls.length, 1);
});
