import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from './redact.js';

test('webhook creation credentials are redacted from nested RPC responses', () => {
  const response = { data: { binding: { id: 'binding' }, webhook_url: 'https://example.test/workspace/webhook/secret' } };
  assert.deepEqual(redactSecrets(response), {
    data: { binding: { id: 'binding' }, webhook_url: '[REDACTED]' },
  });
  assert.equal(response.data.webhook_url, 'https://example.test/workspace/webhook/secret');
});

test('redacts known sensitive keys at the top level', () => {
  const out = redactSecrets({ access_token: 'eyJabc', org_id: 'o1' });
  assert.equal(out.access_token, '[REDACTED]');
  assert.equal(out.org_id, 'o1');
});

test('redacts nested tokens but leaves *_expires_at timestamps intact (needed for debugging expiry)', () => {
  const out = redactSecrets({ data: { refresh_token: 'r1', access_token_expires_at: 123 } });
  assert.equal(out.data.refresh_token, '[REDACTED]');
  assert.equal(out.data.access_token_expires_at, 123);
});

test('redacts api_key, client_secret, password, ticket variants', () => {
  const out = redactSecrets({
    api_key: 'k1', apiKey: 'k2', client_secret: 's1',
    password: 'p1', ticket: 't1',
  });
  assert.equal(out.api_key, '[REDACTED]');
  assert.equal(out.apiKey, '[REDACTED]');
  assert.equal(out.client_secret, '[REDACTED]');
  assert.equal(out.password, '[REDACTED]');
  assert.equal(out.ticket, '[REDACTED]');
});

test('redacts generic "token" plus business-CLI-specific token/secret fields (core.invitation_accept, as.js upload_token, WAB verify_token/app_secret)', () => {
  const out = redactSecrets({
    token: 'invite-secret', upload_token: 'u1', verify_token: 'v1', app_secret: 'a1',
  });
  assert.equal(out.token, '[REDACTED]');
  assert.equal(out.upload_token, '[REDACTED]');
  assert.equal(out.verify_token, '[REDACTED]');
  assert.equal(out.app_secret, '[REDACTED]');
});

test('does not false-positive on field names that merely contain "secret" or "token" before the end', () => {
  const out = redactSecrets({ secret_len: 40, token_type: 'Bearer', credential_mode: 'direct', device_id: 'd1', context_key: 'c1' });
  assert.equal(out.secret_len, 40);
  assert.equal(out.token_type, 'Bearer');
  assert.equal(out.credential_mode, 'direct');
  assert.equal(out.device_id, 'd1');
  assert.equal(out.context_key, 'c1');
});

test('redacts connector-chosen secret names: MCP env DB_PASSWORD, headers, channel bot_token (OPENM-1444 PROD smoke, observation 2)', () => {
  const acquire = {
    data: {
      credential_mode: 'direct', connector_kind: 'mcp',
      mcp_server: { command: 'npx', env: { DB_TYPE: 'mysql', DB_HOST: 'h', DB_PORT: '4000', DB_USER: 'ro', DB_PASSWORD: 'p@ss', PGPASSWORD: 'p2', MYSQL_PWD: 'p3' } },
      headers: { Authorization: 'Bearer x', 'X-Api-Key': 'k', Cookie: 'c' },
      bot_token: 't', encryptKey: 'e', aws_secret_access_key: 's', private_key: 'pk', database_dsn: 'mysql://u:p@h/db',
      access_token_expires_at: '2026-12-20T00:00:00Z', expires_in: 3600,
    },
  };
  const out = redactSecrets(acquire);
  const env = out.data.mcp_server.env;
  assert.equal(env.DB_PASSWORD, '[REDACTED]');
  assert.equal(env.PGPASSWORD, '[REDACTED]');
  assert.equal(env.MYSQL_PWD, '[REDACTED]');
  assert.equal(env.DB_HOST, 'h');
  assert.equal(env.DB_USER, 'ro');
  for (const k of ['Authorization', 'X-Api-Key', 'Cookie']) assert.equal(out.data.headers[k], '[REDACTED]', k);
  for (const k of ['bot_token', 'encryptKey', 'aws_secret_access_key', 'private_key', 'database_dsn']) assert.equal(out.data[k], '[REDACTED]', k);
  assert.equal(out.data.access_token_expires_at, '2026-12-20T00:00:00Z');
  assert.equal(out.data.expires_in, 3600);
  assert.ok(!JSON.stringify(out).includes('p@ss'));
});

test('redacts inside arrays', () => {
  const out = redactSecrets([{ access_token: 'a' }, { org_id: 'o' }]);
  assert.equal(out[0].access_token, '[REDACTED]');
  assert.equal(out[1].org_id, 'o');
});

test('passes through primitives and strings unchanged', () => {
  assert.equal(redactSecrets('hello'), 'hello');
  assert.equal(redactSecrets(42), 42);
  assert.equal(redactSecrets(null), null);
  assert.equal(redactSecrets(undefined), undefined);
});

test('does not false-positive on ordinary field names', () => {
  const out = redactSecrets({ org_id: 'o1', member_id: 'm1', name: 'n1' });
  assert.deepEqual(out, { org_id: 'o1', member_id: 'm1', name: 'n1' });
});

test('redacts presigned upload URLs (Composio upload-slot response)', () => {
  const out = redactSecrets({ data: { upload_id: 'fu_1', presigned_url: 'https://r2.example/x?X-Amz-Signature=s', expires_at: 't' } });
  assert.equal(out.data.presigned_url, '[REDACTED]');
  assert.equal(out.data.upload_id, 'fu_1');
  assert.equal(redactSecrets({ new_presigned_url: 'https://x' }).new_presigned_url, '[REDACTED]');
});

test('redacts a bare `key` field (OpenMax Browser connection Key)', () => {
  const out = redactSecrets({ request_id: 'r', key_id: 'kid-1', key: 'brk_secret' });
  assert.deepEqual(out, { request_id: 'r', key_id: 'kid-1', key: '[REDACTED]' });
});

test('redacts request signatures: sign, signature, signed_params and any sign_* key', () => {
  const out = redactSecrets({
    sign: 's', signature: 'g', signed_params: { sign: 'x', app_key: 'k' },
    url_placeholders: { sign_partner: 'p', sign_shop: 'q', shop_cipher: 'C' },
    signing_scheme: 'kept', design: 'kept',
  });
  assert.equal(out.sign, '[REDACTED]');
  assert.equal(out.signature, '[REDACTED]');
  assert.equal(out.signed_params, '[REDACTED]');
  assert.equal(out.url_placeholders.sign_partner, '[REDACTED]');
  assert.equal(out.url_placeholders.sign_shop, '[REDACTED]');
  assert.equal(out.url_placeholders.shop_cipher, 'C');
  assert.equal(out.signing_scheme, 'kept');
  assert.equal(out.design, 'kept');
});

test('redacts the value of a name/value pair whose name is a secret (env / header arrays)', () => {
  const out = redactSecrets({ env: [{ name: 'DB_PASSWORD', value: 'p@ss' }, { name: 'DB_HOST', value: 'h' }], headers: [{ key: 'Authorization', value: 'Bearer x' }] });
  assert.equal(out.env[0].value, '[REDACTED]');
  assert.equal(out.env[0].name, 'DB_PASSWORD');
  assert.equal(out.env[1].value, 'h');
  assert.equal(out.headers[0].value, '[REDACTED]');
});

test('exact names also match after camelCase normalization (webhookUrl, presignedUrl, signedParams)', () => {
  const out = redactSecrets({ webhookUrl: 'https://h/w/s', presignedUrl: 'https://r2/x', signedParams: { sign: 's' }, newPresignedUrl: 'https://r2/y' });
  for (const k of ['webhookUrl', 'presignedUrl', 'signedParams', 'newPresignedUrl']) assert.equal(out[k], '[REDACTED]', k);
});

test('name/value pairs: `val` is redacted too, and a non-secret pair keeps both', () => {
  const out = redactSecrets([{ name: 'api_token', val: 't' }, { key: 'region', val: 'sg' }]);
  assert.equal(out[0].val, '[REDACTED]');
  assert.equal(out[1].val, 'sg');
});
