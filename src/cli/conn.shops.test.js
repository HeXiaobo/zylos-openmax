import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// conn.shops through the real CLI (subprocess, [rpc] log ON): stdout and
// stderr carry only the saved shop list - never the token, another
// placeholder or, on an MCP connection, its server headers / env - and the
// Acquire request is the normal one (POST .../credential with the client
// capabilities). Sentinel values make any leak visible.

const cliPath = fileURLToPath(new URL('./conn.js', import.meta.url));
const SENTINELS = ['SENTINEL_ACCESS_TOKEN', 'SENTINEL_REFRESH', 'SENTINEL_SIGN', 'SENTINEL_MCP_HEADER', 'SENTINEL_MCP_ENV'];
const SHOPS = [{ id: '7001', name: 'Kedai', region: 'MY', seller_type: 'CROSS_BORDER', cipher: 'ROW_my' }];

function setupHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-shops-'));
  const compDir = path.join(home, 'zylos/components/openmax');
  fs.mkdirSync(path.join(compDir, 'runtime/connect'), { recursive: true });
  fs.writeFileSync(path.join(compDir, 'config.json'), JSON.stringify({
    orgs: { 'org-1': { enabled: true, org_id: 'org-1', self: { member_id: 'm-1' } } },
  }));
  return home;
}

async function withServer(answers, fn) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const m = req.url.match(/\/connect\/connections\/([^/]+)\/credential/);
      const a = m && answers[m[1]];
      if (req.method === 'POST' && a) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: a, request_id: 'r1' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"detail":"unexpected"},"request_id":"r0"}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, seen);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function run(home, apiUrl, params) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliPath, 'conn.shops', JSON.stringify(params)], {
      env: {
        ...process.env,
        HOME: home,
        COCO_API_URL: apiUrl,
        COCO_AUTH_TOKEN: 'test-token',
        COCO_ORG_ID: 'org-1',
        COCO_RPC_LOG: '1', // the [rpc] log is ON: it must still not print the answer
        COCO_RPC_LOG_FILE: '',
      },
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
}

const ANSWERS = {
  tts: {
    credential_mode: 'direct',
    access_token: 'SENTINEL_ACCESS_TOKEN',
    refresh_token: 'SENTINEL_REFRESH',
    url_placeholders: { authorized_shops: JSON.stringify(SHOPS), sign_x: 'SENTINEL_SIGN' },
    request_signing: { scheme: 'tiktok_shop_v2', max_body_bytes: 1048576 },
  },
  mcp: {
    credential_mode: 'direct',
    mcp_server: { headers: { Authorization: 'SENTINEL_MCP_HEADER' } },
    raw_config: { env: { API_KEY: 'SENTINEL_MCP_ENV' } },
  },
};

test('conn.shops (CLI): prints only the saved shops; no token or other field on stdout / stderr', async () => {
  await withServer(ANSWERS, async (url, seen) => {
    const { code, stdout, stderr } = await run(setupHome(), url, { connectionId: 'tts' });
    assert.equal(code, 0, stderr);
    for (const s of SENTINELS) {
      assert.ok(!stdout.includes(s) && !stderr.includes(s), `conn.shops leaks ${s}`);
    }
    // [rpc] log lines first, then the (pretty-printed) JSON result.
    const out = JSON.parse(stdout.slice(stdout.search(/^\{/m)));
    assert.deepEqual(out.shops, SHOPS);
    assert.equal(out.count, 1);
    assert.deepEqual(Object.keys(out).sort(), ['connectionId', 'count', 'note', 'shops']);
    const acq = seen.find((r) => r.url.endsWith('/connect/connections/tts/credential'));
    assert.ok(acq && acq.method === 'POST', 'Acquire was called');
    assert.match(String(acq.headers['x-connect-client-capabilities'] || ''), /request_signing\.v1/);
  });
});

test('conn.shops (CLI) on an MCP connection: 422, and the [rpc] log does not print its secrets', async () => {
  await withServer(ANSWERS, async (url) => {
    const { code, stdout, stderr } = await run(setupHome(), url, { connectionId: 'mcp' });
    assert.equal(code, 1);
    for (const s of SENTINELS) {
      assert.ok(!stdout.includes(s) && !stderr.includes(s), `conn.shops leaks ${s}`);
    }
    const err = JSON.parse(stderr.trim().split('\n').filter((l) => l.startsWith('{')).pop());
    assert.equal(err.status, 422);
    assert.equal(err.code, 'connection_shops_not_available');
  });
});
