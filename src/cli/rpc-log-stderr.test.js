// #474: with RPC logging on (COCO_RPC_LOG default ON), a service CLI's stdout
// carries only the JSON result; every `[rpc]` debug line (the client.js request
// and response pair and the token.js token-exchange pair) goes to stderr.
// COCO_RPC_LOG=0 still silences the console and COCO_RPC_LOG_FILE still gets
// every line.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('./comm.js', import.meta.url));
const MESSAGE = { id: '1790221024242', seq: 7, created_at: '2026-07-16T03:36:00.123Z' };
const CONVERSATION = '019f0000-aaaa-7bbb-8ccc-000000000474';

// A temp HOME with one enabled org and no cached token, so the call also runs
// the token exchange (token.js) before the message read (client.js).
function setupHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-log-stderr-'));
  const compDir = path.join(home, 'zylos/components/openmax');
  fs.mkdirSync(path.join(compDir, 'runtime/tokens'), { recursive: true });
  fs.writeFileSync(path.join(compDir, 'config.json'), JSON.stringify({
    agent: { api_key: 'cwsk_test' },
    orgs: { o1: { org_id: 'o1', enabled: true, self: { member_id: 'self-o1' } } },
  }));
  return home;
}

async function run(t, env) {
  const home = setupHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.includes('/auth/agent/token')) {
        res.end(JSON.stringify({
          access_token: 'tok', access_token_expires_at: 9999999999000,
          refresh_token: 'r', refresh_token_expires_at: 9999999999000,
        }));
        return;
      }
      res.end(JSON.stringify({ data: [MESSAGE], pagination: { has_more: false }, request_id: 'test-request' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const logFile = path.join(home, 'rpc.log');
  const childEnv = {
    ...process.env, HOME: home, COCO_API_URL: `http://127.0.0.1:${port}`, COCO_API_PREFIX: '/api/v1',
    COCO_ORG_ID: '', COCO_RPC_LOG_FILE: logFile, TZ: 'UTC', ...env,
  };
  for (const [key, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[key];
  const out = await new Promise((resolve) => {
    execFile(process.execPath, [cliPath, 'comm.get_messages', JSON.stringify({ conversationId: CONVERSATION })], {
      env: childEnv,
      timeout: 20000,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
  out.file = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  return out;
}

const rpcLines = (text) => text.split('\n').filter((line) => line.includes('[rpc]'));

test('RPC logging on: stdout is only the JSON result, the [rpc] lines are on stderr', async (t) => {
  const out = await run(t, { COCO_RPC_LOG: undefined }); // unset: default ON
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(rpcLines(out.stdout), [], `no [rpc] line on stdout:\n${out.stdout}`);
  // The whole of stdout parses as the result.
  const result = JSON.parse(out.stdout);
  assert.equal(result.data[0].id, MESSAGE.id);

  const err = rpcLines(out.stderr);
  assert.ok(err.some((l) => /\[rpc\] → POST \S+\/auth\/agent\/token/.test(l)), `token request on stderr:\n${out.stderr}`);
  assert.ok(err.some((l) => /\[rpc\] ← POST \S+\/auth\/agent\/token resp 200/.test(l)), `token response on stderr:\n${out.stderr}`);
  assert.ok(err.some((l) => l.includes(`[rpc] → GET `) && l.includes(CONVERSATION)), `request on stderr:\n${out.stderr}`);
  assert.ok(err.some((l) => l.includes(`[rpc] ← GET `) && l.includes('resp 200')), `response on stderr:\n${out.stderr}`);
  // The file sink still gets the same lines.
  assert.equal(rpcLines(out.file).length, err.length, out.file);
});

test('COCO_RPC_LOG=0: no [rpc] line on either stream, the file sink still logs', async (t) => {
  const out = await run(t, { COCO_RPC_LOG: '0' });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).data[0].id, MESSAGE.id);
  assert.deepEqual(rpcLines(out.stdout + out.stderr), []);
  assert.ok(rpcLines(out.file).length >= 4, out.file);
});
