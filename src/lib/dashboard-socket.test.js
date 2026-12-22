import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDashboardClient, createDashboardSocket } from './dashboard-client.js';

function fixture(notify, warn) {
  const socketPath = join(tmpdir(), randomUUID() + '.sock');
  const dashboardSocket = createDashboardSocket({ socketPath, component: 'openmax', notify, warn });
  const client = (options = {}) => createDashboardClient({
    sandboxed: false, dashboardSocket,
    fetch: assert.fail, execFile: assert.fail, persistKey: assert.fail, warn: () => {}, ...options,
  });
  async function listen(t, handler) {
    const server = http.createServer(handler);
    server.listen(socketPath);
    await once(server, 'listening');
    function close() {
      server.closeAllConnections();
      if (!server.listening) return;
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
    t.after(close);
    return close;
  }
  return { client, listen, dashboardSocket, socketPath };
}

const wildcard = action => ({ action, scope: { channel: '*' } });
const groupGrants = [wildcard('groups.read'), wildcard('groups.control'), { action: 'groups.settings' }];
const schedules = wildcard('schedules.read');
const storedKey = 'zylos_ak_fixture';

function legacyFetch(url, opts) {
  if (url.endsWith('/api/auth/token')) {
    assert.equal(opts.headers.Authorization, `Bearer ${storedKey}`);
    return Response.json({ token: 'fixture-session', ttl_seconds: 60 });
  }
  assert.equal(opts.headers.Authorization, 'Bearer fixture-session');
  return new Response('legacy');
}

for (const [name, grants, scheduleRoute, groupRoute, count] of [
  ['full', [...groupGrants, schedules], 'socket', 'socket', 0],
  ['groups only', groupGrants, 'legacy', 'socket', 0],
  ['missing settings', [schedules, ...groupGrants.slice(0, 2)], 'socket', 'legacy', 0],
  ['missing read', groupGrants.slice(1), 'legacy', 'legacy', 0],
  ['missing control', [groupGrants[0], groupGrants[2]], 'legacy', 'legacy', 0],
  ['channel only', [{ action: 'schedules.read', scope: { channel: 'openmax' } }], 'legacy', 'legacy', 1],
  ['none', [], 'legacy', 'legacy', 1],
]) {
  test('Dashboard routing with ' + name, async t => {
    const notices = [];
    const { client, listen } = fixture(n => notices.push(n));
    let probes = 0;
    await listen(t, (req, res) => {
      req.resume();
      if (req.url !== '/api/host/grants') return res.end('socket');
      probes++;
      res.end(JSON.stringify({ dashboardApi: grants }));
    });
    const metrics = client({ dashboardApiKey: storedKey, fetch: legacyFetch });
    const groups = client({ dashboardApiKey: storedKey, fetch: legacyFetch, keyName: 'openmax-groups' });
    await metrics.refreshGrants();
    assert.equal(probes, 1);
    assert.equal(await (await metrics.get(3470, '/api/schedules?limit=100')).text(), scheduleRoute);
    assert.equal(await (await metrics.get(3470, '/api/schedules/1/history')).text(), scheduleRoute);
    assert.equal(await (await metrics.get(3470, '/api/instance')).text(), 'socket');
    for (const [method, suffix] of [['GET', ''], ['POST', '/actions/start'], ['PUT', '/config']]) {
      const result = await groups.request(3470, method, '/api/groups/openmax%3Aone' + suffix);
      assert.equal(await result.text(), groupRoute);
    }
    assert.equal(notices.length, count);
    if (count) for (const g of [...groupGrants, schedules]) assert.ok(notices[0].text.includes(g.action));
  });
}

for (const status of [403, 404]) {
  test(`unsupported grants endpoint (${status}) warns once and defers the owner notice`, async t => {
    const notices = [];
    const warnings = [];
    const { client, listen } = fixture(n => notices.push(n), m => warnings.push(m));
    let supportsGrants = false;
    await listen(t, (req, res) => {
      if (req.url !== '/api/host/grants') return res.end('socket');
      if (supportsGrants) return res.end(JSON.stringify({ dashboardApi: [] }));
      res.writeHead(status).end(status === 403 ? JSON.stringify({ error: { code: 'API_NOT_REGISTERED' } }) : '');
    });
    const metrics = client({ dashboardApiKey: storedKey, fetch: legacyFetch });
    const groups = client({ dashboardApiKey: storedKey, fetch: legacyFetch, keyName: 'openmax-groups' });
    await metrics.refreshGrants();
    assert.equal(await (await metrics.get(3470, '/api/schedules')).text(), 'legacy');
    assert.equal(await (await groups.request(3470, 'POST', '/api/groups/one/actions/start')).text(), 'legacy');
    assert.deepEqual(warnings, ['Dashboard grants endpoint is unavailable on this Core']);
    assert.equal(notices.length, 0);
    supportsGrants = true;
    await metrics.refreshGrants();
    await metrics.refreshGrants();
    assert.equal(notices.length, 1);
  });
}

test('a failed grants refresh clears both full-access routes', async t => {
  const notices = [];
  const warnings = [];
  const { client, listen, dashboardSocket } = fixture(n => notices.push(n), m => warnings.push(m));
  let status = 200;
  await listen(t, (req, res) => {
    if (req.url !== '/api/host/grants') return res.end('socket');
    const body = status === 200 ? { dashboardApi: [...groupGrants, schedules] }
      : { error: { code: 'INVALID_SANDBOX_PROFILE' } };
    res.writeHead(status).end(JSON.stringify(body));
  });
  const metrics = client({ dashboardApiKey: storedKey, fetch: legacyFetch });
  const groups = client({ dashboardApiKey: storedKey, fetch: legacyFetch, keyName: 'openmax-groups' });
  for (const [responseStatus, expectedRoute, warningCount] of [
    [200, 'socket', 0], [403, 'legacy', 1], [403, 'legacy', 1],
    [200, 'socket', 1], [403, 'legacy', 2],
  ]) {
    status = responseStatus;
    await metrics.refreshGrants();
    assert.equal(dashboardSocket.canReadSchedules(), status === 200);
    assert.equal(dashboardSocket.canLaunchGroups(), status === 200);
    assert.equal(await (await metrics.get(3470, '/api/schedules')).text(), expectedRoute);
    assert.equal(await (await groups.request(3470, 'POST', '/api/groups/one/actions/start')).text(), expectedRoute);
    assert.deepEqual(warnings, Array(warningCount).fill('Dashboard grants unavailable'));
  }
  assert.equal(notices.length, 0);
});

test('refreshing grants changes the schedule route on the same client', async t => {
  const { client, listen } = fixture();
  let grants = [schedules];
  await listen(t, (req, res) => res.end(req.url === '/api/host/grants'
    ? JSON.stringify({ dashboardApi: grants }) : 'socket'));
  const dashboard = client({
    dashboardApiKey: 'fixture',
    fetch: async (url, opts) => {
      if (url.endsWith('/api/auth/token')) {
        assert.equal(opts.headers.Authorization, 'Bearer fixture');
        return Response.json({ token: 'fixture-session', ttl_seconds: 60 });
      }
      assert.equal(opts.headers.Authorization, 'Bearer fixture-session');
      return new Response('legacy');
    },
  });
  for (const expected of ['socket', 'legacy', 'socket']) {
    await dashboard.refreshGrants();
    assert.equal(await (await dashboard.get(3470, '/api/schedules')).text(), expected);
    grants = grants.length ? [] : [schedules];
  }
});

test('metrics and group writes share a connection without legacy auth', async t => {
  const { client, listen } = fixture();
  const connections = new Set();
  await listen(t, async (req, res) => {
    connections.add(req.socket);
    assert.equal(req.headers['x-zylos-component'], 'openmax');
    assert.equal(req.headers.authorization, undefined);
    if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: groupGrants }));
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify([req.method, req.url, body]));
  });
  const metrics = client({ dashboardApiKey: 'unused' });
  const groups = client({ keyName: 'openmax-groups' });
  const read = await metrics.get(3470, '/api/groups/counts?x=1');
  assert.deepEqual(await read.json(), ['GET', '/api/groups/counts?x=1', '']);
  const path = '/api/groups/openmax%3Aone/actions/start';
  const write = await groups.request(3470, 'POST', path, { body: { model: 'test' }, readBody: true });
  assert.deepEqual(await write.json(), ['POST', path, '{"model":"test"}']);
  assert.equal(connections.size, 1);
});

test('full-access peer mismatches fall back to legacy HTTP until socket access recovers', async t => {
  const warnings = [];
  const { client, listen } = fixture(undefined, message => warnings.push(message));
  let calls = 0;
  const dashboard = client({ dashboardApiKey: storedKey, fetch: async (url, opts) => {
    if (!url.endsWith('/api/auth/token')) calls++;
    return legacyFetch(url, opts);
  } });
  const read = () => dashboard.get(3470, '/api/schedules');
  const readInstance = () => dashboard.get(3470, '/api/instance');
  const groups = client({ dashboardApiKey: storedKey, keyName: 'openmax-groups', fetch: legacyFetch });
  assert.equal(await (await read()).text(), 'legacy');
  const message = 'unsafe_node_flags: restart the component (请重启组件)';
  const errors = [
    { code: 'COMPONENT_PEER_MISMATCH', message: 'peer_changed' },
    { code: 'COMPONENT_PEER_MISMATCH', message: 'ss_or_socket_unavailable' },
    { code: 'COMPONENT_PEER_MISMATCH', message },
    { code: 'COMPONENT_PEER_MISMATCH', message: 'linux_required' },
  ];
  await listen(t, (req, res) => {
    req.resume();
    if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: [...groupGrants, schedules] }));
    const error = errors.shift();
    if (error) res.writeHead(403).end(JSON.stringify({ error }));
    else res.end('socket');
  });
  await dashboard.refreshGrants();
  assert.equal((await readInstance()).status, 403);
  assert.equal(calls, 1);
  assert.equal(await (await read()).text(), 'legacy');
  assert.equal(await (await read()).text(), 'legacy');
  assert.equal(await (await groups.request(3470, 'POST', '/api/groups/one/actions/start')).text(), 'legacy');
  assert.equal(dashboard.isQuiet(), false);
  assert.equal(await (await read()).text(), 'socket');
  assert.equal(calls, 3);
  assert.deepEqual(warnings, [
    'Dashboard socket peer verification failed (COMPONENT_PEER_MISMATCH) for schedules; falling back to legacy HTTP',
  ]);
});

test('group peer mismatch fallback warns once with the groups label', async t => {
  const warnings = [];
  const { client, listen } = fixture(undefined, message => warnings.push(message));
  await listen(t, (req, res) => {
    req.resume();
    if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: groupGrants }));
    res.writeHead(403).end(JSON.stringify({ error: { code: 'COMPONENT_PEER_MISMATCH' } }));
  });
  const groups = client({ dashboardApiKey: storedKey, keyName: 'openmax-groups', fetch: legacyFetch });
  const start = () => groups.request(3470, 'POST', '/api/groups/one/actions/start');
  assert.equal(await (await start()).text(), 'legacy');
  assert.equal(await (await start()).text(), 'legacy');
  assert.deepEqual(warnings, [
    'Dashboard socket peer verification failed (COMPONENT_PEER_MISMATCH) for groups; falling back to legacy HTTP',
  ]);
});

test('a stale Unix socket falls back for metrics, schedules, and group writes', async t => {
  const warnings = [];
  const { client, listen, dashboardSocket, socketPath } = fixture(undefined, message => warnings.push(message));
  const close = await listen(t, (req, res) => {
    res.end(JSON.stringify({ dashboardApi: [...groupGrants, schedules] }));
  });
  const metrics = client({ dashboardApiKey: storedKey, fetch: legacyFetch });
  const groups = client({ dashboardApiKey: storedKey, keyName: 'openmax-groups', fetch: legacyFetch });
  await metrics.refreshGrants();
  assert.equal(dashboardSocket.canReadSchedules(), true);
  const stalePath = socketPath + '.stale';
  renameSync(socketPath, stalePath);
  await close();
  renameSync(stalePath, socketPath);
  t.after(() => rmSync(socketPath, { force: true }));
  assert.equal(dashboardSocket.available(), true);

  assert.equal(await (await metrics.get(3470, '/api/instance')).text(), 'legacy');
  assert.equal(await (await metrics.get(3470, '/api/schedules')).text(), 'legacy');
  assert.equal(await (await groups.request(3470, 'POST', '/api/groups/one/actions/start')).text(), 'legacy');
  assert.equal(dashboardSocket.canReadSchedules(), false);
  assert.equal(dashboardSocket.canLaunchGroups(), false);
  assert.deepEqual(warnings, ['Dashboard socket connection failed (ECONNREFUSED); falling back to legacy HTTP']);
});

test('a Unix socket removed after the availability check falls back on ENOENT', async t => {
  const warnings = [];
  const { client, listen, dashboardSocket, socketPath } = fixture(undefined, message => warnings.push(message));
  await listen(t, () => assert.fail('request should use legacy HTTP'));
  const available = dashboardSocket.available;
  dashboardSocket.available = () => {
    assert.equal(available(), true);
    rmSync(socketPath);
    return true;
  };
  const metrics = client({ dashboardApiKey: storedKey, fetch: legacyFetch });
  assert.equal(await (await metrics.get(3470, '/api/instance')).text(), 'legacy');
  assert.deepEqual(warnings, ['Dashboard socket connection failed (ENOENT); falling back to legacy HTTP']);
});

test('a group POST reset after delivery throws without replay over legacy HTTP', async t => {
  const { client, listen } = fixture();
  const pathname = '/api/groups/one/actions/start';
  const delivered = [];
  let legacyCalls = 0;
  await listen(t, async (req, res) => {
    if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: groupGrants }));
    let body = '';
    for await (const chunk of req) body += chunk;
    delivered.push([req.method, req.url, body]);
    req.socket.destroy();
  });
  const groups = client({
    dashboardApiKey: storedKey,
    keyName: 'openmax-groups',
    fetch: async (url, opts) => {
      legacyCalls++;
      return legacyFetch(url, opts);
    },
  });
  const body = { model: 'test' };
  await assert.rejects(groups.request(3470, 'POST', pathname, { body }), { code: 'ECONNRESET' });
  assert.deepEqual(delivered, [['POST', pathname, JSON.stringify(body)]]);
  assert.equal(legacyCalls, 0);
});

test('socket authorization refusals return unchanged without a legacy HTTP call', async t => {
  const { client, listen } = fixture();
  const denial = { error: { code: 'API_NOT_ALLOWED', message: 'Access denied' } };
  await listen(t, (req, res) => {
    req.resume();
    if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: [...groupGrants, schedules] }));
    res.writeHead(403).end(JSON.stringify(denial));
  });
  let legacyCalls = 0;
  const fetch = async () => {
    legacyCalls++;
    return new Response('legacy');
  };
  const metrics = client({ fetch });
  const groups = client({ fetch, keyName: 'openmax-groups' });
  await metrics.refreshGrants();
  for (const response of [
    await metrics.get(3470, '/api/instance'),
    await metrics.get(3470, '/api/schedules'),
    await groups.request(3470, 'POST', '/api/groups/one/actions/start'),
  ]) {
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), denial);
  }
  assert.equal(legacyCalls, 0);
});

test('socket deadline covers a stalled body without replay', async t => {
  const { client, listen } = fixture();
  await listen(t, (req, res) => res.write('{'));
  await assert.rejects(client({ fetchTimeoutMs: 100 }).get(3470, '/api/instance'),
    /abort/i);
});

test('a per-call timeoutMs replaces the client deadline for that call only, body included', async t => {
  const { client, listen } = fixture();
  // Headers at once, the body after 300 ms: longer than the client's 100 ms deadline.
  await listen(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
    setTimeout(() => res.end('"ok":true}'), 300);
  });
  const c = client({ fetchTimeoutMs: 100 });
  const slow = await c.get(3470, '/api/groups/openmax%3Aone/events?level=plain', { readBody: true, timeoutMs: 2000 });
  assert.deepEqual(await slow.json(), { ok: true });
  await assert.rejects(c.get(3470, '/api/instance'), /abort/i, 'other calls keep the client deadline');
  await assert.rejects(c.get(3470, '/api/groups/openmax%3Aone/events', { timeoutMs: 150 }), /abort/i,
    'the longer deadline still ends a stalled body');
});

test('socket reads recover after legacy authentication goes quiet', async t => {
  const { client, listen } = fixture();
  const dashboard = client({ fetch: async () => new Response(null, { status: 401 }), fileExists: () => false });
  const read = () => dashboard.get(3470, '/api/instance');
  assert.equal(await read(), null);
  assert.equal(dashboard.isQuiet(), true);
  await listen(t, (req, res) => res.end('socket'));
  assert.equal(dashboard.isQuiet(), false);
  assert.equal(await (await read()).text(), 'socket');
});

for (const cliAllowsProvisioning of [true, false]) {
  const outcome = cliAllowsProvisioning ? 'provisions a legacy key' : 'quiets legacy auth when provisioning fails';
  test(`a host socket peer mismatch ${outcome}`, async t => {
    const { client, listen } = fixture();
    let peerMatches = false;
    await listen(t, (req, res) => {
      if (req.url === '/api/host/grants') return res.end(JSON.stringify({ dashboardApi: [schedules] }));
      if (peerMatches) return res.end('socket');
      res.writeHead(403).end(JSON.stringify({
        error: { code: 'COMPONENT_PEER_MISMATCH', message: cliAllowsProvisioning ? 'linux_required' : 'peer_changed' },
      }));
    });
    const cliCalls = [];
    const httpCalls = [];
    const persisted = [];
    const warnings = [];
    const dashboard = client({
      fileExists: () => true,
      execFile: async (_file, args) => {
        cliCalls.push(args.slice(1));
        if (!cliAllowsProvisioning) throw Object.assign(new Error('component API key creation denied'), { code: 1 });
        return { stdout: `Key: ${storedKey}` };
      },
      fetch: async (url, opts) => {
        httpCalls.push([new URL(url).pathname, opts.headers.Authorization]);
        if (!opts.headers.Authorization) return new Response(null, { status: 401 });
        return legacyFetch(url, opts);
      },
      persistKey: key => persisted.push(key),
      warn: message => warnings.push(message),
    });
    await dashboard.refreshGrants();
    const first = await dashboard.get(3470, '/api/schedules');
    const second = await dashboard.get(3470, '/api/schedules');
    assert.deepEqual(cliCalls, [['generate', 'openmax-metrics', 'read']]);
    if (cliAllowsProvisioning) {
      assert.equal(await first.text(), 'legacy');
      assert.equal(await second.text(), 'legacy');
      assert.deepEqual(httpCalls, [['/api/schedules', undefined], ['/api/auth/token', `Bearer ${storedKey}`],
        ['/api/schedules', 'Bearer fixture-session'], ['/api/schedules', 'Bearer fixture-session']]);
      assert.deepEqual(persisted, [storedKey]);
      assert.deepEqual(warnings, []);
    } else {
      assert.equal(first, null);
      assert.equal(second, null);
      assert.deepEqual(httpCalls, [['/api/schedules', undefined]]);
      assert.deepEqual(persisted, []);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /auto-provision failed/);
    }
    const legacyCallCount = httpCalls.length;
    peerMatches = true;
    assert.equal(await (await dashboard.get(3470, '/api/schedules')).text(), 'socket');
    assert.equal(httpCalls.length, legacyCallCount);
  });
}

test('the legacy client still provisions a key with no host socket', async () => {
  const { client } = fixture();
  const cliCalls = [];
  const persisted = [];
  const dashboard = client({
    fileExists: () => true,
    execFile: async (_file, args) => {
      cliCalls.push(args.slice(1));
      return { stdout: 'Key: zylos_ak_fixture' };
    },
    persistKey: key => persisted.push(key),
    fetch: async (url, opts) => {
      if (url.endsWith('/api/auth/token')) {
        assert.equal(opts.headers.Authorization, 'Bearer zylos_ak_fixture');
        return Response.json({ token: 'fixture-session', ttl_seconds: 60 });
      }
      return opts.headers.Authorization === 'Bearer fixture-session'
        ? new Response('legacy') : new Response(null, { status: 401 });
    },
  });
  assert.equal(await (await dashboard.get(3470, '/api/schedules')).text(), 'legacy');
  assert.deepEqual(cliCalls, [['generate', 'openmax-metrics', 'read']]);
  assert.deepEqual(persisted, ['zylos_ak_fixture']);
});
