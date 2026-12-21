import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDashboardClient } from './dashboard-client.js';
import { createMetricsReporter } from './metrics-reporter.js';
import { createTaskInventoryCollector } from './task-inventory-reporter.js';

// The comm-bridge daemon shares one client between runtime-metrics and the
// task inventory; these cases pin what sharing buys: one session token, one
// key auto-provision. The client's own auth paths are covered through
// metrics-reporter.test.js (the reporter builds its own client there).

const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body),
});

function harness({ dashboardApiKey = '', acceptedKey = 'zylos_ak_auto1' } = {}) {
  const exchanges = [];
  const cli = [];
  const persisted = [];
  const fetch = async (url, opts = {}) => {
    const { pathname } = new URL(url);
    const auth = opts.headers?.Authorization ?? '';
    if (pathname === '/api/auth/token') {
      exchanges.push(auth);
      return auth === `Bearer ${acceptedKey}`
        ? jsonRes(200, { token: 'zylos_st_1', ttl_seconds: 600 })
        : jsonRes(401, {});
    }
    if (auth !== 'Bearer zylos_st_1') return jsonRes(401, {});
    if (pathname === '/api/state') return jsonRes(200, { state: 'IDLE', system_metrics: {}, runtime_info: {} });
    if (pathname === '/api/schedules') return jsonRes(200, { items: [], nextCursor: null, total: 0, available: true, tz: 'UTC' });
    throw new Error(`unexpected ${pathname}`);
  };
  const client = createDashboardClient({
    log: () => {}, warn: () => {}, dashboardApiKey, fetch, now: () => 0,
    fileExists: () => true,
    apiKeyCliPath: '/fake/api-key.js',
    execFile: async (file, args) => {
      cli.push(args.slice(1));
      // Simulate a slow CLI so both readers are waiting on it at once.
      await new Promise((r) => setTimeout(r, 10));
      return { stdout: `Key: ${acceptedKey}\n` };
    },
    persistKey: (k) => persisted.push(k),
  });
  return { client, exchanges, cli, persisted };
}

test('two readers on one client: one auto-provision, then one shared session token', async () => {
  const h = harness();
  const metrics = createMetricsReporter(new Map([['o', { org_id: 'o1', self: { member_id: 'm1' } }]]), {
    log: () => {}, warn: () => {}, dashboardClient: h.client,
    readCoreVersion: () => '0.9.9',
    createCgroup: () => ({ sample() {}, read: () => ({ cgroup_version: 'v2' }) }),
    putForOrg: async () => {}, apiPath: (p) => p,
  });
  const inventory = createTaskInventoryCollector({
    dashboardClient: h.client, getDashboardPort: () => 3470,
    readCrontab: async () => ({ state: 'not_installed' }), cronTimeZone: () => 'UTC',
  });
  const [, body] = await Promise.all([metrics(), inventory.collect()]);
  assert.equal(h.cli.length, 1, 'provisioned once');
  assert.deepEqual(h.cli[0], ['generate', 'openmax-metrics', 'read']);
  assert.deepEqual(h.persisted, ['zylos_ak_auto1']);
  assert.equal(body.sources[0].state, 'ok');
  assert.equal(h.client.isQuiet(), false);
  // Later reads by either reader reuse the cached session token.
  const exchanged = h.exchanges.length;
  await metrics();
  await inventory.collect();
  assert.equal(h.exchanges.length, exchanged);
  assert.equal(h.cli.length, 1);
});

test('a configured key is used as is (no provisioning)', async () => {
  const h = harness({ dashboardApiKey: 'zylos_ak_manual', acceptedKey: 'zylos_ak_manual' });
  const res = await h.client.get(3470, '/api/schedules', { readBody: true });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).items, []);
  assert.equal(h.cli.length, 0);
});

test('groups client: provisions its own key with the groups scopes and sends POST bodies', async () => {
  const cli = [];
  const persisted = [];
  const sent = [];
  const fetch = async (url, opts = {}) => {
    const { pathname } = new URL(url);
    const auth = opts.headers?.Authorization ?? '';
    if (pathname === '/api/auth/token') {
      return auth === 'Bearer zylos_ak_groups' ? jsonRes(200, { token: 'zylos_st_g', ttl_seconds: 600 }) : jsonRes(401, {});
    }
    if (auth !== 'Bearer zylos_st_g') return jsonRes(401, {});
    sent.push({ pathname, method: opts.method ?? 'GET', body: opts.body, type: opts.headers['Content-Type'] });
    return jsonRes(200, { ok: true, result: 'accepted' });
  };
  const client = createDashboardClient({
    log: () => {}, warn: () => {}, fetch, now: () => 0, fileExists: () => true,
    apiKeyCliPath: '/fake/api-key.js',
    execFile: async (file, args) => { cli.push(args.slice(1)); return { stdout: 'Key: zylos_ak_groups\n' }; },
    persistKey: (k) => persisted.push(k),
    keyName: 'openmax-groups', keyScope: 'groups.read,groups.control,groups.settings',
  });
  const res = await client.request(3470, 'POST', '/api/groups/openmax%3Adm-x/actions/start',
    { body: { model: 'm', effort: 'high' }, readBody: true });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, result: 'accepted' });
  assert.deepEqual(cli, [['generate', 'openmax-groups', 'groups.read,groups.control,groups.settings']]);
  assert.deepEqual(persisted, ['zylos_ak_groups']);
  assert.deepEqual(sent, [{ pathname: '/api/groups/openmax%3Adm-x/actions/start', method: 'POST',
    body: '{"model":"m","effort":"high"}', type: 'application/json' }]);
});

test('HTTP path (sandbox gateway and legacy key): a per-call timeoutMs replaces the client deadline for that call only, body included', async () => {
  // Headers at once; the body takes 300 ms. The client deadline is 100 ms.
  const slowBody = (url, { signal }) => Promise.resolve({
    ok: true,
    status: 200,
    text: () => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve('{"ok":true}'), 300);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    }),
  });
  for (const opts of [{ sandboxed: true }, { sandboxed: false, dashboardApiKey: '' }]) {
    const c = createDashboardClient({ ...opts, fetch: slowBody, fetchTimeoutMs: 100, log: () => {}, warn: () => {},
      execFile: async () => { throw new Error('no provisioning in this test'); }, fileExists: () => false });
    const slow = await c.get(3470, '/api/groups/openmax%3Aone/events', { readBody: true, timeoutMs: 2000 });
    assert.deepEqual(await slow.json(), { ok: true }, JSON.stringify(opts));
    await assert.rejects(c.get(3470, '/api/instance', { readBody: true }), /abort/i, `${JSON.stringify(opts)}: other calls keep 100 ms`);
  }
});
