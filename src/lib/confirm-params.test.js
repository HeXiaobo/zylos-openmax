import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONFIRM_PARAMS_CARD_MAX_BYTES, CONFIRM_PARAMS_MAX_BYTES, CONFIRM_PARAMS_TTL_MS, CONFIRM_PARAMS_UNATTACHED_TTL_MS,
  CREDENTIAL_MAX_DEPTH, attachConfirmParams, confirmParamsPathFor, credentialPath, listConfirmParams,
  readConfirmParams, storeConfirmParams,
} from './confirm-params.js';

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
    'db_password', 'pwd', 'passphrase', 'webhook_secret', 'jwt', 'session_id', 'Set-Cookie', 'signing_key',
    'Authorization', 'client_secret', 'private_key', 'credentials',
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
    bearer: 'Bearer abcdefghijk',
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
