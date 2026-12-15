import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT, ORG, U, pullHarness } from './test-support/fake/pull.js';
import { tmpHome } from './test-support/helpers.js';
import { ACTIVATION_CHECK_MS, createActivation } from './activation.js';
import { CREDENTIAL_ALERT, DashboardError } from './dashboard.js';
import {
  ALERT_PUSH_MS, CONFIRM_WAIT_MS, DM_RESTART_CHECK_MS, GIVEN_UP_ALERT, RELIST_MS, RETRY_BACKOFF_MS, RETRY_MAX_ATTEMPTS, RETRY_WINDOW_MS, STATE_DOC, WELCOME_ALERT,
  WELCOME_LIST_WAIT_MS, createDailyAlerts, dmGroupId,
} from './group-activation.js';
import { createReconciler } from './reconcile.js';
import { GROUP_MARKER_DIR, emitSlot, groupMarkerFile } from './shard-emitter.js';
import { writeSlots } from './shards.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const A1 = U(51);
const A2 = U(52);
const S1 = sha('bundle-1');
const S2 = sha('bundle-2');
const DM = 'openmax:dm-cv-1';
const OTHER = 'telegram:team';
const C10 = `/api/v1/orgs/${ORG}/agents/${AGENT}/reconcile`;
const recordAll = (req) => ({ status: 200, json: { results: req.json.items.map((_, index) => ({ index, outcome: 'recorded' })) } });

// A fake Dashboard client: groups maps id to its detail observation; restart answers with `answer(id)` (accepted by
// default). Every call is recorded.
function fakeDashboard() {
  const groups = new Map();
  const calls = [];
  const d = {
    groups,
    calls,
    failure: null,
    restartFailure: null,
    // Thrown by the running list only.
    listFailure: null,
    listKnown: true,
    // Group ids left out of the running list (a partial list when listKnown is false).
    hidden: new Set(),
    listGate: null,
    answer: () => ({ outcome: 'accepted', reason: null, requestId: 'req-1' }),
    onRestart: () => {},
    restarts: () => calls.filter((c) => c[0] === 'restart'),
    async check() { if (d.failure) throw d.failure; },
    async runningGroups() {
      calls.push(['list']);
      if (d.listGate) await d.listGate;
      if (d.failure) throw d.failure;
      if (d.listFailure) throw d.listFailure;
      return {
        groups: [...groups.values()].filter((g) => g.presence !== 'not_running' && !d.hidden.has(g.id)).map((g) => ({ ...g, runId: null, sessionId: null })),
        listKnown: d.listKnown,
      };
    },
    async group(id) {
      calls.push(['group', id]);
      if (d.failure) throw d.failure;
      const g = groups.get(id);
      if (!g) throw new DashboardError('dashboard GET: HTTP 404', { kind: 'not_found', status: 404 });
      return { ...g };
    },
    async restart(id, run) {
      calls.push(['restart', id, run]);
      if (d.restartFailure) throw d.restartFailure;
      const res = d.answer(id);
      d.onRestart(id, res);
      return res;
    },
  };
  return d;
}

const idle = (id, over = {}) => ({
  id, presence: 'running', stateKind: 'idle', stale: false, duration: 60, tool: null, flags: [], runId: `run-${id}`, sessionId: `sess-${id}`, runtime: 'claude', ...over,
});

async function harness(t, { mode = 'multi' } = {}) {
  const h = await pullHarness(t, { orgs: {} });
  const dash = fakeDashboard();
  const reconcile = createReconciler({ api: h.api, state: h.state, orgs: h.orgs, skills: null, logger: h.logger, now: h.now });
  const m = { value: mode };
  const make = (extra = {}) => createActivation({
    state: h.state, dataDir: h.dataDir, zylosDir: tmpHome(), logger: h.logger, im: { available: () => false }, now: h.now,
    flush: () => reconcile.flushUrgent(), mode: () => m.value, dashboard: dash, control: { enqueue: async () => { throw new Error('no control queue on 1.x'); } },
    ...extra,
  });
  const adopt = (id, s) => h.state.update('adoptions', {}, (d) => { d[id] = { adoption_id: id, org_id: ORG, state: 'active', bundle_sha256: s }; });
  // A session of the group started at `at`, given these adoptions.
  const marker = (group, items, at = h.clock.t) => {
    fs.mkdirSync(path.join(h.dataDir, GROUP_MARKER_DIR), { recursive: true });
    fs.writeFileSync(groupMarkerFile(h.dataDir, group), JSON.stringify({
      group, run_id: 'r', session_id: 's', at: new Date(at).toISOString(), items: items.map(([adoption_id, rendered_sha256]) => ({ adoption_id, rendered_sha256 })),
    }));
  };
  const advance = (ms) => { h.clock.t += ms; };
  const write = async (a, id = A1, s = S1) => {
    adopt(id, s);
    a.recordWrite({ adoptionId: id, renderedSha: s, at: new Date(h.clock.t).toISOString() });
    await a.settled();
  };
  const reports = () => h.fake.requests.filter((r) => r.path === C10).flatMap((r) => r.json.items);
  const alerts = () => h.state.read('status', { alerts: {} }).alerts;
  const restarted = () => dash.restarts().map((c) => c[1]);
  // The saved events (STATE_DOC), and one group of the last one.
  const saved = () => h.state.read(STATE_DOC, { events: [] }).events;
  const savedGroup = (id) => saved().at(-1)?.groups[id];
  return { ...h, dash, m, make, adopt, marker, advance, write, reports, alerts, restarted, saved, savedGroup };
}

test('a template write restarts every running group whose session started before it, once, with the run and session of its detail', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:fresh', idle('telegram:fresh'));
  f.dash.groups.set('telegram:off', idle('telegram:off', { presence: 'not_running' }));
  f.marker(OTHER, [], f.clock.t - 60_000);
  f.advance(1000);
  const a = f.make();
  f.marker('telegram:fresh', [], f.clock.t);
  await f.write(a);
  assert.deepEqual(f.restarted().sort(), [DM, OTHER]);
  assert.deepEqual(f.dash.restarts().find((c) => c[1] === DM)[2], { runId: `run-${DM}`, sessionId: `sess-${DM}` });
  assert.ok(!f.dash.calls.some((c) => c[1] === 'telegram:off'), 'a group not running is not listed');
  for (let i = 0; i < 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    assert.equal(await a.tick(), 'groups');
  }
  assert.equal(f.restarted().length, 2, 'at most once per group per write');
});

for (const [name, over] of [
  ['busy', { stateKind: 'working' }],
  ['starting', { stateKind: 'starting' }],
  ['stale', { stale: true }],
  ['in an unknown state', { stateKind: 'unknown' }],
  ['idle less than 5 s', { duration: 4 }],
  ['running a tool', { tool: 'Bash' }],
  ['queued', { flags: ['queued'] }],
  ['blocked', { flags: ['blocked'] }],
  ['without a response', { flags: ['noResponse'] }],
  ['without a known run', { runId: null }],
]) {
  test(`a group ${name} is not restarted; it is checked again at the next tick and restarted once it is idle`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(OTHER, idle(OTHER, over));
    const a = f.make();
    await f.write(a);
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), []);
    f.dash.groups.set(OTHER, idle(OTHER, { duration: 5 }));
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER]);
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER]);
  });
}

test('a busy group whose session renews before it is idle, or that stops, is not restarted', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  f.advance(10_000);
  f.marker(OTHER, [[A1, S1]]);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.delete(DM);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), []);
  assert.equal(f.dash.calls.filter((c) => c[0] === 'group' && c[1] === OTHER).length, 1, 'the renewed marker is seen before any detail read');
});

test('a restart answered already_stopped ends the group: never asked again, nothing looked up', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'already_stopped', reason: 'already_stopped', requestId: null });
  const a = f.make();
  await f.write(a);
  for (let i = 0; i < 3; i++) {
    f.advance(RETRY_BACKOFF_MS[0]);
    await a.tick();
  }
  assert.deepEqual(f.restarted(), [OTHER]);
  assert.deepEqual(f.dash.calls.filter((c) => c[0] === 'group').length, 1);
  assert.match(f.lines.join('\n'), new RegExp(`group ${OTHER} .*had already stopped`));
});

for (const outcome of ['rejected', 'not_submitted', 'unknown', 'stale_target', 'identity_unavailable']) {
  test(`#139: a restart answered ${outcome} is tried again once the first backoff has passed, not before`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(OTHER, idle(OTHER));
    f.dash.answer = () => ({ outcome, reason: outcome === 'rejected' ? 'manual_restart_pending' : null, requestId: null });
    const a = f.make();
    await f.write(a);
    f.advance(RETRY_BACKOFF_MS[0] - 1);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER]);
    assert.equal(f.dash.calls.filter((c) => c[0] === 'group').length, 1, 'nothing looked up before the retry is due');
    f.advance(1);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER, OTHER]);
    assert.match(f.lines.join('\n'), new RegExp(`restart of group ${OTHER}.* ${outcome}.*; tried again in 1 min \\(attempt 1 of ${RETRY_MAX_ATTEMPTS}\\)`));
  });
}

// The Dashboard restarts the group whatever it answers: its run and session change, and the new session writes no marker.
const restartsAnyway = (f) => {
  let n = 0;
  f.dash.onRestart = (id) => { n += 1; f.dash.groups.set(id, idle(id, { runId: `run-${id}-${n}`, sessionId: `sess-${id}-${n}` })); };
};

for (const outcome of ['unknown', 'stale_target', 'not_submitted']) {
  test(`#139: a restart answered ${outcome} whose group then runs another run or session, with no marker, is not tried again`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(OTHER, idle(OTHER));
    f.dash.answer = () => ({ outcome, reason: null, requestId: null });
    restartsAnyway(f);
    const a = f.make();
    const t0 = f.clock.t;
    await f.write(a);
    assert.deepEqual(f.restarted(), [OTHER]);
    f.advance(RETRY_BACKOFF_MS[0]);
    await a.tick();
    assert.equal(f.savedGroup(OTHER).outcome, 'renewed');
    assert.equal(f.savedGroup(OTHER).done, true);
    assert.deepEqual(f.savedGroup(OTHER).target, { run_id: `run-${OTHER}`, session_id: `sess-${OTHER}`, seen_at: new Date(t0).toISOString() });
    assert.match(f.lines.join('\n'), new RegExp(`group ${OTHER} .* runs another session than the restart sent at .*; not restarted again`));
    for (const delay of RETRY_BACKOFF_MS.slice(1)) {
      f.advance(delay);
      await a.tick();
    }
    assert.deepEqual(f.restarted(), [OTHER], 'the run changed since the restart: never restarted again');
  });
}

test('#139: only the session changed since the restart: not tried again', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  f.dash.onRestart = (id) => f.dash.groups.set(id, idle(id, { sessionId: 'sess-new' }));
  const a = f.make();
  await f.write(a);
  f.advance(RETRY_BACKOFF_MS[0]);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
  assert.equal(f.savedGroup(OTHER).outcome, 'renewed');
});

test('#139: the target of a restart is saved: a restarted component does not restart a group whose run changed since', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  await f.write(f.make());
  f.dash.groups.set(OTHER, idle(OTHER, { runId: 'run-2', sessionId: 'sess-2' }));
  const a = f.make();
  f.advance(RETRY_BACKOFF_MS[0]);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
  assert.equal(f.savedGroup(OTHER).outcome, 'renewed');
});

test('#139: two writes with unknown answers that did restart: each run is restarted once, the retries none', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  restartsAnyway(f);
  const a = f.make();
  await f.write(a, A1, S1);
  // The second write comes after the first restart was sent: the run it finds may predate it, so it is restarted.
  f.advance(1000);
  await f.write(a, A2, S2);
  assert.deepEqual(f.dash.restarts().map((c) => c[2].runId), [`run-${OTHER}`, `run-${OTHER}-1`]);
  f.advance(RETRY_BACKOFF_MS[0]);
  await a.tick();
  assert.deepEqual(f.saved().map((e) => e.groups[OTHER].outcome), ['renewed', 'renewed']);
  for (const delay of RETRY_BACKOFF_MS.slice(1)) {
    f.advance(delay);
    await a.tick();
  }
  assert.equal(f.restarted().length, 2);

  // A write made before an earlier event's restart was sent to the group: a later run started after the write.
  const g = await harness(t);
  g.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  g.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  restartsAnyway(g);
  const b = g.make();
  await g.write(b, A1, S1);
  g.advance(1000);
  await g.write(b, A2, S2);
  g.dash.groups.set(OTHER, idle(OTHER));
  g.advance(ACTIVATION_CHECK_MS);
  await b.tick();
  assert.equal(g.restarted().length, 1, 'the first event restarts the group; the second finds another run, started after its write');
  assert.deepEqual(g.saved().map((e) => e.groups[OTHER].outcome), ['unknown', 'renewed']);
});

test('two writes before the restarted session starts restart the group once; a session in between gets its own restart', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  await f.write(a, A1, S1);
  f.advance(5000);
  await f.write(a, A2, S2);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER], 'the first restart is accepted and its session has not started');
  f.advance(10_000);
  f.marker(OTHER, [[A1, S1], [A2, S2]]);
  f.advance(10_000);
  await f.write(a, A1, S1);
  assert.deepEqual(f.restarted(), [OTHER, OTHER], 'a session started after the restart: the next write restarts it again');
});

test('the restart time is taken before the request: a session marker written before the answer confirms the starter message', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
  f.dash.groups.set(DM, idle(DM));
  // The new session writes its marker while the restart request is still being answered.
  f.dash.onRestart = () => { f.advance(1); f.marker(DM, [[A1, S1]]); f.advance(1000); };
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
  f.dash.onRestart = () => {};
  f.advance(10_000);
  await f.write(a, A2, S2);
  assert.deepEqual(f.restarted(), [DM, DM], 'the session after the restart is seen: a later write restarts the group again');
});

test('an accepted restart that brings no session stops counting as pending after CONFIRM_WAIT_MS', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.advance(CONFIRM_WAIT_MS - 1000);
  await f.write(a, A2, S2);
  assert.deepEqual(f.restarted(), [OTHER], 'still pending');
  f.advance(1000);
  await f.write(a, A1, S2);
  assert.deepEqual(f.restarted(), [OTHER, OTHER], 'expired: the next write restarts it again');
});

test('#139: a restart request that fails is saved with its attempt and tried again after the backoff; success marks it done', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.restartFailure = new DashboardError('dashboard POST: HTTP 400', { kind: 'invalid', status: 400 });
  const a = f.make();
  const t0 = f.clock.t;
  await f.write(a);
  assert.match(f.lines.join('\n'), new RegExp(`restart of group ${OTHER} .*failed \\(dashboard POST: HTTP 400\\); tried again in 1 min`));
  const ev = f.saved().at(-1);
  assert.equal(ev.adoption_id, A1);
  assert.equal(ev.rendered_sha256, S1);
  assert.equal(ev.at, new Date(t0).toISOString());
  assert.equal(ev.listed_all, true);
  assert.deepEqual(f.savedGroup(OTHER), {
    outcome: 'failed', done: false, attempts: 1, first_at: new Date(t0).toISOString(), last_at: new Date(t0).toISOString(), last_outcome: 'failed',
    next_at: new Date(t0 + RETRY_BACKOFF_MS[0]).toISOString(), given_up_at: null,
    target: { run_id: `run-${OTHER}`, session_id: `sess-${OTHER}`, seen_at: new Date(t0).toISOString() },
  });
  f.dash.restartFailure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
  f.advance(RETRY_BACKOFF_MS[0] - ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, OTHER]);
  assert.deepEqual({ ...f.savedGroup(OTHER), first_at: null, last_at: null, target: null }, {
    outcome: 'accepted', done: true, attempts: 2, first_at: null, last_at: null, last_outcome: 'accepted', next_at: null, given_up_at: null, target: null,
  });
  for (let i = 0; i < 3; i++) {
    f.advance(RETRY_BACKOFF_MS.at(-1));
    await a.tick();
  }
  assert.deepEqual(f.restarted(), [OTHER, OTHER], 'never restarted again once accepted');
  assert.deepEqual(f.saved(), [], 'a handled event leaves the saved state');
});

test(`#139: restarts are tried with backoff 1/2/5/10/30 min and given up after ${RETRY_MAX_ATTEMPTS} attempts`, async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'not_submitted', reason: null, requestId: null });
  const a = f.make();
  await f.write(a);
  assert.deepEqual(RETRY_BACKOFF_MS, [1, 2, 5, 10, 30].map((m) => m * 60_000));
  for (const [i, delay] of RETRY_BACKOFF_MS.entries()) {
    f.advance(delay - 1000);
    await a.tick();
    assert.equal(f.restarted().length, i + 1, `not before ${delay / 60000} min`);
    assert.equal(f.savedGroup(OTHER).next_at, new Date(f.clock.t + 1000).toISOString());
    f.advance(1000);
    await a.tick();
    assert.equal(f.restarted().length, i + 2);
  }
  assert.equal(f.restarted().length, RETRY_MAX_ATTEMPTS);
  assert.deepEqual({ ...f.savedGroup(OTHER), first_at: null, last_at: null, target: null }, {
    outcome: 'given_up', done: true, attempts: RETRY_MAX_ATTEMPTS, first_at: null, last_at: null, last_outcome: 'not_submitted', next_at: null,
    given_up_at: new Date(f.clock.t).toISOString(), target: null,
  });
  assert.match(f.lines.join('\n'), new RegExp(`restart of group ${OTHER} .*given up after ${RETRY_MAX_ATTEMPTS} attempt\\(s\\) \\(last: not_submitted\\)`));
  for (let i = 0; i < 3; i++) {
    f.advance(RETRY_WINDOW_MS / 4);
    await a.tick();
  }
  assert.equal(f.restarted().length, RETRY_MAX_ATTEMPTS, 'stopped');
  assert.equal(f.savedGroup(OTHER).outcome, 'given_up', 'the final outcome stays saved');
  f.advance(RETRY_WINDOW_MS / 4);
  await a.tick();
  assert.deepEqual(f.saved(), [], 'dropped RETRY_WINDOW_MS after it was given up');
});

test('#139: a given-up restart raises the alert, pushed as a warning once a day; cleared once no saved event holds one', async (t) => {
  const f = await harness(t);
  f.state.setAlert(GIVEN_UP_ALERT, 'left from an earlier run');
  const a = f.make();
  await a.tick();
  assert.equal(f.alerts()[GIVEN_UP_ALERT], undefined, 'nothing given up: an alert left from an earlier run is cleared');
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.dash.answer = () => ({ outcome: 'not_submitted', reason: null, requestId: null });
  const giveUpAll = async (id, s) => {
    await f.write(a, id, s);
    for (const delay of RETRY_BACKOFF_MS) {
      f.advance(delay);
      await a.tick();
    }
  };
  const pushed = () => f.lines.filter((l) => / given up after /.test(l)).map((l) => l.match(/\[(\w+)\]/)[1]);
  await giveUpAll(A1, S1);
  assert.deepEqual(pushed(), ['warn', 'info'], 'two groups given up: one warning');
  assert.match(f.alerts()[GIVEN_UP_ALERT].message, /restart of group .* given up after 6 attempt\(s\) \(last: not_submitted\)/);
  f.advance(RETRY_WINDOW_MS - 1);
  await a.tick();
  assert.ok(f.alerts()[GIVEN_UP_ALERT], 'kept while the given-up outcome is saved');
  f.advance(1);
  await a.tick();
  assert.deepEqual(f.saved(), []);
  assert.equal(f.alerts()[GIVEN_UP_ALERT], undefined, 'cleared with it');
  await giveUpAll(A2, S2);
  assert.deepEqual(pushed(), ['warn', 'info', 'warn', 'info'], 'a day later: pushed again');
  assert.ok(f.alerts()[GIVEN_UP_ALERT]);
});

test('#139: no restart is tried later than 24 h after the first, however few were made', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  const a = f.make();
  await f.write(a);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  f.advance(RETRY_BACKOFF_MS[0]);
  await a.tick();
  assert.equal(f.savedGroup(OTHER).outcome, 'waiting_busy', 'waiting for an idle group is no attempt');
  assert.equal(f.savedGroup(OTHER).attempts, 1);
  f.advance(RETRY_WINDOW_MS);
  f.dash.groups.set(OTHER, idle(OTHER));
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
  assert.equal(f.savedGroup(OTHER).outcome, 'given_up');
});

test('a partial running list is read again at the next ticks, RELIST_MS at most; groups found later are targets too', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:late', idle('telegram:late'));
  f.dash.hidden.add('telegram:late');
  f.dash.listKnown = false;
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.dash.hidden.clear();
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, 'telegram:late'], 'restarted once, the first group not again');
  const lists = () => f.dash.calls.filter((c) => c[0] === 'list').length;
  f.advance(RELIST_MS);
  await a.tick();
  const n = lists();
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(lists(), n, 'not listed again after RELIST_MS');
});

test('#139: a running list that keeps failing is read once per tick for all events and read again until it works', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.dash.listFailure = new DashboardError('dashboard GET /api/groups: HTTP 500', { kind: 'unavailable', status: 500 });
  const a = f.make();
  await f.write(a, A1, S1);
  await f.write(a, A2, S2);
  await f.write(a, U(53), sha('bundle-3'));
  const lists = () => f.dash.calls.filter((c) => c[0] === 'list').length;
  assert.equal(lists(), 3, 'each write lists once');
  for (let i = 1; i <= 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.equal(lists(), 3 + i, 'one list per tick, shared by the events');
  }
  f.advance(RETRY_WINDOW_MS - 10 * ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.saved().map((e) => [e.listed_all, e.list_given_up_at]), [[false, null], [false, null], [false, null]], 'kept, listed again');
  assert.deepEqual(f.restarted(), []);
  f.dash.listFailure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(lists(), 3 + 5, 'the list that works is shared too');
  assert.deepEqual(f.restarted().sort(), [DM, OTHER], 'restarted once listed: two events wait for the first restart');
});

test(`#139: a running list that fails for ${RETRY_WINDOW_MS / 3600000} h after the event is given up; the event is kept that long again`, async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.listFailure = new DashboardError('dashboard GET /api/groups: HTTP 500', { kind: 'unavailable', status: 500 });
  const a = f.make();
  const t0 = f.clock.t;
  await f.write(a);
  f.advance(RETRY_WINDOW_MS - 1);
  await a.tick();
  assert.deepEqual(f.saved().map((e) => [e.listed_all, e.list_given_up_at]), [[false, null]]);
  f.advance(1);
  await a.tick();
  assert.deepEqual(f.saved().map((e) => [e.listed_all, e.list_given_up_at]), [[true, new Date(t0 + RETRY_WINDOW_MS).toISOString()]]);
  assert.match(f.lines.join('\n'), /\[warn\] running session groups of the write of adoption .* not listed within 24 h \(last: dashboard GET \/api\/groups: HTTP 500\); given up/);
  assert.match(f.alerts()[GIVEN_UP_ALERT].message, /not listed within 24 h/);
  const lists = f.dash.calls.filter((c) => c[0] === 'list').length;
  f.dash.listFailure = null;
  const b = f.make();
  f.advance(RETRY_WINDOW_MS - 1);
  await b.tick();
  assert.equal(f.dash.calls.filter((c) => c[0] === 'list').length, lists, 'not listed again, after a component restart too');
  assert.deepEqual(f.restarted(), []);
  assert.equal(f.saved().length, 1, 'the outcome stays saved');
  f.advance(1);
  await b.tick();
  assert.deepEqual(f.saved(), []);
  assert.equal(f.alerts()[GIVEN_UP_ALERT], undefined);
});

test('starter message: a DM group missing from a partial list is looked up by its detail', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  f.dash.hidden.add(DM);
  f.dash.listKnown = false;
  const a = f.make();
  await f.write(a);
  assert.deepEqual(await a.welcome(A1, { conversationId: 'cv-1' }), { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  f.dash.groups.set(DM, idle(DM));
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  const g = await harness(t);
  g.dash.listKnown = false;
  const b = g.make();
  await g.write(b);
  assert.equal(await b.welcome(A1, { conversationId: 'cv-1' }), null, 'not found: sent at once');
});

test('starter message: the template loop waits WELCOME_LIST_WAIT_MS at most for the list; the message is held and released once its group is not running', async (t) => {
  const f = await harness(t);
  let open;
  f.dash.listGate = new Promise((resolve) => { open = resolve; });
  const a = f.make();
  f.adopt(A1, S1);
  a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = a.welcome(A1, { conversationId: 'cv-1' });
  t.mock.timers.tick(WELCOME_LIST_WAIT_MS);
  const hold = await w;
  t.mock.timers.reset();
  assert.equal(hold.group, DM);
  assert.equal(a.welcomeHold(A1), 'held');
  open();
  await a.settled();
  await a.holdTick();
  assert.equal(a.welcomeHold(A1), 'not_running');
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
});

test('a removal that unslotted a template is a write event: each running group whose session predates it is restarted once', async (t) => {
  const f = await harness(t);
  f.fake.script('POST', C10, recordAll, recordAll);
  f.dash.groups.set(DM, idle(DM));
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:fresh', idle('telegram:fresh'));
  f.dash.groups.set('telegram:off', idle('telegram:off', { presence: 'not_running' }));
  const a = f.make();
  f.adopt(A1, S1);
  f.adopt(A2, S2);
  f.marker(DM, [[A1, S1], [A2, S2]], f.clock.t - 60_000);
  f.marker(OTHER, [[A1, S1], [A2, S2]], f.clock.t - 60_000);
  f.state.update('adoptions', {}, (d) => { d[A1].state = 'removed'; });
  const at = f.clock.t;
  f.marker('telegram:fresh', [[A2, S2]], at);
  assert.equal(a.recordRemove({ adoptionId: A1, at: new Date(at).toISOString() }), 'pending');
  await a.settled();
  assert.deepEqual(f.restarted().sort(), [DM, OTHER]);
  assert.deepEqual(f.dash.restarts().find((c) => c[1] === OTHER)[2], { runId: `run-${OTHER}`, sessionId: `sess-${OTHER}` });
  assert.ok(!f.dash.calls.some((c) => c[1] === 'telegram:off'));
  assert.equal(f.state.read('adoptions', {})[A1].written_at, undefined, 'a removal records no write time');
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'no starter message is held for a removal');
  // The restarted sessions start without the removed adoption: nothing is reported for it, nothing restarted again.
  f.advance(10_000);
  f.marker(DM, [[A2, S2]]);
  f.marker(OTHER, [[A2, S2]]);
  for (let i = 0; i < 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
  }
  assert.equal(f.restarted().length, 2, 'at most once per group per removal');
  assert.ok(!f.reports().some((r) => r.adoption_id === A1));
});

test('a removal event follows the write-event rules: busy groups wait, a pending accepted restart is not repeated', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a, A1, S1);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.advance(5000);
  a.recordRemove({ adoptionId: A2, at: new Date(f.clock.t).toISOString() });
  await a.settled();
  assert.deepEqual(f.restarted(), [OTHER], 'the restart of the write is still pending; DM is busy');
  f.dash.groups.set(DM, idle(DM));
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, DM], 'DM restarted once for both events');
});

test('no write event, no restart: ticks with idle running groups and old markers restart nothing', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.adopt(A1, S1);
  f.marker(OTHER, [[A1, sha('older')]], f.clock.t - 3600_000);
  const a = f.make();
  for (let i = 0; i < 5; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
  }
  assert.deepEqual(f.restarted(), []);
  assert.ok(!f.dash.calls.some((c) => c[0] === 'list'));
});

test('a template file edited by hand restarts nothing and is reported as inject missing exactly once', async (t) => {
  const f = await harness(t);
  const zylosDir = tmpHome();
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'config.json'), JSON.stringify({ session_mode: 'multi' }));
  const template = path.join(f.dataDir, 'templates', A1, 'inject.md');
  fs.mkdirSync(path.dirname(template), { recursive: true });
  fs.writeFileSync(template, 'original');
  writeSlots(f.dataDir, { 1: { adoption_id: A1, inject_sha256: sha('original'), bundle_sha256: S1 } });
  const emit = (group) => emitSlot(1, {
    dataDir: f.dataDir, zylosDir, now: f.now, env: {}, payload: { session_group: group, session_id: 'session' },
  });
  f.fake.script('POST', C10, recordAll, recordAll, recordAll);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  f.advance(10_000);
  assert.notEqual(emit(OTHER), '');
  assert.notEqual(emit(DM), '');
  await a.tick();
  assert.deepEqual(f.reports(), [{ kind: 'template_activated', adoption_id: A1, rendered_sha256: S1 }]);
  const before = f.restarted().length;
  // The file is edited: the shard no longer prints it, so the next sessions start without it.
  fs.writeFileSync(template, 'edited');
  for (const group of [OTHER, DM, OTHER]) {
    f.advance(ACTIVATION_CHECK_MS);
    assert.equal(emit(group), '');
    await a.tick();
  }
  assert.equal(f.restarted().length, before, 'no restart');
  assert.deepEqual(f.reports().slice(1), [{ kind: 'template_inject_missing', adoption_id: A1, rendered_sha256: S1 }]);
  assert.equal(f.reports().length, 2);
});

test('template_activated is reported once the first group shows the written sha; a marker from before the write reports nothing', async (t) => {
  const f = await harness(t);
  f.fake.script('POST', C10, recordAll, recordAll);
  const a = f.make();
  f.marker(OTHER, [[A1, S1]], f.clock.t - 1000);
  await f.write(a);
  await a.tick();
  assert.deepEqual(f.reports(), []);
  f.advance(1000);
  f.marker(DM, [[A1, S1]]);
  await a.tick();
  f.advance(1000);
  f.marker(OTHER, [[A1, S1]]);
  await a.tick();
  assert.deepEqual(f.reports(), [{ kind: 'template_activated', adoption_id: A1, rendered_sha256: S1 }]);
});

test('a tick or a write event that fails does not stop the next; a restarted component resumes the restarts still due', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  const realGroup = f.dash.group;
  f.dash.group = async () => { throw new DashboardError('dashboard GET: HTTP 502', { kind: 'unavailable', status: 502 }); };
  f.advance(ACTIVATION_CHECK_MS);
  assert.equal(await a.tick(), 'groups');
  f.dash.group = realGroup;
  f.dash.groups.set(OTHER, idle(OTHER));
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);

  const g = await harness(t);
  g.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  await g.write(g.make());
  g.dash.groups.set(OTHER, idle(OTHER));
  const again = g.make();
  for (let i = 0; i < 3; i++) {
    g.advance(ACTIVATION_CHECK_MS);
    await again.tick();
  }
  assert.deepEqual(g.restarted(), [OTHER], 'the earlier write is resumed, its group restarted once');
});

test('#139: without a usable Dashboard nothing is restarted and the alert is raised; the event is kept and restarted once it is back', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.failure = new DashboardError('no Dashboard API key', { kind: 'no_credential' });
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), []);
  assert.match(f.alerts()[CREDENTIAL_ALERT].message, /no Dashboard API key/);
  for (let i = 0; i < 3; i++) {
    f.advance(CONFIRM_WAIT_MS);
    await a.tick();
  }
  assert.deepEqual(f.saved().map((e) => [e.adoption_id, e.listed_all]), [[A1, false]], 'kept, not listed yet');
  f.dash.failure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER], 'the kept write event is retried');
  assert.equal(f.alerts()[CREDENTIAL_ALERT], undefined);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
});

test('#139: a Dashboard that becomes unavailable mid-event keeps the targets, with no attempt counted', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.failure = new DashboardError('dashboard GET /api/groups: not reachable', { kind: 'unreachable' });
  for (let i = 0; i < 4; i++) {
    f.advance(RETRY_BACKOFF_MS.at(-1));
    await a.tick();
  }
  assert.deepEqual(f.restarted(), []);
  assert.deepEqual(f.savedGroup(OTHER), {
    outcome: 'waiting_busy', done: false, attempts: 0, first_at: null, last_at: null, last_outcome: null, next_at: null, given_up_at: null, target: null,
  });
  f.dash.failure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);
});

test('#139: a restart refused for the key (401 or 403) keeps the write event: the groups are restarted once the key works again', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.dash.restartFailure = new DashboardError('dashboard POST: HTTP 403 insufficient_scope', { kind: 'credential', status: 403, code: 'insufficient_scope' });
  const a = f.make();
  await f.write(a);
  assert.equal(f.restarted().length, 1, 'the next group is not tried while the key is refused');
  assert.ok(f.alerts()[CREDENTIAL_ALERT]);
  assert.equal(f.savedGroup(f.restarted()[0]).attempts, 0, 'a refused key is no attempt');
  f.dash.restartFailure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted().slice(1).sort(), [DM, OTHER]);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(f.restarted().length, 3);
});

test('#139: a restarted component resumes the saved events: a retry keeps its next_at, a group never listed is listed', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.answer = () => ({ outcome: 'not_submitted', reason: null, requestId: null });
  const first = f.make();
  await f.write(first);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.dash.failure = new DashboardError('dashboard POST /api/auth/token: not reachable', { kind: 'unreachable' });
  f.dash.groups.set(DM, idle(DM));
  // OTHER is not in the running list of the second write: only DM is its target.
  f.dash.hidden.add(OTHER);
  f.advance(1000);
  await f.write(first, A2, S2);
  assert.deepEqual(f.saved().map((e) => [e.adoption_id, e.listed_all, Object.keys(e.groups)]), [[A1, true, [OTHER]], [A2, false, []]]);

  f.dash.failure = null;
  f.dash.answer = () => ({ outcome: 'accepted', reason: null, requestId: 'req-2' });
  const a = f.make();
  assert.match(f.lines.join('\n'), /2 template write event\(s\) resumed: 1 session group\(s\) still to restart, running groups listed again/);
  f.advance(RETRY_BACKOFF_MS[0] - 2000);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, DM], 'the unlisted event is listed and its group restarted; the retry is not due yet');
  f.advance(1000);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, DM, OTHER], 'the retry made at its saved next_at');
  assert.equal(f.saved()[0].groups[OTHER].attempts, 2);
  assert.equal(f.saved()[0].groups[OTHER].done, true);
});

test('#139: no group is restarted twice: an accepted restart saved before a restart counts as pending, and two events share one restart', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const first = f.make();
  await f.write(first);
  assert.deepEqual(f.restarted(), [OTHER]);
  // The component restarts before the restarted session wrote its marker; a new write follows.
  const a = f.make();
  f.advance(5000);
  await f.write(a, A2, S2);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER], 'the saved accepted restart is still pending');
  assert.equal(f.savedGroup(OTHER).outcome, 'restart_pending');

  // Two saved events waiting on one group's retry, checked by the tick and the starter hold together: one restart.
  const g = await harness(t);
  g.dash.groups.set(DM, idle(DM));
  g.dash.answer = () => ({ outcome: 'unknown', reason: null, requestId: null });
  const b0 = g.make();
  await g.write(b0, A1, S1);
  await g.write(b0, A2, S2);
  assert.deepEqual(g.restarted(), [DM, DM], 'each event made its first attempt');
  g.dash.answer = () => ({ outcome: 'accepted', reason: null, requestId: 'req-3' });
  const b = g.make();
  g.advance(RETRY_BACKOFF_MS[0]);
  await Promise.all([b.tick(), b.tick()]);
  assert.deepEqual(g.restarted(), [DM, DM, DM], 'one retry for both events');
  assert.deepEqual(g.saved().map((e) => e.groups[DM].outcome).sort(), ['accepted', 'restart_pending']);
  g.advance(RETRY_BACKOFF_MS.at(-1));
  await b.tick();
  assert.equal(g.restarted().length, 3);
});

test('#139: an unreadable saved entry is left out; an unreadable saved state is moved to corrupt/ with an alert; the module starts without it', async (t) => {
  const f = await harness(t);
  const now = new Date(f.clock.t).toISOString();
  f.state.write(STATE_DOC, { events: [{ at: 'x', adoption_id: A1 }, { at: now, started_at: now, adoption_id: 'nope' }, { at: now, started_at: now, adoption_id: A1 }, 7] });
  const a = f.make();
  await a.tick();
  assert.deepEqual(f.saved(), []);
  for (const [i, text] of ['{oops', '{"events":7}'].entries()) {
    fs.writeFileSync(path.join(f.state.dir, `${STATE_DOC}.json`), text);
    const b = f.make();
    assert.match(f.lines.join('\n'), new RegExp(`\\[error\\] activation: ${STATE_DOC}\\.json is unreadable .*; it was moved aside`));
    assert.match(f.alerts()[`corrupt:${STATE_DOC}`].message, /moved aside/);
    const aside = fs.readdirSync(path.join(f.state.dir, 'corrupt')).filter((n) => n.startsWith(`${STATE_DOC}-`));
    assert.equal(aside.length, i + 1, 'kept in corrupt/ for inspection');
    assert.ok(aside.some((n) => fs.readFileSync(path.join(f.state.dir, 'corrupt', n), 'utf8') === text));
    assert.equal(fs.existsSync(path.join(f.state.dir, `${STATE_DOC}.json`)), false);
    f.dash.groups.set(OTHER, idle(OTHER));
    await f.write(b);
    assert.equal(f.restarted().length, i + 1);
    fs.rmSync(path.join(f.state.dir, `${STATE_DOC}.json`), { force: true });
  }
});

test('starter message: a tick between the write and the welcome does not lose an event already handled', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [DM], 'the idle DM group is restarted at once');
  await a.tick();
  assert.deepEqual(await a.welcome(A1, { conversationId: 'cv-1' }), { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  f.advance(1000);
  f.marker(DM, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  f.advance(CONFIRM_WAIT_MS);
  await a.tick();
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'a handled event is dropped after CONFIRM_WAIT_MS');
});

test('single mode: a tick between the write and the welcome does not lose an event already handled', async (t) => {
  const f = await harness(t, { mode: 'single' });
  f.dash.groups.set('origin', idle('origin'));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), ['origin']);
  await a.tick();
  assert.equal((await a.welcome(A1)).group, 'origin');
});

test('single mode: the Origin group is the one target and the DM group of a starter message', async (t) => {
  const f = await harness(t, { mode: 'single' });
  f.dash.groups.set('origin', idle('origin', { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  const hold = await a.welcome(A1);
  assert.equal(hold.group, 'origin');
  const core = { fullGroup: async (g) => `openmax-2:${g}` };
  assert.equal(await dmGroupId('single', null, core), 'origin');
  assert.equal(await dmGroupId('multi', 'c9', core), 'openmax-2:dm-c9', 'the full name comes from Core');
  assert.equal(await dmGroupId('multi', null, core), null);
});

test('starter message: the DM group is named by Core, so a namespace other than openmax is held and confirmed (#390)', async (t) => {
  const f = await harness(t);
  const DM2 = 'openmax-2:dm-cv-1';
  const asked = [];
  const sessionGroups = { fullGroup: async (g) => { asked.push(g); return `openmax-2:${g}`; } };
  f.dash.groups.set(DM2, idle(DM2));
  const a = f.make({ sessionGroups });
  await f.write(a);
  const hold = await a.welcome(A1, { conversationId: 'cv-1' });
  assert.deepEqual(asked, ['dm-cv-1']);
  assert.deepEqual(hold, { until: f.clock.t + CONFIRM_WAIT_MS, group: DM2 }, 'held for the running group, not sent at once');
  assert.equal(a.welcomeHold(A1), 'held');
  f.advance(3000);
  f.marker(DM, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'held', 'a marker under openmax: is not this group');
  f.marker(DM2, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
});

test('starter message: without Core c4-db.js the DM group falls back to the openmax: prefix', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(await a.welcome(A1, { conversationId: 'cv-1' }), { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
});

test('starter message: sent at once when its DM group is not running; held while it runs until its marker shows the template', async (t) => {
  const f = await harness(t);
  const a = f.make();
  f.dash.groups.set(OTHER, idle(OTHER));
  await f.write(a);
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'the DM group is not running');

  f.dash.groups.set(DM, idle(DM));
  f.advance(1000);
  await f.write(a);
  const hold = await a.welcome(A1, { conversationId: 'cv-1' });
  assert.deepEqual(hold, { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  assert.ok(f.restarted().includes(DM), 'an idle DM group is restarted at once');
  assert.equal(a.holding(), 1);
  assert.equal(a.welcomeHold(A1), 'held');
  f.advance(3000);
  f.marker(DM, [[A1, sha('other')]]);
  assert.equal(a.welcomeHold(A1), 'held', 'the marker must show the written sha');
  f.marker(DM, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  assert.equal(a.holding(), 0);
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
});

test('starter message: a busy DM group is checked at the first hold tick, then every 5 s while the message is held, and restarted once idle', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
  const checks = () => f.dash.calls.filter((c) => c[0] === 'group' && c[1] === DM).length;
  let n = checks();
  await a.holdTick();
  assert.equal(checks(), n + 1, 'checked at once, not 5 s after the hold');
  n = checks();
  f.advance(DM_RESTART_CHECK_MS - 1);
  await a.holdTick();
  assert.equal(checks(), n);
  f.advance(1);
  await a.holdTick();
  assert.equal(checks(), n + 1);
  f.dash.groups.set(DM, idle(DM));
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
});

test('starter message: the DM group of a just hired Agent, idle 0 s with nothing running or queued, is restarted at the first hold tick; other groups keep the 5 s idle rule', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { duration: 0 }));
  f.dash.groups.set(OTHER, idle(OTHER, { duration: 0 }));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [], 'idle 0 s: not restarted by the write check');
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  f.dash.groups.set(OTHER, idle(OTHER, { duration: 5 }));
  await a.tick();
  assert.deepEqual(f.restarted(), [DM, OTHER]);
});

for (const [name, over] of [
  ['working', { stateKind: 'working' }],
  ['a tool running', { tool: 'Bash' }],
  ['queued work', { flags: ['queued'] }],
  ['blocked', { flags: ['blocked'] }],
  ['a stale status', { stale: true }],
]) {
  test(`starter message: the DM group of a just hired Agent with ${name} is not restarted, idle 0 s or not`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(DM, idle(DM, { duration: 0, ...over }));
    const a = f.make();
    await f.write(a);
    assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
    for (let i = 0; i < 3; i++) {
      await a.holdTick();
      f.advance(DM_RESTART_CHECK_MS);
    }
    assert.deepEqual(f.restarted(), []);
  });
}

test('starter message: released after 5 minutes without its marker, with the alert naming the group, the restart and the wait', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  await a.welcome(A1, { conversationId: 'cv-1' });
  f.advance(CONFIRM_WAIT_MS - 1);
  assert.equal(a.welcomeHold(A1), 'held');
  f.advance(1);
  assert.equal(a.welcomeHold(A1), 'expired');
  assert.match(f.alerts()[WELCOME_ALERT].message, new RegExp(`group ${DM}.*restart: waiting_busy, waited 300 s`));
  assert.equal(a.welcomeHold(A1), 'lost');
});

test('starter message: sent at once with the alert when its DM cannot be named, and at once without when degraded', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  assert.equal(await a.welcome(A1, { conversationId: null }), null);
  assert.match(f.alerts()[WELCOME_ALERT].message, /dm_unresolved/);

  const g = await harness(t);
  g.dash.groups.set(DM, idle(DM));
  g.dash.failure = new DashboardError('dashboard POST /api/auth/token: not reachable', { kind: 'unreachable' });
  const b = g.make();
  await g.write(b);
  assert.equal(await b.welcome(A1, { conversationId: 'cv-1' }), null);
  assert.equal(g.alerts()[WELCOME_ALERT], undefined);

  const k = await harness(t);
  k.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const c = k.make();
  await k.write(c);
  assert.ok(await c.welcome(A1, { conversationId: 'cv-1' }));
  k.dash.groups.set(DM, idle(DM));
  k.dash.restartFailure = new DashboardError('dashboard POST: HTTP 401', { kind: 'credential', status: 401 });
  k.advance(DM_RESTART_CHECK_MS);
  await c.holdTick();
  assert.equal(c.welcomeHold(A1), 'degraded', 'a key refused while held releases the message without the note');
});

test('#139 starter message: held again once the Dashboard is back, whether found by a group check or by the running list', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  f.dash.failure = new DashboardError('dashboard GET /api/groups: not reachable', { kind: 'unreachable' });
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'sent at once while the Dashboard cannot be used');
  f.dash.failure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }), 'the group check reached the Dashboard: held');
  assert.equal(a.welcomeHold(A1), 'held');

  const g = await harness(t);
  g.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  g.dash.failure = new DashboardError('dashboard POST /api/auth/token: not reachable', { kind: 'unreachable' });
  const b = g.make();
  await g.write(b);
  assert.equal(await b.welcome(A1, { conversationId: 'cv-1' }), null);
  g.dash.failure = null;
  // Only the list works: the group detail fails, not for the key.
  g.dash.group = async () => { throw new DashboardError('dashboard GET: HTTP 502', { kind: 'unavailable', status: 502 }); };
  g.advance(ACTIVATION_CHECK_MS);
  await b.tick();
  assert.ok(await b.welcome(A1, { conversationId: 'cv-1' }), 'the running list reached the Dashboard: held');
});

test('alerts are pushed as a warning at most once a day per type', () => {
  const set = new Map();
  const lines = [];
  const clock = { t: 0 };
  const al = createDailyAlerts({ state: { setAlert: (k, m) => set.set(k, m) }, logger: { warn: (l) => lines.push(['warn', l]), info: (l) => lines.push(['info', l]) }, now: () => clock.t });
  al.raise('x', 'one');
  al.raise('x', 'two');
  al.raise('y', 'three');
  clock.t += ALERT_PUSH_MS;
  al.raise('x', 'four');
  assert.deepEqual(lines.map((l) => l[0]), ['warn', 'info', 'warn', 'warn']);
  assert.equal(set.get('x'), 'four');
});

test('legacy path unchanged: without a session mode a write goes to the pending record and the Dashboard is never used', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  f.adopt(A1, S1);
  assert.equal(a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() }), 'pending');
  await a.settled();
  assert.deepEqual(f.state.read('activation', null).pending.targets, [{ adoption_id: A1, rendered_sha256: S1 }]);
  assert.equal(a.isPending(A1), true);
  assert.equal(a.groupMode(), null);
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'the runtime status is unknown: sent as before');
  await a.tick();
  assert.deepEqual(f.dash.calls, []);
  assert.equal(f.state.read('adoptions', {})[A1].written_at, undefined);
  assert.equal(fs.existsSync(path.join(f.dataDir, GROUP_MARKER_DIR)), false);
});

test('legacy path unchanged: without a session mode a removal goes to the pending record and the Dashboard is never used', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  assert.equal(a.recordRemove({ adoptionId: A1, at: new Date(f.clock.t).toISOString() }), undefined);
  await a.settled();
  assert.deepEqual(f.state.read('activation', null).pending.removed, [A1]);
  await a.tick();
  assert.deepEqual(f.dash.calls, []);
});

test('on 1.x the legacy record is left alone and holds nothing', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  const a = f.make();
  f.adopt(A1, S1);
  a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() });
  f.m.value = 'multi';
  assert.equal(a.isPending(A1), false);
  assert.equal(a.groupMode(), 'multi');
  await a.tick();
  assert.ok(f.state.read('activation', null).pending, 'kept for a return to the legacy path');
});

// A market skill turned off, uninstalled or revoked, then the next activation check (which hands it to the session groups).
const skillChange = async (f, a) => {
  a.recordSkillChange({ at: new Date(f.clock.t).toISOString() });
};
const skillTick = async (f, a) => {
  await a.tick();
  await a.settled();
};

test('skills: a market skill turned off restarts every idle running group whose session started before it; one with a newer session is left', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:fresh', idle('telegram:fresh'));
  f.marker(OTHER, [], f.clock.t - 60_000);
  const a = f.make();
  f.advance(1000);
  await skillChange(f, a);
  f.advance(1000);
  f.marker('telegram:fresh', [], f.clock.t);
  await skillTick(f, a);
  assert.deepEqual(f.restarted().sort(), [DM, OTHER]);
  assert.equal(f.state.read('activation', null).skills, null, 'handed to the session groups');
  assert.equal(f.saved().at(-1).kind, 'skills');
  assert.match(f.lines.join('\n'), /market skill change: 2 of 3 running session group\(s\) to restart once idle/);
  for (let i = 0; i < 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await skillTick(f, a);
  }
  assert.equal(f.restarted().length, 2, 'at most once per group');
});

test('skills: a busy group waits and is restarted once idle', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  const a = f.make();
  await skillChange(f, a);
  await skillTick(f, a);
  f.advance(ACTIVATION_CHECK_MS);
  await skillTick(f, a);
  assert.deepEqual(f.restarted(), []);
  assert.equal(f.savedGroup(OTHER).outcome, 'waiting_busy');
  f.dash.groups.set(OTHER, idle(OTHER));
  f.advance(ACTIVATION_CHECK_MS);
  await skillTick(f, a);
  assert.deepEqual(f.restarted(), [OTHER]);
});

test('skills: changes before the next check share one write event and one restart per group', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  await skillChange(f, a);
  f.advance(1000);
  await skillChange(f, a);
  f.advance(1000);
  await skillChange(f, a);
  await skillTick(f, a);
  assert.equal(f.saved().length, 1);
  assert.equal(f.saved()[0].at, new Date(f.clock.t).toISOString(), 'the event is at the latest change');
  assert.deepEqual(f.restarted(), [OTHER]);
  // A change right after the accepted restart, before its session started, rides on it.
  f.advance(1000);
  await skillChange(f, a);
  f.advance(ACTIVATION_CHECK_MS);
  await skillTick(f, a);
  assert.deepEqual(f.restarted(), [OTHER]);
});

test('skills: a restart that fails is tried again after the backoff and is resumed by a restarted component; nothing throws', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.restartFailure = new DashboardError('dashboard POST: HTTP 400', { kind: 'invalid', status: 400 });
  const a = f.make();
  await skillChange(f, a);
  await skillTick(f, a);
  assert.match(f.lines.join('\n'), new RegExp(`restart of group ${OTHER} for the market skill change failed \\(dashboard POST: HTTP 400\\); tried again in 1 min`));
  assert.equal(f.savedGroup(OTHER).attempts, 1);
  f.dash.restartFailure = null;
  // The component restarts: the saved event is resumed and its group restarted after the backoff.
  const b = f.make();
  f.advance(RETRY_BACKOFF_MS[0]);
  await skillTick(f, b);
  assert.deepEqual(f.restarted(), [OTHER, OTHER]);
  assert.equal(f.savedGroup(OTHER).outcome, 'accepted');
  assert.match(f.lines.join('\n'), /restart of group .* for the market skill change accepted/);
});

test('skills: while the Dashboard cannot be used the event waits for it; the control queue is never used on 1.x', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.failure = new DashboardError('no Dashboard API key', { kind: 'no_credential' });
  let enqueued = 0;
  const a = f.make({ control: { enqueue: async () => { enqueued += 1; return { id: 1 }; } } });
  await skillChange(f, a);
  await skillTick(f, a);
  assert.deepEqual(f.restarted(), []);
  assert.ok(f.alerts()[CREDENTIAL_ALERT]);
  f.dash.failure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await skillTick(f, a);
  assert.deepEqual(f.restarted(), [OTHER]);
  assert.equal(enqueued, 0);
});
