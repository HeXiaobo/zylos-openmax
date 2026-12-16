// conn.shops: the saved TikTok Shop list from the Acquire answer, never the
// token or any other credential / placeholder field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionShops, shopsFromCredential, NO_SAVED_SHOPS_HINT } from './connection-shops.js';

const SHOPS = [
  { id: '7001', name: 'Kedai, MY', region: 'MY', seller_type: 'CROSS_BORDER', cipher: 'ROW_my' },
  { id: '7002', name: 'Shop SG', region: 'SG', seller_type: 'CROSS_BORDER', cipher: 'ROW_sg' },
];

function cred(placeholders) {
  return {
    access_token: 'TTP_secret_token',
    refresh_token: 'TTP_refresh',
    token_type: 'Bearer',
    expires_at: '2026-12-17T00:00:00Z',
    url_placeholders: placeholders,
    request_signing: { scheme: 'tiktok_shop_v2', max_body_bytes: 1048576 },
  };
}

test('returns only the saved shops, never the token or other fields', async () => {
  const calls = [];
  const post = async (orgId, path, body, opts) => {
    calls.push({ orgId, path, body, opts });
    return cred({ authorized_shops: JSON.stringify(SHOPS), shop_cipher: 'ROW_my', sign_x: 'secret-sig' });
  };
  const out = await connectionShops('org-1', 'conn-1', { post });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orgId, 'org-1');
  assert.match(calls[0].path, /\/connect\/connections\/conn-1\/credential$/);
  assert.equal(calls[0].opts.sensitiveBody, true, 'the Acquire [rpc] log must not print the answer');
  assert.equal(out.connectionId, 'conn-1');
  assert.equal(out.count, 2);
  assert.deepEqual(out.shops, SHOPS);
  assert.match(out.note, /Only these shops work with this connection/);
  const text = JSON.stringify(out);
  for (const leak of ['TTP_secret_token', 'TTP_refresh', 'access_token', 'refresh_token', 'secret-sig', 'request_signing', 'expires_at']) {
    assert.ok(!text.includes(leak), `conn.shops output leaks ${leak}`);
  }
  assert.deepEqual(Object.keys(out).sort(), ['connectionId', 'count', 'note', 'shops']);
});

test('copies only the five shop fields and drops entries without a cipher', () => {
  const raw = JSON.stringify([
    { id: 7001, name: 'A', region: 'MY', seller_type: 'LOCAL', cipher: 'ROW_a', code: 'MYLC', access_token: 'x' },
    { id: '7002', name: 'B', region: 'SG', seller_type: 'LOCAL', cipher: '' },
    'not-a-shop',
    null,
    [1, 2],
  ]);
  const out = shopsFromCredential('c', cred({ authorized_shops: raw }));
  assert.deepEqual(out.shops, [{ id: '7001', name: 'A', region: 'MY', seller_type: 'LOCAL', cipher: 'ROW_a' }]);
  assert.equal(out.count, 1);
});

test('an empty saved list tells the Agent a new connection is needed', () => {
  const out = shopsFromCredential('c', cred({ authorized_shops: '[]' }));
  assert.equal(out.count, 0);
  assert.deepEqual(out.shops, []);
  assert.equal(out.note, NO_SAVED_SHOPS_HINT);
  assert.match(out.note, /new connection in OpenMax with the same seller account/);
});

test('no authorized_shops placeholder: 422 connection_shops_not_available', () => {
  for (const c of [cred({ base_url: 'https://x' }), cred(undefined), {}, null]) {
    assert.throws(() => shopsFromCredential('c', c), (err) => {
      assert.equal(err.status, 422);
      assert.equal(err.code, 'connection_shops_not_available');
      assert.ok(!String(err.message).includes('TTP_'));
      return true;
    });
  }
});

test('malformed list: 502 connection_shops_invalid', () => {
  for (const raw of ['not json', '{"a":1}', '"x"', 'null']) {
    assert.throws(() => shopsFromCredential('c', cred({ authorized_shops: raw })), (err) => {
      assert.equal(err.status, 502);
      assert.equal(err.code, 'connection_shops_invalid');
      return true;
    });
  }
});

test('an Acquire error passes through unchanged', async () => {
  const boom = Object.assign(new Error('not found'), { status: 404, code: 'CONNECT_CONNECTION_NOT_FOUND' });
  await assert.rejects(connectionShops('o', 'c', { post: async () => { throw boom; } }), (err) => err === boom);
});
