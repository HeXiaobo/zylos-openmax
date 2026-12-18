// The channel credential pull goes through getForOrgWithHeaders with
// { sensitiveBody: true } (channel-connector.js). Drive the REAL client.js
// helper and assert it forwards the option: the bind config never reaches an
// [rpc] log line (stderr or COCO_RPC_LOG_FILE) and redirects are refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getForOrgWithHeaders, setApiKey, setBaseUrl, setHeaders } from './client.js';

test('getForOrgWithHeaders forwards sensitiveBody: the channel bind config is returned but never logged', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmax-channel-pull-rpc-'));
  const file = path.join(dir, 'rpc.log');
  const saved = { file: process.env.COCO_RPC_LOG_FILE, enabled: process.env.COCO_RPC_LOG };
  const orig = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  t.after(() => {
    if (saved.file === undefined) delete process.env.COCO_RPC_LOG_FILE; else process.env.COCO_RPC_LOG_FILE = saved.file;
    if (saved.enabled === undefined) delete process.env.COCO_RPC_LOG; else process.env.COCO_RPC_LOG = saved.enabled;
    Object.assign(console, { log: orig.log, warn: orig.warn, error: orig.error });
    globalThis.fetch = orig.fetch;
    setApiKey(null); setBaseUrl(null); setHeaders(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.COCO_RPC_LOG_FILE = file;
  delete process.env.COCO_RPC_LOG;
  setApiKey('test-token');
  setBaseUrl('https://core.example.test');
  setHeaders({});
  const logged = [];
  console.log = console.warn = console.error = (...a) => logged.push(a.join(' '));
  // Names the name rules do not know: only sensitiveBody keeps them out.
  const config = { corpid: 'ww1', corpsecret: 'CORPSECRET_live_0123', EncodingAESKey: 'AESKEY_live_0123' };
  const inits = [];
  globalThis.fetch = async (_url, init) => { inits.push(init); return new Response(JSON.stringify({ data: { config } }), { status: 200 }); };

  const resp = await getForOrgWithHeaders('org-1', '/api/v1/connect/channel-bindings/b-1/credential',
    { 'X-Channel-Bind-Token': 'pull-tok' }, undefined, { sensitiveBody: true });
  assert.equal((resp?.config ?? resp?.data?.config).corpsecret, 'CORPSECRET_live_0123', 'the caller still gets the real values');
  assert.equal(inits[0].redirect, 'error');
  const text = logged.join('\n');
  const fileText = fs.readFileSync(file, 'utf8');
  for (const sink of [text, fileText]) {
    assert.match(sink, /resp 200: \[REDACTED\]/);
    assert.ok(!sink.includes('CORPSECRET_live_0123') && !sink.includes('AESKEY_live_0123'));
  }
});
