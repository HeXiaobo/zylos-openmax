import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { checkForUpdates } from './auto-upgrade.js';
import { getDashboardPort } from './dashboard-address.js';
import { createDashboardClient } from './dashboard-client.js';
import { handleImOwnerNotice, refreshOwnerEndpoint } from './im-owner-notice.js';
import { createMetricsReporter } from './metrics-reporter.js';
import { isSandboxed, openmaxDataDir, postSandboxHost, zylosDir } from './sandbox.js';
import { enqueueControl } from './session-control.js';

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
  assert.equal(zylosDir(env), '/zylos');
  assert.equal(openmaxDataDir(env), '/zylos/data');
  assert.equal(openmaxDataDir({ HOME: '/home/agent' }), '/home/agent/zylos/components/openmax');
  assert.equal(getDashboardPort({ sandboxed, zylosDir: '/path/that/need/not/exist' }), 18765);
  assert.equal(getDashboardPort({ sandboxed: false, zylosDir: '/path/that/need/not/exist' }), 3470);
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

test('sandbox auto-upgrade delegates each discovered update and handles host denial', async (t) => {
  const calls = [];
  const warnings = t.mock.method(console, 'warn', () => {});
  const logs = t.mock.method(console, 'log', () => {});
  // Keep this unit test independent of any PM2 executable even on regression.
  const originalPath = process.env.PATH;
  process.env.PATH = '';
  try {
    for (const status of [403, 202]) {
      await checkForUpdates(new Map(), unexpected, unexpected, {
        sandboxed: true,
        fetchFn: async () => Response.json({ tag_name: 'v9999.0.0' }),
        postHost: mockHost(status, {}, calls),
      });
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
  assert.equal(warnings.mock.callCount(), 0);
  assert.ok(logs.mock.calls.some(({ arguments: args }) => args.join(' ').includes('9999.0.0 available')));
  assert.ok(logs.mock.calls.some(({ arguments: args }) => args.join(' ').includes('handed to the host')));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call, { socket: '/zylos/sock/host.sock', method: 'POST', route: '/component/upgrade-request', body: {} });
  }
});

test('sandbox control posts to the host only for plain OpenMax group notices', async () => {
  const calls = [];
  const group = 'openmax:dm-example';
  const options = {
    sandboxed: true,
    postHost: mockHost(200, { ok: true, exitCode: 0 }, calls),
    execFile: unexpected,
    readSettings: unexpected,
  };
  assert.equal(await enqueueControl('Notice', { ...options, group }), true);
  assert.equal(await enqueueControl(' [KEYSTROKE]Enter', { ...options, group }), false);
  assert.equal(await enqueueControl('Notice', { ...options, group: 'telegram:other' }), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    socket: '/zylos/sock/host.sock', method: 'POST', route: '/c4/control',
    body: { action: 'enqueue', group, content: 'Notice' },
  });
});

test('sandbox owner notices skip host attribution and retry work', async () => {
  const probe = tSpy();
  assert.equal(await refreshOwnerEndpoint({ sandboxed: true, readRows: probe, loadConfig: probe }), null);
  assert.equal(await handleImOwnerNotice({ event_id: 'example', text: 'Notice' }, {
    sandboxed: true, resolveEndpoint: probe, send: probe, setTimer: probe,
  }), 'no_address');
  assert.equal(probe.calls, 0);
});

function tSpy() {
  const spy = () => { spy.calls += 1; return []; };
  spy.calls = 0;
  return spy;
}
