import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONFIRM_PARAMS_MAX_BYTES, CONFIRM_PARAMS_MAX_ENTRIES, CONFIRM_PARAMS_TTL_MS, confirmParamsPathFor, credentialPath,
  listConfirmParams, pruneConfirmParams, readConfirmParams, storeConfirmParams,
} from './confirm-params.js';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-params-')), 'confirm-params.json');

test('store / read by digest; file is 0600 beside pending-questions.json', () => {
  assert.equal(confirmParamsPathFor('/x/runtime/pending-questions.json'), '/x/runtime/confirm-params.json');
  const file = tmpFile();
  const out = storeConfirmParams([{ digest: 'sha256:a', params: { price: '1' } }], { now: T0, file });
  assert.deepEqual(out, { stored: ['sha256:a'], refused: [] });
  assert.deepEqual(readConfirmParams('sha256:a', { now: T0 + 1000, file }), { price: '1' });
  assert.equal(readConfirmParams('sha256:none', { now: T0, file }), undefined);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('T4: over 64 KB → PARAMS_TOO_LARGE and nothing stored (not even the small ones in the same call)', () => {
  const file = tmpFile();
  const big = { html: 'x'.repeat(CONFIRM_PARAMS_MAX_BYTES) };
  assert.throws(
    () => storeConfirmParams([{ digest: 'sha256:s', params: { a: 1 } }, { digest: 'sha256:b', params: big, where: 'actions[1]' }], { now: T0, file }),
    (e) => e.code === 'PARAMS_TOO_LARGE' && e.status === 413 && /actions\[1\]/.test(e.message),
  );
  assert.equal(fs.existsSync(file), false);
  // Exactly at the limit is fine.
  const pad = CONFIRM_PARAMS_MAX_BYTES - JSON.stringify({ h: '' }).length;
  storeConfirmParams([{ digest: 'sha256:edge', params: { h: 'y'.repeat(pad) } }], { now: T0, file });
  assert.ok(readConfirmParams('sha256:edge', { now: T0, file }));
});

test('T5: entries are dropped 30 days after they were stored; the file is bounded', () => {
  const file = tmpFile();
  storeConfirmParams([{ digest: 'sha256:old', params: { a: 1 } }], { now: T0, file });
  assert.ok(readConfirmParams('sha256:old', { now: T0 + CONFIRM_PARAMS_TTL_MS, file }));
  assert.equal(readConfirmParams('sha256:old', { now: T0 + CONFIRM_PARAMS_TTL_MS + 1, file }), undefined);
  storeConfirmParams([{ digest: 'sha256:new', params: { b: 2 } }], { now: T0 + CONFIRM_PARAMS_TTL_MS + 1, file });
  assert.deepEqual(Object.keys(listConfirmParams({ file })), ['sha256:new'], 'aged entry removed from the file on the next write');
  const entries = {};
  for (let i = 0; i <= CONFIRM_PARAMS_MAX_ENTRIES; i += 1) entries[`d${i}`] = { params: {}, storedAt: iso(T0 + i) };
  const kept = Object.keys(pruneConfirmParams(entries, T0 + 1000));
  assert.equal(kept.length, CONFIRM_PARAMS_MAX_ENTRIES);
  assert.ok(!kept.includes('d0'));
});

test('credential-looking params are refused (not stored); ordinary params are', () => {
  assert.equal(credentialPath({ price: '1', variant: { id: 2 } }), null);
  assert.equal(credentialPath({ access_token: 'x' }), 'params.access_token');
  assert.equal(credentialPath({ nested: [{ apiKey: 'k' }] }), 'params.nested[0].apiKey');
  assert.equal(credentialPath({ headers: { Authorization: 'Bearer abcdefghijk' } }), 'params.headers.Authorization');
  assert.equal(credentialPath({ note: 'Bearer abcdefghijklmn' }), 'params.note');
  assert.equal(credentialPath({ password: '' }), null, 'an empty value carries nothing');
  const file = tmpFile();
  const out = storeConfirmParams([
    { digest: 'sha256:ok', params: { price: '1' } },
    { digest: 'sha256:cred', params: { client_secret: 's' } },
  ], { now: T0, file });
  assert.deepEqual(out.stored, ['sha256:ok']);
  assert.deepEqual(out.refused, [{ digest: 'sha256:cred', path: 'params.client_secret' }]);
  assert.equal(readConfirmParams('sha256:cred', { now: T0, file }), undefined);
});
