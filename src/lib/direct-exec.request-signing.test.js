// Server-side request signing on the plain direct path: a connection whose
// credential carries request_signing has every request signed by cws-core
// /sign (mocked here) and sends the returned URL with the same body bytes.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { invokeDirect } from './direct-exec.js';
import { requestSigningOf, mapSigningError, signWithRetry, validateSignResponse } from './request-signing.js';

const HOST = 'https://open-api.provider.example';
const def = (name, method, url, extra = {}) => {
  const [toolkit, action] = name.split('/');
  return { toolkit, action, method, url_template: url, input_schema: '', ...extra };
};
const SEARCH = def('shop_order/search_orders', 'POST', `${HOST}/order/202309/orders/search?shop_cipher={shop_cipher}&page_size={page_size}`);
const GET_SHOPS = def('shop_auth/get_authorized_shops', 'GET', `${HOST}/authorization/202309/shops`);
const SPEC = def('shop_order/spec_action', 'POST', `${HOST}/x`, { request_spec: { version: 1, encoding: 'json', body: { a: '{{params.a}}' } } });
// multipart_form upload (TikTok Shop images/upload shape): file part `data`
// + text part `use_case`; the only request_spec shape a signing connection runs.
const UPLOAD_SPEC = {
  version: 1,
  requires: ['body_template', 'file_source', 'file_upload', 'request_signing_multipart'],
  encoding: 'multipart_form',
  files: { data: { max_bytes: 20971520, sources: ['path', 'artifact', 'base64'] } },
  parts: [
    { name: 'data', file: 'data' },
    { name: 'use_case', body: '{{use_case}}' },
  ],
};
const UPLOAD = def('shop_product/upload_image', 'POST', `${HOST}/product/202309/images/upload`, { request_spec: JSON.stringify(UPLOAD_SPEC) });
const UPLOAD_PREFETCH = def('shop_product/upload_with_prefetch', 'POST', `${HOST}/product/202309/images/upload`, {
  request_spec: { ...UPLOAD_SPEC, requires: ['body_template', 'file_source', 'file_upload', 'prefetch'], prefetch: [{ as: 'shops', action: 'shop_auth/get_authorized_shops', params: {} }] },
});
const UPLOAD_RELATED = def('shop_product/upload_related', 'POST', `${HOST}/product/202309/images/upload`, {
  request_spec: { ...UPLOAD_SPEC, requires: ['body_template', 'file_source', 'file_upload'], encoding: 'multipart_related', parts: [{ content_type: 'application/json', body: { u: '{{use_case}}' } }, { file: 'data' }] },
});
// media upload (Xero attachment shape): the request body is the raw file;
// the file name is in the path, the tenant in the URL for the signer.
const MEDIA_SPEC = {
  version: 1,
  requires: ['body_template', 'file_source', 'file_upload', 'request_signing_media'],
  encoding: 'media',
  files: { file: { max_bytes: 10485760, sources: ['path', 'artifact', 'base64'] } },
  body: { $bytes: '{{file}}' },
};
const MEDIA_UPLOAD = def('docs_attachments/create_invoice_attachment', 'PUT', `${HOST}/Invoices/{invoice_id}/Attachments/{file_name}?xero_tenant_id={tenant_id}`, { request_spec: JSON.stringify(MEDIA_SPEC) });
const MEDIA_PREFETCH = def('docs_attachments/upload_with_prefetch', 'PUT', `${HOST}/Invoices/{invoice_id}/Attachments/{file_name}`, {
  request_spec: { ...MEDIA_SPEC, requires: ['body_template', 'file_source', 'file_upload', 'prefetch'], prefetch: [{ as: 'shops', action: 'shop_auth/get_authorized_shops', params: {} }] },
});
// Lazada-style upload: the host is a connection-owned {lazada_host} placeholder.
const LAZADA_UPLOAD = def('lazada_product/upload_image', 'POST', 'https://{lazada_host}/rest/image/upload', { request_spec: JSON.stringify(UPLOAD_SPEC) });
const CATALOG = [SEARCH, GET_SHOPS, SPEC, UPLOAD, UPLOAD_PREFETCH, UPLOAD_RELATED, MEDIA_UPLOAD, MEDIA_PREFETCH, LAZADA_UPLOAD];
const PDF = Buffer.from('%PDF-1.7 raw attachment bytes');
const mediaParams = () => ({ invoice_id: 'INV-1', file_name: 'receipt.pdf', tenant_id: 'T-1', file: { source: 'base64', data: PDF.toString('base64'), filename: 'receipt.pdf', mime_type: 'application/pdf' } });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const uploadParams = () => ({ data: { source: 'base64', data: PNG.toString('base64'), filename: 'main.png' }, use_case: 'MAIN_IMAGE' });
const EXPECTED_MULTIPART = Buffer.concat([
  Buffer.from('--BOUNDARY\r\nContent-Disposition: form-data; name="data"; filename="main.png"\r\nContent-Type: image/png\r\n\r\n'),
  PNG,
  Buffer.from('\r\n--BOUNDARY\r\nContent-Disposition: form-data; name="use_case"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nMAIN_IMAGE\r\n--BOUNDARY--\r\n'),
]);
// Counts multipart assemblies: the encoder asks for a boundary once per body.
function boundaryCounter() {
  const counter = { n: 0, gen: () => { counter.n++; return 'BOUNDARY'; } };
  return counter;
}
const INJ = { location: 'header', name: 'x-tts-access-token', value_template: '{token}' };

const signedCred = (extra = {}) => ({
  credential_mode: 'direct', token_type: 'bearer', access_token: 'TOKEN_SECRET', auth_injection: INJ,
  url_placeholders: { shop_cipher: 'CIPHER1' },
  request_signing: { scheme: 'tiktok_shop_v2', max_body_bytes: 1024 },
  ...extra,
});

function fakeFetch(responses = [{ status: 200, body: { code: 0 } }]) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, opts });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    const text = JSON.stringify(r.body ?? {});
    const bytes = new TextEncoder().encode(text);
    return {
      status: r.status,
      headers: new Map([['content-type', 'application/json'], ...(r.headers || [])]),
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
      text: async () => text,
    };
  };
  return { impl, calls };
}

// Fake cws-core /sign: echoes the request URL with signer params appended.
function fakeSigner(outcomes = []) {
  const calls = [];
  const fn = async (orgId, connId, req) => {
    calls.push({ orgId, connId, req: JSON.parse(JSON.stringify(req)) });
    const o = outcomes[calls.length - 1];
    if (o instanceof Error) throw o;
    if (typeof o === 'function') return o(req);
    if (o) return o;
    const sep = req.url.includes('?') ? '&' : '?';
    return {
      url: `${req.url}${sep}app_key=AK&timestamp=1700000000&sign=SIGNATURE_HEX`,
      headers: {},
      expires_at: new Date(Date.now() + 240000).toISOString(),
      signed_params: { app_key: 'AK', timestamp: '1700000000', sign: 'SIGNATURE_HEX' },
    };
  };
  return { fn, calls };
}

const httpError = (status, code, message = 'refused') => Object.assign(new Error(message), {
  status, body: code ? { error: { code, detail: message } } : { error: { detail: message } },
});

function invoke({ actionSlug = 'shop_order/search_orders', params = { page_size: 10, order_status: 'UNPAID' }, credential = signedCred(), catalog = CATALOG } = {}, deps = {}) {
  return invokeDirect(
    { orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'app', slug: 'whatever' }, actionSlug, params, catalog, credential },
    { audit: () => {}, ...deps },
  );
}

// ---------------------------------------------------------------------------

test('signing: requestSigningOf reads only a non-empty scheme', () => {
  assert.equal(requestSigningOf(null), null);
  assert.equal(requestSigningOf({}), null);
  assert.equal(requestSigningOf({ request_signing: {} }), null);
  assert.equal(requestSigningOf({ request_signing: { scheme: ' ' } }), null);
  assert.deepEqual(requestSigningOf({ request_signing: { scheme: 's', max_body_bytes: 10 } }), { scheme: 's', maxBodyBytes: 10 });
  assert.deepEqual(requestSigningOf({ request_signing: { scheme: 's' } }), { scheme: 's', maxBodyBytes: 0 });
});

test('signing: a connection without request_signing never calls /sign (unchanged flow)', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const cred = signedCred();
  delete cred.request_signing;
  await invoke({ credential: cred }, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].url.includes('sign='));
});

test('signing: the body is serialized once — the bytes signed are the bytes sent, to the URL the server returned', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const res = await invoke({}, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls.length, 1);
  const { orgId, connId, req } = signer.calls[0];
  assert.equal(orgId, 'org-1');
  assert.equal(connId, 'conn-1');
  assert.equal(req.action, 'shop_order/search_orders');
  assert.equal(req.method, 'POST');
  assert.equal(req.url, `${HOST}/order/202309/orders/search?shop_cipher=CIPHER1&page_size=10`);
  assert.equal(req.content_type, 'application/json');
  // The token is never sent to the signer.
  assert.ok(!JSON.stringify(req).includes('TOKEN_SECRET'));

  assert.equal(calls.length, 1);
  const sent = calls[0];
  assert.equal(sent.url, `${req.url}&app_key=AK&timestamp=1700000000&sign=SIGNATURE_HEX`, 'returned URL sent unchanged');
  assert.ok(Buffer.isBuffer(sent.opts.body));
  assert.ok(Buffer.from(req.body, 'base64').equals(sent.opts.body), 'same bytes signed and sent');
  assert.deepEqual(JSON.parse(sent.opts.body.toString('utf8')), { order_status: 'UNPAID' });
  assert.equal(sent.opts.headers['x-tts-access-token'], 'TOKEN_SECRET');
  assert.equal(sent.opts.headers.Authorization, undefined);
  assert.equal(sent.opts.redirect, 'manual');
});

test('signing: GET without a body sends no body / content_type to /sign', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  await invoke({ actionSlug: 'shop_auth/get_authorized_shops', params: {} }, { fetchImpl: impl, signRequest: signer.fn });
  const { req } = signer.calls[0];
  assert.equal(req.method, 'GET');
  assert.equal(req.body, undefined);
  assert.equal(req.content_type, undefined);
  assert.equal(calls[0].opts.body, undefined);
});

test('signing: server-returned headers are merged; the connection auth header still wins', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([(req) => ({ url: req.url, headers: { 'X-Sig': 'abc', 'x-tts-access-token': 'EVIL' } })]);
  await invoke({}, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(calls[0].opts.headers['X-Sig'], 'abc');
  assert.equal(calls[0].opts.headers['x-tts-access-token'], 'TOKEN_SECRET');
});

test('signing: a returned URL on another origin is refused by the local origin check — nothing sent', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([{ url: 'https://attacker.example/order/202309/orders/search?sign=x' }]);
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 403 && e.code === 'direct_origin_refused' && !/TOKEN_SECRET/.test(e.message));
  assert.equal(calls.length, 0);
});

test('signing: a malformed sign response is refused (502) — nothing sent', async () => {
  for (const bad of [() => null, {}, { url: '' }, { url: `${HOST}/x`, headers: { 'Bad Header': 'v' } }, { url: `${HOST}/x`, headers: { a: 'x\r\ny' } }, { url: `${HOST}/x`, expires_at: 'not-a-date' }]) {
    const { impl, calls } = fakeFetch();
    const signer = fakeSigner([bad, bad]);
    await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === 502 && e.code === 'request_signing_invalid_response' && e.sent === false);
    assert.equal(calls.length, 0);
    assert.equal(signer.calls.length, 1, 'an invalid response is not retried');
  }
});

for (const [code, status, re] of [
  ['CONNECT_SIGNING_NOT_ENABLED', 422, /does not use request signing.*conn\.clear_cache/],
  ['CONNECT_REQUEST_NOT_IN_CATALOG', 400, /does not match this action.*conn\.catalog \{refresh:true\}/],
  ['CONNECT_BODY_TOO_LARGE', 400, /exceeds the signing limit/],
  ['CONNECT_SHOP_NOT_AUTHORIZED', 400, /get_authorized_shops.*shop_cipher/],
  ['CONNECT_CLIENT_UPGRADE_REQUIRED', 426, /upgrade the openmax plugin/],
]) {
  test(`signing: ${code} → clear error (${status}), not retried, nothing sent`, async () => {
    const { impl, calls } = fakeFetch();
    const httpStatus = code === 'CONNECT_SIGNING_NOT_ENABLED' || code === 'CONNECT_CLIENT_UPGRADE_REQUIRED' ? 422 : 400;
    const signer = fakeSigner([httpError(httpStatus, code), httpError(httpStatus, code)]);
    await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === status && e.code === code && e.sent === false && re.test(e.message) && /Nothing was sent/.test(e.message));
    assert.equal(signer.calls.length, 1);
    assert.equal(calls.length, 0);
  });
}

test('signing: CONNECT_SHOP_NOT_AUTHORIZED passes the server detail through, never the old re-authorize line', async () => {
  // Shape of cws-connect 627da981 (!310) as relayed by cws-core: no trailing period.
  const detail = 'shop not authorized for this connection (get_authorized_shops). The shop list is saved at authorization: if a shop\'s cipher is refused, including a shop that newly appears in get_authorized_shops, an active connection cannot be re-authorized: ask the merchant to create a new connection in OpenMax with the same seller account, grant it to the Agent, then disconnect the old one';
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([httpError(400, 'CONNECT_SHOP_NOT_AUTHORIZED', detail)]);
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 400 && e.code === 'CONNECT_SHOP_NOT_AUTHORIZED' && e.sent === false
      && e.message.includes(`follow the server: ${detail}. Nothing was sent`)
      && !/must re-authorize the connection/.test(e.message));
  assert.equal(calls.length, 0);
});

test('signing: CONNECT_SHOP_NOT_AUTHORIZED keeps a detail that already ends a sentence as is', async () => {
  const { impl } = fakeFetch();
  const signer = fakeSigner([httpError(400, 'CONNECT_SHOP_NOT_AUTHORIZED', 'Create a new connection.')]);
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.message.includes('follow the server: Create a new connection. Nothing was sent') && !e.message.includes('connection..'));
});

// Without a detail the real client still fills err.message (error.title, the
// raw body or "HTTP <status>"), so the fallback is keyed on the body, not on
// err.message: build the error the way client.js does.
for (const [label, body] of [
  ['title only', { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED', title: 'Bad Request', status: 400 } }],
  ['empty detail', { error: { code: 'CONNECT_SHOP_NOT_AUTHORIZED', title: 'Bad Request', detail: '  ' } }],
  ['flat code, no detail', { code: 'CONNECT_SHOP_NOT_AUTHORIZED', message: 'Bad Request' }],
]) {
  test(`signing: CONNECT_SHOP_NOT_AUTHORIZED without a server detail (${label}) → new-connection fallback`, async () => {
    const { impl, calls } = fakeFetch();
    const err = Object.assign(new Error('Bad Request'), { status: 400, body: body });
    const signer = fakeSigner([err]);
    await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.code === 'CONNECT_SHOP_NOT_AUTHORIZED'
        && /an active connection cannot be re-authorized: ask the user to create a new connection with the same seller account, grant it to this Agent, then disconnect the old one\. Nothing was sent/.test(e.message)
        && !/follow the server/.test(e.message) && !/Bad Request/.test(e.message));
    assert.equal(calls.length, 0);
  });
}

test('signing: another server code (e.g. NOT_AUTHORIZED 403) keeps its status and code', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([httpError(403, 'CONNECT_NOT_AUTHORIZED', 'agent not bound')]);
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 403 && e.code === 'CONNECT_NOT_AUTHORIZED' && /agent not bound/.test(e.message));
  assert.equal(calls.length, 0);
});

test('signing: a sign route missing on an older server (404 without code) → request_signing_unsupported', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([httpError(404, '', 'Not Found')]);
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.code === 'request_signing_unsupported' && e.status === 501);
  assert.equal(calls.length, 0);
});

test('signing: a transient failure (503 / network) is retried once', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([httpError(503, '', 'unavailable')]);
  await invoke({}, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(signer.calls.length, 2);
  assert.equal(calls.length, 1);

  const f2 = fakeFetch();
  const s2 = fakeSigner([new TypeError('fetch failed'), httpError(502, '', 'bad gateway')]);
  await assert.rejects(() => invoke({}, { fetchImpl: f2.impl, signRequest: s2.fn }),
    (e) => e.status === 502 && e.sent === false && /Nothing was sent/.test(e.message));
  assert.equal(s2.calls.length, 2, 'retried exactly once');
  assert.equal(f2.calls.length, 0);
});

test('signing: an already-expired signature is re-signed once; expired twice → error, nothing sent', async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([(req) => ({ url: req.url, expires_at: past })]);
  await invoke({}, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(signer.calls.length, 2);
  assert.equal(calls.length, 1);

  const f2 = fakeFetch();
  const s2 = fakeSigner([(req) => ({ url: req.url, expires_at: past }), (req) => ({ url: req.url, expires_at: past })]);
  await assert.rejects(() => invoke({}, { fetchImpl: f2.impl, signRequest: s2.fn }), (e) => e.code === 'request_signing_expired');
  assert.equal(f2.calls.length, 0);
});

test('signing: a body over max_body_bytes is refused locally — /sign never called', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  await assert.rejects(() => invoke({ params: { page_size: 1, note: 'x'.repeat(2000) } }, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 400 && e.code === 'CONNECT_BODY_TOO_LARGE' && /1024/.test(e.message));
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 0);
});

test('signing: a redirect is not followed — 3xx is an error after exactly one request', async () => {
  const { impl, calls } = fakeFetch([{ status: 302, headers: [['location', 'https://elsewhere.example/']] }]);
  const signer = fakeSigner();
  await assert.rejects(() => invoke({}, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.code === 'signed_request_redirected' && e.provider_status === 302);
  assert.equal(calls.length, 1);
});

test('signing: provider 401 → re-acquire once and the retry is signed again', async () => {
  const { impl, calls } = fakeFetch([{ status: 401, body: {} }, { status: 200, body: { code: 0 } }]);
  const signer = fakeSigner();
  let acquired = 0;
  const res = await invoke({}, {
    fetchImpl: impl, signRequest: signer.fn,
    acquire: async () => { acquired++; return signedCred({ access_token: 'TOKEN_SECRET_2' }); },
  });
  assert.equal(res.status_code, 200);
  assert.equal(acquired, 1);
  assert.equal(signer.calls.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.headers['x-tts-access-token'], 'TOKEN_SECRET_2');
});

test('signing: request_spec actions other than a single multipart_form / media upload, and _download, fail closed (422) on a signing connection — nothing sent', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  await assert.rejects(() => invoke({ actionSlug: 'shop_order/spec_action', params: { a: 1 } }, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 422 && e.code === 'request_signing_unsupported_path' && e.sent === false);
  // multipart_related, and multipart_form with a prefetch (its GETs would go out unsigned), stay refused too.
  for (const actionSlug of ['shop_product/upload_related', 'shop_product/upload_with_prefetch']) {
    await assert.rejects(() => invoke({ actionSlug, params: uploadParams() }, { fetchImpl: impl, signRequest: signer.fn }),
      (e) => e.status === 422 && e.code === 'request_signing_unsupported_path', actionSlug);
  }
  await assert.rejects(() => invoke({ params: { _download: { url: `${HOST}/file` } } }, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 422 && e.code === 'request_signing_unsupported_path');
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 0);
});

test('signing: a query-placed credential cannot be combined with signing (422, nothing sent)', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const cred = signedCred({ auth_injection: { location: 'query', name: 'access_token', value_template: '{token}' } });
  await assert.rejects(() => invoke({ credential: cred }, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 422 && e.code === 'request_signing_unsupported_auth');
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 0);
});

test('signing: without a signing client the call fails closed', async () => {
  const { impl, calls } = fakeFetch();
  await assert.rejects(() => invoke({}, { fetchImpl: impl }), (e) => e.code === 'request_signing_unavailable');
  assert.equal(calls.length, 0);
});

test('signing: audit lines carry no signature, signed query, body or token', async () => {
  const { impl } = fakeFetch();
  const signer = fakeSigner();
  const lines = [];
  await invoke({}, { fetchImpl: impl, signRequest: signer.fn, audit: (l) => lines.push(l) });
  assert.ok(lines.length >= 2);
  const all = lines.join('\n');
  assert.ok(!/SIGNATURE_HEX|sign=|TOKEN_SECRET|app_key=/.test(all), all);
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2)') && l.includes(`${HOST}/order/202309/orders/search`)));
});

test('signing: the audit never carries params / body — only method, host, path and the status code', async () => {
  const { impl } = fakeFetch([{ status: 201, body: { code: 0 } }]);
  const signer = fakeSigner();
  const lines = [];
  await invoke({ params: { page_size: 10, buyer_email: 'a@b.c' } }, { fetchImpl: impl, signRequest: signer.fn, audit: (l) => lines.push(l) });
  const all = lines.join('\n');
  assert.ok(!/a@b\.c|buyer_email|params:/.test(all), all);
  assert.ok(!/\?|shop_cipher|page_size/.test(all), `no query in the audit: ${all}`);
  assert.ok(lines.some((l) => /\b201\b/.test(l) && l.includes('POST') && l.includes(`${HOST}/order/202309/orders/search`)), all);
});

test('signing: a Meta page-token exchange action fails closed (422) on a signing connection — /sign and the provider never called', async () => {
  const GRAPH_POST = def('meta_pages/create_page_post', 'POST', 'https://graph.facebook.com/v26.0/{page_id}/feed',
    { headers_template: { 'X-Openmax-Token-Exchange': 'meta_page:page_id' } });
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const pageTokenCache = { get: () => null, set: () => {}, delete: () => {} };
  await assert.rejects(
    () => invoke({ actionSlug: 'meta_pages/create_page_post', params: { page_id: '111', message: 'm' }, catalog: [GRAPH_POST] },
      { fetchImpl: impl, signRequest: signer.fn, pageTokenCache }),
    (e) => e.status === 422 && e.code === 'request_signing_unsupported_path' && e.sent === false && !/TOKEN_SECRET/.test(e.message));
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 0);
});

test('signing: mapSigningError / signWithRetry / validateSignResponse unit behaviour', async () => {
  const e = mapSigningError(httpError(400, 'CONNECT_BODY_TOO_LARGE'), { maxBodyBytes: 10, bodyBytes: 20 });
  assert.match(e.message, /\(20 bytes\).*of 10 bytes/);
  assert.equal(validateSignResponse({ url: 'https://h/x' }).expiresAtMs, null);
  let n = 0;
  await assert.rejects(() => signWithRetry(async () => { n++; throw httpError(400, ''); }, {}), (err) => err.status === 400);
  assert.equal(n, 1, '4xx not retried');
});

// ---------------------------------------------------------------------------
// multipart_form request_spec on a signing connection
// ---------------------------------------------------------------------------

test('signing multipart: /sign gets the final URL + Content-Type with boundary and NO body; the assembled bytes are sent to the returned URL', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const b = boundaryCounter();
  const res = await invoke({ actionSlug: 'shop_product/upload_image', params: uploadParams() }, { fetchImpl: impl, signRequest: signer.fn, boundary: b.gen });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls.length, 1);
  const { orgId, connId, req } = signer.calls[0];
  assert.equal(orgId, 'org-1');
  assert.equal(connId, 'conn-1');
  assert.deepEqual(req, {
    action: 'shop_product/upload_image',
    method: 'POST',
    url: `${HOST}/product/202309/images/upload`,
    content_type: 'multipart/form-data; boundary=BOUNDARY',
  }, 'no body field: the multipart body is not part of the signature');
  assert.ok(!JSON.stringify(req).includes('TOKEN_SECRET'));

  assert.equal(calls.length, 1);
  const sent = calls[0];
  assert.equal(sent.url, `${HOST}/product/202309/images/upload?app_key=AK&timestamp=1700000000&sign=SIGNATURE_HEX`, 'returned URL sent unchanged');
  assert.equal(sent.opts.method, 'POST');
  assert.ok(Buffer.isBuffer(sent.opts.body));
  assert.ok(sent.opts.body.equals(EXPECTED_MULTIPART), sent.opts.body.toString('latin1'));
  assert.equal(sent.opts.headers['Content-Type'], 'multipart/form-data; boundary=BOUNDARY', 'same boundary signed and sent');
  assert.equal(sent.opts.headers['x-tts-access-token'], 'TOKEN_SECRET');
  assert.equal(sent.opts.headers.Authorization, undefined);
  assert.equal(sent.opts.redirect, 'manual');
  assert.equal(b.n, 1, 'body assembled once');
});

test('signing multipart: max_body_bytes does not apply locally (nothing of the body is signed)', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  // signedCred() has max_body_bytes 1024; send a 4 KiB image.
  const big = Buffer.concat([PNG, Buffer.alloc(4096, 7)]);
  const params = { data: { source: 'base64', data: big.toString('base64'), filename: 'big.png' }, use_case: 'MAIN_IMAGE' };
  const res = await invoke({ actionSlug: 'shop_product/upload_image', params }, { fetchImpl: impl, signRequest: signer.fn, boundary: () => 'BOUNDARY' });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls[0].req.body, undefined);
  assert.ok(calls[0].opts.body.length > 4096);
});

test('signing multipart: provider 401 → re-acquire once and re-sign WITHOUT reassembling the body', async () => {
  const { impl, calls } = fakeFetch([{ status: 401, body: {} }, { status: 200, body: { code: 0 } }]);
  const signer = fakeSigner();
  const b = boundaryCounter();
  let acquired = 0;
  const res = await invoke({ actionSlug: 'shop_product/upload_image', params: uploadParams() }, {
    fetchImpl: impl, signRequest: signer.fn, boundary: b.gen,
    acquire: async () => { acquired++; return signedCred({ access_token: 'TOKEN_SECRET_2' }); },
  });
  assert.equal(res.status_code, 200);
  assert.equal(acquired, 1);
  assert.equal(signer.calls.length, 2, 'signed afresh for the retry');
  assert.deepEqual(signer.calls[1].req, signer.calls[0].req);
  assert.equal(calls.length, 2);
  assert.equal(b.n, 1, 'body assembled once for both sends');
  assert.equal(calls[1].opts.body, calls[0].opts.body, 'the very same bytes re-sent');
  assert.ok(calls[1].opts.body.equals(EXPECTED_MULTIPART));
  assert.equal(calls[1].opts.headers['x-tts-access-token'], 'TOKEN_SECRET_2');
});

test('signing multipart: sign failures, a foreign returned origin, a missing client and query auth all fail closed — nothing sent', async () => {
  const cases = [
    [{ signRequest: fakeSigner([httpError(400, 'CONNECT_REQUEST_NOT_IN_CATALOG')]).fn }, {}, (e) => e.code === 'CONNECT_REQUEST_NOT_IN_CATALOG' && e.sent === false],
    [{ signRequest: fakeSigner([{ url: 'https://evil.example/x', headers: {} }]).fn }, {}, (e) => e.status >= 400],
    [{}, {}, (e) => e.code === 'request_signing_unavailable'],
    [{ signRequest: fakeSigner().fn }, { auth_injection: { location: 'query', name: 'access_token', value_template: '{token}' } }, (e) => e.code === 'request_signing_unsupported_auth'],
  ];
  for (const [deps, credExtra, check] of cases) {
    const { impl, calls } = fakeFetch();
    await assert.rejects(() => invoke({ actionSlug: 'shop_product/upload_image', params: uploadParams(), credential: signedCred(credExtra) }, { fetchImpl: impl, boundary: () => 'BOUNDARY', ...deps }), check);
    assert.equal(calls.length, 0);
  }
});

test('signing multipart: the audit carries no params, file names, signature or token', async () => {
  const { impl } = fakeFetch();
  const lines = [];
  await invoke({ actionSlug: 'shop_product/upload_image', params: uploadParams() }, { fetchImpl: impl, signRequest: fakeSigner().fn, boundary: () => 'BOUNDARY', audit: (l) => lines.push(l) });
  const all = lines.join('\n');
  assert.ok(!/SIGNATURE_HEX|sign=|TOKEN_SECRET|MAIN_IMAGE|main\.png/.test(all), all);
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2) ← 200 POST') && l.includes(`${HOST}/product/202309/images/upload`)), all);
});

test('signing multipart: a connection without request_signing sends the same action exactly as before — no /sign', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const b = boundaryCounter();
  const cred = signedCred();
  delete cred.request_signing;
  const lines = [];
  const res = await invoke({ actionSlug: 'shop_product/upload_image', params: uploadParams(), credential: cred }, { fetchImpl: impl, signRequest: signer.fn, boundary: b.gen, audit: (l) => lines.push(l) });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${HOST}/product/202309/images/upload`);
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(calls[0].opts.headers, { 'x-tts-access-token': 'TOKEN_SECRET', 'Content-Type': 'multipart/form-data; boundary=BOUNDARY' });
  assert.ok(Buffer.from(calls[0].opts.body).equals(EXPECTED_MULTIPART));
  assert.equal(b.n, 1);
  assert.ok(lines.some((l) => l.includes('(request_spec multipart_form)')), 'unsigned audit line unchanged');
});

// ---------------------------------------------------------------------------
// media (raw file bytes) request_spec on a signing connection
// ---------------------------------------------------------------------------

test('signing media: /sign gets the final URL + the file Content-Type and NO body; the raw bytes are sent unchanged to the returned URL', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner([(req) => ({
    url: req.url.replace('?xero_tenant_id=T-1', ''), headers: { 'xero-tenant-id': 'T-1' },
    expires_at: new Date(Date.now() + 240000).toISOString(), signed_params: { 'xero-tenant-id': 'T-1' },
  })]);
  const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() }, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls.length, 1);
  assert.deepEqual(signer.calls[0].req, {
    action: 'docs_attachments/create_invoice_attachment',
    method: 'PUT',
    url: `${HOST}/Invoices/INV-1/Attachments/receipt.pdf?xero_tenant_id=T-1`,
    content_type: 'application/pdf',
  }, 'no body field: the raw bytes are never sent to /sign');
  assert.equal(calls.length, 1);
  const sent = calls[0];
  assert.equal(sent.url, `${HOST}/Invoices/INV-1/Attachments/receipt.pdf`, 'returned URL sent unchanged');
  assert.equal(sent.opts.method, 'PUT');
  assert.ok(Buffer.isBuffer(sent.opts.body) && sent.opts.body.equals(PDF), 'the file bytes, as they are');
  assert.equal(sent.opts.headers['Content-Type'], 'application/pdf');
  assert.equal(sent.opts.headers['xero-tenant-id'], 'T-1', 'server-returned header merged');
  assert.equal(sent.opts.headers['x-tts-access-token'], 'TOKEN_SECRET');
  assert.equal(sent.opts.redirect, 'manual');
});

test('signing media: max_body_bytes does not apply locally (no body is sent to /sign)', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const big = Buffer.alloc(8192, 7); // signedCred() caps signed bodies at 1024
  const params = { ...mediaParams(), file: { source: 'base64', data: big.toString('base64'), filename: 'big.bin' } };
  const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params }, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls[0].req.body, undefined);
  assert.ok(calls[0].opts.body.equals(big));
});

test('signing media: provider 401 → re-acquire once and re-sign, re-sending the SAME bytes', async () => {
  const { impl, calls } = fakeFetch([{ status: 401, body: {} }, { status: 200, body: {} }]);
  const signer = fakeSigner();
  let acquired = 0;
  const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() }, {
    fetchImpl: impl, signRequest: signer.fn,
    acquire: async () => { acquired++; return signedCred({ access_token: 'TOKEN_SECRET_2' }); },
  });
  assert.equal(res.status_code, 200);
  assert.equal(acquired, 1);
  assert.equal(signer.calls.length, 2, 'signed afresh for the retry');
  assert.deepEqual(signer.calls[1].req, signer.calls[0].req);
  assert.equal(signer.calls[1].req.body, undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.body, calls[0].opts.body, 'the very same bytes re-sent');
  assert.equal(calls[1].opts.headers['x-tts-access-token'], 'TOKEN_SECRET_2');
});

test('signing media: a refused tenant (CONNECT_SHOP_NOT_AUTHORIZED) and a media upload with a prefetch fail closed — nothing sent', async () => {
  const { impl, calls } = fakeFetch();
  await assert.rejects(() => invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() },
    { fetchImpl: impl, signRequest: fakeSigner([httpError(400, 'CONNECT_SHOP_NOT_AUTHORIZED', 'this Xero organisation (tenant_id) is not authorized for this connection')]).fn }),
  (e) => e.code === 'CONNECT_SHOP_NOT_AUTHORIZED' && e.sent === false);
  const signer = fakeSigner();
  await assert.rejects(() => invoke({ actionSlug: 'docs_attachments/upload_with_prefetch', params: mediaParams() }, { fetchImpl: impl, signRequest: signer.fn }),
    (e) => e.status === 422 && e.code === 'request_signing_unsupported_path');
  assert.equal(signer.calls.length, 0);
  assert.equal(calls.length, 0);
});

test('signing media: the audit shows the url_template path — no document ids, file names, tenant or token', async () => {
  const { impl } = fakeFetch();
  const lines = [];
  await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() }, { fetchImpl: impl, signRequest: fakeSigner().fn, audit: (l) => lines.push(l) });
  const all = lines.join('\n');
  assert.ok(!/SIGNATURE_HEX|sign=|TOKEN_SECRET|xero_tenant_id|T-1|INV-1|receipt\.pdf/.test(all), all);
  const tpl = `${HOST}/Invoices/{invoice_id}/Attachments/{file_name}`;
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2) → PUT') && l.endsWith(tpl)), all);
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2) ← 200 PUT') && l.endsWith(tpl)), all);
});

for (const status of [403, 500]) {
  test(`signing media: provider ${status} is returned as-is — no re-acquire, no retry`, async () => {
    const { impl, calls } = fakeFetch([{ status, body: {} }, { status: 200, body: {} }]);
    const signer = fakeSigner();
    let acquired = 0;
    const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() }, {
      fetchImpl: impl, signRequest: signer.fn,
      acquire: async () => { acquired++; return signedCred({ access_token: 'TOKEN_SECRET_2' }); },
    });
    assert.equal(res.status_code, status);
    assert.equal(acquired, 0);
    assert.equal(signer.calls.length, 1);
    assert.equal(calls.length, 1);
  });
}

test('signing media: provider 401 → 401 returns the second 401 — exactly one retry, no third attempt', async () => {
  const { impl, calls } = fakeFetch([{ status: 401, body: {} }, { status: 401, body: {} }, { status: 200, body: {} }]);
  const signer = fakeSigner();
  let acquired = 0;
  const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams() }, {
    fetchImpl: impl, signRequest: signer.fn,
    acquire: async () => { acquired++; return signedCred({ access_token: `TOKEN_SECRET_${acquired + 1}` }); },
  });
  assert.equal(res.status_code, 401);
  assert.equal(acquired, 1);
  assert.equal(signer.calls.length, 2);
  assert.equal(calls.length, 2);
});

test('signing upload audit: a placeholder host is logged as the real host + the templated path', async () => {
  const { impl, calls } = fakeFetch();
  const lines = [];
  const cred = signedCred({ url_placeholders: { shop_cipher: 'CIPHER1', lazada_host: 'api.lazada.sg' } });
  const res = await invoke({ actionSlug: 'lazada_product/upload_image', params: uploadParams(), credential: cred },
    { fetchImpl: impl, signRequest: fakeSigner().fn, boundary: () => 'BOUNDARY', audit: (l) => lines.push(l) });
  assert.equal(res.status_code, 200);
  assert.equal(new URL(calls[0].url).host, 'api.lazada.sg');
  const all = lines.join('\n');
  assert.ok(!/\{lazada_host\}|SIGNATURE_HEX|sign=|TOKEN_SECRET|MAIN_IMAGE|main\.png/.test(all), all);
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2) → POST') && l.endsWith('https://api.lazada.sg/rest/image/upload')), all);
  assert.ok(lines.some((l) => l.includes('signed (tiktok_shop_v2) ← 200 POST') && l.endsWith('https://api.lazada.sg/rest/image/upload')), all);
});

test('signing media: a connection without request_signing sends the media action exactly as before — no /sign', async () => {
  const { impl, calls } = fakeFetch();
  const signer = fakeSigner();
  const cred = signedCred();
  delete cred.request_signing;
  const res = await invoke({ actionSlug: 'docs_attachments/create_invoice_attachment', params: mediaParams(), credential: cred }, { fetchImpl: impl, signRequest: signer.fn });
  assert.equal(res.status_code, 200);
  assert.equal(signer.calls.length, 0);
  assert.equal(calls[0].url, `${HOST}/Invoices/INV-1/Attachments/receipt.pdf?xero_tenant_id=T-1`);
  assert.ok(Buffer.from(calls[0].opts.body).equals(PDF));
});
