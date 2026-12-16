import { EventEmitter } from 'node:events';
import { STARTER_CHECK_MS } from './starter.js';
import { ACTIVATION_CHECK_MS } from './activation.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FAKE_KEY, ROOT, VALID_ENV, baseEnv, tmpHome } from './test-support/helpers.js';
import { fakeCursor, marketHarness, startFakeMarket } from './test-support/fake/market.js';
import { AGENT, ORG, U } from './test-support/fake/pull.js';
import { fakeZylos, setFakeCoreVersion } from './test-support/fake/zylos.js';
import {
  GUARD_RECHECK_MS, SETUP_GIVEN_UP_ALERT, SETUP_RETRY_BACKOFF_MS, SETUP_RETRY_WINDOW_MS,
  attachSupervisorIpc, buildTasks, createRuntime, finishPendingSetup, main, passesGuard, revocationEnforcer, runtimeGuard,
} from './app.js';
import { GUARD_FILE, STANDALONE_DATA_REL, YIELD_FILE, checkStandaloneGuard } from './guard.js';
import { runSetupInWorker } from './setup.js';
import { EXIT_GUARDED, SETUP_PENDING_FILE } from './config.js';
import { StateLockedError } from './state.js';
import { writeConfig } from './config.js';
import { POLICY_SHA256 } from './policy/pin.js';

test('one poll round pulls revocations, then intents; a second runtime is locked out', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const dataDir = path.join(tmpHome(), 'd');
  const zylosDir = path.join(tmpHome(), 'zylos');
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  fs.mkdirSync(path.join(skillsDir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'notes', 'SKILL.md'), '---\nname: notes\n---\n');
  const rt = createRuntime({ config, dataDir, logger, skillsDir, zylosDir });
  t.after(() => rt.state.close());
  assert.throws(() => createRuntime({ config, dataDir, logger, skillsDir, zylosDir }), StateLockedError);
  fake.script('POST', `/api/v1/orgs/${ORG}/revocations:query`, { status: 200, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/install-intents:query`,
    { status: 200, json: { items: [], has_more: false, next_after_seq: 3, policy_sha256: POLICY_SHA256 } });
  fake.script('GET', `/api/v1/orgs/${ORG}/agents/${AGENT}/skills`, { status: 200, json: { items: [] } });
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/local-skills:report`, { status: 200, json: { accepted: 1, dropped: 0, unchanged: false } });
  const poll = buildTasks(logger, rt).find((x) => x.name === 'poll');
  await poll.run();
  assert.deepEqual(fake.market().map((r) => r.path.split('/').at(-1)), ['revocations:query', 'install-intents:query', 'skills', 'local-skills:report']);
  assert.deepEqual(fake.market().at(-1).json.items, [{ location_id: 'notes', name: 'notes', source: 'local' }]);
  assert.equal(rt.state.read('intents', null).after_seq, 3);
  assert.deepEqual(Object.keys(rt.state.read('status', null).alerts), []);
  assert.equal(rt.state.read('status', null).runs.reconcile.outcome, 'ok');
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/install-intents:query`, { status: 204 });
  await poll.run();
  assert.equal(fake.market().filter((r) => r.path.endsWith('/skills')).length, 1, 'reconcile is not run every round');
  assert.equal(fake.market().filter((r) => r.path.endsWith(':report')).length, 1, 'the local skill report is not sent every round');
});

test('a poll round runs skill and template intents, then starter messages, then reconciles and reports local skills, also when they throw', async () => {
  const calls = [];
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const pull = { pull: async () => calls.push('pull') };
  const skills = { runRound: async () => { calls.push('skills'); throw new Error('boom'); } };
  const templates = { runNext: async () => { calls.push('templates'); throw new Error('templates'); } };
  const starter = { runAll: async () => calls.push('starter') };
  const reconcile = { maybeRun: async () => { calls.push('reconcile'); throw new Error('reconcile'); } };
  const localSkills = { maybeRun: async () => calls.push('local skills') };
  const poll = buildTasks(logger, { revocations: pull, intents: pull, skills, templates, starter, reconcile, localSkills }).find((x) => x.name === 'poll');
  await assert.rejects(poll.run(), /boom|templates|reconcile/);
  assert.deepEqual(calls, ['pull', 'pull', 'skills', 'templates', 'starter', 'reconcile', 'local skills']);
});

test('revocations are enforced on skills, then templates; a failure in one still runs the other and is rethrown', async () => {
  const calls = [];
  const skills = { enforceRevocations: () => calls.push('skills') };
  const templates = { sweepRevoked: () => calls.push('templates') };
  await revocationEnforcer({ skills, templates: () => templates })();
  assert.deepEqual(calls, ['skills', 'templates']);
  for (const broken of ['skills', 'templates']) {
    calls.length = 0;
    const boom = () => { calls.push(broken); throw new Error(broken); };
    const enforce = revocationEnforcer({
      skills: broken === 'skills' ? { enforceRevocations: boom } : skills, templates: () => (broken === 'templates' ? { sweepRevoked: boom } : templates),
    });
    await assert.rejects(enforce(), new RegExp(broken));
    assert.deepEqual(calls, ['skills', 'templates']);
  }
  await revocationEnforcer({ skills, templates: () => null })();
});

test('a poll round runs skill intents, then a template intent, even when the skill round throws', async () => {
  const calls = [];
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const pull = { pull: async () => calls.push('pull') };
  for (const fail of [false, true]) {
    calls.length = 0;
    const skills = { runRound: async () => { calls.push('skills'); if (fail) throw new Error('boom'); } };
    const templates = { runNext: async () => calls.push('templates') };
    const poll = buildTasks(logger, { revocations: pull, intents: pull, skills, templates }).find((x) => x.name === 'poll');
    if (fail) await assert.rejects(poll.run(), /boom/);
    else await poll.run();
    assert.deepEqual(calls, ['pull', 'pull', 'skills', 'templates']);
  }
});

test('the poll round is skipped while the token belongs to another member', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const other = '7d3e2c1b-2222-4b3a-8c2d-eeeeeeeeeeee';
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: other, orgs: { [ORG]: { member_id: other } } };
  const rt = createRuntime({ config, dataDir: path.join(tmpHome(), 'd'), logger });
  t.after(() => rt.state.close());
  const poll = buildTasks(logger, rt).find((x) => x.name === 'poll');
  await poll.run();
  await poll.run();
  assert.equal(fake.market().length, 0);
  assert.match(rt.state.read('status', null).alerts.identity_mismatch.message, new RegExp(`belongs to member ${AGENT}`));
  assert.equal(lines.filter((l) => l.includes('belongs to member')).length, 1);
});

async function sandboxActivation(t, { scope = 'openmax', sessionMode = null } = {}) {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug: l => lines.push(l), info() {}, warn() {}, error() {} };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT };
  const zylosDir = tmpHome();
  let instance = sessionMode ? Response.json({ session_mode: { sessionMode } })
    : Response.json({ code: 'SANDBOX_SUSPENDED' }, { status: 403 });
  const calls = [];
  const restarts = [];
  const groups = ['openmax', 'telegram'].map(channel => ({
    id: `${channel}:dm-test`, presence: 'running', state: { kind: 'idle' }, duration: 30,
    run: { runId: `run-${channel}`, sessionId: `session-${channel}` },
  }));
  // The gateway projects the group list to the authorized channel scope.
  const visible = groups.filter(group => scope === '*' || group.id.startsWith(`${scope}:`));
  const rt = createRuntime({
    config, zylosDir, dataDir: path.join(tmpHome(), 'd'), logger, sandboxed: true,
    async fetchImpl(url, init) {
      assert.equal(url.host, '127.0.0.1:18765');
      assert.equal(init.headers.Authorization, undefined);
      calls.push(url.pathname);
      if (url.pathname === '/api/instance') return instance.clone();
      if (url.pathname === '/api/host/grants') {
        return Response.json({ component: 'openmax', dashboardApi: ['groups.read', 'groups.control']
          .map(action => ({ action, scope: { channel: scope } })) });
      }
      if (url.pathname === '/api/groups') {
        assert.equal(url.search, '?side=running&limit=100');
        return Response.json({ items: visible });
      }
      for (const group of visible) {
        const detail = `/api/groups/${encodeURIComponent(group.id)}`;
        if (url.pathname === detail && init.method === 'GET') return Response.json(group);
        if (url.pathname === detail + '/actions/restart' && init.method === 'POST') {
          restarts.push([group.id, JSON.parse(init.body)]);
          return Response.json({ submission: 'accepted', requestId: 'req-1' }, { status: 202 });
        }
      }
      return Response.json({ code: 'CROSS_CHANNEL_FORBIDDEN' }, { status: 403 });
    },
  });
  t.after(() => rt.state.close());
  const tick = buildTasks(logger, rt).find(task => task.name === 'activation').run;
  rt.activation.recordWrite({ adoptionId: U(11), renderedSha: 'a'.repeat(64), at: new Date().toISOString() });
  return { rt, tick, calls, restarts, setMode: sessionMode => { instance = Response.json({ session_mode: { sessionMode } }); } };
}

test('sandbox activation waits for the Dashboard session mode, then lists groups and restarts the idle run', async (t) => {
  const { rt, tick, calls, restarts, setMode } = await sandboxActivation(t);
  assert.equal(await tick(), 'mode_unreadable');
  assert.deepEqual(calls, ['/api/instance']);
  setMode('legacy');
  assert.equal(await tick(), 'mode_unreadable');
  assert.deepEqual(calls, ['/api/instance', '/api/instance']);
  setMode('multi');
  await tick();
  await rt.activation.settled();
  assert.equal(rt.activation.groupMode(), 'multi');
  assert.ok(calls.includes('/api/groups'));
  assert.deepEqual(restarts, [['openmax:dm-test', { runId: 'run-openmax', sessionId: 'session-openmax' }]]);
  assert.equal(rt.state.read('activation', null).pending, null);
});

for (const [scope, expected] of [['openmax', ['openmax']], ['*', ['openmax', 'telegram']]]) {
  test(`sandbox with ${scope} group grants restarts the groups listed by the gateway`, async (t) => {
    const { rt, tick, calls, restarts } = await sandboxActivation(t, { scope, sessionMode: 'multi' });
    await tick();
    await rt.activation.settled();
    const targets = calls.filter(pathname => pathname.startsWith('/api/groups'));
    assert.deepEqual(targets.sort(), [
      '/api/groups',
      ...expected.flatMap(channel => {
        const detail = `/api/groups/${channel}%3Adm-test`;
        return [detail, detail + '/actions/restart'];
      }),
    ].sort());
    assert.deepEqual(restarts.sort(([a], [b]) => a.localeCompare(b)), expected.map(channel => [
      `${channel}:dm-test`, { runId: `run-${channel}`, sessionId: `session-${channel}` },
    ]));
  });
}

test('aborting the runtime signal ends an in-flight pull promptly', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const abort = new AbortController();
  const rt = createRuntime({ config, dataDir: path.join(tmpHome(), 'd'), logger, signal: abort.signal });
  t.after(() => rt.state.close());
  fake.script('POST', `/api/v1/orgs/${ORG}/revocations:query`, { status: 200, delayMs: 5000, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  const started = Date.now();
  const run = rt.revocations.pull();
  setTimeout(() => abort.abort(), 100);
  assert.deepEqual(await run, { outcome: 'transient' });
  assert.ok(Date.now() - started < 2000);
});

test('SIGTERM right after start-up always exits cleanly and releases the lock', async () => {
  for (let i = 0; i < 5; i++) {
    const dataDir = path.join(tmpHome(), 'd');
    writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
    const child = spawn(process.execPath, [path.join(ROOT, 'main.js')], { env: baseEnv(dataDir) });
    let stdout = '';
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('starting')) resolve();
      });
    });
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
  }
});

test('SIGTERM during an in-flight pull aborts it and exits promptly', async (t) => {
  const fake = await startFakeMarket({ apiKey: FAKE_KEY, memberId: VALID_ENV.COCO_MEMBER_ID });
  t.after(fake.close);
  fake.script('POST', `/api/v1/orgs/${VALID_ENV.COCO_ORG_ID}/revocations:query`,
    { status: 200, delayMs: 8000, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: fake.url }, dataDir);
  const child = spawn(process.execPath, [path.join(ROOT, 'main.js')], { env: baseEnv(dataDir), stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const deadline = Date.now() + 5000;
  while (!fake.market().some((r) => r.path.endsWith('/revocations:query'))) {
    assert.ok(Date.now() < deadline, 'pull started');
    await new Promise((r) => setTimeout(r, 20));
  }
  const sent = Date.now();
  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.ok(Date.now() - sent < 2000, 'in-flight pull aborted, not awaited');
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
});

test('starter messages waiting for a free DM are checked by their own task', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  let waited = 0;
  const tasks = buildTasks(logger, { starter: { runWaiting: async () => { waited++; } } });
  const task = tasks.find((x) => x.name === 'starter');
  assert.equal(task.baseMs, STARTER_CHECK_MS);
  await task.run();
  assert.equal(waited, 1);
  assert.equal(buildTasks(logger, {}).some((x) => x.name === 'starter'), false);
});

test('template activation is checked by its own task, every 30 s, apart from the poll round', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const ticks = [];
  const withActivation = buildTasks(logger, { activation: { tick: async () => ticks.push(1) } });
  const task = withActivation.find((x) => x.name === 'activation');
  assert.equal(task.baseMs, ACTIVATION_CHECK_MS);
  await task.run();
  assert.deepEqual(ticks, [1]);
  assert.equal(buildTasks(logger, {}).some((x) => x.name === 'activation'), false);
});

test('starter messages held for their DM session group are checked every 2 s, only while one is held', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const calls = [];
  let held = 0;
  const activation = { tick: async () => {}, holding: () => held, holdTick: async () => calls.push('hold') };
  const starter = { runWaiting: async () => {}, runHeld: async () => calls.push('held') };
  const task = buildTasks(logger, { activation, starter }).find((x) => x.name === 'welcome');
  assert.equal(task.baseMs, 2000);
  await task.run();
  assert.deepEqual(calls, []);
  held = 1;
  await task.run();
  assert.deepEqual(calls, ['hold', 'held']);
});

// Like pm2: a 'message' listener on the IPC channel keeps the process alive after main() returns.
async function runSupervised(t, dataDir) {
  const hold = path.join(tmpHome(), 'hold-ipc.cjs');
  fs.writeFileSync(hold, "process.on('message', () => {});\n");
  const child = spawn(process.execPath, ['--require', hold, path.join(ROOT, 'main.js')],
    { env: baseEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  t.after(() => clearTimeout(timer));
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { ...exited, stderr };
}

test('a configuration error exits with 78 even when a supervisor IPC channel holds the event loop', async (t) => {
  const r = await runSupervised(t, path.join(tmpHome(), 'd'));
  assert.deepEqual([r.code, r.signal], [78, null]);
  assert.match(r.stderr, /cannot start: openmax config not found/);
});

test('a start-up error that is not a configuration error exits with 1 so pm2 restarts the service', async (t) => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  fs.writeFileSync(path.join(dataDir, 'state'), '');
  const r = await runSupervised(t, dataDir);
  assert.deepEqual([r.code, r.signal], [1, null]);
  assert.match(r.stderr, /cannot start:/);
});

function fakeIpcProc() {
  const proc = new EventEmitter();
  proc.connected = true;
  proc.sent = [];
  proc.send = (msg) => { proc.sent.push(msg); };
  return proc;
}
const quietLogger = { warn() {}, info() {}, error() {} };
const flushAsync = () => new Promise((r) => setImmediate(r));

test('supervisor IPC: market.sync runs a poll round and answers with the result', async () => {
  const proc = fakeIpcProc();
  const asked = [];
  const results = [{ ok: true }, { ok: false, error: 'bff down' }];
  const scheduler = { runAndWait: async (name) => { asked.push(name); return results.shift(); } };
  attachSupervisorIpc({ getScheduler: () => scheduler, shutdown() {}, logger: quietLogger, proc, env: { OPENMAX_MARKET_SUPERVISED: '1' } });
  proc.emit('message', { type: 'market.sync', id: 1 });
  proc.emit('message', { type: 'other', id: 9 });
  await flushAsync();
  proc.emit('message', { type: 'market.sync', id: 2 });
  await flushAsync();
  assert.deepEqual(asked, ['poll', 'poll']);
  assert.deepEqual(proc.sent, [
    { type: 'market.sync.done', id: 1, ok: true },
    { type: 'market.sync.done', id: 2, ok: false, error: 'bff down' },
  ]);
});

test('supervisor IPC: a sync before the scheduler exists is refused, not queued', async () => {
  const proc = fakeIpcProc();
  attachSupervisorIpc({ getScheduler: () => null, shutdown() {}, logger: quietLogger, proc, env: { OPENMAX_MARKET_SUPERVISED: '1' } });
  proc.emit('message', { type: 'market.sync', id: 3 });
  await flushAsync();
  assert.deepEqual(proc.sent, [{ type: 'market.sync.done', id: 3, ok: false, error: 'market module is still starting' }]);
});

test('supervisor IPC: losing the channel shuts down; detach removes the listeners', () => {
  const proc = fakeIpcProc();
  const shut = [];
  const detach = attachSupervisorIpc({ getScheduler: () => null, shutdown: (s) => shut.push(s), logger: quietLogger, proc, env: { OPENMAX_MARKET_SUPERVISED: '1' } });
  assert.equal(proc.listenerCount('message'), 1);
  proc.emit('disconnect');
  assert.deepEqual(shut, ['disconnect']);
  detach();
  assert.equal(proc.listenerCount('message'), 0);
  assert.equal(proc.listenerCount('disconnect'), 0);
});

test('supervisor IPC: a standalone run (no flag, or no IPC) attaches nothing', () => {
  const proc = fakeIpcProc();
  attachSupervisorIpc({ getScheduler: () => null, shutdown() {}, logger: quietLogger, proc, env: {} });
  assert.equal(proc.listenerCount('message'), 0);
  const noIpc = new EventEmitter();
  attachSupervisorIpc({ getScheduler: () => null, shutdown() {}, logger: quietLogger, proc: noIpc, env: { OPENMAX_MARKET_SUPERVISED: '1' } });
  assert.equal(noIpc.listenerCount('message'), 0);
});

function memLogger() {
  const lines = [];
  return { lines, info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]), error: (m) => lines.push(['error', m]), debug: () => {} };
}

test('passesGuard: blocked keeps the module off and records guard.json; clear removes it', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  const logger = memLogger();
  const seen = [];
  const blocked = async ({ zylosDir }) => {
    seen.push(zylosDir);
    return { blocked: true, reasons: [{ code: 'standalone_installed' }], skipped: [{ check: 'standalone_pm2_process', error: 'no pm2' }] };
  };
  assert.equal(await passesGuard({ dataDir, logger, guard: blocked, env: { ZYLOS_DIR: '/z' } }), false);
  assert.deepEqual(seen, ['/z']);
  assert.ok(fs.existsSync(path.join(dataDir, GUARD_FILE)));
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /standalone_pm2_process check skipped \(no pm2\)/.test(m)));
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /standalone_installed.*stays off/.test(m)));

  const clear = async () => ({ blocked: false, reasons: [], skipped: [] });
  assert.equal(await passesGuard({ dataDir, logger, guard: clear, env: { ZYLOS_DIR: '/z' } }), true);
  assert.equal(fs.existsSync(path.join(dataDir, GUARD_FILE)), false);
});

test('passesGuard: a guard that throws keeps the module off (guard_check_failed, fail-closed)', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  const logger = memLogger();
  const guard = async () => { throw new Error('boom'); };
  assert.equal(await passesGuard({ dataDir, logger, guard, env: {} }), false);
  const rec = JSON.parse(fs.readFileSync(path.join(dataDir, GUARD_FILE), 'utf8'));
  assert.deepEqual(rec.reasons, [{ code: 'guard_check_failed', detail: 'boom' }]);
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /guard check could not run \(boom\)/.test(m)));
  assert.ok(!logger.lines.some(([, m]) => /standalone om-marketplace-client is present/.test(m)));
});

test('main returns EXIT_GUARDED without taking the lock when the guard check throws', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  const guard = async () => { throw new Error('boom'); };
  assert.equal(await main({ dataDir, guard }), EXIT_GUARDED);
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, GUARD_FILE), 'utf8')).reasons[0].code, 'guard_check_failed');
});

test('main returns EXIT_GUARDED before taking the lock when the guard blocks', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  const guard = async () => ({ blocked: true, reasons: [{ code: 'standalone_lock_held', detail: 'pid 7' }], skipped: [] });
  assert.equal(await main({ dataDir, guard }), EXIT_GUARDED);
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, GUARD_FILE), 'utf8')).reasons[0].code, 'standalone_lock_held');
});

test('main finishes the deferred market setup once the guard passes, before taking the lock (cws-marketplace #158)', { timeout: 20_000 }, async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  const calls = [];
  const sentinel = new Error('pending setup reached');
  const pendingSetup = async (o) => { calls.push(o.dataDir); assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false); throw sentinel; };
  const blocked = async () => ({ blocked: true, reasons: [{ code: 'standalone_installed' }], skipped: [] });
  assert.equal(await main({ dataDir, guard: blocked, pendingSetup }), EXIT_GUARDED);
  assert.deepEqual(calls, [], 'not while the standalone client is present');
  const clear = async () => ({ blocked: false, reasons: [], skipped: [] });
  // A main that never calls pendingSetup goes on to run the module (lock, scheduler, timers) and would keep this file
  // from exiting. Bounded: after 5 s it is shut down through its own SIGTERM handler (called directly, no signal sent)
  // and the test fails.
  const otherTerm = new Set(process.listeners('SIGTERM'));
  let timer;
  const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000); });
  const run = main({ dataDir, guard: clear, pendingSetup }).then((code) => ({ code }), (err) => ({ err }));
  const first = await Promise.race([run, bound]);
  clearTimeout(timer);
  if (first === 'timeout') {
    for (const l of process.listeners('SIGTERM')) if (!otherTerm.has(l)) l();
    await run;
    assert.fail('main did not call pendingSetup within 5 s of passing the guard');
  }
  assert.equal(first.err, sentinel, `main ended without reaching pendingSetup: ${JSON.stringify(first)}`);
  assert.deepEqual(calls, [dataDir]);
});

test('finishPendingSetup: nothing pending is a no-op; a pending setup runs the real hook code, keeps the file while a step fails and clears it once the setup completes (cws-marketplace #158)', async () => {
  const zylosDir = fakeZylos({ version: '1.0.5', registry: false });
  const home = path.dirname(zylosDir);
  const dataDir = path.join(zylosDir, 'components', 'openmax', 'market');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { HOME: home, ZYLOS_DIR: zylosDir, PATH: '' };
  const logger = memLogger();
  assert.equal(await finishPendingSetup({ dataDir, logger, env }), null);
  assert.deepEqual(logger.lines, []);
  fs.writeFileSync(path.join(dataDir, SETUP_PENDING_FILE), JSON.stringify({ reason: 'standalone-client', guard: ['standalone_installed'] }));
  assert.equal(await finishPendingSetup({ dataDir, logger, env }), 'incomplete');
  assert.equal(fs.existsSync(path.join(dataDir, SETUP_PENDING_FILE)), true, 'kept for the next start');
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /deferred setup not finished \(incomplete\)/.test(m)), JSON.stringify(logger.lines));
  for (const name of ['expert-builder', 'skill-builder']) assert.ok(fs.existsSync(path.join(zylosDir, '.claude', 'skills', name, 'SKILL.md')), name);
  // With manifest-capable Core, the next start completes the deferred setup.
  setFakeCoreVersion(zylosDir, '1.1.0');
  assert.equal(await finishPendingSetup({ dataDir, logger, env }), 'done');
  assert.equal(fs.existsSync(path.join(dataDir, SETUP_PENDING_FILE)), false);
  assert.equal(fs.existsSync(path.join(zylosDir, '.zylos', 'shards.d')), false);
  assert.ok(logger.lines.some(([l, m]) => l === 'info' && /finishing the market setup deferred/.test(m)));
});

const CLEAR = async () => ({ blocked: false, reasons: [], skipped: [] });
const INSTALLED = async () => ({ blocked: true, reasons: [{ code: 'standalone_installed' }], skipped: [] });

function memState() {
  const alerts = {};
  return {
    alerts,
    setAlert(key, message) { const added = !alerts[key]; alerts[key] = message; return added; },
    clearAlert(key) { delete alerts[key]; },
  };
}

test('buildTasks: the guard re-check runs every GUARD_RECHECK_MS when given (cws-marketplace #166)', async () => {
  let runs = 0;
  const task = buildTasks(quietLogger, {}, null, { guardCheck: async () => { runs++; } }).find((x) => x.name === 'guard');
  assert.equal(task.baseMs, GUARD_RECHECK_MS);
  await task.run();
  assert.equal(runs, 1);
  assert.equal(buildTasks(quietLogger, {}).some((x) => x.name === 'guard'), false);
});

test('runtimeGuard: a standalone client that appears while the module runs is handled as at start and stops the module; a skipped check is logged once (cws-marketplace #166)', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  const logger = memLogger();
  let guarded = 0;
  let current = async () => ({ blocked: false, reasons: [], skipped: [{ check: 'standalone_pm2_process', error: 'no pm2' }] });
  const check = runtimeGuard({
    dataDir, logger, state: memState(), guard: (o) => current(o), env: { ZYLOS_DIR: '/z' }, pendingSetup: async () => null,
    onGuarded: () => { guarded++; },
  });
  await check();
  await check();
  assert.equal(guarded, 0);
  assert.equal(logger.lines.filter(([, m]) => /standalone_pm2_process check skipped/.test(m)).length, 1, 'not logged at every re-check');
  current = INSTALLED;
  await check();
  assert.equal(guarded, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, GUARD_FILE), 'utf8')).reasons[0].code, 'standalone_installed');
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /standalone om-marketplace-client is present \(standalone_installed\); the market module stays off/.test(m)));
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /stopping: the standalone-client guard tripped while it was running/.test(m)));
});

test('main: a standalone client detected after start stops the module with EXIT_GUARDED and releases the lock (cws-marketplace #166)', { timeout: 20_000 }, async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  let calls = 0;
  // The start check passes; the first re-check (the guard task runs once at scheduler start) finds the client.
  const guard = async () => (++calls === 1 ? CLEAR() : INSTALLED());
  const otherTerm = new Set(process.listeners('SIGTERM'));
  let timer;
  const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 10_000); });
  const run = main({ dataDir, guard, pendingSetup: async () => null });
  const code = await Promise.race([run, bound]);
  clearTimeout(timer);
  if (code === 'timeout') {
    for (const l of process.listeners('SIGTERM')) if (!otherTerm.has(l)) l();
    await run;
    assert.fail('main did not stop within 10 s of the guard tripping');
  }
  assert.equal(code, EXIT_GUARDED);
  assert.ok(calls >= 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, GUARD_FILE), 'utf8')).reasons[0].code, 'standalone_installed');
  assert.deepEqual(process.listeners('SIGTERM').filter((l) => !otherTerm.has(l)), [], 'signal handlers removed');
  const { openState } = await import('./state.js');
  openState(dataDir, { bffUrl: 'https://127.0.0.1:9/', orgId: VALID_ENV.COCO_ORG_ID, memberId: VALID_ENV.COCO_MEMBER_ID }).close();
});

// The standalone client as the real guard sees it: listed in components.json with its config.json, its pm2 status, and
// yielded.json when 0.13.1 yielded to the built-in module.
function standaloneHost() {
  const zylos = path.join(tmpHome(), 'zylos');
  fs.mkdirSync(path.join(zylos, '.zylos'), { recursive: true });
  const data = path.join(zylos, STANDALONE_DATA_REL);
  const h = {
    zylos,
    pm2Status: null,
    install(version) {
      fs.writeFileSync(path.join(zylos, '.zylos', 'components.json'), JSON.stringify({ openmax: {}, 'om-marketplace-client': { version } }));
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'config.json'), '{}');
    },
    yieldToBuiltin() {
      fs.writeFileSync(path.join(data, YIELD_FILE), JSON.stringify({ yielded_to: 'openmax-builtin', version: '0.13.1', at: new Date().toISOString(), reason: 'builtin_lock_held' }));
    },
    calls: 0,
  };
  h.guard = () => { h.calls++; return checkStandaloneGuard({ zylosDir: zylos, pm2: { status: async () => h.pm2Status }, lockHolder: () => null }); };
  return h;
}

test('runtimeGuard: the standalone client upgraded to 0.13.1 next to the running built-in module yields (exit 78, yielded.json) and the module keeps running (cws-marketplace #166)', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  const host = standaloneHost();
  const logger = memLogger();
  let guarded = 0;
  const check = runtimeGuard({ dataDir, logger, state: memState(), guard: host.guard, env: {}, pendingSetup: async () => null, onGuarded: () => { guarded++; } });
  // The built-in module runs; then the standalone 0.13.1 is installed over 0.13.0, finds the module's lock held, writes
  // yielded.json and exits 78, which pm2 does not restart.
  await check();
  host.install('0.13.1');
  host.pm2Status = 'errored';
  host.yieldToBuiltin();
  await check();
  host.pm2Status = 'stopped';
  await check();
  assert.equal(guarded, 0, 'the 60 s re-check passes');
  assert.equal(fs.existsSync(path.join(dataDir, GUARD_FILE)), false);
  // Without the marker the same client is still the standalone client.
  fs.rmSync(path.join(host.zylos, STANDALONE_DATA_REL, YIELD_FILE));
  await check();
  assert.equal(guarded, 1);
});

test('main: with the standalone client yielded (stopped, yielded.json) the module starts and keeps running through its guard re-check (cws-marketplace #166)', { timeout: 20_000 }, async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  const host = standaloneHost();
  host.install('0.13.1');
  host.pm2Status = 'errored';
  host.yieldToBuiltin();
  const otherTerm = new Set(process.listeners('SIGTERM'));
  let settled = null;
  const run = main({ dataDir, guard: host.guard, pendingSetup: async () => null }).then((code) => { settled = code; return code; });
  // The start check and the guard task's first run (at scheduler start).
  for (let i = 0; i < 200 && host.calls < 2 && settled === null; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 100));
  const ours = process.listeners('SIGTERM').filter((l) => !otherTerm.has(l));
  for (const l of ours) l();
  assert.equal(settled, null, `main ended on its own (${settled})`);
  assert.ok(host.calls >= 2, `guard checked ${host.calls} time(s)`);
  assert.equal(await run, 0, 'stopped by SIGTERM, not by the guard');
  assert.equal(fs.existsSync(path.join(dataDir, GUARD_FILE)), false);
});

// The real hook code, as in the #158 test: Core 1.0.5 has no manifest support, so the setup stays 'incomplete'.
function pendingSetupHarness() {
  const zylosDir = fakeZylos({ version: '1.0.5', registry: false });
  const dataDir = path.join(zylosDir, 'components', 'openmax', 'market');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { HOME: path.dirname(zylosDir), ZYLOS_DIR: zylosDir, PATH: '' };
  const file = path.join(dataDir, SETUP_PENDING_FILE);
  fs.writeFileSync(file, JSON.stringify({ reason: 'standalone-client', guard: ['standalone_installed'] }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { zylosDir, dataDir, env, file, read };
}

const MIN = 60_000;
const T0 = Date.parse('2026-12-16T00:00:00Z');

// A pending file and a fake setup run that stays incomplete; runs counts the runs.
function fakePending({ rec = {} } = {}) {
  const dataDir = path.join(tmpHome(), 'd');
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, SETUP_PENDING_FILE);
  fs.writeFileSync(file, JSON.stringify({ reason: 'standalone-client', guard: ['standalone_installed'], ...rec }));
  const f = { dataDir, file, runs: 0, result: 'incomplete', read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  f.run = async () => { f.runs++; return f.result; };
  return f;
}

test('finishPendingSetup: retries back off 1/2/5/10/30 min, then every 30 min until 24 h after the first try, then it is given up with the alert (cws-marketplace #166)', async () => {
  const f = fakePending();
  const logger = memLogger();
  const state = memState();
  let t = T0;
  const now = () => t;
  const pendingSetup = (o) => finishPendingSetup({ ...o, run: f.run });
  const check = runtimeGuard({ dataDir: f.dataDir, logger, state, guard: CLEAR, env: {}, now, pendingSetup, onGuarded: () => assert.fail('guarded') });

  assert.deepEqual(SETUP_RETRY_BACKOFF_MS, [1, 2, 5, 10, 30].map((m) => m * MIN));
  assert.equal(SETUP_RETRY_WINDOW_MS, 24 * 60 * MIN);
  // The start attempt.
  assert.equal(await finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, now, run: f.run }), 'incomplete');
  assert.deepEqual([f.read().attempts, f.read().first_attempt_at, f.read().last_result, f.read().guard], [1, new Date(T0).toISOString(), 'incomplete', ['standalone_installed']]);
  const spacing = [];
  while (f.read().next_attempt_at) {
    const next = Date.parse(f.read().next_attempt_at);
    spacing.push((next - t) / MIN);
    t = next - 1;
    const before = f.runs;
    await check();
    assert.equal(f.runs, before, 'not before next_attempt_at');
    assert.equal(await pendingSetup({ dataDir: f.dataDir, logger, env: {}, retry: true, now }), 'waiting');
    t = next;
    await check();
    assert.equal(f.runs, before + 1);
  }
  // 1, 2, 5, 10, then 30 min until the next try would come 24 h or later after the first (at 1428 min: 1458 > 1440).
  assert.deepEqual(spacing.slice(0, 5), [1, 2, 5, 10, 30]);
  assert.ok(spacing.slice(4).every((m) => m === 30), JSON.stringify(spacing));
  assert.equal((t - T0) / MIN, 1428);
  assert.equal(f.runs, 52);
  assert.deepEqual([f.read().attempts, f.read().given_up_at], [52, new Date(t).toISOString()]);
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /tried again in 30 min \(attempt 51\)/.test(m)));
  assert.match(state.alerts[SETUP_GIVEN_UP_ALERT], /deferred market setup .* given up after 52 attempt\(s\) in 24 h \(last: incomplete\); run `node hooks\/lib\/market-setup\.js`/);
  assert.equal(logger.lines.filter(([l, m]) => l === 'error' && /given up after 52 attempt/.test(m)).length, 1, 'logged once');

  // Nothing runs it again: not the running module, not a restart.
  t += 24 * 60 * MIN;
  await check();
  assert.equal(await finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, now, run: f.run }), 'given_up');
  assert.equal(f.runs, 52);
  assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /given up after 52 attempt/.test(m)), 'a start logs that it is not tried');

  // The next install or upgrade hook writes the file anew: it starts over and the alert goes.
  fs.writeFileSync(f.file, JSON.stringify({ reason: 'standalone-client', guard: ['standalone_installed'] }));
  await check();
  assert.equal(state.alerts[SETUP_GIVEN_UP_ALERT], undefined);
  assert.equal(f.runs, 53);
  assert.deepEqual([f.read().attempts, f.read().first_attempt_at], [1, new Date(t).toISOString()]);
});

test('finishPendingSetup: a restart keeps to the 24 h window kept in the pending file (cws-marketplace #166)', async () => {
  const logger = memLogger();
  const first = new Date(T0).toISOString();
  // Within the window a start tries at once, whatever next_attempt_at says, and keeps first_attempt_at.
  const within = fakePending({ rec: { first_attempt_at: first, attempts: 7, next_attempt_at: new Date(T0 + 23.5 * 60 * MIN).toISOString() } });
  assert.equal(await finishPendingSetup({ dataDir: within.dataDir, logger, env: {}, now: () => T0 + 23 * 60 * MIN, run: within.run }), 'incomplete');
  assert.deepEqual([within.runs, within.read().attempts, within.read().first_attempt_at], [1, 8, first]);
  // A start 24 h or more after the first try (the module was down) does not run it and marks it given up.
  const after = fakePending({ rec: { first_attempt_at: first, attempts: 9, next_attempt_at: new Date(T0 + 23.9 * 60 * MIN).toISOString() } });
  const t = T0 + 24 * 60 * MIN;
  assert.equal(await finishPendingSetup({ dataDir: after.dataDir, logger, env: {}, now: () => t, run: after.run }), 'given_up');
  assert.equal(after.runs, 0);
  assert.deepEqual([after.read().given_up_at, after.read().next_attempt_at, after.read().attempts], [new Date(t).toISOString(), null, 9]);
  const state = memState();
  await runtimeGuard({ dataDir: after.dataDir, logger, state, guard: CLEAR, env: {}, now: () => t, pendingSetup: (o) => finishPendingSetup({ ...o, run: after.run }), onGuarded() {} })();
  assert.match(state.alerts[SETUP_GIVEN_UP_ALERT], /given up after 9 attempt/);
  assert.equal(after.runs, 0);
});

test('finishPendingSetup: a run never starts while another is in flight; an aborted run is not counted (cws-marketplace #166)', async () => {
  const f = fakePending();
  const logger = memLogger();
  let release;
  const gate = new Promise((r) => { release = r; });
  const run = async ({ signal }) => {
    f.runs++;
    await Promise.race([gate, new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new Error('setup aborted'))))]);
    return 'incomplete';
  };
  const first = finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, run, now: () => T0 });
  assert.equal(await finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, run, now: () => T0 }), 'running');
  assert.equal(await finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, run, retry: true, now: () => T0 }), 'running');
  release();
  assert.equal(await first, 'incomplete');
  assert.equal(f.runs, 1);
  assert.equal(f.read().attempts, 1);

  const ac = new AbortController();
  const hang = ({ signal }) => new Promise((_, rej) => { signal.addEventListener('abort', () => rej(new Error('setup aborted'))); ac.abort(); });
  const p = finishPendingSetup({ dataDir: f.dataDir, logger, env: {}, run: hang, now: () => T0 + MIN, signal: ac.signal });
  assert.equal(await p, 'aborted');
  assert.equal(f.read().attempts, 1, 'not counted');
});

test('runSetupInWorker: the setup runs off the event loop; its log lines and result come back; a timeout or an abort fails it (cws-marketplace #166)', { timeout: 20_000 }, async () => {
  const workerUrl = new URL('./test-support/fake/setup-worker.js', import.meta.url);
  const logger = memLogger();
  let ticks = 0;
  const iv = setInterval(() => { ticks++; }, 20);
  try {
    // The fake worker blocks its own thread for 600 ms (as spawnSync would) before it answers.
    const r = await runSetupInWorker({ env: { BLOCK_MS: '600' }, dataDir: '/d', logger, workerUrl });
    assert.equal(r, 'incomplete');
    assert.ok(ticks >= 10, `the event loop kept running (${ticks} ticks)`);
    assert.deepEqual(logger.lines, [['info', 'step /d'], ['warn', 'deferred setup not finished (incomplete)']]);
    await assert.rejects(runSetupInWorker({ env: { BLOCK_MS: '2000' }, dataDir: '/d', logger, workerUrl, timeoutMs: 200 }), /did not finish within 0.2 s/);
    const ac = new AbortController();
    const p = runSetupInWorker({ env: { BLOCK_MS: '2000' }, dataDir: '/d', logger, workerUrl, signal: ac.signal });
    ac.abort();
    await assert.rejects(p, /setup aborted/);
  } finally {
    clearInterval(iv);
  }
});

test('finishPendingSetup: a setup that completes on a retry (the real hook code, in the worker) removes the file with its attempts and clears the alert (cws-marketplace #166)', { timeout: 30_000 }, async () => {
  const h = pendingSetupHarness();
  const logger = memLogger();
  const state = memState();
  let t = Date.parse('2026-12-16T00:00:00Z');
  const now = () => t;
  const check = runtimeGuard({ dataDir: h.dataDir, logger, state, guard: CLEAR, env: h.env, now, onGuarded: () => assert.fail('guarded') });
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env: h.env, now }), 'incomplete');
  t = Date.parse(h.read().next_attempt_at);
  await check();
  assert.equal(h.read().attempts, 2);
  state.setAlert(SETUP_GIVEN_UP_ALERT, 'stale');
  setFakeCoreVersion(h.zylosDir, '1.1.0');
  t = Date.parse(h.read().next_attempt_at);
  await check();
  assert.equal(fs.existsSync(h.file), false, 'done: the pending file and its attempt count are gone');
  assert.equal(state.alerts[SETUP_GIVEN_UP_ALERT], undefined);
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env: h.env, retry: true, now }), null);
});

test('the runtime wires a skill turned off to the activation: a new session is asked for at the next check', async (t) => {
  const { fake } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const dataDir = path.join(tmpHome(), 'd');
  const zylosDir = path.join(tmpHome(), 'zylos');
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  const skillId = '0190f0f0-0000-7000-8000-000000000001';
  const dir = path.join(skillsDir, 'market--demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.market-managed'), JSON.stringify({ skill_id: skillId }));
  const rt = createRuntime({ config, dataDir, logger, skillsDir, zylosDir });
  t.after(() => rt.state.close());
  rt.state.write('installs', { [skillId]: { org_id: ORG, slug: 'demo', state: 'enabled', version_no: 1, skill_version_id: skillId, package_sha256: 'a'.repeat(64) } });
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/skills/${skillId}:set-enabled`, { status: 200, json: { install_id: skillId, enabled: false } });
  assert.equal(await rt.skills.setEnabled(skillId, false), 'done');
  assert.equal(fs.existsSync(dir), false);
  const rec = rt.state.read('activation', null).skills;
  assert.deepEqual([rec.request_count, rec.requested_at], [0, null]);
});

test('the runtime uninstalls a revoked enabled skill and wires it to the activation: a new session is asked for at the next check', async (t) => {
  const { fake } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const dataDir = path.join(tmpHome(), 'd');
  const zylosDir = path.join(tmpHome(), 'zylos');
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  const skillId = '0190f0f0-0000-7000-8000-000000000001';
  const dir = path.join(skillsDir, 'market--demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.market-managed'), JSON.stringify({ skill_id: skillId }));
  const rt = createRuntime({ config, dataDir, logger, skillsDir, zylosDir });
  t.after(() => rt.state.close());
  rt.state.write('installs', { [skillId]: { org_id: ORG, slug: 'demo', state: 'enabled', version_no: 1, skill_version_id: skillId, package_sha256: 'a'.repeat(64) } });
  rt.state.write('revoked', { skill_version_id: [skillId] });
  await revocationEnforcer({ skills: rt.skills, templates: () => null })();
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(rt.state.read('installs', {}), {});
  const [rid] = rt.state.outbox.list();
  assert.deepEqual(rt.state.outbox.get(rid), { kind: 'uninstall', org_id: ORG, intent_id: null, skill_id: skillId, body: { request_id: rid, reason: 'revoked' } });
  const rec = rt.state.read('activation', null).skills;
  assert.deepEqual([rec.request_count, rec.requested_at], [0, null]);
  // Applied again: nothing more.
  await revocationEnforcer({ skills: rt.skills, templates: () => null })();
  assert.deepEqual(rt.state.outbox.list(), [rid]);
  assert.deepEqual(rt.state.read('activation', null).skills, rec);
});
