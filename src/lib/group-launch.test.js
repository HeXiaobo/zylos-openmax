/**
 * Starting a new session group with the conversation's launch model
 * (conv-model-at-creation plan v0.4 §5.2 / §12 T2, T8, T9, T10): every path
 * ends with the message delivered; only the requests before it differ.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGroupLauncher, coreStartsWithModel, groupApiPath, launchPairOf, REPAIR_WINDOW_MS,
  IDLE_REPAIR_WINDOW_MS, IDLE_RETRY_MS,
} from './group-launch.js';
import { forwardToC4 } from './c4-receive.js';
import { formatEndpoint } from './message.js';

const D = '019f6a84-3a1e-76dd-931d-0eea1cb3112a';
const G = '01a18649-b095-7add-bfa6-9b405ec30433';
const T = '01a1a000-0000-7000-8000-000000000001';
const GROUP = `group-${G}`;
const EP = formatEndpoint({ type: 'group', endpointType: 'group', conversationId: G });
const LAUNCH = { data: { conversation_id: G, launch: { model_id: 'claude-opus-5', reason_effort: 'high' } } };

const res = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/**
 * Dashboard stand-in: `routes` maps "METHOD path" to a response, a function
 * returning one, or an Error to throw. Unlisted requests fail the test.
 */
function harness({ routes = {}, launch = LAUNCH, version = '1.0.5', now, namespace } = {}) {
  const calls = [];
  const launches = [];
  const warns = [];
  const clock = { t: 1_000_000 };
  const dashboard = {
    async request(port, method, path, opts = {}) {
      calls.push({ method, path, body: opts.body });
      const r = routes[`${method} ${path}`];
      if (r === undefined) throw new Error(`unexpected ${method} ${path}`);
      const v = typeof r === 'function' ? await r(opts) : r;
      if (v instanceof Error) throw v;
      return v;
    },
  };
  const launcher = createGroupLauncher({
    dashboard,
    readCoreVersion: () => version,
    fetchLaunch: async (args) => {
      launches.push(args);
      const v = typeof launch === 'function' ? await launch(args) : launch;
      if (v instanceof Error) throw v;
      return v;
    },
    now: now || (() => clock.t),
    warn: (m) => warns.push(m),
    ...(namespace ? { namespace } : {}),
  });
  return { launcher, calls, launches, warns, clock };
}

const GET = `GET ${groupApiPath(GROUP)}`;
const START = `POST ${groupApiPath(GROUP, '/actions/start')}`;
const CONFIG = `GET ${groupApiPath(GROUP)}?include=config`;
const PUT = `PUT ${groupApiPath(GROUP, '/config')}`;

test('group path encodes the namespaced name', () => {
  assert.equal(groupApiPath(GROUP), `/api/groups/openmax%3Agroup-${G}`);
  assert.equal(groupApiPath(`dm-${D}:topic-${T}`, '/actions/start'), `/api/groups/openmax%3Adm-${D}%3Atopic-${T}/actions/start`);
});

test('namespace comes from Core (#387/#389): GET, start, repair config and PUT all use it', async () => {
  const NS = 'openmax-2';
  const at = (suffix = '') => groupApiPath(GROUP, suffix, NS);
  assert.equal(at(), `/api/groups/openmax-2%3Agroup-${G}`);
  let asked = 0;
  const h = harness({
    namespace: async () => { asked += 1; return NS; },
    routes: {
      [`GET ${at()}`]: res(404),
      [`POST ${at('/actions/start')}`]: res(200, { ok: true, result: 'no_capacity' }),
      [`GET ${at()}?include=config`]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' }, running: { status: 'not_running' } } } } }),
      [`PUT ${at('/config')}`]: res(200, { ok: true }),
    },
  });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  assert.deepEqual(h.calls.map((c) => `${c.method} ${c.path}`), [
    `GET ${at()}`, `POST ${at('/actions/start')}`, `GET ${at()}?include=config`, `PUT ${at('/config')}`,
  ]);
  assert.ok(h.calls.every((c) => !c.path.includes('openmax%3A')));
  const n = asked;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(asked, n, 'a cached group asks nothing, not even the namespace');
});

test('namespace lookup that throws or answers empty falls back to openmax', async () => {
  for (const namespace of [async () => { throw new Error('c4-db down'); }, async () => '']) {
    const h = harness({ namespace, routes: { [GET]: res(200) } });
    await h.launcher.prepare(GROUP, EP);
    assert.deepEqual(h.calls.map((c) => c.path), [groupApiPath(GROUP)]);
  }
});

test('core version gate: 1.0.5 and later only', () => {
  assert.equal(coreStartsWithModel('1.0.4'), false);
  assert.equal(coreStartsWithModel('1.0.5-beta.1'), false);
  assert.equal(coreStartsWithModel('1.0.5'), true);
  assert.equal(coreStartsWithModel('1.1.0-beta.4'), true);
  assert.equal(coreStartsWithModel(null), false);
});

test('launchPairOf reads the envelope or the bare view', () => {
  assert.deepEqual(launchPairOf(LAUNCH), { model: 'claude-opus-5', effort: 'high' });
  assert.deepEqual(launchPairOf(LAUNCH.data), { model: 'claude-opus-5', effort: 'high' });
  assert.equal(launchPairOf({ data: { model: 'x' } }), null);
  assert.equal(launchPairOf(null), null);
});

test('existing group (200): remembered, no cws-core read, no start', async () => {
  const h = harness({ routes: { [GET]: res(200, { id: `openmax:${GROUP}` }) } });
  await h.launcher.prepare(GROUP, EP);
  assert.deepEqual(h.calls.map((c) => c.method), ['GET']);
  assert.equal(h.launches.length, 0);
  // Cache hit: the next message makes no request at all.
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, 1);
});

test('new group (404): launch model from cws-core, start with {model, effort}, then cache hit', async () => {
  const h = harness({ routes: { [GET]: res(404, { error: 'not_found' }), [START]: res(200, { ok: true, result: 'accepted', submission: 'accepted' }) } });
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].conversationId, G);
  const start = h.calls.find((c) => c.method === 'POST');
  assert.deepEqual(start.body, { model: 'claude-opus-5', effort: 'high' });
  assert.equal(h.launcher._state().repair.size, 0);
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, 2, 'cached after start');
});

test('topic: the launch model is read for the topic itself', async () => {
  const group = `dm-${D}:topic-${T}`;
  const ep = formatEndpoint({ type: 'dm', endpointType: 'dm-topic', parentConversationId: D, conversationId: T });
  const h = harness({ routes: {
    [`GET ${groupApiPath(group)}`]: res(404),
    [`POST ${groupApiPath(group, '/actions/start')}`]: res(200, { ok: true, result: 'accepted' }),
  } });
  await h.launcher.prepare(group, ep);
  assert.equal(h.launches[0].conversationId, T);
});

test('already_running counts as started', async () => {
  const h = harness({ routes: { [GET]: res(404), [START]: res(200, { ok: true, result: 'already_running', runId: 'r1' }) } });
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.launcher._state().repair.size, 0);
  assert.ok(h.launcher._state().known.has(GROUP));
});

test('no launch model (default): no start', async () => {
  const h = harness({ routes: { [GET]: res(404) }, launch: { data: { conversation_id: G } } });
  await h.launcher.prepare(GROUP, EP);
  assert.deepEqual(h.calls.map((c) => c.method), ['GET']);
  assert.equal(h.launcher._state().repair.size, 0);
});

test('no_capacity: falls back, next message repairs with PUT config once', async () => {
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { runtime: 'claude', mode: 'default' }, running: { status: 'not_running' } } } } }),
    [PUT]: res(200, { ok: true, data: { changed: true } }),
  } });
  await h.launcher.prepare(GROUP, EP);
  assert.ok(h.launcher._state().repair.has(GROUP));
  assert.match(h.warns.join('\n'), /no_capacity/);
  await h.launcher.prepare(GROUP, EP);
  const put = h.calls.find((c) => c.method === 'PUT');
  assert.deepEqual(put.body, { kind: 'model', runtime: 'claude', model: 'claude-opus-5', effort: 'high', confirmed: false });
  assert.equal(h.launches.length, 2, 're-read from cws-core');
  const n = h.calls.length;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, n, 'repaired once, then cached');
});

test('cws-core timeout: no start, next message re-reads and repairs', async () => {
  let first = true;
  const h = harness({
    routes: {
      [GET]: res(404),
      [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'codex', desired: { mode: 'default' } } } } }),
      [PUT]: res(200, { ok: true }),
    },
    launch: () => {
      if (first) { first = false; return Object.assign(new Error('no response within 2500ms'), { code: 'REQUEST_TIMEOUT' }); }
      return LAUNCH;
    },
  });
  await h.launcher.prepare(GROUP, EP);
  assert.ok(!h.calls.some((c) => c.method === 'POST'), 'no start without a model');
  assert.ok(h.launcher._state().repair.has(GROUP));
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.find((c) => c.method === 'PUT').body.runtime, 'codex');
});

test('repair skips the write when the group already has the pair', async () => {
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: false, result: 'rejected', reason: 'transition_open', submission: 'rejected' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'override', model: 'claude-opus-5', effort: 'high' } } } } }),
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  assert.ok(!h.calls.some((c) => c.method === 'PUT'));
});

test('repair leaves any other model already set for the group alone', async () => {
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: false, result: 'rejected', reason: 'transition_open', submission: 'rejected' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'override', model: 'claude-sonnet-5', effort: 'low' } } } } }),
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  assert.ok(!h.calls.some((c) => c.method === 'PUT'));
});

test('repair on a running group: not restarted, saved by a later message once it has stopped', async () => {
  let running = true;
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' } } } } }),
    [PUT]: (opts) => {
      assert.equal(opts.body.confirmed, false, 'never confirms an interrupting change');
      return running ? res(409, { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } }) : res(200, { ok: true });
    },
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  const puts = () => h.calls.filter((c) => c.method === 'PUT').length;
  assert.equal(puts(), 1);
  assert.ok(h.launcher._state().repair.has(GROUP), 'still queued after the refusal');
  await h.launcher.prepare(GROUP, EP);
  assert.equal(puts(), 1, 'at most one try per IDLE_RETRY_MS');
  h.clock.t += IDLE_RETRY_MS + 1;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(puts(), 2, 'tried again, still running');
  running = false;
  h.clock.t += REPAIR_WINDOW_MS + IDLE_RETRY_MS;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(puts(), 3, 'past the 10-minute window but within the idle window');
  assert.ok(!h.launcher._state().repair.has(GROUP), 'saved once the group had stopped');
});

test('repair on a running group gives up after the idle window', async () => {
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' } } } } }),
    [PUT]: res(409, { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } }),
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  h.clock.t += IDLE_REPAIR_WINDOW_MS + 1;
  const n = h.calls.length;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, n);
  assert.ok(!h.launcher._state().repair.has(GROUP));
  assert.match(h.warns.join('\n'), /gave up after 24h/);
});

test('repair skips the PUT when the group config reports the group running', async () => {
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' }, running: { status: 'applied' } } } } }),
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  assert.ok(!h.calls.some((c) => c.method === 'PUT'));
  assert.ok(h.launcher._state().repair.has(GROUP), 'still queued');
});

test('repair: a passing failure keeps the group queued instead of giving up', async () => {
  let fail = true;
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' } } } } }),
    [PUT]: () => (fail ? res(502, { ok: false, error: { code: 'RESULT_UNKNOWN' } }) : res(200, { ok: true })),
  } });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  assert.ok(h.launcher._state().repair.has(GROUP), 'queued after RESULT_UNKNOWN');
  fail = false;
  h.clock.t += IDLE_RETRY_MS + 1;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.filter((c) => c.method === 'PUT').length, 2);
  assert.ok(!h.launcher._state().repair.has(GROUP));
});

test('repair: a cws-core timeout during the retry window keeps the group queued', async () => {
  let n = 0;
  const h = harness({
    routes: {
      [GET]: res(404),
      [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
      [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' } } } } }),
      [PUT]: res(409, { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } }),
    },
    launch: () => (++n === 3 ? Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' }) : LAUNCH),
  });
  await h.launcher.prepare(GROUP, EP);
  await h.launcher.prepare(GROUP, EP);
  h.clock.t += IDLE_RETRY_MS + 1;
  await h.launcher.prepare(GROUP, EP);
  assert.ok(h.launcher._state().repair.has(GROUP), 'still queued after the timeout');
});

test('concurrent message during a repair waits for it', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({ routes: {
    [GET]: res(404),
    [START]: res(200, { ok: true, result: 'no_capacity', submission: 'accepted' }),
    [CONFIG]: res(200, { config: { model: { ok: true, data: { runtime: 'claude', desired: { mode: 'default' } } } } }),
    [PUT]: async () => { await gate; return res(200, { ok: true }); },
  } });
  await h.launcher.prepare(GROUP, EP);
  const first = h.launcher.prepare(GROUP, EP);
  await new Promise((r) => setImmediate(r));
  let secondDone = false;
  const second = h.launcher.prepare(GROUP, EP).then(() => { secondDone = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(secondDone, false, 'second message waits for the PUT');
  release();
  await Promise.all([first, second]);
  assert.equal(secondDone, true);
});

test('repair window: a fallback older than 10 minutes is dropped', async () => {
  const h = harness({ routes: { [GET]: res(404), [START]: new Error('ECONNRESET') } });
  await h.launcher.prepare(GROUP, EP);
  h.clock.t += REPAIR_WINDOW_MS + 1;
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.launches.length, 1);
  assert.equal(h.launcher._state().repair.size, 0);
});

test('cws-core 4xx is an answer: no start, no repair', async () => {
  const h = harness({ routes: { [GET]: res(404) }, launch: Object.assign(new Error('not found'), { status: 404 }) });
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.launcher._state().repair.size, 0);
});

test('Core below 1.0.5: nothing is requested', async () => {
  const h = harness({ version: '1.0.4' });
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, 0);
  assert.equal(h.launches.length, 0);
});

test('sub- groups are left as they are', async () => {
  const h = harness();
  await h.launcher.prepare(`sub-${G}`, formatEndpoint({ type: 'group', endpointType: 'sub', conversationId: G }));
  assert.equal(h.calls.length, 0);
});

test('key without the groups permissions (403): off for the process', async () => {
  const h = harness({ routes: { [GET]: res(403, { error: 'forbidden' }) } });
  await h.launcher.prepare(GROUP, EP);
  assert.match(h.launcher._state().disabled, /403/);
  await h.launcher.prepare(`dm-${D}`, formatEndpoint({ type: 'dm', endpointType: 'dm', conversationId: D }));
  assert.equal(h.calls.length, 1);
});

test('start route missing (404 on POST): off for the process', async () => {
  const h = harness({ routes: { [GET]: res(404), [START]: res(404, { error: 'not_found' }) } });
  await h.launcher.prepare(GROUP, EP);
  assert.match(h.launcher._state().disabled, /no group start/);
});

test('other lookup errors: delivered as before, checked again next time', async () => {
  const h = harness({ routes: { [GET]: res(503) } });
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.launches.length, 0);
  await h.launcher.prepare(GROUP, EP);
  assert.equal(h.calls.length, 2);
  const h2 = harness({ routes: { [GET]: new Error('ECONNREFUSED') } });
  await h2.launcher.prepare(GROUP, EP);
  assert.equal(h2.launches.length, 0);
});

test('concurrent messages for one new group: one check, one start', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({ routes: { [GET]: async () => { await gate; return res(404); }, [START]: res(200, { ok: true, result: 'accepted' }) } });
  const all = Promise.all(Array.from({ length: 5 }, () => h.launcher.prepare(GROUP, EP)));
  release();
  await all;
  assert.equal(h.calls.filter((c) => c.method === 'GET').length, 1);
  assert.equal(h.calls.filter((c) => c.method === 'POST').length, 1);
});

// ---- forwardToC4 integration ----------------------------------------------

function fakeExec() {
  const calls = [];
  const impl = (file, args, opts, cb) => { calls.push(args); setImmediate(() => cb(null, '{"ok":true}', '')); };
  return { impl, calls };
}

test('forwardToC4: prepareGroup runs before c4-receive with the local group name', async () => {
  const order = [];
  const exec = fakeExec();
  const out = await forwardToC4({ channel: 'openmax', endpoint: EP, content: 'hi', caps: { sessionGroup: true } }, {
    execFileImpl: (...a) => { order.push('receive'); exec.impl(...a); },
    receivePath: '/x/c4-receive.js',
    prepareGroup: async (group, ep) => { order.push(`prepare ${group}`); assert.equal(ep, EP); },
  });
  assert.equal(out.outcome, 'sent');
  assert.deepEqual(order, [`prepare ${GROUP}`, 'receive']);
});

test('forwardToC4: a declared delivery group (#372) is not prepared; an invalid one falls back and is', async () => {
  const exec = fakeExec();
  const seen = [];
  const prepareGroup = async (group) => { seen.push(group); };
  const out = await forwardToC4({ channel: 'openmax', endpoint: EP, content: 'hi', caps: { sessionGroup: true }, deliveryGroup: 'svc-wf-butler' }, {
    execFileImpl: exec.impl, receivePath: '/x/c4-receive.js', prepareGroup,
  });
  assert.equal(out.outcome, 'sent');
  assert.equal(out.sessionGroup, 'svc-wf-butler');
  assert.deepEqual(seen, []);
  await forwardToC4({ channel: 'openmax', endpoint: EP, content: 'hi', caps: { sessionGroup: true }, deliveryGroup: 'bad name' }, {
    execFileImpl: exec.impl, receivePath: '/x/c4-receive.js', prepareGroup,
  });
  assert.deepEqual(seen, [GROUP]);
});

test('forwardToC4: single-session Core never calls prepareGroup', async () => {
  const exec = fakeExec();
  let called = false;
  const ep = `${G}|type:group`;
  const out = await forwardToC4({ channel: 'openmax', endpoint: ep, content: 'hi', caps: { sessionGroup: false } }, {
    execFileImpl: exec.impl, receivePath: '/x/c4-receive.js', prepareGroup: async () => { called = true; },
  });
  assert.equal(out.outcome, 'sent');
  assert.equal(called, false);
  assert.ok(!exec.calls[0].includes('--session-group'));
});

test('forwardToC4: a throwing or hanging prepareGroup never blocks delivery', async () => {
  for (const prepareGroup of [async () => { throw new Error('boom'); }, () => new Promise(() => {})]) {
    const exec = fakeExec();
    const warns = [];
    const out = await forwardToC4({ channel: 'openmax', endpoint: EP, content: 'hi', caps: { sessionGroup: true } }, {
      execFileImpl: exec.impl, receivePath: '/x/c4-receive.js', prepareGroup, prepareTimeoutMs: 20,
      warn: (m) => warns.push(m),
    });
    assert.equal(out.outcome, 'sent');
    assert.equal(exec.calls.length, 1);
    assert.match(warns[0], /not prepared/);
  }
});
