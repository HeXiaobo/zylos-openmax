import './helpers/isolated-core-home.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { createDefaultReadinessGate, READINESS_DEFAULTS } from './agent-readiness.js';
import { createChannelLivenessReporter } from './channel-liveness-reporter.js';
import { checkForUpdates } from './auto-upgrade.js';
import { getDashboardPort } from './dashboard-address.js';
import { createDashboardClient } from './dashboard-client.js';
import { handleImOwnerNotice, refreshOwnerEndpoint } from './im-owner-notice.js';
import { createMetricsReporter } from './metrics-reporter.js';
import { isSandboxed, openmaxDataDir, postSandboxHost, zylosDir } from './sandbox.js';
import { enqueueControl, readCoreSettings } from './session-control.js';

const unexpected = () => assert.fail('unexpected dependency call');

function mockHost(status, response, calls) {
  return (route, payload) => postSandboxHost(route, payload, {
    request(options, onResponse) {
      const req = new EventEmitter();
      req.end = (body) => {
        calls.push({ socket: options.socketPath, route: options.path, method: options.method, body: JSON.parse(body) });
        onResponse(Object.assign(Readable.from([JSON.stringify(response)]), { statusCode: status }));
      };
      return req;
    },
  });
}

test('component paths prefer the sandbox mounts and Dashboard uses its fixed port', () => {
  const sandboxed = isSandboxed((file) => file === '/zylos/sock/host.sock');
  assert.equal(sandboxed, true);
  const env = { HOME: '/home/component', ZYLOS_DIR: '/zylos', ZYLOS_DATA_DIR: '/zylos/data' };
  assert.equal(zylosDir(env, undefined, sandboxed), '/zylos');
  assert.equal(openmaxDataDir(env, undefined, sandboxed), '/zylos/data');
  assert.equal(zylosDir(env, undefined, false), '/home/component/zylos');
  assert.equal(openmaxDataDir(env, undefined, false), '/home/component/zylos/components/openmax');
  assert.equal(getDashboardPort({ sandboxed, zylosDir: '/path/that/need/not/exist' }), 18765);
  assert.equal(getDashboardPort({ sandboxed: false, zylosDir: '/path/that/need/not/exist' }), 3470);
});

test('explicit home overrides the environment for Dashboard and Core settings', (t) => {
  const { HOME: originalHome, ZYLOS_DIR: originalRoot } = process.env;
  process.env.HOME = '/default-home';
  process.env.ZYLOS_DIR = '/managed';
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalRoot === undefined) delete process.env.ZYLOS_DIR;
    else process.env.ZYLOS_DIR = originalRoot;
  });

  const fixtures = new Map([
    ['/fixture/zylos/components/dashboard/config.json', { port: 4321 }],
    ['/fixture/zylos/.zylos/config.json', { session_mode: 'multi' }],
    ['/default-home/zylos/components/dashboard/config.json', { port: 5432 }],
    ['/default-home/zylos/.zylos/config.json', { session_mode: 'single' }],
  ]);
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    return fixtures.has(file) ? JSON.stringify(fixtures.get(file)) : readFile(file, ...args);
  });
  assert.equal(getDashboardPort({ home: '/fixture', sandboxed: false }), 4321);
  assert.equal(readCoreSettings('/fixture').session_mode, 'multi');
  assert.equal(getDashboardPort({ sandboxed: false }), 5432);
  assert.equal(readCoreSettings().session_mode, 'single');
});

test('a denied sandbox Dashboard read never exchanges or provisions credentials', async () => {
  const calls = [];
  const dashboard = createDashboardClient({
    sandboxed: true,
    dashboardApiKey: 'existing-key',
    execFile: unexpected,
    fileExists: unexpected,
    persistKey: unexpected,
    async fetch(url, options) {
      calls.push(url);
      assert.equal(new Headers(options.headers).has('Authorization'), false);
      return new Response('{}', { status: 403 });
    },
  });
  const response = await dashboard.get(3470, '/api/instance', { readBody: true });
  assert.equal(response.status, 403);
  assert.equal(dashboard.isQuiet(), false);
  assert.deepEqual(calls, ['http://127.0.0.1:18765/api/instance']);
});

test('sandbox metrics use scoped object APIs without requesting Origin', async () => {
  const paths = [];
  const bodies = new Map([
    ['/api/instance', { session_mode: { sessionMode: 'single' } }],
    ['/api/groups/counts', { listKnown: true, running: { states: { working: 0, unknown: 0 } } }],
    ['/api/usage/summary', { today: {}, sevenDay: {} }],
  ]);
  let payload;
  const report = createMetricsReporter(new Map([['org', { org_id: 'org', self: { member_id: 'agent' } }]]), {
    sandboxed: true,
    readCoreVersion: unexpected,
    log: unexpected,
    warn: unexpected,
    dashboardClient: {
      isQuiet: () => false,
      async get(_port, path) {
        paths.push(path);
        return { ok: true, json: async () => bodies.get(path) };
      },
    },
    apiPath: (path) => path,
    putForOrg: async (_org, _path, body) => { payload = body; },
  });
  await report();
  assert.deepEqual(paths, [...bodies.keys()]);
  assert.equal(payload.runtime.session_mode, 'single');
  assert.equal(payload.runtime.model_id, null);
});

test('sandbox auto-upgrade only remembers versions accepted by the host until upgraded', async (t) => {
  const calls = [];
  const originalPath = process.env.PATH;
  process.env.PATH = '';
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmax-upgrade-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const notifiedVersionPath = path.join(runtimeDir, 'upgrade-notified-version');
  const check = (tag, postHost) => checkForUpdates(new Map(), unexpected, unexpected, {
    sandboxed: true,
    runtimeDir,
    fetchFn: async (url) => {
      if (!String(url).includes('/tags')) return Response.json({ tag_name: tag });
      return Response.json(String(url).includes('/zylos-ai/') ? [] : [{ name: tag }]);
    },
    postHost,
  });

  await check('v9999.0.0', mockHost(403, {}, calls));
  assert.equal(fs.existsSync(notifiedVersionPath), false);
  await check('v9999.0.0', mockHost(202, {}, calls));
  assert.equal(fs.readFileSync(notifiedVersionPath, 'utf8'), '9999.0.0');
  await check('v9999.0.0', mockHost(202, {}, calls));
  assert.equal(calls.length, 2);

  await check('v9999.0.1', mockHost(503, {}, calls));
  assert.equal(fs.readFileSync(notifiedVersionPath, 'utf8'), '9999.0.0');
  await check('v9999.0.1', mockHost(200, {}, calls));
  assert.equal(fs.readFileSync(notifiedVersionPath, 'utf8'), '9999.0.1');

  await check('v0.0.0', mockHost(202, {}, calls));
  assert.equal(fs.existsSync(notifiedVersionPath), false);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.deepEqual(call, { socket: '/zylos/sock/host.sock', method: 'POST', route: '/component/upgrade-request', body: {} });
  }
});

test('sandbox control runs the Core CLI only for plain OpenMax group notices', async () => {
  const calls = [];
  const warnings = [];
  const group = 'openmax:dm-example';
  const options = {
    sandboxed: true,
    controlPath: '/zylos/.claude/skills/comm-bridge/scripts/c4-control.js',
    execFile: (bin, args, options, callback) => {
      calls.push({ bin, args, options });
      callback(null, 'Enqueued control #1', '');
    },
    readSettings: unexpected,
    warn: (message) => warnings.push(message),
  };
  assert.equal(await enqueueControl('Notice', { ...options, group }), true);
  assert.equal(await enqueueControl(' [KEYSTROKE]Enter', { ...options, group }), false);
  assert.equal(await enqueueControl('Notice', { ...options, group: 'telegram:other' }), false);
  assert.equal(await enqueueControl('Notice', options), false);
  assert.equal(await enqueueControl('  ', { ...options, group }), false);
  assert.equal(warnings.length, 4);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    bin: process.execPath,
    args: [options.controlPath, 'enqueue', '--content', 'Notice', '--priority', '2', '--no-ack-suffix', '--group', group],
    options: { timeout: 10_000 },
  });
});

test('sandbox control reports a CLI refusal without retrying', async () => {
  const warnings = [];
  let calls = 0;
  assert.equal(await enqueueControl('Notice', {
    sandboxed: true,
    group: 'openmax:dm-example',
    controlPath: '/c4-control.js',
    execFile: (_bin, _args, _options, callback) => {
      calls += 1;
      callback(new Error('CLI refused'), '', 'Error [CROSS_CHANNEL_FORBIDDEN]');
    },
    readSettings: unexpected,
    warn: (message) => warnings.push(message),
  }), false);
  assert.equal(calls, 1);
  assert.deepEqual(warnings, ['failed to enqueue control control: Error [CROSS_CHANNEL_FORBIDDEN]']);
});

test('sandbox control follows the namespace Core assigned to the component', async () => {
  const calls = [];
  const options = {
    sandboxed: true, namespace: 'openmax-2',
    controlPath: '/c4-control.js',
    execFile: (_bin, args, _options, callback) => {
      calls.push(args);
      callback(null);
    },
    readSettings: unexpected,
  };
  assert.equal(await enqueueControl('Notice', { ...options, group: 'openmax:dm-example' }), false);
  assert.equal(await enqueueControl('Notice', { ...options, group: 'openmax-2:dm-example' }), true);
  assert.deepEqual(calls, [[
    options.controlPath, 'enqueue', '--content', 'Notice', '--priority', '2',
    '--no-ack-suffix', '--group', 'openmax-2:dm-example',
  ]]);
});

test('sandbox owner notices use the host socket without host address lookup', async () => {
  const calls = [];
  const probe = tSpy();
  assert.equal(await refreshOwnerEndpoint({ sandboxed: true, readRows: probe, loadConfig: probe }), null);
  assert.equal(await handleImOwnerNotice({ event_id: 'example', text: 'Notice' }, {
    sandboxed: true, resolveEndpoint: probe, send: probe, setTimer: probe,
    postHost: mockHost(200, { ok: true }, calls),
  }), 'sent');
  assert.equal(probe.calls, 0);
  assert.deepEqual(calls, [{
    socket: '/zylos/sock/host.sock', route: '/c4/owner-notice', method: 'POST',
    body: { text: 'Notice' },
  }]);
});

function tSpy() {
  const spy = () => { spy.calls += 1; return []; };
  spy.calls = 0;
  return spy;
}

test('sandbox readiness uses gateway instance metadata and preserves ready and unavailable probe results', async () => {
  const runtime = 'runtime-from-dashboard';
  const paths = [];
  let ready = true;
  const gate = createDefaultReadinessGate({
    options: () => ({ max_wait_ms: 25, poll_ms: 5 }),
    sandboxed: true,
    env: { ZYLOS_PACKAGE_ROOT: '/dev/null' },
    async fetch(url) {
      paths.push(url);
      if (url.endsWith('/api/instance')) {
        return Response.json({ versions: { zylos: { installed: '1.1.0-beta.5' } }, default_runtime: runtime });
      }
      return Response.json({ ready, reason: ready ? null : 'supervisor_unavailable' }, { status: ready ? 200 : 503 });
    },
  });

  const first = await gate.waitUntilReady();
  assert.equal(first.ready, true);
  assert.equal(first.polls, 0);
  assert.equal(first.detail.runtime, runtime);

  ready = false;
  const unavailable = await gate.evaluate();
  assert.equal(unavailable.ready, false);
  assert.equal(unavailable.reason, 'supervisor_unavailable');
  const cycle = ['http://127.0.0.1:18765/api/instance', 'http://127.0.0.1:18765/api/health/ready'];
  assert.deepEqual(paths, [...cycle, ...cycle]);
});

test('sandbox readiness stays unknown when the gateway is unavailable', async () => {
  const gate = createDefaultReadinessGate({
    sandboxed: true,
    env: { ZYLOS_PACKAGE_ROOT: '/dev/null' },
    fetch: async () => { throw new Error('offline'); },
  });
  assert.equal((await gate.evaluate()).reason, 'core_version_unknown');
});

test('sandbox readiness with a forbidden Dashboard probe permits fail-open at the wait cap', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { maxWaitMs } = READINESS_DEFAULTS;
  const gate = createDefaultReadinessGate({
    options: () => ({ poll_ms: maxWaitMs }),
    sandboxed: true,
    env: { HOME: '/nonexistent', ZYLOS_DIR: '/nonexistent' },
    async fetch(url) {
      if (url === 'http://127.0.0.1:18765/api/instance') {
        return Response.json({ versions: { zylos: { installed: '1.1.0-beta.4' } } });
      }
      assert.equal(url, 'http://127.0.0.1:18765/api/health/ready');
      return Response.json({ error: 'forbidden' }, { status: 403 });
    },
  });

  let pendingVerdict;
  const firstWait = new Promise(resolve => {
    pendingVerdict = gate.waitUntilReady({ onWait: resolve });
  });
  const initial = await firstWait;
  assert.equal(initial.reason, 'dashboard_unavailable');
  assert.equal(initial.detail.http_status, 403);
  assert.equal(initial.waitedMs, 0);

  t.mock.timers.tick(maxWaitMs);
  const verdict = await pendingVerdict;
  assert.equal(verdict.ready, false);
  assert.equal(verdict.reason, 'dashboard_unavailable');
  assert.equal(verdict.waitedMs, maxWaitMs);
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.failOpenAllowed, true);
});

test('sandbox channel liveness reports a null status offline alongside online services', async () => {
  const puts = [];
  const dashboardClient = createDashboardClient({
    sandboxed: true,
    async fetch(url) {
      assert.equal(url, 'http://127.0.0.1:18765/api/instance');
      return Response.json({
        services: { online: 1, total: 2, channels: [
          { service: 'zylos-lark', status: 'online' },
          { service: 'zylos-telegram', status: null },
        ] },
      });
    },
  });
  const report = createChannelLivenessReporter(new Map([['org', { org_id: 'org', self: { member_id: 'agent' } }]]), {
    sandboxed: true, dashboardClient, readPm2Statuses: unexpected, warn: unexpected,
    apiPath: route => route,
    putForOrg: async (_org, _route, payload) => puts.push(payload.channels),
  });
  await report();
  assert.equal(puts.length, 1);
  const byType = new Map(puts[0].map(({ channel_type, online }) => [channel_type, online]));
  assert.equal(byType.get('lark'), true);
  assert.equal(byType.get('telegram'), false);
  assert.equal(byType.get('discord'), false);
});

test('sandbox channel liveness reports all channels offline when Dashboard lists no channels', async () => {
  const puts = [];
  const dashboardClient = createDashboardClient({
    sandboxed: true,
    async fetch(url) {
      assert.equal(url, 'http://127.0.0.1:18765/api/instance');
      return Response.json({ services: { total: 1, channels: [] } });
    },
  });
  const report = createChannelLivenessReporter(new Map([['org', { org_id: 'org', self: { member_id: 'agent' } }]]), {
    sandboxed: true, dashboardClient, readPm2Statuses: unexpected, warn: unexpected,
    putForOrg: async (_org, _route, payload) => puts.push(payload),
    apiPath: route => route,
  });
  await report();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].channels.length, 13);
  assert.ok(puts[0].channels.every(({ online }) => online === false));
});

test('sandbox channel liveness suppresses all-offline reports when observations are unavailable', async () => {
  const warnings = [];
  const replies = [
    () => Response.json({}),
    () => Response.json({ services: { total: 2, channels: null } }),
    () => Response.json({ services: { total: 0, channels: [{ service: 'zylos-lark', status: 'online' }] } }),
    () => Response.json({ services: { total: 2, channels: [
      { service: '', status: null },
      { service: 'zylos-lark', status: 'online' },
    ] } }),
    () => { throw new Error('offline'); },
  ];
  const dashboardClient = createDashboardClient({ sandboxed: true, fetch: async () => replies.shift()() });
  let puts = 0;
  const report = createChannelLivenessReporter(new Map([['org', { org_id: 'org', self: { member_id: 'agent' } }]]), {
    sandboxed: true, dashboardClient, readPm2Statuses: unexpected,
    warn: message => warnings.push(message),
    putForOrg: async () => { puts++; },
  });
  const attempts = replies.length;
  for (let attempt = 0; attempt < attempts; attempt++) await report();
  assert.equal(replies.length, 0);
  assert.equal(puts, 0);
  assert.equal(warnings.length, 1);
});
