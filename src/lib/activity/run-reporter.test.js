import { setImmediate as settle } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunReporter } from './run-reporter.js';

const orgId = 'org';
const httpError = (status, extras) => Object.assign(new Error('Request failed'), { status }, extras);

function fixture(t, api, initial = []) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const runs = [...initial];
  const saved = new Map();
  const unsupported = [];
  const reporter = createRunReporter({
    api,
    runs: () => runs.values(),
    persist(run) {
      saved.set(run.run_id, structuredClone(Object.fromEntries(Object.entries(run).filter(([key]) => !key.startsWith('_')))));
    },
    now: Date.now,
    warn() {},
    onUnsupported(org) { unsupported.push(org); },
    redeclare: api.redeclare,
  });
  t.after(() => reporter.stop());

  function add(fields = {}) {
    const run = {
      run_id: 'local-' + runs.length, reporting_mode: 'events',
      org_id: orgId, created_at: Date.now(), state: 'queued', conversation_id: 'destination',
      ...fields,
    };
    runs.push(run);
    return run;
  }

  async function advance(ms) {
    t.mock.timers.tick(ms);
    await settle();
  }
  return { reporter, add, advance, saved, unsupported };
}

test('queues nothing in queued and starts on the first tool using its category', async (t) => {
  const reports = [];
  const { reporter, add, advance, saved } = fixture(t, {
    resolve: async () => 'backend',
    report: async (organization, events) => {
      reports.push({ organization, events });
      return { acked: { backend: 4 } };
    },
  });
  const run = add();
  reporter.open(orgId);
  reporter.prepareResolution(run, { conversation_id: 'source', trigger_message_id: '123' });
  reporter.setState(run, 'queued');
  assert.equal(run.outbox, undefined);
  reporter.pushEvent(run, { kind: 'tool', id: 'e1', name: 'raw', category: 'search' });
  reporter.setState(run, 'thinking');
  reporter.finish(run, 'done');
  reporter.finish(run, 'failed', 'interrupted');
  assert.deepEqual(saved.get(run.run_id).outbox.map((e) => e.run_seq), [1, 2, 3, 4]);
  await advance(1);
  await advance(300);
  assert.deepEqual(reports, [{
    organization: orgId,
    events: [
      { run_id: 'backend', run_seq: 1, event: { type: 'RUN_STARTED', threadId: 'source', runId: 'backend' } },
      { run_id: 'backend', run_seq: 2, event: { type: 'TOOL_CALL_START', toolCallId: 'e1', toolCallName: 'search' } },
      { run_id: 'backend', run_seq: 3, event: { type: 'TOOL_CALL_END', toolCallId: 'e1' } },
      { run_id: 'backend', run_seq: 4, event: { type: 'RUN_FINISHED', threadId: 'source', runId: 'backend' } },
    ],
  }]);
  assert.deepEqual(saved.get(run.run_id).outbox, []);
});

test('persists a continuation key before submission and reuses it after timeouts and reconnect', async (t) => {
  const requests = [];
  const { reporter, add, advance, saved } = fixture(t, {
    resolve: async (_org, body) => {
      requests.push(body);
      assert.deepEqual(saved.get(run.run_id).backend_run_pending, body);
      if (requests.length < 3) throw new Error('Timeout after request was sent');
      return 'backend';
    },
  });
  const run = add({ continues: 'parent' });
  reporter.open(orgId);
  reporter.setState(run, 'thinking');
  reporter.hold(run, 30);
  await advance(29);
  reporter.tick();
  assert.equal(requests.length, 0);
  await advance(1);
  reporter.tick();
  await advance(1);
  const key = saved.get(run.run_id).client_run_key;
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.equal(requests.length, 1);
  reporter.close(orgId);
  await advance(5000);
  assert.equal(requests.length, 1);
  reporter.open(orgId);
  await advance(1);
  await advance(2000);
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ conversation_id: 'destination', client_run_key: key })));
  assert.equal(saved.get(run.run_id).backend_run_id, 'backend');
});

test('recovers the same persisted key and renews the declaration when creation returns 409', async (t) => {
  const requests = [];
  let declarations = 0;
  const pending = { conversation_id: 'destination', client_run_key: 'persisted-key' };
  const run = {
    run_id: 'recovered', org_id: orgId, created_at: 0, reporting_mode: 'events',
    backend_run_pending: pending, client_run_key: pending.client_run_key,
  };
  const { reporter, advance } = fixture(t, {
    resolve: async (_org, request) => {
      requests.push(request);
      if (requests.length === 1) throw httpError(409, { body: { error: { code: 'run_capability_not_declared' } } });
      assert.equal(declarations, 1);
      return 'stable';
    },
    redeclare: async () => { declarations++; return true; },
  }, [run]);
  reporter.open(orgId);
  await advance(1);
  await advance(1);
  assert.deepEqual(requests, [pending, pending]);
  assert.equal(run.backend_run_id, 'stable');
  assert.equal(run.backend_run_pending, undefined);
});

test('report 404 clears every queued run of the organization and stops its active runs', async (t) => {
  let requests = 0;
  const { reporter, add, advance, unsupported } = fixture(t, {
    report: async () => { requests++; throw httpError(404); },
  });
  const first = add({ backend_run_id: 'first' });
  const second = add();
  const other = add({ org_id: 'other' });
  reporter.open(orgId);
  for (const run of [first, second, other]) reporter.setState(run, 'thinking');
  await advance(300);
  assert.deepEqual(unsupported, [orgId]);
  assert.deepEqual(first.outbox, []);
  assert.deepEqual(second.outbox, []);
  assert.equal(other.outbox.length, 1);
  reporter.finish(first, 'done');
  await advance(10_000);
  assert.equal(requests, 1);
  assert.deepEqual(first.outbox, []);
});

test('retains only the unacknowledged suffix, honors Retry-After, and stops on run_closed', async (t) => {
  const sent = [];
  const { reporter, add, advance, saved } = fixture(t, {
    report: async (_org, events) => {
      sent.push(events.map((event) => event.run_seq));
      if (sent.length === 1) return { acked: { backend: 1 } };
      if (sent.length === 2) throw httpError(429, { retryAfterMs: 3000 });
      return { acked: { backend: 1 }, rejected: [{ run_id: 'backend', run_seq: 2, reason: 'run_closed' }] };
    },
  });
  const run = add({ backend_run_id: 'backend', backend_run_conversation_id: 'destination' });
  reporter.open(orgId);
  reporter.pushEvent(run, { kind: 'tool', id: 'e1', category: 'search' });
  await advance(300);
  assert.deepEqual(saved.get(run.run_id).outbox.map((entry) => entry.run_seq), [2]);
  await advance(300);
  await advance(2999);
  assert.deepEqual(sent, [[1, 2], [2]]);
  await advance(1);
  assert.deepEqual(sent, [[1, 2], [2], [2]]);
  assert.deepEqual(run.outbox, []);
  assert.equal(run.backend_run_stopped, true);
  reporter.finish(run, 'failed', 'interrupted');
  await advance(300);
  assert.equal(sent.length, 3);
});

test('a discarded continuation never asks the backend to create a run', async (t) => {
  const { reporter, add, advance } = fixture(t, {
    resolve: async () => assert.fail('discarded run must not resolve'),
  });
  const run = add({ continues: 'parent' });
  reporter.open(orgId);
  reporter.setState(run, 'thinking');
  reporter.hold(run, 1000);
  assert.equal(reporter.unsent(run), true);
  reporter.discard(run);
  reporter.tick();
  await advance(1001);
  reporter.tick();
  assert.equal(run.client_run_key, undefined);
  assert.deepEqual(run.outbox, []);
});

test('lookup-only delivery failures close the backend run without creating a continuation', async (t) => {
  const requests = [];
  const reports = [];
  const { reporter, add, advance } = fixture(t, {
    resolve: async (_org, request) => {
      requests.push(request);
      if (request.trigger_message_id === 'missing') throw httpError(404);
      return 'backend';
    },
    report: async (_org, events) => {
      reports.push(...events);
      return { acked: { backend: 1 } };
    },
  });
  reporter.open(orgId);
  for (const id of ['found', 'missing']) {
    const run = add({ state: 'closed', backend_lookup_only: true });
    reporter.finish(run, 'failed', 'delivery_failed');
    reporter.prepareResolution(run, { conversation_id: 'source', trigger_message_id: id });
  }
  await advance(1);
  await advance(300);
  assert.deepEqual(requests.map((request) => request.trigger_message_id), ['found', 'missing']);
  assert.deepEqual(reports, [{
    run_id: 'backend', run_seq: 1, event: { type: 'RUN_ERROR', code: 'delivery_failed', message: 'Message delivery failed' },
  }]);
});

test('a terminal event releases a held continuation immediately', async (t) => {
  let submitted;
  const sent = [];
  const { reporter, add, advance } = fixture(t, {
    resolve: async (_org, request) => { submitted = request; return 'backend'; },
    report: async (_org, events) => { sent.push(...events); return { acked: { backend: 1 } }; },
  });
  const run = add({ continues: 'parent' });
  reporter.open(orgId);
  reporter.hold(run, 60_000);
  run.state = 'closed';
  reporter.finish(run, 'done');
  await advance(1);
  assert.equal(submitted?.client_run_key, run.client_run_key);
  assert.match(run.client_run_key, /^[0-9a-f-]{36}$/);
  await advance(300);
  assert.deepEqual(sent, [{
    run_id: 'backend', run_seq: 1,
    event: { type: 'RUN_FINISHED', runId: 'backend', threadId: 'destination' },
  }]);
  assert.equal(run.outbox.length, 0);
});

test('a response without acknowledgements backs off before resending', async (t) => {
  let calls = 0;
  const { reporter, add, advance } = fixture(t, {
    report: async () => (++calls === 1 ? { acked: {} } : { acked: { backend: 1 } }),
  });
  const run = add({ backend_run_id: 'backend' });
  reporter.open(orgId);
  reporter.finish(run, 'done');
  await advance(300);
  await advance(999);
  assert.equal(calls, 1);
  assert.equal(run.outbox.length, 1);
  await advance(1);
  assert.equal(calls, 2);
  assert.equal(run.outbox.length, 0);
});

test('the reporter splits batches at 200 events and 50 runs', async (t) => {
  const sizes = [];
  const { reporter, add, advance } = fixture(t, {
    report: async (_org, events) => {
      const acked = Object.fromEntries(events.map(({ run_id, run_seq }) => [run_id, run_seq]));
      sizes.push([events.length, Object.keys(acked).length]);
      return { acked };
    },
  });
  const busy = add({ backend_run_id: 'busy' });
  reporter.setState(busy, 'thinking');
  for (let id = 0; id < 100; id++) {
    const step = { kind: 'tool', id: 'e' + id, category: 'search' };
    reporter.pushEvent(busy, step);
    reporter.pushEvent(busy, { ...step, ended_at: 1 });
  }
  for (let index = 0; index < 50; index++) reporter.finish(add({ backend_run_id: 'small-' + index }), 'done');
  reporter.open(orgId);
  for (let index = 0; index < 3; index++) await advance(300);
  assert.deepEqual(sizes, [[200, 1], [50, 50], [1, 1]]);
});

test('simultaneous capability failures share one declaration and resume both continuations', async (t) => {
  const { createRunCapability } = await import('./run-capability.js');
  let declarations = 0;
  let acceptDeclaration;
  const capability = createRunCapability({
    api: {
      declare() {
        declarations++;
        return new Promise((resolve) => { acceptDeclaration = resolve; });
      },
    },
    onExpiry() {}, onUnsupported() {}, now: () => Date.now(), warn() {},
  });
  t.after(() => capability.stop());
  const calls = new Map();
  const { reporter, add, advance } = fixture(t, {
    async resolve(_org, { client_run_key: key }) {
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      if (count === 1) throw httpError(409, { body: { error: { code: 'run_capability_not_declared' } } });
      return 'backend-' + key;
    },
    redeclare: capability.redeclare,
  });
  capability.open(orgId);
  acceptDeclaration();
  await advance(1);
  reporter.open(orgId);
  const runs = [add({ continues: 'first' }), add({ continues: 'second' })];
  for (const run of runs) {
    reporter.setState(run, 'thinking');
    reporter.emitNow(run);
  }
  await advance(1);
  assert.equal(declarations, 2);
  assert.equal(calls.size, 2);
  acceptDeclaration();
  await advance(1);
  await advance(1);
  for (const run of runs) {
    assert.equal(calls.get(run.client_run_key), 2);
    assert.equal(run.backend_run_id, 'backend-' + run.client_run_key);
  }
});
