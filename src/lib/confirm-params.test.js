import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONFIRM_PARAMS_CARD_MAX_BYTES, CONFIRM_PARAMS_MAX_BYTES, CONFIRM_PARAMS_TTL_MS, CONFIRM_PARAMS_UNATTACHED_TTL_MS,
  CREDENTIAL_MAX_DEPTH, attachConfirmParams, confirmParamsPathFor, credentialKey, credentialPath, listConfirmParams,
  readConfirmParams, storeConfirmParams,
} from './confirm-params.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONNECTOR_CONFIRM_KIND, listPendingQuestions } from './pending-question.js';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-params-')), 'confirm-params.json');

test('store / read by digest; compact JSON, mode 0600, beside pending-questions.json', () => {
  assert.equal(confirmParamsPathFor('/x/runtime/pending-questions.json'), '/x/runtime/confirm-params.json');
  const file = tmpFile();
  const out = storeConfirmParams([{ digest: 'sha256:a', params: { price: '1' } }], { now: T0, file });
  assert.deepEqual(out, { stored: ['sha256:a'], refused: [] });
  assert.deepEqual(readConfirmParams('sha256:a', { now: T0 + 1000, file }), { price: '1' });
  assert.equal(readConfirmParams('sha256:none', { now: T0, file }), undefined);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /\n/, 'compact JSON');
});

test('T4: over 64 KB for one action, or 256 KB for one card → PARAMS_TOO_LARGE and nothing stored', () => {
  const file = tmpFile();
  const big = { html: 'x'.repeat(CONFIRM_PARAMS_MAX_BYTES) };
  assert.throws(
    () => storeConfirmParams([{ digest: 'sha256:s', params: { a: 1 } }, { digest: 'sha256:b', params: big, where: 'actions[1]' }], { now: T0, file }),
    (e) => e.code === 'PARAMS_TOO_LARGE' && e.status === 413 && /actions\[1\]/.test(e.message) && /split it into smaller batches/.test(e.message),
  );
  assert.equal(fs.existsSync(file), false);
  // Exactly at the per-action limit is fine.
  const pad = CONFIRM_PARAMS_MAX_BYTES - JSON.stringify({ h: '' }).length;
  storeConfirmParams([{ digest: 'sha256:edge', params: { h: 'y'.repeat(pad) } }], { now: T0, file });
  assert.ok(readConfirmParams('sha256:edge', { now: T0, file }));
  // Five actions of ~60 KB each: each under 64 KB, together over 256 KB.
  const f2 = tmpFile();
  const items = Array.from({ length: 5 }, (_, i) => ({ digest: `sha256:p${i}`, params: { h: 'z'.repeat(60 * 1024) } }));
  assert.throws(() => storeConfirmParams(items, { now: T0, file: f2 }),
    (e) => e.code === 'PARAMS_TOO_LARGE' && e.limit === CONFIRM_PARAMS_CARD_MAX_BYTES && /split it into smaller batches/.test(e.message));
  assert.equal(fs.existsSync(f2), false);
});

test('T5: retention follows the cards — unattached entries go after 1 hour; attached ones while a card in use references them, at most 30 days', () => {
  const file = tmpFile();
  storeConfirmParams([{ digest: 'sha256:sent', params: { a: 1 } }, { digest: 'sha256:never', params: { b: 2 } }], { now: T0, file });
  assert.deepEqual(attachConfirmParams(['sha256:sent', 'sha256:unknown'], 'card-1', { now: T0 + 1000, file }), ['sha256:sent']);
  // Next write 2 hours later: the never-sent entry is dropped, the attached one kept.
  storeConfirmParams([{ digest: 'sha256:other', params: { c: 3 } }], { now: T0 + 2 * 3_600_000, file });
  assert.deepEqual(Object.keys(listConfirmParams({ file })).sort(), ['sha256:other', 'sha256:sent']);
  assert.ok(CONFIRM_PARAMS_UNATTACHED_TTL_MS === 3_600_000);
  // No card in use references it any more → dropped on the next write.
  storeConfirmParams([{ digest: 'sha256:x', params: {} }], { now: T0 + 3 * 3_600_000 + 1, file, inUse: new Set(['sha256:x']) });
  assert.deepEqual(Object.keys(listConfirmParams({ file })), ['sha256:x']);
  // 30 days after the attach, gone even when still listed as in use.
  const f2 = tmpFile();
  storeConfirmParams([{ digest: 'sha256:old', params: { a: 1 } }], { now: T0, file: f2 });
  attachConfirmParams(['sha256:old'], 'c', { now: T0, file: f2 });
  assert.ok(readConfirmParams('sha256:old', { now: T0 + CONFIRM_PARAMS_TTL_MS, file: f2 }));
  assert.equal(readConfirmParams('sha256:old', { now: T0 + CONFIRM_PARAMS_TTL_MS + 1, file: f2 }), undefined);
  storeConfirmParams([{ digest: 'sha256:new', params: {} }], { now: T0 + CONFIRM_PARAMS_TTL_MS + 1, file: f2, inUse: new Set(['sha256:old', 'sha256:new']) });
  assert.deepEqual(Object.keys(listConfirmParams({ file: f2 })), ['sha256:new']);
});

test('credential detection: every listed key shape is refused', () => {
  const keys = [
    'X-Api-Key', 'api_token', 'apiToken', 'oauth_token', 'x-auth-token', 'aws_secret_access_key', 'access_key_id',
    'db_password', 'pwd', 'passphrase', 'webhook_secret', 'jwt', 'session_token', 'Set-Cookie', 'signing_key',
    'Authorization', 'client_secret', 'private_key', 'credentials',
    // R2 #3: short / one-word credential names.
    'pin', 'otp', 'signature', 'client_key', 'hmac', 'AccountKey', 'refreshToken', 'app_access_token',
    'tenant_access_token', 'basic_auth', 'connection_string', 'sessionKey', 'cookies', 'passcode',
  ];
  for (const k of keys) assert.equal(credentialPath({ data: { [k]: 'v' } }), `params.data.${k}`, k);
  assert.equal(credentialPath({ password: '' }), null, 'an empty value carries nothing');
});

test('credential detection: header pairs, value patterns and JSON inside strings', () => {
  assert.equal(credentialPath({ headers: [{ name: 'Authorization', value: 'Bearer abcdefghijk' }] }), 'params.headers[0].value');
  assert.equal(credentialPath({ headers: [{ key: 'X-Api-Key', value: 'k1' }] }), 'params.headers[0].value');
  const values = {
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
    ghp: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    pat: 'github_pat_11ABCDEFG0123456789_abcdefghij',
    slack: 'xoxb-1234-5678-abcdefgh',
    sk: 'sk-proj-abcdefghijklmnop1234',
    aws: 'AKIAABCDEFGHIJKLMNOP',
    pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
    pem2: '-----BEGIN PRIVATE KEY-----\nabc',
    userinfo: 'postgres://admin:hunter2@db.example.com/shop',
    query: 'https://api.example.com/hook?access_token=abc123',
    query2: 'https://x.example/y?a=1&api_key=zzz',
    query3: 'https://x.example/y?token=zzz',
    bearer: 'Bearer abcdefgh1jk',
  };
  for (const [name, v] of Object.entries(values)) assert.equal(credentialPath({ note: v }), 'params.note', name);
  assert.equal(credentialPath({ body: '{"user":"a","password":"p"}' }), 'params.body<json>.password');
  assert.equal(credentialPath({ body: '[{"secret":"s"}]' }), 'params.body<json>[0].secret');
});

test('credential detection: deeper than the limit counts as credential-like', () => {
  let deep = { leaf: 1 };
  for (let i = 0; i < CREDENTIAL_MAX_DEPTH + 2; i += 1) deep = { n: deep };
  assert.match(credentialPath(deep), /nested deeper than/);
  const file = tmpFile();
  const out = storeConfirmParams([{ digest: 'sha256:deep', params: deep }], { now: T0, file });
  assert.equal(out.refused.length, 1);
  assert.equal(readConfirmParams('sha256:deep', { now: T0, file }), undefined);
});

test('credential detection: ordinary commerce params are stored (author / authorized_at / SKU-like text)', () => {
  const product = {
    title: '夏季亚麻衬衫', price: '179.10', sku: 'sk-12', author: 'Lin', authorized_at: '2026-12-01', authority: 'x',
    tags: ['linen', 'summer'], url: 'https://shop.example.com/p/1?ref=home', body_html: '<p>{"note":"hi"}</p>',
    variants: [{ name: 'Size', value: 'M' }, { key: 'color', value: 'blue' }],
  };
  assert.equal(credentialPath(product), null);
  const file = tmpFile();
  assert.deepEqual(storeConfirmParams([{ digest: 'sha256:p', params: product }], { now: T0, file }).stored, ['sha256:p']);
});

test('credential-looking params are refused (not stored); others in the same call are stored', () => {
  const file = tmpFile();
  const out = storeConfirmParams([
    { digest: 'sha256:ok', params: { price: '1' } },
    { digest: 'sha256:cred', params: { client_secret: 's' } },
  ], { now: T0, file });
  assert.deepEqual(out.stored, ['sha256:ok']);
  assert.deepEqual(out.refused, [{ digest: 'sha256:cred', path: 'params.client_secret' }]);
  assert.equal(readConfirmParams('sha256:cred', { now: T0, file }), undefined);
});

test('R2 #4: benign key names are data (key-name endings, not substrings)', () => {
  const benign = [
    'max_tokens', 'input_tokens', 'token_count', 'page_token', 'next_page_token', 'nextPageToken', 'pageToken',
    'session_id', 'sessionId', 'app_token', 'obj_token', 'file_token', 'folder_token', 'node_token',
    'spreadsheet_token', 'wiki_token', 'parent_token', 'auth_required', 'signing_date', 'coauthor', 'author',
    'authority', 'authorized_at', 'sort_key', 'primary_key', 'idempotency_key', 'password_hint_shown', 'bypass',
  ];
  for (const k of benign) assert.equal(credentialKey(k), false, k);
  const params = Object.fromEntries(benign.map((k) => [k, 'bascnAbcDef123']));
  assert.equal(credentialPath(params), null);
  // Lark / Feishu style params keep "tap any time later".
  const file = tmpFile();
  const lark = { app_token: 'bascnAbCdEf123', table_id: 'tblX1', page_token: 'p2', obj_token: 'doxcnQ1w2e3r', session_id: 's-1' };
  assert.deepEqual(storeConfirmParams([{ digest: 'sha256:lark', params: lark }], { now: T0, file }).stored, ['sha256:lark']);
});

test('R2 #4: a credential key with true / false / null (or such a string) carries nothing', () => {
  assert.equal(credentialPath({ auth: false, password: null, token: 'true', otp: 'off', secret: true }), null);
  assert.equal(credentialPath({ auth: 'x' }), 'params.auth');
  assert.equal(credentialPath({ pin: 1234 }), 'params.pin', 'a number is a value');
});

test('R2 #3: credential shapes the shared detectors (text-redact / privacy) and the extras catch', () => {
  const values = {
    inlineBearer: 'curl -H "Authorization: Bearer abc" https://x.example',
    inlineBasic: 'Authorization: Basic dXNlcjpw',
    cookie: 'Cookie: sid=abc; theme=dark',
    shortBearer: 'Bearer ab1',
    shortBasic: 'Basic YTpi',
    stripe: 'sk_live_abcdefgh12345678',
    stripeTest: 'rk_test_abcdefgh12345678',
    google: 'AIzaSyA1234567890abcdefghijklmnopqrstu',
    gitlab: 'glpat-abcdefghij1234567890',
    slackApp: 'xapp-1-A0123-4567-abcdef',
    azure: 'DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abcd1234efgh5678==;',
    dsnPassword: 'Server=db;User Id=sa;password=hunter2;',
    zhPassword: '密码：hunter2',
  };
  for (const [name, v] of Object.entries(values)) assert.equal(credentialPath({ note: v }), 'params.note', name);
  // Header tuples.
  assert.equal(credentialPath({ headers: [['Authorization', 'Bearer x']] }), 'params.headers[0][1]');
  assert.equal(credentialPath({ headers: [['X-Api-Key', 'k']] }), 'params.headers[0][1]');
  assert.equal(credentialPath({ headers: [['Accept', 'application/json']] }), null);
  // Prose and ids stay storable.
  for (const v of ['Basic configuration of the team', 'Token counting is fine', 'commit 0123456789abcdef0123456789abcdef01234567', 'doxcnAbCdEfGh1234567890XyZ']) {
    assert.equal(credentialPath({ note: v }), null, v);
  }
});

test('R2 #2: credential detection stays linear on hostile 256 KB params', () => {
  const N = 256 * 1024;
  const shapes = ['a-', 'a:', 'a:a@', 'x://a:', 'eyJ-', 'token=', 'a.', 'Bearer ', 'x-', 'w-', 'mysql -p', ' -u a:', '/hooks/', '"a":"'];
  for (const p of shapes) {
    const s = p.repeat(Math.ceil(N / p.length)).slice(0, N);
    const t = process.hrtime.bigint();
    credentialPath({ s });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 500, `${JSON.stringify(p)} x ${N}: ${ms.toFixed(1)} ms`);
  }
  // Key names (R3 P3-A): a 64 KB all-caps / mixed key, as a key, a header
  // pair name and a header tuple name.
  for (const key of ['A'.repeat(N / 4), 'AB'.repeat(N / 8) + 'c', 'aB'.repeat(N / 8), 'A_'.repeat(N / 8)]) {
    for (const params of [{ [key]: 'v' }, { h: [{ name: key, value: 'v' }] }, { h: [[key, 'v']] }]) {
      const t0 = process.hrtime.bigint();
      credentialPath(params);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      assert.ok(ms < 500, `key ${key.slice(0, 8)}… x ${key.length}: ${ms.toFixed(1)} ms`);
    }
  }
  // A whole card: four 64 KB strings.
  const card = Object.fromEntries([0, 1, 2, 3].map((i) => [`f${i}`, 'a-'.repeat(32 * 1024)]));
  const t = process.hrtime.bigint();
  credentialPath(card);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 500);
});

test('R2 #1: concurrent prepares never drop the params of a card another process just recorded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-params-race-'));
  const pendingFile = path.join(dir, 'pending-questions.json');
  const mod = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pending-question.js');
  const PER = 40;
  // Each worker: prepare (store params) then record the card, PER times.
  const script = `
    const { storeConfirmParamsForCards, recordPendingQuestion, CONNECTOR_CONFIRM_KIND } = await import(${JSON.stringify(mod)});
    const [file, tag, per] = process.argv.slice(1);
    for (let i = 0; i < Number(per); i += 1) {
      const digest = 'sha256:' + tag + '-' + i;
      storeConfirmParamsForCards([{ digest, params: { n: i, tag } }], { file });
      recordPendingQuestion({
        kind: CONNECTOR_CONFIRM_KIND, cardMessageId: tag + '-' + i, conversationId: 'c1', actionIds: ['a', 'b'],
        askedAt: new Date().toISOString(), meta: { actions: [{ digest }] },
      }, { file });
    }`;
  const run = (tag) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, pendingFile, tag, String(PER)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${tag}: ${code} ${err}`))));
  });
  await Promise.all(['w1', 'w2', 'w3'].map(run));
  const cards = listPendingQuestions({ file: pendingFile }).filter((r) => r.kind === CONNECTOR_CONFIRM_KIND);
  assert.equal(cards.length, 3 * PER);
  const entries = listConfirmParams({ file: confirmParamsPathFor(pendingFile) });
  const lost = cards.filter((r) => !entries[r.meta.actions[0].digest]?.params).map((r) => r.cardMessageId);
  assert.deepEqual(lost, [], 'every live card still has its params');
});

test('R3 P3-B: only exact Lark / Feishu resource-token keys and token counts are data', () => {
  const data = [
    'app_token', 'appToken', 'obj_token', 'page_token', 'next_page_token', 'file_token', 'folder_token', 'node_token',
    'parent_node_token', 'wiki_token', 'wiki_node_token', 'doc_token', 'docx_token', 'sheet_token', 'spreadsheet_token',
    'table_token', 'base_token', 'block_token', 'minute_token', 'board_token', 'whiteboard_token', 'mindnote_token',
    'space_token', 'file_tokens', 'pagetoken', 'max_tokens', 'maxTokens', 'input_tokens', 'output_tokens', 'session_id',
  ];
  for (const k of data) assert.equal(credentialKey(k), false, k);
  const credentials = [
    'slack_app_token', 'github_app_token', 'upload_token', 'source_token', 'chat_token', 'form_token', 'sessionid',
    'sessionId_token', 'session_key', 'sessionkey', 'sessiontoken', 'client_token', 'access_tokens', 'bot_token',
    'user_access_token', 'tenant_access_token',
  ];
  for (const k of credentials) assert.equal(credentialKey(k), true, k);
});

test('R3 P3-C: pair objects, full-width names, base64 JSON and scheme values', () => {
  assert.equal(credentialPath({ h: [{ header: 'Authorization', value: 'x1' }] }), 'params.h[0].value');
  assert.equal(credentialPath({ h: [{ name: 'X-Api-Key', content: 'k' }] }), 'params.h[0].content');
  assert.equal(credentialPath({ h: [{ name: 'Accept', content: 'text/html' }] }), null);
  assert.equal(credentialPath({ ＰＡＳＳＷＯＲＤ: 'hunter2' }), 'params.ＰＡＳＳＷＯＲＤ');
  assert.equal(credentialPath({ note: 'Ｂｅａｒｅｒ ａｂｃ１２３' }), 'params.note');
  const b64 = Buffer.from(JSON.stringify({ user: 'a', password: 'p' })).toString('base64');
  assert.equal(credentialPath({ blob: b64 }), 'params.blob<base64><json>.password');
  const b64url = Buffer.from('{"token":"abc"}').toString('base64url');
  assert.equal(credentialPath({ blob: b64url }), 'params.blob<base64><json>.token');
  assert.equal(credentialPath({ blob: Buffer.from('{"title":"hello"}').toString('base64') }), null);
  assert.equal(credentialPath({ blob: 'doxcnAbCdEfGh1234567890XyZ' }), null);
  // Scheme + value: only a credential-looking second word counts.
  for (const v of ['Bearer abc123', 'Basic dXNlcjpw', 'Basic YTpi', 'Token x.y', 'Digest abcdefghijklmnopq']) {
    assert.equal(credentialPath({ v }), 'params.v', v);
  }
  for (const v of ['Token ring', 'Digest weekly', 'Basic Plan', 'bearer market']) assert.equal(credentialPath({ v }), null, v);
});
