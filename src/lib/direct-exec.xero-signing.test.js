// Xero on a signing connection (scheme xero_tenant_v1):
//   - Files uploads name the multipart file part after the file ({{name}},
//     cws-connect migration 000212): Xero reads the file name / extension from
//     that part name (xero-node FilesApi.uploadFile), "body" was refused with
//     400 "Extension: body is not a valid File extension.";
//   - a refused tenant speaks of tenant_id / xero_org/get_connections, never
//     TikTok's shop_cipher / get_authorized_shops;
//   - the Idempotency-Key rides the URL as xero_idempotency_key for the server
//     signer (which refuses a write without it) and comes back as a header.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { invokeDirect } from './direct-exec.js';
import { mapSigningError } from './request-signing.js';
import { validateRequestSpec } from './request-spec/spec.js';
import { SUPPORTED_CAPABILITIES } from './request-spec/capabilities.js';

const HOST = 'https://api.xero.com';
const def = (name, method, url, extra = {}) => {
  const [toolkit, action] = name.split('/');
  return { toolkit, action, method, url_template: url, input_schema: '', ...extra };
};

// 000212's Files upload spec (the file part named {{name}}).
const FILES_SPEC = {
  version: 1,
  requires: ['body_template', 'file_source', 'file_upload', 'request_signing_multipart', 'multipart_part_name_template'],
  encoding: 'multipart_form',
  files: { file: { max_bytes: 10485760, sources: ['path', 'artifact', 'base64'] } },
  parts: [
    { name: '{{name}}', file: 'file' },
    { name: 'name', body: '{{name}}' },
    { name: 'filename', body: '{{filename}}' },
    { name: 'mimeType', body: '{{mime_type}}' },
  ],
};
const UPLOAD = def('xero_files/upload_file', 'POST',
  `${HOST}/files.xro/1.0/Files?xero_tenant_id={tenant_id}&xero_idempotency_key={idempotency_key}`, { request_spec: JSON.stringify(FILES_SPEC) });
const CREATE_CONTACTS = def('xero_contacts/create_contacts', 'PUT',
  `${HOST}/api.xro/2.0/Contacts?xero_tenant_id={tenant_id}&summarizeErrors={summarize_errors}&xero_idempotency_key={idempotency_key}`,
  { headers: { Accept: 'application/json' } });
const CATALOG = [UPLOAD, CREATE_CONTACTS];

const PDF = Buffer.from('%PDF-1.7 receipt');
const uploadParams = (extra = {}) => ({
  tenant_id: 'T-1', idempotency_key: 'K-1', name: 'receipt.pdf', filename: 'receipt.pdf', mime_type: 'application/pdf',
  file: { source: 'base64', data: PDF.toString('base64'), filename: 'receipt.pdf', mime_type: 'application/pdf' },
  ...extra,
});

const xeroCred = () => ({
  credential_mode: 'direct', token_type: 'bearer', access_token: 'TOKEN_SECRET',
  request_signing: { scheme: 'xero_tenant_v1', max_body_bytes: 1048576 },
});

function fakeFetch(responses = [{ status: 200, body: {} }]) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, opts });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    const text = JSON.stringify(r.body ?? {});
    const bytes = new TextEncoder().encode(text);
    return {
      status: r.status,
      headers: new Map([['content-type', 'application/json']]),
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
      text: async () => text,
    };
  };
  return { impl, calls };
}

// Fake /sign doing what cws-connect's xeroSigner does: strips xero_tenant_id /
// xero_idempotency_key and returns them as headers; refuses a declared but
// missing key (CONNECT_REQUEST_NOT_IN_CATALOG).
function xeroSigner() {
  const calls = [];
  const fn = async (orgId, connId, req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    const u = new URL(req.url);
    const tenant = u.searchParams.get('xero_tenant_id');
    const key = u.searchParams.get('xero_idempotency_key');
    if (!key) {
      throw Object.assign(new Error('refused'), {
        status: 400,
        body: { error: { code: 'CONNECT_REQUEST_NOT_IN_CATALOG', detail: 'request does not match an action in this connection\'s catalog: this write needs the idempotency_key parameter' } },
      });
    }
    u.searchParams.delete('xero_tenant_id');
    u.searchParams.delete('xero_idempotency_key');
    return { url: u.toString(), headers: { 'xero-tenant-id': tenant, 'Idempotency-Key': key }, expires_at: new Date(Date.now() + 240000).toISOString() };
  };
  return { fn, calls };
}

function invoke({ actionSlug, params }, deps = {}) {
  return invokeDirect(
    { orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'app', slug: 'xero' }, actionSlug, params, catalog: CATALOG, credential: xeroCred() },
    { audit: () => {}, boundary: () => 'BOUNDARY', ...deps },
  );
}

test('xero files: the file part is named after the file ({{name}} rendered) — not "body", not the literal template', async () => {
  const { impl, calls } = fakeFetch();
  const signer = xeroSigner();
  const res = await invoke({ actionSlug: 'xero_files/upload_file', params: uploadParams() }, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.equal(calls.length, 1);
  const body = calls[0].opts.body.toString('latin1');
  assert.ok(body.startsWith('--BOUNDARY\r\nContent-Disposition: form-data; name="receipt.pdf"; filename="receipt.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 receipt\r\n'), body);
  assert.ok(body.includes('name="name"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nreceipt.pdf\r\n'), body);
  assert.ok(body.includes('name="filename"') && body.includes('name="mimeType"'), body);
  assert.ok(!body.includes('{{') && !body.includes('name="body"'), body);
  assert.equal(calls[0].url, `${HOST}/files.xro/1.0/Files`, 'signer params stripped');
  assert.equal(calls[0].opts.headers['xero-tenant-id'], 'T-1');
  assert.equal(calls[0].opts.headers['Idempotency-Key'], 'K-1');
  assert.equal(signer.calls[0].url, `${HOST}/files.xro/1.0/Files?xero_tenant_id=T-1&xero_idempotency_key=K-1`, 'the key reaches /sign in the URL');
  assert.equal(signer.calls[0].body, undefined, 'multipart body is not signed');
});

test('xero files: a rendered part name is still header-checked; an unrendered (missing) name fails before anything is sent', async () => {
  for (const name of ['a"b.pdf', 'a\r\nX-Evil: 1.pdf']) {
    const { impl, calls } = fakeFetch();
    const signer = xeroSigner();
    await assert.rejects(() => invoke({ actionSlug: 'xero_files/upload_file', params: uploadParams({ name }) }, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === 400 && /part name/.test(e.message));
    assert.equal(calls.length, 0);
    assert.equal(signer.calls.length, 0);
  }
  const { impl, calls } = fakeFetch();
  const params = uploadParams();
  delete params.name;
  await assert.rejects(() => invoke({ actionSlug: 'xero_files/upload_file', params }, { fetchImpl: impl, signRequest: xeroSigner().fn }),
    (e) => e.status === 400 && /parts\[0\]\.name: \{\{name\}\} is missing or empty/.test(e.message));
  assert.equal(calls.length, 0);
});

// A spec whose file part name embeds a placeholder in literal text.
const SUFFIX_SPEC = { ...FILES_SPEC, parts: [{ name: '{{stem}}.pdf', file: 'file' }] };
const SUFFIX = def('xero_files/upload_suffix', 'POST',
  `${HOST}/files.xro/1.0/Files?xero_tenant_id={tenant_id}&xero_idempotency_key={idempotency_key}`, { request_spec: JSON.stringify(SUFFIX_SPEC) });

function invokeWith(catalog, actionSlug, params, deps) {
  return invokeDirect(
    { orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'app', slug: 'xero' }, actionSlug, params, catalog, credential: xeroCred() },
    { audit: () => {}, boundary: () => 'BOUNDARY', ...deps },
  );
}

test('xero files: a backslash in the rendered part name is escaped and cannot escape the closing quote', async () => {
  for (const [name, want] of [['a.pdf\\', 'name="a.pdf\\\\"; filename='], ['a\\b.pdf', 'name="a\\\\b.pdf"; filename=']]) {
    const { impl, calls } = fakeFetch();
    await invoke({ actionSlug: 'xero_files/upload_file', params: uploadParams({ name }) }, { fetchImpl: impl, signRequest: xeroSigner().fn });
    assert.equal(calls.length, 1);
    const body = calls[0].opts.body.toString('latin1');
    assert.ok(body.includes(`Content-Disposition: form-data; ${want}`), body);
  }
});

test('xero files: a missing / empty / whitespace-only placeholder anywhere in the name fails with 400 before signing', async () => {
  const cases = [
    ['xero_files/upload_suffix', SUFFIX, {}, /\{\{stem\}\} is missing or empty/],
    ['xero_files/upload_suffix', SUFFIX, { stem: '' }, /\{\{stem\}\} is missing or empty/],
    ['xero_files/upload_suffix', SUFFIX, { stem: '   ' }, /\{\{stem\}\} is missing or empty/],
    ['xero_files/upload_suffix', SUFFIX, { stem: null }, /\{\{stem\}\} is missing or empty/],
    ['xero_files/upload_file', UPLOAD, { name: '' }, /\{\{name\}\} is missing or empty/],
    ['xero_files/upload_file', UPLOAD, { name: ' \t ' }, /\{\{name\}\} is missing or empty/],
  ];
  const paramsFor = (action, extra) => {
    const p = { ...uploadParams(), ...extra };
    if (action === SUFFIX) { delete p.name; delete p.filename; delete p.mime_type; }
    return p;
  };
  for (const [slug, action, extra, re] of cases) {
    const { impl, calls } = fakeFetch();
    const signer = xeroSigner();
    await assert.rejects(() => invokeWith([action], slug, paramsFor(action, extra), { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === 400 && re.test(e.message), `${slug} ${JSON.stringify(extra)}`);
    assert.equal(signer.calls.length, 0);
    assert.equal(calls.length, 0);
  }
  const { impl, calls } = fakeFetch();
  await invokeWith([SUFFIX], 'xero_files/upload_suffix', paramsFor(SUFFIX, { stem: 'receipt' }), { fetchImpl: impl, signRequest: xeroSigner().fn });
  assert.ok(calls[0].opts.body.toString('latin1').includes('name="receipt.pdf"; filename='));
});

test('xero files: an object / array placeholder value reports a non-scalar error, not "empty"', async () => {
  for (const [name, kind] of [[{ a: 1 }, 'an object'], [['a.pdf'], 'an array']]) {
    const { impl, calls } = fakeFetch();
    const signer = xeroSigner();
    await assert.rejects(() => invoke({ actionSlug: 'xero_files/upload_file', params: uploadParams({ name }) }, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === 400 && e.message.includes(`{{name}} is not a scalar value (got ${kind})`) && !/empty/.test(e.message));
    assert.equal(signer.calls.length, 0);
    assert.equal(calls.length, 0);
  }
});

test('xero writes: idempotency_key rides the URL to /sign and comes back as the header; without it the server refusal surfaces — nothing sent', async () => {
  const { impl, calls } = fakeFetch();
  const signer = xeroSigner();
  const res = await invoke({ actionSlug: 'xero_contacts/create_contacts', params: { tenant_id: 'T-1', idempotency_key: 'K-2', Contacts: [{ Name: 'A' }] } },
    { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.match(signer.calls[0].url, /xero_idempotency_key=K-2/);
  assert.equal(calls[0].url, `${HOST}/api.xro/2.0/Contacts`);
  assert.equal(calls[0].opts.headers['Idempotency-Key'], 'K-2');

  const miss = fakeFetch();
  await assert.rejects(() => invoke({ actionSlug: 'xero_contacts/create_contacts', params: { tenant_id: 'T-1', Contacts: [{ Name: 'A' }] } },
    { fetchImpl: miss.impl, signRequest: xeroSigner().fn }),
  (e) => e.code === 'CONNECT_REQUEST_NOT_IN_CATALOG' && e.sent === false && /idempotency_key/.test(e.message));
  assert.equal(miss.calls.length, 0);
});

test('xero: a refused tenant speaks of tenant_id / xero_org/get_connections, never shop_cipher / get_authorized_shops', async () => {
  const detail = 'this Xero organisation (tenant_id) is not authorized for this connection; use a tenantId returned by xero_org/get_connections. To use another organisation, the user connects it in OpenMax (a new Xero connection)';
  const refused = () => Object.assign(new Error('refused'), { status: 400, body: { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED', detail } } });
  const { impl, calls } = fakeFetch();
  await assert.rejects(() => invoke({ actionSlug: 'xero_contacts/create_contacts', params: { tenant_id: 'T-9', idempotency_key: 'K', Contacts: [] } },
    { fetchImpl: impl, signRequest: async () => { throw refused(); } }),
  (e) => e.code === 'CONNECT_SHOP_NOT_AUTHORIZED' && e.sent === false
    && /tenant_id/.test(e.message) && /xero_org\/get_connections/.test(e.message)
    && !/shop_cipher|get_authorized_shops|seller account/.test(e.message)
    && e.message.includes(`If the organisation is missing, follow the server: ${detail}. Nothing was sent`));
  assert.equal(calls.length, 0);

  // No server detail: the Xero fallback, still no TikTok wording.
  const e = mapSigningError(Object.assign(new Error('Bad Request'), { status: 400, body: { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED' } } }), { scheme: 'xero_tenant_v1' });
  assert.match(e.message, /tenant_id.*xero_org\/get_connections.*If the organisation is missing, ask the user to connect it in OpenMax/);
  assert.ok(!/shop_cipher|get_authorized_shops/.test(e.message));
  // Any other scheme / none keeps the generic shop wording.
  for (const scheme of ['', 'something_else', 'constructor']) {
    const t = mapSigningError(Object.assign(new Error('x'), { status: 400, body: { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED' } } }), { scheme });
    assert.match(t.message, /shop_cipher.*get_authorized_shops/);
    assert.ok(!/conn\.shops/.test(t.message));
  }
  // TikTok Shop points at conn.shops first, get_authorized_shops only as the fallback.
  const tts = mapSigningError(Object.assign(new Error('x'), { status: 400, body: { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED' } } }), { scheme: 'tiktok_shop_v2' });
  assert.match(tts.message, /shop_cipher.*conn\.shops \{connectionId\}.*get_authorized_shops.*only if conn\.shops is not available/);
  assert.match(tts.message, /If the shop is missing, an active connection cannot be re-authorized/);
});

test('multipart_part_name_template: advertised, and required exactly when a part name is templated', () => {
  assert.ok(SUPPORTED_CAPABILITIES.includes('multipart_part_name_template'));
  const action = { method: 'POST', url_template: UPLOAD.url_template };
  const ok = validateRequestSpec(FILES_SPEC, action);
  assert.ok(ok.used.has('multipart_part_name_template'));
  assert.ok(ok.referenced.has('name'));
  assert.throws(() => validateRequestSpec({ ...FILES_SPEC, requires: FILES_SPEC.requires.filter((c) => c !== 'multipart_part_name_template') }, action),
    (e) => e.status === 422 && /missing: \[multipart_part_name_template\]/.test(e.message));
  const literal = { ...FILES_SPEC, parts: [{ name: 'file', file: 'file' }, ...FILES_SPEC.parts.slice(1)] };
  assert.throws(() => validateRequestSpec(literal, action), (e) => e.status === 422 && /unused: \[multipart_part_name_template\]/.test(e.message));
});
