import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('bridge startup forwards and acknowledges a pending Computer Remote unpair', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'openmax-unpair-startup-'));
  const zylosDir = path.join(home, 'zylos');
  const configDir = path.join(zylosDir, 'components/openmax');
  const remoteDir = path.join(zylosDir, 'components/computer-remote');
  const memberId = randomUUID();
  const orgId = randomUUID();
  const report = { connection_id: randomUUID(), request_id: randomUUID(), device_id: randomUUID() };
  const reportsPath = '/v1/workspace-enrollment/unpair-reports';
  const coreReportPath = `/api/v1/connect/computer-use/connections/${report.connection_id}/device-unpaired`;
  const remoteToken = 'fixture-remote-token-for-local-startup-only';
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const reply = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/auth/agent/token') {
      return reply(200, { data: {
        access_token: 'fixture-workspace-token',
        access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      } });
    }
    if (req.url === `/api/v1/members/${memberId}`) {
      return reply(200, { data: { display_name: 'Startup fixture' } });
    }
    if (req.url === reportsPath && req.headers['x-computer-remote-token'] === remoteToken) {
      return reply(200, { reports: [{ ...report, org_id: orgId }] });
    }
    if (req.url === coreReportPath || req.url === `${reportsPath}/ack`) {
      calls.push({ route: req.url, method: req.method, body,
        authorization: req.headers.authorization ?? req.headers['x-computer-remote-token'] });
      return reply(200, { acknowledged: true });
    }
    return reply(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(home, { recursive: true, force: true });
  });

  const port = server.address().port;
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.writeFile(path.join(remoteDir, 'agent.token'), remoteToken, { mode: 0o600 });
  await fs.writeFile(path.join(remoteDir, 'agent.port'), String(port), { mode: 0o600 });
  await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({
    enabled: true,
    server: { bff_url: `http://127.0.0.1:${port}`, ws_url: `ws://127.0.0.1:${port}/ws` },
    agent: { api_key: 'fixture-agent-key' },
    orgs: { test: { org_id: orgId, self: { member_id: memberId, display_name: 'Startup fixture' } } },
    metricsReport: { enabled: false },
    channelLiveness: { enabled: false },
    taskInventory: { enabled: false },
    autoUpgrade: { enabled: false },
  }));

  child = spawn(process.execPath, [fileURLToPath(new URL('../comm-bridge.js', import.meta.url))], {
    cwd: home,
    env: { HOME: home, ZYLOS_DIR: zylosDir, PM2_HOME: path.join(home, '.pm2'), COCO_RPC_LOG: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const deadline = Date.now() + 8_000;
  while (calls.length < 2 && child.exitCode === null && Date.now() < deadline) {
    await delay(25);
  }
  assert.deepEqual(calls, [
    { route: coreReportPath, method: 'POST', body: { request_id: report.request_id, device_id: report.device_id },
      authorization: 'Bearer fixture-workspace-token' },
    { route: `${reportsPath}/ack`, method: 'POST', body: report, authorization: remoteToken },
  ], logs);
});
