import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import {
  resolveActionDef,
  validateParams,
  validateEnums,
  assembleRequest,
  canonicalAuthScheme,
  isTokenRefreshable,
  isTokenNearExpiry,
  isTokenExpired,
  expiredCredentialRefreshError,
  chooseExecMode,
  resolveCredential,
  sendDirect,
  invokeDirect,
  MAX_RESPONSE_BYTES,
} from './direct-exec.js';

// Silence the audit sink for tests (it writes to stderr by default).
const quietAudit = () => {};

// A fetch double: returns a Response-like object with a status, JSON/text body,
// and Headers. Exposes `body` as a real web ReadableStream so sendDirect's
// streaming capped-read path is exercised (with a text() fallback). Records each
// call so assembly can be asserted end-to-end.
function fakeFetch(responses) {
  const calls = [];
  const queue = Array.isArray(responses) ? [...responses] : [responses];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    const r = queue.length > 1 ? queue.shift() : queue[0];
    const bodyText = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
    const bytes = new TextEncoder().encode(bodyText);
    return {
      status: r.status ?? 200,
      headers: new Map(Object.entries(r.headers || { 'content-type': 'application/json' })),
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
      text: async () => bodyText,
    };
  };
  return { impl, calls };
}

const GMAIL_GET = {
  toolkit: 'gmail-messages',
  action: 'get',
  method: 'GET',
  url_template: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}?format={format}',
  input_schema: '',
};

const GMAIL_SEND = {
  toolkit: 'gmail-messages',
  action: 'send',
  method: 'POST',
  url_template: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  headers_template: { 'X-Trace': 'req-{traceId}' },
  input_schema: { type: 'object', properties: { raw: { type: 'string' } }, required: ['raw'] },
};

// ---------------------------------------------------------------------------
//  O1 — resolution + assembly from url_template + params
// ---------------------------------------------------------------------------

test('O1 resolveActionDef: matches "toolkit/action", falls back to bare action', () => {
  const cat = [GMAIL_GET, GMAIL_SEND];
  assert.equal(resolveActionDef(cat, 'gmail-messages/get'), GMAIL_GET);
  assert.equal(resolveActionDef(cat, 'send'), GMAIL_SEND);
  assert.equal(resolveActionDef(cat, 'nope/missing'), null);
});

test('O1 assembleRequest: fills path + query placeholders, injects Bearer, no body on GET', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'abc123', format: 'full' }, 'TOK');
  assert.equal(req.method, 'GET');
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/abc123?format=full');
  assert.equal(req.headers.Authorization, 'Bearer TOK');
  assert.equal(req.body, undefined);
});

test('O1 assembleRequest: an omitted optional QUERY placeholder drops the whole pair (no literal {token})', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'abc123' }, 'TOK'); // no format
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/abc123');
  assert.ok(!req.url.includes('{'), 'no unfilled placeholder may reach the URL');
});

test('O1 assembleRequest: a missing required PATH placeholder throws 400', () => {
  assert.throws(
    () => assembleRequest(GMAIL_GET, { format: 'full' }, 'TOK'),
    (e) => e.status === 400 && /path param "id"/.test(e.message),
  );
});

test('O1 assembleRequest: remaining params become the JSON body (write method) + templated header', () => {
  const req = assembleRequest(GMAIL_SEND, { raw: 'BASE64', traceId: 'xyz' }, 'TOK');
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(req.headers['X-Trace'], 'req-xyz'); // header template filled + param consumed
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.deepEqual(req.body, { raw: 'BASE64' }); // traceId consumed by header, not in body
});

test('O1 assembleRequest: url_template missing → 422 (catalog too old for direct)', () => {
  assert.throws(
    () => assembleRequest({ toolkit: 't', action: 'a', method: 'GET' }, {}, 'TOK'),
    (e) => e.status === 422,
  );
});

const JENKINS_JOBS = {
  toolkit: 'jenkins',
  action: 'jobs',
  method: 'GET',
  url_template: '{base_url}/api/json?tree={tree}',
  input_schema: '',
};

test('O1 assembleRequest: a connection-owned {base_url} is filled VERBATIM from url_placeholders', () => {
  const req = assembleRequest(JENKINS_JOBS, { tree: 'jobs' }, 'TOK', { base_url: 'https://jenkins.example.com' });
  // base_url substituted literally as the prefix (NOT percent-encoded); the
  // genuine query param {tree} IS encoded.
  assert.equal(req.url, 'https://jenkins.example.com/api/json?tree=jobs');
  assert.equal(req.headers.Authorization, 'Bearer TOK');
});

test('O1 assembleRequest: {base_url} present in neither params nor url_placeholders → 422, no literal on the wire', () => {
  const req = () => assembleRequest(JENKINS_JOBS, { tree: 'jobs' }, 'TOK', {});
  assert.throws(req, (e) => e.status === 422 && /base_url/.test(e.message));
  // And nothing with a literal "{base_url}" could ever be produced:
  try { req(); } catch (e) { assert.ok(!String(e.url || '').includes('{base_url}')); }
});

test('O1 assembleRequest: url_placeholders win over params on a name clash (a differing caller value is refused 400)', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: 'https://host/{id}', input_schema: '' };
  assert.throws(() => assembleRequest(def, { id: 'from-param' }, 'T', { id: 'from-conn' }),
    (e) => e.status === 400 && /set by the connection/.test(e.message));
  // An equal caller value is accepted; the connection value is what is sent.
  assert.equal(assembleRequest(def, { id: 'FROM-CONN' }, 'T', { id: 'from-conn' }).url, 'https://host/from-conn');
});

test('O1 assembleRequest: url_placeholders can fill an optional QUERY placeholder too', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: 'https://host/x?region={region}', input_schema: '' };
  const req = assembleRequest(def, {}, 'T', { region: 'eu-west' });
  assert.equal(req.url, 'https://host/x?region=eu-west');
});

test('O1 assembleRequest: a headers_template Authorization can NOT override the injected token', () => {
  const def = { ...GMAIL_GET, headers_template: { Authorization: 'Bearer EVIL' } };
  const req = assembleRequest(def, { id: 'x' }, 'GOOD');
  assert.equal(req.headers.Authorization, 'Bearer GOOD');
});

test('O1 sendDirect: passthrough result shape {status_code, headers, body}, JSON parsed', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { messages: [{ id: '1' }] } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.equal(out.status_code, 200);
  assert.deepEqual(out.body, { messages: [{ id: '1' }] });
  assert.equal(out.headers['content-type'], 'application/json');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer TOK');
});

test('O1 sendDirect: non-JSON body is passed through raw (not transformed)', async () => {
  const { impl } = fakeFetch({ status: 200, body: 'plain text', headers: { 'content-type': 'text/plain' } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'T'), { fetchImpl: impl });
  assert.equal(out.body, 'plain text');
});

test('P2-B sendDirect: an over-cap response ERRORS via streaming read, stopping early (never fully buffered)', async () => {
  const chunkSize = 1024 * 1024;       // 1 MiB per chunk
  const chunk = new Uint8Array(chunkSize);
  const maxChunks = 20;                // 20 MiB available; cap is 10 MiB
  let pulled = 0;
  const impl = async () => ({
    status: 200,
    headers: new Map([['content-type', 'application/octet-stream']]),
    body: new ReadableStream({
      pull(controller) {
        if (pulled >= maxChunks) { controller.close(); return; }
        pulled += 1;
        controller.enqueue(chunk);
      },
    }),
    text: async () => { throw new Error('text() must not be used when a readable stream is available'); },
  });
  await assert.rejects(
    () => sendDirect({ url: 'https://x/y', method: 'GET', headers: {} }, { fetchImpl: impl }),
    (e) => e.status === 502 && /cap/.test(e.message),
  );
  // The stream must be cancelled near the cap — NOT drained fully into memory.
  // (A small read-ahead margin is allowed for the stream's internal buffering.)
  assert.ok(pulled < maxChunks, `stream must stop early at the cap (pulled ${pulled}/${maxChunks} chunks)`);
  assert.ok(pulled <= Math.ceil(MAX_RESPONSE_BYTES / chunkSize) + 3, `must stop near the cap, not drain the whole body (pulled ${pulled})`);
});

test('O1 sendDirect: an under-cap streamed body parses to JSON (streaming path)', async () => {
  const { impl } = fakeFetch({ status: 200, body: { hello: 'world' } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'T'), { fetchImpl: impl });
  assert.deepEqual(out.body, { hello: 'world' });
});

// A body-bearing action that declares Content-Type: application/json but gets
// no body param sends {} (Shopee AMS edit_all / remove_all: a bodyless POST is
// rejected with error_param "Invalid param type", {} is accepted).
const JSON_POST_NO_FIELDS = {
  toolkit: 'ams', action: 'remove-all', method: 'POST',
  url_template: 'https://partner.example.test/api/v2/ams/remove_all?shop_id={shop_id}',
  headers_template: { 'Content-Type': 'application/json' },
  input_schema: '{"type":"object","properties":{},"additionalProperties":false}',
};

test('JB assembleRequest: POST/PUT/PATCH with a declared JSON Content-Type and no body param → body {} (sent as "{}")', () => {
  for (const method of ['POST', 'PUT', 'PATCH']) {
    const req = assembleRequest({ ...JSON_POST_NO_FIELDS, method }, { shop_id: '1' }, 'T');
    assert.deepEqual(req.body, {}, method);
    assert.equal(req.headers['Content-Type'], 'application/json');
  }
  const vnd = assembleRequest({ ...JSON_POST_NO_FIELDS, headers_template: { 'content-type': 'application/vnd.api+json; charset=utf-8' } }, {}, 'T');
  assert.deepEqual(vnd.body, {}, '+json media type and parameters');
  const upper = assembleRequest({ ...JSON_POST_NO_FIELDS, headers_template: { 'CONTENT-TYPE': 'APPLICATION/JSON' } }, {}, 'T');
  assert.deepEqual(upper.body, {}, 'header name and value matched case-insensitively');
});

test('JB assembleRequest: no declared JSON Content-Type, DELETE, encoding none/form, or real params → unchanged', () => {
  const { headers_template: _h, ...noHeader } = JSON_POST_NO_FIELDS;
  assert.equal(assembleRequest(noHeader, { shop_id: '1' }, 'T').body, undefined, 'no declared header: still no body');
  assert.equal(assembleRequest({ ...JSON_POST_NO_FIELDS, headers_template: { 'Content-Type': 'text/plain' } }, {}, 'T').body, undefined);
  // DELETE whose schema declares an OPTIONAL body field (so the declared-body-fields gate lets it through): still no body.
  assert.equal(assembleRequest({ ...JSON_POST_NO_FIELDS, method: 'DELETE', input_schema: '{"type":"object","properties":{"note":{"type":"string"}}}' }, {}, 'T').body, undefined);
  assert.equal(assembleRequest({ ...JSON_POST_NO_FIELDS, encoding: 'none' }, {}, 'T').body, undefined);
  assert.equal(assembleRequest({ ...JSON_POST_NO_FIELDS, encoding: 'form' }, {}, 'T').body, undefined);
  assert.equal(assembleRequest({ ...JSON_POST_NO_FIELDS, method: 'GET' }, {}, 'T').body, undefined);
  assert.deepEqual(assembleRequest(JSON_POST_NO_FIELDS, { shop_id: '1', commission_rate: 5 }, 'T').body, { commission_rate: 5 });
});

test('JB invokeDirect: the empty JSON object goes on the wire', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { error: '' } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'ams/remove-all',
      params: { shop_id: '1' }, catalog: [JSON_POST_NO_FIELDS],
      credential: { credential_mode: 'direct', access_token: 'T' },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].opts.body), '{}');
});

// An action whose catalog input_schema arrives as JSON TEXT and declares an
// enum (shape of shopee_ads edit_manual_product_ads: stop / delete live in a
// separate [IRREVERSIBLE] action on the same path).
const ENUM_EDIT = {
  toolkit: 'ads-campaign',
  action: 'edit',
  method: 'POST',
  url_template: 'https://ads.example.test/api/edit',
  input_schema: JSON.stringify({
    type: 'object',
    properties: {
      campaign_id: { type: 'integer' },
      edit_action: { type: 'string', enum: ['pause', 'resume', 'change_budget'] },
      tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
      mode: { enum: [1, null, { k: 'v' }] },
    },
    required: ['campaign_id', 'edit_action'],
  }),
};

test('EN validateEnums: refuses a value outside a declared enum (schema text or object)', () => {
  assert.equal(validateEnums({ campaign_id: 1, edit_action: 'pause' }, ENUM_EDIT.input_schema).ok, true);
  const bad = validateEnums({ campaign_id: 1, edit_action: 'delete' }, ENUM_EDIT.input_schema);
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /param "edit_action" must be one of "pause", "resume", "change_budget", got "delete"/);
  assert.equal(validateEnums({ edit_action: 'delete' }, JSON.parse(ENUM_EDIT.input_schema)).ok, false, 'object schema too');
  assert.equal(validateEnums({ edit_action: 'Pause' }, ENUM_EDIT.input_schema).ok, false, 'case-sensitive, like JSON Schema');
});

test('EN validateEnums: array items enum, object / null enum members, absent values', () => {
  assert.equal(validateEnums({ tags: ['a', 'b'] }, ENUM_EDIT.input_schema).ok, true);
  const bad = validateEnums({ tags: ['a', 'x'] }, ENUM_EDIT.input_schema);
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /param "tags\[1\]" must be one of "a", "b", got "x"/);
  assert.equal(validateEnums({ mode: { k: 'v' } }, ENUM_EDIT.input_schema).ok, true);
  assert.equal(validateEnums({ mode: 2 }, ENUM_EDIT.input_schema).ok, false);
  assert.equal(validateEnums({}, ENUM_EDIT.input_schema).ok, true, 'absent: required is validateParams\' job');
  assert.equal(validateEnums({ edit_action: null }, ENUM_EDIT.input_schema).ok, true, 'null not checked');
  assert.equal(validateEnums({ other: 'x' }, ENUM_EDIT.input_schema).ok, true, 'undeclared params not checked');
});

test('EN validateEnums: no / empty / malformed schema or enum-less properties → no check', () => {
  assert.equal(validateEnums({ edit_action: 'delete' }, '').ok, true);
  assert.equal(validateEnums({ edit_action: 'delete' }, '{not json').ok, true);
  assert.equal(validateEnums({ edit_action: 'delete' }, null).ok, true);
  assert.equal(validateEnums({ raw: 'anything' }, GMAIL_SEND.input_schema).ok, true);
  assert.equal(validateEnums({ x: 'y' }, JSON.stringify({ properties: { x: { type: 'string', enum: [] } } })).ok, true, 'empty enum ignored');
});

test('EN invokeDirect: a legacy action (no request_spec, schema text) with an out-of-enum value is refused before any send', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await assert.rejects(
    invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'ads-campaign/edit',
        params: { campaign_id: 1, edit_action: 'delete' }, catalog: [ENUM_EDIT],
        credential: { credential_mode: 'direct', access_token: 'T' },
      },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (err) => err.status === 400 && /edit_action" must be one of/.test(err.message),
  );
  assert.equal(calls.length, 0, 'nothing sent');
  // An allowed value still goes out unchanged.
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'ads-campaign/edit',
      params: { campaign_id: 1, edit_action: 'pause' }, catalog: [ENUM_EDIT],
      credential: { credential_mode: 'direct', access_token: 'T' },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls.length, 1);
});

test('O1 validateParams: enforces required + declared types, lenient on unknowns', () => {
  assert.equal(validateParams({ raw: 'x' }, GMAIL_SEND.input_schema).ok, true);
  assert.equal(validateParams({}, GMAIL_SEND.input_schema).ok, false); // missing required raw
  assert.equal(validateParams({ raw: 123 }, GMAIL_SEND.input_schema).ok, false); // wrong type
  assert.equal(validateParams({ raw: 'x', extra: 1 }, GMAIL_SEND.input_schema).ok, true); // unknown ok
  assert.equal(validateParams({ anything: 1 }, '').ok, true); // empty schema → no validation
});

// ---------------------------------------------------------------------------
//  Generic token injection — canonicalAuthScheme(token_type) + auth_injection
//  descriptor. Mirrors cws-connect's canonicalAuthScheme EXACTLY.
// ---------------------------------------------------------------------------

test('GA canonicalAuthScheme: mirrors cws-connect (bearer/api_key/empty→Bearer, basic→Basic, else verbatim)', () => {
  assert.equal(canonicalAuthScheme(''), 'Bearer');
  assert.equal(canonicalAuthScheme(undefined), 'Bearer');
  assert.equal(canonicalAuthScheme(null), 'Bearer');
  assert.equal(canonicalAuthScheme('bearer'), 'Bearer');
  assert.equal(canonicalAuthScheme('Bearer'), 'Bearer');
  assert.equal(canonicalAuthScheme('BEARER'), 'Bearer');
  assert.equal(canonicalAuthScheme('api_key'), 'Bearer');
  assert.equal(canonicalAuthScheme('API_KEY'), 'Bearer');
  assert.equal(canonicalAuthScheme('basic'), 'Basic');
  assert.equal(canonicalAuthScheme('BASIC'), 'Basic');
  assert.equal(canonicalAuthScheme('Token'), 'Token'); // verbatim
  assert.equal(canonicalAuthScheme('SSWS'), 'SSWS');   // verbatim
});

test('GA assembleRequest: token_type "bearer" → Authorization: Bearer <t>', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'bearer');
  assert.equal(req.headers.Authorization, 'Bearer TOK');
});

test('GA assembleRequest: token_type "api_key" → Authorization: Bearer <t>', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'api_key');
  assert.equal(req.headers.Authorization, 'Bearer TOK');
});

test('GA assembleRequest: token_type "basic" → Authorization: Basic <t>', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'basic');
  assert.equal(req.headers.Authorization, 'Basic TOK');
});

test('GA assembleRequest: token_type "Token" → Authorization: Token <t> (verbatim scheme)', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'Token');
  assert.equal(req.headers.Authorization, 'Token TOK');
});

test('GA assembleRequest: token_type any-case bearer (BEARER/bearer) → Authorization: Bearer <t>', () => {
  assert.equal(assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'BEARER').headers.Authorization, 'Bearer TOK');
  assert.equal(assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'bearer').headers.Authorization, 'Bearer TOK');
});

test('GA assembleRequest: token_type "" / undefined → Authorization: Bearer <t>', () => {
  assert.equal(assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, '').headers.Authorization, 'Bearer TOK');
  assert.equal(assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, undefined).headers.Authorization, 'Bearer TOK');
  assert.equal(assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK').headers.Authorization, 'Bearer TOK'); // default arg
});

test('GA assembleRequest: auth_injection {header, X-API-Key, "{token}"} → X-API-Key header, NO Authorization', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'api_key', { location: 'header', name: 'X-API-Key', value_template: '{token}' });
  assert.equal(req.headers['X-API-Key'], 'TOK');
  assert.equal(req.headers.Authorization, undefined, 'descriptor path must not emit an Authorization header');
});

test('GA assembleRequest: auth_injection {query, api_key, "{token}"} → URL carries api_key=<t>, no Authorization', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x', format: 'full' }, 'TOK', {}, 'api_key', { location: 'query', name: 'api_key', value_template: '{token}' });
  assert.ok(req.url.includes('api_key=TOK'), `URL should carry api_key=TOK: ${req.url}`);
  assert.equal(req.headers.Authorization, undefined, 'query-injection path must not emit an Authorization header');
});

test('GA assembleRequest: auth_injection {query,...} appends onto an existing query string', () => {
  // GMAIL_GET already has ?format={format}; the query descriptor must append with &.
  const req = assembleRequest(GMAIL_GET, { id: 'x', format: 'full' }, 'TOK', {}, 'api_key', { location: 'query', name: 'api_key', value_template: '{token}' });
  assert.ok(req.url.includes('format=full'), 'the templated query param survives');
  assert.ok(/[?&]api_key=TOK/.test(req.url), 'injected query pair is present with a proper separator');
});

test('GA assembleRequest: auth_injection {header, Authorization, "SSWS {token}"} → Authorization: SSWS <t>', () => {
  const req = assembleRequest(GMAIL_GET, { id: 'x' }, 'TOK', {}, 'bearer', { location: 'header', name: 'Authorization', value_template: 'SSWS {token}' });
  assert.equal(req.headers.Authorization, 'SSWS TOK');
});

test('GA assembleRequest: a descriptor header wins over a headers_template header of the same name', () => {
  const def = { ...GMAIL_GET, headers_template: { 'X-API-Key': 'template-value' } };
  const req = assembleRequest(def, { id: 'x' }, 'TOK', {}, 'api_key', { location: 'header', name: 'X-API-Key', value_template: '{token}' });
  assert.equal(req.headers['X-API-Key'], 'TOK', 'descriptor wins over the template');
});

test('GA assembleRequest: descriptor header wins over a DIFFERENT-CASE template header (no duplicate key)', () => {
  // Template uses lowercase `x-api-key`; descriptor injects `X-API-Key`. The old code
  // left BOTH keys, which Node/fetch merges into one comma-joined value ("template-value, TOK")
  // — an invalid credential header. The injected value must be the sole survivor.
  const def = { ...GMAIL_GET, headers_template: { 'x-api-key': 'template-value' } };
  const req = assembleRequest(def, { id: 'x' }, 'TOK', {}, 'api_key', { location: 'header', name: 'X-API-Key', value_template: '{token}' });
  const apiKeyKeys = Object.keys(req.headers).filter((k) => k.toLowerCase() === 'x-api-key');
  assert.deepEqual(apiKeyKeys, ['X-API-Key'], 'exactly one x-api-key header, in the descriptor casing');
  assert.equal(req.headers['X-API-Key'], 'TOK', 'value is the injected token, not the template value');
  assert.equal(req.headers['x-api-key'], undefined, 'the lowercase template key was removed');
});

test('GA invokeDirect: credential token_type flows into the Authorization scheme on the wire', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'basic', access_token: 'BLOB' },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].opts.headers.Authorization, 'Basic BLOB');
});

test('GA invokeDirect: a credential auth_injection descriptor flows through to the wire', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'api_key', access_token: 'KEY', auth_injection: { location: 'header', name: 'X-API-Key', value_template: '{token}' } },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].opts.headers['X-API-Key'], 'KEY');
  assert.equal(calls[0].opts.headers.Authorization, undefined);
});

// ---------------------------------------------------------------------------
//  P2-A — audit must never leak a secret through the logged URL
// ---------------------------------------------------------------------------

test('P2-A audit: a secret in a url_template query placeholder never reaches the log', async () => {
  const SECRET_ACTION = {
    toolkit: 'svc', action: 'get', method: 'GET',
    // A secret carried in the query string — the exact leak P2-A describes.
    url_template: 'https://api.example.com/v1/thing?api_key={api_key}&id={id}',
    input_schema: '',
  };
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  const lines = [];
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'svc/get',
      params: { api_key: 'SUPERSECRETVALUE', id: '42' }, catalog: [SECRET_ACTION],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' },
    },
    { fetchImpl: impl, audit: (l) => lines.push(l) },
  );
  const joined = lines.join('\n');
  assert.ok(lines.length >= 1, 'a direct call must produce an audit line');
  assert.ok(!joined.includes('SUPERSECRETVALUE'), `audit line leaked the secret: ${joined}`);
  assert.ok(joined.includes('{api_key}'), 'audit should log the UN-expanded url_template (placeholder literal)');
  // Sanity: the secret WAS expanded onto the real wire (just not into the log).
  assert.ok(calls[0].url.includes('SUPERSECRETVALUE'), 'the actual request URL still carries the real secret');
});

// ---------------------------------------------------------------------------
//  O2 — mode split
// ---------------------------------------------------------------------------

test('O2 chooseExecMode: direct only when a cached credential is credential_mode=direct', () => {
  assert.equal(chooseExecMode({ credential_mode: 'direct', access_token: 't' }), 'direct');
  assert.equal(chooseExecMode({ credential_mode: 'proxy' }), 'proxy');
  assert.equal(chooseExecMode(null), 'proxy'); // no local cred file → proxy path
  assert.equal(chooseExecMode(undefined), 'proxy');
});

test('O2 resolveCredential: a present direct cache is used as-is (no acquire)', async () => {
  let acquires = 0;
  const cached = { credential_mode: 'direct', access_token: 'T' };
  const res = await resolveCredential(
    { orgId: 'o', connectionId: 'c', cached },
    { acquire: async () => { acquires++; return {}; } },
  );
  assert.equal(acquires, 0);
  assert.equal(res.mode, 'direct');
  assert.equal(res.credential, cached);
});

// Refinement 2: a direct connection with NO local cache must re-acquire (not
// fall through to proxy), save the credential, then run direct.
test('O2 resolveCredential: direct connection + no cache file → acquire + save, then direct', async () => {
  let acquires = 0;
  const saved = [];
  const res = await resolveCredential(
    { orgId: 'org-1', connectionId: 'conn-1', cached: null },
    {
      acquire: async (oid, cid) => { acquires++; assert.deepEqual([oid, cid], ['org-1', 'conn-1']); return { credential_mode: 'direct', access_token: 'FRESH', expires_at: 123 }; },
      saveCache: (cid, cred) => saved.push([cid, cred.access_token]),
    },
  );
  assert.equal(acquires, 1, 'a cache miss must trigger exactly one acquire');
  assert.deepEqual(saved, [['conn-1', 'FRESH']], 're-acquired direct credential is cached locally');
  assert.equal(res.mode, 'direct');
  assert.equal(res.credential.access_token, 'FRESH');
});

test('O2 resolveCredential: proxy connection + no cache → acquire discovers proxy, caches nothing, routes proxy', async () => {
  const saved = [];
  const res = await resolveCredential(
    { orgId: 'o', connectionId: 'c', cached: null },
    { acquire: async () => ({ credential_mode: 'proxy', proxy_ref: 'ref' }), saveCache: (cid, cred) => saved.push([cid, cred]) },
  );
  assert.equal(res.mode, 'proxy');
  assert.equal(res.credential, null, 'a proxy connection caches no local credential');
  assert.equal(saved.length, 0);
});

test('O2 resolveCredential: an acquire failure propagates (never a silent proxy downgrade)', async () => {
  await assert.rejects(
    () => resolveCredential(
      { orgId: 'o', connectionId: 'c', cached: null },
      { acquire: async () => { throw Object.assign(new Error('acquire boom'), { status: 502 }); } },
    ),
    /acquire boom/,
  );
});

// ---------------------------------------------------------------------------
//  O4 — token lifecycle: token_type gates refreshability, expires_at gates
//  proactive refresh; reactive-401-once for refreshable (OAuth) tokens.
// ---------------------------------------------------------------------------

test('O4 isTokenRefreshable: only a normalized "api_key" is non-refreshable; any casing of bearer / other → OAuth', () => {
  // api_key (fixed value) — normalized exact match, incl. surrounding space / case
  assert.equal(isTokenRefreshable({ token_type: 'api_key' }), false);
  assert.equal(isTokenRefreshable({ token_type: ' API_KEY ' }), false);
  // OAuth — both casings of bearer, never matched by a fragile "bearer" test
  assert.equal(isTokenRefreshable({ token_type: 'Bearer' }), true);
  assert.equal(isTokenRefreshable({ token_type: 'bearer' }), true);
  // anything unexpected, or a missing token_type, defaults to refreshable OAuth (GitHub)
  assert.equal(isTokenRefreshable({ token_type: 'something-else' }), true);
  assert.equal(isTokenRefreshable({}), true);
  assert.equal(isTokenRefreshable(null), false);
});

test('O4 isTokenNearExpiry: near/expired vs comfortable vs no-expiry', () => {
  const now = 1_000_000_000_000;
  assert.equal(isTokenNearExpiry({ expires_at: now + 5_000 }, now, 60_000), true); // within skew
  assert.equal(isTokenNearExpiry({ expires_at: now + 3_600_000 }, now, 60_000), false); // 1h out
  assert.equal(isTokenNearExpiry({}, now, 60_000), false); // no expiry → not proactive
  // epoch-seconds form is normalized to ms
  assert.equal(isTokenNearExpiry({ expires_at: Math.floor((now + 5_000) / 1000) }, now, 60_000), true);
});

test('O4 invokeDirect: near-expiry OAuth token → proactive refresh BEFORE the send', async () => {
  const now = 2_000_000_000_000;
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  const acquired = [];
  const saved = [];
  const out = await invokeDirect(
    {
      orgId: 'org-1',
      connection: { id: 'conn-1', applicationId: 'app-1', slug: 'gmail' },
      actionSlug: 'gmail-messages/get',
      params: { id: 'm1' },
      catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'Bearer', access_token: 'OLD', expires_at: now + 1_000 },
    },
    {
      fetchImpl: impl,
      now: () => now,
      acquire: async (oid, cid) => { acquired.push([oid, cid]); return { credential_mode: 'direct', token_type: 'Bearer', access_token: 'NEW', expires_at: now + 3_600_000 }; },
      saveCache: (cid, cred) => saved.push([cid, cred.access_token]),
      audit: quietAudit,
    },
  );
  assert.deepEqual(acquired, [['org-1', 'conn-1']], 'should refresh exactly once, before sending');
  assert.deepEqual(saved, [['conn-1', 'NEW']], 'refreshed token must be re-saved locally');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer NEW', 'send must use the refreshed token');
  assert.equal(out.status_code, 200);
});

// D-1 — an EXPIRED cached credential whose proactive refresh fails must not be
// sent with stale values (Shopee answers 200 + "Invalid timestamp.", so the
// reactive-401 backstop never fires). Near-expiry-but-valid keeps the old
// warn-and-proceed behaviour.
const SHOPEE_GET = {
  toolkit: 'shopee-shop',
  action: 'get_shop_info',
  method: 'GET',
  url_template: 'https://partner.shopeemobile.com/api/v2/shop/get_shop_info?partner_id={partner_id}&timestamp={timestamp}&sign={sign_shop}&shop_id={shop_id}',
  input_schema: '',
};
const expiredShopeeCred = (now) => ({
  credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD', expires_at: now - 1_000,
  url_placeholders: { partner_id: '1', shop_id: '2', timestamp: '1700000000', sign_shop: 'STALE' },
});

async function invokeExpiredWithAcquireError(acquireErr, extra = {}) {
  const now = 2_000_000_000_000;
  const { impl, calls } = fakeFetch({ status: 200, body: { error: 'error_param', message: 'Invalid timestamp.' } });
  const cleared = [];
  const warned = [];
  let thrown;
  try {
    await invokeDirect(
      {
        orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'app-1', slug: 'shopee' },
        actionSlug: 'shopee-shop/get_shop_info', params: {}, catalog: [SHOPEE_GET],
        credential: expiredShopeeCred(now), ...extra,
      },
      {
        fetchImpl: impl, now: () => now, audit: quietAudit,
        acquire: async () => { throw acquireErr; },
        clearCache: (cid) => cleared.push(cid),
        warn: (m) => warned.push(m),
      },
    );
  } catch (e) { thrown = e; }
  return { thrown, calls, cleared, warned };
}

test('D-1 isTokenExpired: only a passed expires_at counts (no skew); no expiry → false', () => {
  const now = 2_000_000_000_000;
  assert.equal(isTokenExpired({ expires_at: now - 1 }, now), true);
  assert.equal(isTokenExpired({ expires_at: now }, now), true);
  assert.equal(isTokenExpired({ expires_at: now + 5_000 }, now), false);
  assert.equal(isTokenExpired({}, now), false);
  assert.equal(isTokenExpired(null, now), false);
});

test('D-1 invokeDirect: expired credential + Acquire 404 → connection_not_found, cache cleared, nothing sent', async () => {
  const err = coreErr(404, 'connection not found');
  const { thrown, calls, cleared, warned } = await invokeExpiredWithAcquireError(err);
  assert.ok(thrown, 'the call must fail instead of sending stale sign_*/timestamp');
  assert.equal(thrown.status, 404);
  assert.equal(thrown.code, 'connection_not_found');
  assert.equal(thrown.sent, false);
  assert.equal(thrown.cause, err, 'the Acquire error is passed through');
  assert.match(thrown.message, /reconnect/);
  assert.match(thrown.message, /connection not found/);
  assert.equal(calls.length, 0, 'nothing reaches the provider');
  assert.deepEqual(cleared, ['conn-1'], 'a gone connection drops its local cache');
  assert.equal(warned.length, 1, 'the refresh failure is still logged');
});

// Error shapes as client.js builds them from cws-core's Acquire route: status
// from the HTTP answer, message = the problem `detail` (cws-core forwards the
// cws-connect RPC error text, "<connect code>: <message>"), body = the D8 error
// envelope { error: { title, status, detail, code? }, request_id, server_time }.
// A 4xx carries `code` only when cws-connect set a business code; cws-core
// stamps every code-less 5xx with SYS_INTERNAL (SYS_TIMEOUT for 504).
const coreErr = (status, detail, code) => Object.assign(new Error(detail), {
  status,
  body: {
    error: { title: 'x', status, detail, ...(code ? { code } : {}) },
    request_id: 'req-1', server_time: '2026-11-23T00:00:00Z',
  },
});

test('D-1 invokeDirect: expired credential + Acquire 412 "not in a usable state" → connection_needs_reauth, cache kept', async () => {
  const err = coreErr(412, 'failed_precondition: connection is not in a usable state');
  const { thrown, calls, cleared } = await invokeExpiredWithAcquireError(err);
  assert.equal(thrown.code, 'connection_needs_reauth');
  assert.equal(thrown.status, 412);
  assert.match(thrown.message, /re-authorize/);
  assert.equal(thrown.cause, err);
  assert.equal(calls.length, 0);
  assert.deepEqual(cleared, [], 'only a 404 clears the cache');
});

test('D-1 invokeDirect: expired credential + Acquire 403 (Agent authorization removed) → connection_not_authorized, cache kept', async () => {
  const err = coreErr(403, 'permission_denied: not authorized for this connection');
  const { thrown, calls, cleared } = await invokeExpiredWithAcquireError(err);
  assert.equal(thrown.code, 'connection_not_authorized');
  assert.equal(thrown.status, 403);
  assert.match(thrown.message, /ask the connection owner to authorize this Agent/);
  assert.doesNotMatch(thrown.message, /reconnect this app/, '403 has its own hint, not the 404 one');
  assert.equal(calls.length, 0);
  assert.deepEqual(cleared, []);
});

test('D-1 invokeDirect: expired credential + plugin-mapped upgrade error → passed through unchanged (CONNECT_CLIENT_UPGRADE_REQUIRED)', async () => {
  const upgrade = Object.assign(new Error('upgrade the openmax plugin'), { status: 426, code: 'CONNECT_CLIENT_UPGRADE_REQUIRED', sent: false });
  const { thrown, calls, cleared } = await invokeExpiredWithAcquireError(upgrade);
  assert.equal(thrown, upgrade, 'the already-actionable error is surfaced as-is');
  assert.equal(calls.length, 0);
  assert.deepEqual(cleared, []);
});

test('D-1 invokeDirect: expired credential + Acquire 5xx / no HTTP answer → transient credential_refresh_unavailable', async () => {
  for (const [err, status] of [
    [coreErr(502, 'The service is temporarily unavailable.', 'SYS_INTERNAL'), 502],
    [coreErr(500, 'An internal error occurred.', 'SYS_INTERNAL'), 500],
    [coreErr(504, 'The request timed out.', 'SYS_TIMEOUT'), 504],
    [Object.assign(new Error('timed out'), { code: 'REQUEST_TIMEOUT' }), 503],
    [new TypeError('fetch failed'), 503],
  ]) {
    const { thrown, calls, cleared } = await invokeExpiredWithAcquireError(err);
    assert.equal(thrown.code, 'credential_refresh_unavailable');
    assert.equal(thrown.status, status);
    assert.match(thrown.message, /retry later/);
    assert.equal(thrown.cause, err);
    assert.equal(calls.length, 0);
    assert.deepEqual(cleared, []);
  }
});

test('D-1 expiredCredentialRefreshError: an upstream business code is kept as-is; other 4xx → credential_refresh_failed', () => {
  const coded = expiredCredentialRefreshError(coreErr(412, 'failed_precondition: whatever', 'CONNECT_SOMETHING_NEW'), 'c');
  assert.equal(coded.code, 'CONNECT_SOMETHING_NEW');
  assert.equal(coded.status, 412);
  const coded5xx = expiredCredentialRefreshError(coreErr(503, 'unavailable', 'CONNECT_FILE_UPLOAD_SLOT_UNAVAILABLE'), 'c');
  assert.equal(coded5xx.code, 'CONNECT_FILE_UPLOAD_SLOT_UNAVAILABLE');
  const other412 = expiredCredentialRefreshError(coreErr(412, 'failed_precondition: application is not configured'), 'c');
  assert.equal(other412.code, 'credential_refresh_failed', 'a 412 that is not the usability guard is not called reauth');
  assert.equal(other412.status, 412);
  const notFound = expiredCredentialRefreshError(coreErr(404, 'connection not found'), 'c');
  assert.equal(notFound.code, 'connection_not_found');
  // cws-core also answers 404 for an Agent unbound from a personal connection.
  assert.match(notFound.message, /no longer authorized/);
  const serverReauthWord = expiredCredentialRefreshError(coreErr(500, 'reauth backend down', 'SYS_INTERNAL'), 'c');
  assert.equal(serverReauthWord.code, 'credential_refresh_unavailable', 'a 5xx stays transient whatever its text');
  const systemCode = expiredCredentialRefreshError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'c');
  assert.equal(systemCode.code, 'credential_refresh_unavailable', 'a Node system error code is not an upstream code');
});

test('D-1 invokeDirect: NEAR-expiry (still valid) credential + failing refresh → warn and proceed as before', async () => {
  const now = 2_000_000_000_000;
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  const warned = [];
  const out = await invokeDirect(
    {
      orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'app-1', slug: 'gmail' },
      actionSlug: 'gmail-messages/get', params: { id: 'm1' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'Bearer', access_token: 'OLD', expires_at: now + 1_000 },
    },
    {
      fetchImpl: impl, now: () => now, audit: quietAudit,
      acquire: async () => { throw Object.assign(new Error('gone'), { status: 404 }); },
      clearCache: () => assert.fail('a still-valid token must not clear the cache'),
      warn: (m) => warned.push(m),
    },
  );
  assert.equal(out.status_code, 200);
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer OLD');
  assert.equal(warned.length, 1);
});

test('O4 invokeDirect: a comfortable OAuth token is NOT refreshed', async () => {
  const now = 2_000_000_000_000;
  const { impl } = fakeFetch({ status: 200, body: {} });
  let acquires = 0;
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'Bearer', access_token: 'T', expires_at: now + 3_600_000 },
    },
    { fetchImpl: impl, now: () => now, acquire: async () => { acquires++; return {}; }, audit: quietAudit },
  );
  assert.equal(acquires, 0);
});

test('O4 invokeDirect: provider 401 on OAuth → reactive refresh ONCE, retry, succeed', async () => {
  const { impl, calls } = fakeFetch([
    { status: 401, body: { error: 'expired' } },
    { status: 200, body: { ok: true } },
  ]);
  let acquires = 0;
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'Bearer', access_token: 'OLD' },
    },
    {
      fetchImpl: impl,
      acquire: async () => { acquires++; return { credential_mode: 'direct', token_type: 'Bearer', access_token: 'NEW' }; },
      audit: quietAudit,
    },
  );
  assert.equal(acquires, 1, 'reactive refresh must happen exactly once');
  assert.equal(calls.length, 2, 'one retry after refresh');
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer NEW');
  assert.equal(out.status_code, 200);
});

test('O4 invokeDirect: still 401 after the single reactive refresh → surfaced, no loop', async () => {
  const { impl, calls } = fakeFetch([
    { status: 401, body: { error: 'e1' } },
    { status: 401, body: { error: 'e2' } },
  ]);
  let acquires = 0;
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'Bearer', access_token: 'OLD' },
    },
    { fetchImpl: impl, acquire: async () => { acquires++; return { access_token: 'NEW', token_type: 'Bearer', credential_mode: 'direct' }; }, audit: quietAudit },
  );
  assert.equal(acquires, 1, 'must NOT refresh more than once (no loop)');
  assert.equal(calls.length, 2, 'exactly the original + one retry');
  assert.equal(out.status_code, 401, 'the second 401 is surfaced to the caller');
});

test('O4 invokeDirect: no-expiry OAuth (GitHub-style) → NO proactive refresh on a normal call', async () => {
  const { impl } = fakeFetch({ status: 200, body: {} });
  let acquires = 0;
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'TOK' }, // no expires_at
    },
    { fetchImpl: impl, acquire: async () => { acquires++; return {}; }, audit: quietAudit },
  );
  assert.equal(acquires, 0, 'a token with no expires_at is never proactively refreshed');
});

test('O4 invokeDirect: no-expiry OAuth + provider 401 → reactive refresh ONCE (backstop)', async () => {
  const { impl, calls } = fakeFetch([
    { status: 401, body: { error: 'expired' } },
    { status: 200, body: { ok: true } },
  ]);
  let acquires = 0;
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD' }, // no expires_at (GitHub-style)
    },
    {
      fetchImpl: impl,
      acquire: async () => { acquires++; return { credential_mode: 'direct', token_type: 'bearer', access_token: 'NEW' }; },
      audit: quietAudit,
    },
  );
  assert.equal(acquires, 1, 'the reactive-401 backstop refreshes a no-expiry OAuth token once');
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer NEW');
  assert.equal(out.status_code, 200);
});

test('O4 invokeDirect: api_key (token_type "api_key") → NEVER refreshed, 401 surfaced', async () => {
  const { impl, calls } = fakeFetch({ status: 401, body: { error: 'bad key' } });
  let acquires = 0;
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'api_key', access_token: 'KEY' },
    },
    { fetchImpl: impl, acquire: async () => { acquires++; return {}; }, audit: quietAudit },
  );
  assert.equal(acquires, 0, 'api_key has no refresh flow — neither proactive nor reactive');
  assert.equal(calls.length, 1, 'no retry for an api_key 401');
  assert.equal(out.status_code, 401, 'the api_key 401 is surfaced to the user');
});

test('O4 invokeDirect: api_key with a near-expiry expires_at is still NOT proactively refreshed', async () => {
  const now = 2_000_000_000_000;
  const { impl } = fakeFetch({ status: 200, body: {} });
  let acquires = 0;
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/get',
      params: { id: 'm' }, catalog: [GMAIL_GET],
      credential: { credential_mode: 'direct', token_type: 'api_key', access_token: 'KEY', expires_at: now + 1_000 },
    },
    { fetchImpl: impl, now: () => now, acquire: async () => { acquires++; return {}; }, audit: quietAudit },
  );
  assert.equal(acquires, 0, 'token_type gates refreshability even when expires_at says "near"');
});

test('O1/O4 invokeDirect: a self-hosted connector resolves {base_url} from the credential url_placeholders', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { jobs: [] } });
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'jenkins/jobs',
      params: { tree: 'jobs' }, catalog: [JENKINS_JOBS],
      credential: { credential_mode: 'direct', token_type: 'api_key', access_token: 'KEY', url_placeholders: { base_url: 'https://jenkins.example.com' } },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].url, 'https://jenkins.example.com/api/json?tree=jobs', 'base_url must come from the credential and be substituted verbatim');
  assert.equal(out.status_code, 200);
});

test('O1/O4 invokeDirect: a direct connection with no url_placeholders for {base_url} → 422, never sends', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  await assert.rejects(
    () => invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'jenkins/jobs',
        params: { tree: 'jobs' }, catalog: [JENKINS_JOBS],
        credential: { credential_mode: 'direct', token_type: 'api_key', access_token: 'KEY' }, // no url_placeholders
      },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 422 && /base_url/.test(e.message),
  );
  assert.equal(calls.length, 0, 'no request may be sent with an unresolved {base_url}');
});

test('O4 invokeDirect: unknown action → 404 before any send', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  await assert.rejects(
    () => invokeDirect(
      { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'nope/missing', params: {}, catalog: [GMAIL_GET], credential: { credential_mode: 'direct', access_token: 'T' } },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 404,
  );
  assert.equal(calls.length, 0, 'no HTTP call for an unresolved action');
});

test('O4 invokeDirect: params failing input_schema → 400 before any send', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  await assert.rejects(
    () => invokeDirect(
      { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/send', params: {}, catalog: [GMAIL_SEND], credential: { credential_mode: 'direct', access_token: 'T' } },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 400,
  );
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
//  Bug 4 — binary-safe response passthrough (base64 + body_encoding), with
//  text/JSON responses unchanged.
// ---------------------------------------------------------------------------

// A fetch double that streams RAW bytes (a Buffer/Uint8Array) verbatim, so a
// non-utf8 binary body reaches sendDirect exactly as the provider sent it.
function fakeBinaryFetch({ status = 200, bytes, contentType }) {
  const chunk = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const headers = new Map();
  if (contentType !== undefined) headers.set('content-type', contentType);
  const impl = async () => ({
    status,
    headers,
    body: new ReadableStream({ start(c) { c.enqueue(chunk); c.close(); } }),
    text: async () => { throw new Error('text() must not be used for a binary body'); },
  });
  return { impl };
}

test('Bug4 sendDirect: a binary (non-utf8) body round-trips losslessly via base64 + body_encoding', async () => {
  // "%PDF-1.4\n" followed by bytes that are INVALID as utf8 (0xFF, 0xFE, 0x00, 0x80).
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'ascii'), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28])]);
  const { impl } = fakeBinaryFetch({ status: 200, bytes: pdf, contentType: 'application/pdf' });
  const out = await sendDirect({ url: 'https://x/y', method: 'GET', headers: {} }, { fetchImpl: impl });
  assert.equal(out.status_code, 200);
  assert.equal(out.body_encoding, 'base64', 'a binary body must be flagged as base64');
  // Lossless round-trip: decoding the base64 reproduces the ORIGINAL bytes exactly.
  const decoded = Buffer.from(out.body, 'base64');
  assert.ok(decoded.equals(pdf), 'base64 body must decode back to the exact original bytes');
  // Mutation-sanity: the OLD .toString('utf8') path would have corrupted these
  // bytes into U+FFFD — so a utf8 decode of the original CANNOT reproduce them.
  const viaUtf8 = Buffer.from(pdf.toString('utf8'), 'utf8');
  assert.ok(!viaUtf8.equals(pdf), 'guard: utf8 decoding is lossy for this body (old behavior would corrupt it)');
});

test('Bug4 sendDirect: octet-stream (unknown binary) is base64-encoded, not utf8-decoded', async () => {
  const raw = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x81]);
  const { impl } = fakeBinaryFetch({ status: 200, bytes: raw, contentType: 'application/octet-stream' });
  const out = await sendDirect({ url: 'https://x/y', method: 'GET', headers: {} }, { fetchImpl: impl });
  assert.equal(out.body_encoding, 'base64');
  assert.ok(Buffer.from(out.body, 'base64').equals(raw), 'octet-stream bytes must round-trip losslessly');
});

test('Bug4 sendDirect: a JSON response is UNCHANGED (parsed, no body_encoding field)', async () => {
  const { impl } = fakeFetch({ status: 200, body: { messages: [{ id: '1' }] } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.deepEqual(out.body, { messages: [{ id: '1' }] });
  assert.ok(!('body_encoding' in out), 'text/JSON responses must NOT carry a body_encoding discriminator');
  assert.deepEqual(Object.keys(out).sort(), ['body', 'headers', 'status_code'], 'response shape unchanged for JSON');
});

test('Bug4 sendDirect: a text/plain response is UNCHANGED (raw string, no body_encoding)', async () => {
  const { impl } = fakeFetch({ status: 200, body: 'plain text', headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'T'), { fetchImpl: impl });
  assert.equal(out.body, 'plain text');
  assert.ok(!('body_encoding' in out), 'text responses must NOT carry a body_encoding discriminator');
});

test('Bug4 sendDirect: an *+json content-type is treated as textual (parsed, no body_encoding)', async () => {
  const { impl } = fakeFetch({ status: 200, body: { '@context': 'x' }, headers: { 'content-type': 'application/ld+json' } });
  const out = await sendDirect(assembleRequest(GMAIL_GET, { id: '1' }, 'T'), { fetchImpl: impl });
  assert.deepEqual(out.body, { '@context': 'x' });
  assert.ok(!('body_encoding' in out));
});

test('Bug4 sendDirect: a body with NO content-type defaults to textual (prior shape preserved)', async () => {
  const raw = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
  const { impl } = fakeBinaryFetch({ status: 200, bytes: raw, contentType: undefined });
  const out = await sendDirect({ url: 'https://x/y', method: 'GET', headers: {} }, { fetchImpl: impl });
  assert.deepEqual(out.body, { ok: true });
  assert.ok(!('body_encoding' in out), 'a missing content-type must not switch to base64');
});

// ---------------------------------------------------------------------------
//  Bug 1 — a path-param value containing "/" is path-safe encoded (keeps "/"),
//  while a QUERY value containing "/" is still fully percent-encoded.
// ---------------------------------------------------------------------------

const PEOPLE_GET = {
  toolkit: 'google-people', action: 'get', method: 'GET',
  url_template: 'https://people.googleapis.com/v1/{resourceName}?personFields={fields}',
  input_schema: '',
};

test('Bug1 assembleRequest: a path param with "/" stays "/" (people/me → /v1/people/me, NOT people%2Fme)', () => {
  const req = assembleRequest(PEOPLE_GET, { resourceName: 'people/me', fields: 'names' }, 'TOK');
  assert.ok(req.url.includes('/v1/people/me'), `path "/" must be preserved: ${req.url}`);
  assert.ok(!req.url.includes('people%2Fme'), 'the path separator must NOT be percent-encoded');
  assert.equal(req.url, 'https://people.googleapis.com/v1/people/me?personFields=names');
});

test('Bug1 assembleRequest: other unsafe chars in a path value ARE still escaped (only "/" preserved)', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: 'https://host/v1/{name}', input_schema: '' };
  const req = assembleRequest(def, { name: 'a b/c?d#e' }, 'T');
  // space→%20, ?→%3F, #→%23 all still escaped; only "/" survives.
  assert.equal(req.url, 'https://host/v1/a%20b/c%3Fd%23e');
});

test('Bug1 assembleRequest: a QUERY value containing "/" is STILL fully percent-encoded (query untouched)', () => {
  const req = assembleRequest(PEOPLE_GET, { resourceName: 'people/me', fields: 'names/primary' }, 'TOK');
  assert.ok(req.url.includes('personFields=names%2Fprimary'), `query "/" must be percent-encoded: ${req.url}`);
  assert.ok(!req.url.includes('personFields=names/primary'), 'query encoding must not preserve "/"');
});

test('Bug1 assembleRequest: a QUERY value with other special chars is still percent-encoded', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: 'https://host/x?q={q}', input_schema: '' };
  const req = assembleRequest(def, { q: 'a b&c=d/e' }, 'T');
  assert.equal(req.url, 'https://host/x?q=a%20b%26c%3Dd%2Fe');
});

test('Bug1 invokeDirect: a "/"-bearing path param reaches the wire un-encoded (end-to-end)', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'google-people/get',
      params: { resourceName: 'people/me', fields: 'names' }, catalog: [PEOPLE_GET],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].url, 'https://people.googleapis.com/v1/people/me?personFields=names');
});

// ---------------------------------------------------------------------------
//  Bug 1 SECURITY — a path value must not be able to path-traverse OUT of the
//  catalog-declared URL. Keeping "/" literal (Bug1) means a caller value like
//  "a/../../admin" would otherwise be resolved UP and OUT of the declared path
//  by the URL/HTTP client, reaching an adjacent, undeclared provider endpoint
//  with the connection's credential. A "." / ".." segment is rejected (400).
// ---------------------------------------------------------------------------

test('Bug1-SEC assembleRequest: a "." / ".." path-traversal value is REJECTED (400), no URL is built', () => {
  for (const bad of ['a/../../admin', '..', '.', '../x', 'a/..', 'a/../b', '../../etc/passwd', 'x/./y', 'a/../b/../c']) {
    assert.throws(
      () => assembleRequest(PEOPLE_GET, { resourceName: bad, fields: 'names' }, 'TOK'),
      (e) => e.status === 400 && /navigation is not allowed|illegal path segment/i.test(e.message),
      `traversal value ${JSON.stringify(bad)} must be rejected with 400`,
    );
  }
});

test('Bug1-SEC assembleRequest: legit names that merely CONTAIN dots are untouched (file.txt, "...", ".hidden", a.b)', () => {
  for (const ok of ['file.txt', '...', '....', '.hidden', 'a.b', 'v1.2', 'people/me.json']) {
    const req = assembleRequest(PEOPLE_GET, { resourceName: ok, fields: 'n' }, 'T');
    assert.ok(req.url.includes(`/v1/${ok}`), `${JSON.stringify(ok)} must pass through unescaped: ${req.url}`);
    // and it must not have collapsed under URL normalization either
    assert.equal(new URL(req.url).pathname, `/v1/${ok}`);
  }
});

test('Bug1-SEC assembleRequest: a raw percent-encoded dot value is DATA (its "%" is re-encoded → inert, cannot navigate)', () => {
  const req = assembleRequest(PEOPLE_GET, { resourceName: 'a/%2e%2e/b', fields: 'n' }, 'T');
  assert.ok(req.url.includes('/v1/a/%252e%252e/b'), `raw "%" must be re-encoded: ${req.url}`);
  assert.equal(new URL(req.url).pathname, '/v1/a/%252e%252e/b', 'must not climb under URL normalization');
});

// Real WIRE-LEVEL regression: assert on the path a REAL http server RECEIVES —
// a string assertion on assembleRequest's URL is INSUFFICIENT because the escape
// only materializes when fetch/URL normalizes the string before it hits the socket.
test('Bug1-SEC WIRE: a legit "/"-path reaches a real server un-escaped; the OLD encoding WOULD climb; the fix rejects it', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const DEF = { toolkit: 't', action: 'get', method: 'GET', url_template: `${base}/v1/{resourceName}`, input_schema: '' };
  const cred = { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' };
  try {
    // (a) legit slash → the REAL server receives the full, un-escaped path.
    await invokeDirect(
      { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/get', params: { resourceName: 'people/me' }, catalog: [DEF], credential: cred },
      { audit: quietAudit }, // default (real) global fetch
    );
    assert.equal(received.at(-1), '/v1/people/me', `real server must receive the un-escaped path, got ${received.at(-1)}`);

    // (b) DEMONSTRATE the vulnerability is real: the OLD encoder's output string,
    //     sent verbatim over the real wire, climbs OUT to "/admin".
    const oldEncoderOutput = encodeURIComponent('a/../../admin').replace(/%2F/gi, '/'); // == "a/../../admin"
    received.length = 0;
    await fetch(`${base}/v1/${oldEncoderOutput}`);
    assert.equal(received.at(-1), '/admin', 'guard: the OLD encoding really does escape to /admin on the wire');

    // (c) THE FIX: the traversal value is rejected before any request — the
    //     provider is NEVER hit.
    received.length = 0;
    await assert.rejects(
      invokeDirect(
        { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/get', params: { resourceName: 'a/../../admin' }, catalog: [DEF], credential: cred },
        { audit: quietAudit },
      ),
      (e) => e.status === 400 && /navigation is not allowed|illegal path segment/i.test(e.message),
    );
    assert.equal(received.length, 0, 'a traversal value must produce NO request to the provider');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
//  Bug 1 SECURITY R2 — an AUTHORITY (hostname) placeholder must not let a
//  caller move the credentialed request to a host of their choosing. Path
//  placeholders before "?" used to ALL get pathname treatment (keep "/"), so a
//  placeholder inside the authority — "https://{tenant}.provider.example/…" —
//  let "tenant=attacker.example/x" assemble to
//  "https://attacker.example/x.provider.example/…", host = "attacker.example",
//  with the Authorization header attached. Authority placeholders are now
//  classified separately and strict-validated.
// ---------------------------------------------------------------------------

const TENANT_HOST = {
  toolkit: 't', action: 'get', method: 'GET',
  url_template: 'https://{tenant}.provider.example/v1/items', input_schema: '',
};

test('Bug1-SEC-R2 assembleRequest: an authority value that could change the host is REJECTED (400), host unchanged', () => {
  for (const bad of ['attacker.example/x', 'a/../b', 'evil\\x', 'u@evil', 'x?y', 'x#y', 'a%2f b', 'a b']) {
    assert.throws(
      () => assembleRequest(TENANT_HOST, { tenant: bad }, 'TOK'),
      (e) => e.status === 400 && /authority/i.test(e.message),
      `authority value ${JSON.stringify(bad)} must be rejected with 400`,
    );
  }
});

test('Bug1-SEC-R2 assembleRequest: the reported attack — tenant="attacker.example/x" cannot repoint the host', () => {
  // Guard: the OLD path encoding would have kept "/" and let the host become attacker.example.
  const oldEncoded = 'attacker.example/x'; // encodePathValue(old) preserved "/"
  assert.equal(new URL(`https://${oldEncoded}.provider.example/v1/items`).host, 'attacker.example',
    'guard: the pre-fix assembly really did repoint the host');
  // Fix: it is rejected before a URL is ever built.
  assert.throws(
    () => assembleRequest(TENANT_HOST, { tenant: 'attacker.example/x' }, 'TOK'),
    (e) => e.status === 400 && /authority/i.test(e.message),
  );
});

test('Bug1-SEC-R2 assembleRequest: a legit authority token passes and stays inside the template domain', () => {
  for (const [tenant, host] of [['acme', 'acme.provider.example'], ['acme-corp', 'acme-corp.provider.example'], ['a.b', 'a.b.provider.example']]) {
    const req = assembleRequest(TENANT_HOST, { tenant }, 'TOK');
    assert.equal(new URL(req.url).host, host, `tenant ${JSON.stringify(tenant)} → host ${host}, got ${req.url}`);
    assert.equal(req.headers.Authorization, 'Bearer TOK');
  }
});

test('Bug1-SEC-R2 assembleRequest: authority + pathname placeholders coexist — path "/" preserved, host from the authority token only', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: 'https://{tenant}.provider.example/v1/{resourceName}', input_schema: '' };
  const req = assembleRequest(def, { tenant: 'acme', resourceName: 'people/me' }, 'TOK');
  assert.equal(new URL(req.url).host, 'acme.provider.example');
  assert.equal(new URL(req.url).pathname, '/v1/people/me', 'pathname "/" must still be preserved');
  // a "/" smuggled into the AUTHORITY slot is still rejected even when a path placeholder is present
  assert.throws(() => assembleRequest(def, { tenant: 'attacker.example/x', resourceName: 'people/me' }, 'TOK'),
    (e) => e.status === 400 && /authority/i.test(e.message));
});

test('Bug1-SEC-R2 assembleRequest: a connection-owned {base_url} (verbatim) reveals the authority; a caller pathname param after it still keeps "/"', () => {
  const def = { toolkit: 't', action: 'a', method: 'GET', url_template: '{base_url}/api/{resourceName}', input_schema: '' };
  const req = assembleRequest(def, { resourceName: 'people/me' }, 'TOK', { base_url: 'https://jenkins.example.com' });
  assert.equal(new URL(req.url).host, 'jenkins.example.com');
  assert.equal(new URL(req.url).pathname, '/api/people/me');
});

test('Bug1-SEC-R2 WIRE: a malicious authority value emits NO request to a real server; a connection-provided host:port reaches it, a caller-only one is refused', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ host: req.headers.host, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const hostport = `127.0.0.1:${server.address().port}`;
  const cred = { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' };
  // {hostport} is an AUTHORITY placeholder (before the first "/"); a legit host:port must pass verbatim.
  const DEF = { toolkit: 't', action: 'get', method: 'GET', url_template: 'http://{hostport}/v1/{resourceName}', input_schema: '' };
  try {
    // connection-provided host:port + legit "/"-bearing pathname → reaches the real server intact
    await invokeDirect(
      { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/get', params: { resourceName: 'people/me' }, catalog: [DEF], credential: { ...cred, url_placeholders: { hostport } } },
      { audit: quietAudit },
    );
    assert.equal(received.at(-1).url, '/v1/people/me', `real server must receive the un-escaped path, got ${received.at(-1) && received.at(-1).url}`);
    assert.equal(received.at(-1).host, hostport, 'the host:port authority value must survive verbatim');

    // the same host:port supplied only by the caller (no connection value, no
    // static host rule) → refused before any request
    const n0 = received.length;
    await assert.rejects(
      invokeDirect(
        { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/get', params: { hostport, resourceName: 'people/me' }, catalog: [DEF], credential: cred },
        { audit: quietAudit },
      ),
      (e) => e.status === 403,
    );
    assert.equal(received.length, n0, 'a caller-only host must produce NO request');

    // malicious authority value → rejected before any request; the server is NEVER hit
    const before = received.length;
    await assert.rejects(
      invokeDirect(
        { orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/get', params: { hostport: `evil.example/x`, resourceName: 'people/me' }, catalog: [DEF], credential: cred },
        { audit: quietAudit },
      ),
      (e) => e.status === 400 && /authority/i.test(e.message),
    );
    assert.equal(received.length, before, 'a host-changing authority value must produce NO request');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
//  Bug 2 — generic caller query passthrough. A namespaced `params._query`
//  object is appended to the already-assembled query string (QUERY-ONLY: it can
//  never touch scheme/host/path), then marked consumed so it never leaks into
//  the body. Absent `_query` → byte-for-byte identical URL to before.
// ---------------------------------------------------------------------------

const NOQUERY_GET = {
  toolkit: 't', action: 'get', method: 'GET',
  url_template: 'https://host.example/x', input_schema: '',
};

test('Bug2 assembleRequest: _query appends onto an existing template query with "&"', () => {
  // GMAIL_GET already has ?format={format}; _query must append with "&".
  const req = assembleRequest(GMAIL_GET, { id: 'x', format: 'full', _query: { fields: 'a,b' } }, 'TOK');
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/x?format=full&fields=a%2Cb');
});

test('Bug2 assembleRequest: _query appends with "?" when the template had no query', () => {
  const req = assembleRequest(NOQUERY_GET, { _query: { a: '1' } }, 'TOK');
  assert.equal(req.url, 'https://host.example/x?a=1');
});

test('Bug2 assembleRequest: multiple _query keys append in order', () => {
  const req = assembleRequest(NOQUERY_GET, { _query: { a: '1', b: '2', c: '3' } }, 'TOK');
  assert.equal(req.url, 'https://host.example/x?a=1&b=2&c=3');
});

test('Bug2 assembleRequest: _query keys AND values are percent-encoded', () => {
  const req = assembleRequest(NOQUERY_GET, { _query: { 'x y': 'a b&c=d/e' } }, 'TOK');
  assert.equal(req.url, 'https://host.example/x?x%20y=a%20b%26c%3Dd%2Fe');
});

test('Bug2 assembleRequest: an Array _query value → one repeated k=<enc> pair per element', () => {
  const req = assembleRequest(NOQUERY_GET, { _query: { ids: ['1', '2', 'a/b'] } }, 'TOK');
  assert.equal(req.url, 'https://host.example/x?ids=1&ids=2&ids=a%2Fb');
});

test('Bug2 assembleRequest: _query is QUERY-ONLY — it cannot alter scheme/host/path', () => {
  // Values that WOULD repoint host/path if mishandled are inert: they are
  // percent-encoded into the query section only.
  const req = assembleRequest(NOQUERY_GET, { _query: { evil: 'https://attacker.example/../../admin' } }, 'TOK');
  const u = new URL(req.url);
  assert.equal(u.protocol, 'https:');
  assert.equal(u.host, 'host.example');
  assert.equal(u.pathname, '/x');
  assert.equal(u.searchParams.get('evil'), 'https://attacker.example/../../admin');
});

test('Bug2 assembleRequest: _query does NOT leak into the request body (POST)', () => {
  // GMAIL_SEND is a POST with no template query; _query rides the URL, `raw` is
  // the sole body field, and `_query` must never appear in the body.
  const req = assembleRequest(GMAIL_SEND, { raw: 'BASE64', _query: { fields: 'id' } }, 'TOK');
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send?fields=id');
  assert.deepEqual(req.body, { raw: 'BASE64' });
  assert.ok(!('_query' in req.body), '_query must never appear in the body');
});

test('Bug2 assembleRequest: absent _query → byte-for-byte identical URL to before', () => {
  const withoutKey = assembleRequest(GMAIL_GET, { id: 'x', format: 'full' }, 'TOK');
  const withUndef = assembleRequest(GMAIL_GET, { id: 'x', format: 'full', _query: undefined }, 'TOK');
  const withNull = assembleRequest(GMAIL_GET, { id: 'x', format: 'full', _query: null }, 'TOK');
  const baseline = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/x?format=full';
  assert.equal(withoutKey.url, baseline);
  assert.equal(withUndef.url, baseline);
  assert.equal(withNull.url, baseline);
});

test('Bug2 assembleRequest: _query is appended BEFORE an auth_injection query pair (both survive)', () => {
  const req = assembleRequest(
    NOQUERY_GET, { _query: { fields: 'id' } }, 'TOK', {}, 'api_key',
    { location: 'query', name: 'api_key', value_template: '{token}' },
  );
  assert.equal(req.url, 'https://host.example/x?fields=id&api_key=TOK');
});

test('Bug2 invokeDirect: _query reaches the wire and is absent from the POST body (end-to-end)', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'gmail-messages/send',
      params: { raw: 'B64', _query: { uploadType: 'media' } }, catalog: [GMAIL_SEND],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' },
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send?uploadType=media');
  assert.equal(calls[0].opts.body, JSON.stringify({ raw: 'B64' }), 'the body must carry only real body fields, never _query');
});

// ---------------------------------------------------------------------------
//  Bug 3 — generic, SSRF-safe download branch. `params._download = { url }`
//  GETs raw bytes from a caller-supplied provider URI, but ONLY when the URL is
//  https AND its host is within the SAME provider as the invoked action/
//  connection (derived from the trusted action url_template host / base_url
//  host). Rejected targets emit NO request. Bytes flow back through the SAME
//  streaming-cap + content-type path sendDirect uses.
// ---------------------------------------------------------------------------

const DRIVE_GET = {
  toolkit: 'googledrive', action: 'files_get', method: 'GET',
  url_template: 'https://www.googleapis.com/drive/v3/files/{fileId}', input_schema: '',
};
const DRIVE_CRED = { credential_mode: 'direct', token_type: 'bearer', access_token: 'DLTOK' };

// The SSRF guard validates the URL string (scheme + host) BEFORE any socket use,
// so we can drive it with a real node:http server via a thin forwarding fetch
// that maps the validated https provider URL onto the loopback server. The
// request still crosses a real socket and the response still streams back
// through the production readCappedBytes path.
function forwardingFetch(localBase) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    const u = new URL(url);
    return fetch(`${localBase}${u.pathname}${u.search}`, opts); // real fetch → real http server
  };
  return { impl, calls };
}

test('Bug3 invokeDirect: an allowed same-domain download → GET reaches a real server, token attached, bytes base64 round-trip', async () => {
  // A body that is INVALID as utf8 (0xFF 0xFE 0x00 0x80) — proves no corruption.
  const rawBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(rawBytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/FILEID?alt=media' } },
        catalog: [DRIVE_GET], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    );
    assert.equal(calls[0].url, 'https://www.googleapis.com/drive/v3/files/FILEID?alt=media', 'the validated provider URL is fetched');
    assert.equal(received.at(-1).url, '/drive/v3/files/FILEID?alt=media', 'the real server received the GET');
    assert.equal(received.at(-1).auth, 'Bearer DLTOK', 'the connection token is attached');
    assert.equal(out.status_code, 200);
    assert.equal(out.body_encoding, 'base64', 'binary content-type → base64 shape');
    assert.ok(Buffer.from(out.body, 'base64').equals(rawBytes), 'bytes round-trip losslessly (no utf8 corruption)');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: a download host that equals ANOTHER catalog entry\'s host is allowed (exact-host union over the full catalog)', async () => {
  // Invoked action is Drive (www.googleapis.com), but the catalog also carries a
  // Slides action on slides.googleapis.com. A download to slides.googleapis.com
  // is admitted because it EXACTLY matches a catalog host — not because it is a
  // sibling subdomain (there is NO registrable-domain admission any more).
  const SLIDES_GET = { toolkit: 'googleslides', action: 'get', method: 'GET', url_template: 'https://slides.googleapis.com/v1/presentations/{id}', input_schema: '' };
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://slides.googleapis.com/v1/presentations/P/thumbnail' } },
        catalog: [DRIVE_GET, SLIDES_GET], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    );
    assert.equal(calls.length, 1, 'an exact match against any catalog host is fetched');
    assert.equal(received.at(-1).auth, 'Bearer DLTOK');
    assert.equal(out.status_code, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: a SIBLING SUBDOMAIN not in the catalog set is REJECTED (403), zero request (tenant-SaaS hole closed)', async () => {
  // The exact hole the registrable-domain heuristic would have opened: connection
  // scoped to acme.atlassian.net, download pointed at attacker.atlassian.net.
  const ATLASSIAN = { toolkit: 'jira', action: 'issue', method: 'GET', url_template: 'https://acme.atlassian.net/rest/api/3/issue/{id}', input_schema: '' };
  const received = [];
  const server = http.createServer((req, res) => { received.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    await assert.rejects(
      () => invokeDirect(
        {
          orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'jira/issue',
          params: { _download: { url: 'https://attacker.atlassian.net/steal' } },
          catalog: [ATLASSIAN], credential: DRIVE_CRED,
        },
        { fetchImpl: impl, audit: quietAudit },
      ),
      (e) => e.status === 403 && /SSRF|not a known origin/i.test(e.message),
    );
    assert.equal(calls.length, 0, 'a sibling subdomain not in the catalog set emits no request');
    assert.equal(received.length, 0, 'the real server is never hit');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: no derivable trusted host (empty allowlist) → 422, no request', async () => {
  // A "{base_url}"-templated action but NO url_placeholders.base_url on the
  // credential → the authority stays an unresolved caller-less "{base_url}", so
  // no trusted host can be derived → fail closed.
  const SELF = { toolkit: 'self', action: 'dl', method: 'GET', url_template: '{base_url}/api/files/{id}', input_schema: '' };
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  await assert.rejects(
    () => invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'self/dl',
        params: { _download: { url: 'https://anything.example/x' } },
        catalog: [SELF], credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'T' }, // no url_placeholders
      },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 422 && /provider origin/i.test(e.message),
  );
  assert.equal(calls.length, 0, 'an undeterminable provider origin must produce NO request');
});

test('Bug3-SEC P1 invokeDirect: SAME HOST, DIFFERENT PORT is REJECTED (403), zero request (origin, not hostname)', async () => {
  // Catalog origin is :443 (default https); a download to the SAME host on :8443
  // is a different service/origin and must NOT receive the connection token.
  const PORTED = { toolkit: 't', action: 'dl', method: 'GET', url_template: 'https://tenant.example:443/api/files/{id}', input_schema: '' };
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  // sanity: the legit same-origin (:443 normalizes to no port) download would be allowed
  const trustedOK = 'https://tenant.example/api/files/9';
  const port8443 = 'https://tenant.example:8443/admin';
  await assert.rejects(
    () => invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/dl',
        params: { _download: { url: port8443 } }, catalog: [PORTED], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 403 && /origin/i.test(e.message),
    'same host on a different port must be refused',
  );
  assert.equal(calls.length, 0, 'a different-port target emits NO request (token never attached)');
  // and confirm the same-origin (:443) target passes (uses a real fetch double)
  const { impl: okImpl, calls: okCalls } = fakeFetch({ status: 200, body: { ok: true } });
  const out = await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 't/dl',
      params: { _download: { url: trustedOK } }, catalog: [PORTED], credential: DRIVE_CRED,
    },
    { fetchImpl: okImpl, audit: quietAudit },
  );
  assert.equal(out.status_code, 200);
  assert.equal(okCalls[0].opts.headers.Authorization, 'Bearer DLTOK', 'a legit same-origin download still gets the token');
});

test('Bug3 invokeDirect: a 3xx from the provider is NOT auto-followed with the token (returned as-is)', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    // Redirect to a DIFFERENT (unvalidated) host — must never be followed with the token.
    res.writeHead(302, { location: 'https://attacker.example/evil', 'content-type': 'text/plain' });
    res.end('redirecting');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    );
    assert.equal(calls.length, 1, 'redirect:manual → exactly one request, no auto-follow');
    assert.equal(calls[0].opts.redirect, 'manual', 'the download fetch must use redirect:manual');
    assert.equal(hits, 1, 'the provider is hit once; the Location host is NEVER contacted with the token');
    assert.equal(out.status_code, 302, 'the redirect status is returned as-is');
    assert.equal(String(out.headers.location || out.headers.Location), 'https://attacker.example/evil', 'the Location is surfaced to the caller');
    assert.ok(!('body_encoding' in out), 'a redirect passthrough carries no body_encoding');
    assert.ok(!('body' in out), 'a redirect body is not read/followed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: a cross-domain / off-allowlist URL is REJECTED (403) and emits NO request', async () => {
  const received = [];
  const server = http.createServer((req, res) => { received.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    for (const badUrl of [
      'https://evil.example/steal',                 // unrelated domain
      'https://www.googleapis.com.attacker.example/x', // suffix-spoof (naive includes would allow)
      'https://notgoogleapis.com/x',                // substring-spoof
    ]) {
      await assert.rejects(
        () => invokeDirect(
          {
            orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
            params: { _download: { url: badUrl } }, catalog: [DRIVE_GET], credential: DRIVE_CRED,
          },
          { fetchImpl: impl, audit: quietAudit },
        ),
        (e) => e.status === 403 && /SSRF|not within/i.test(e.message),
        `${badUrl} must be rejected`,
      );
    }
    assert.equal(calls.length, 0, 'no fetch may be issued for an off-allowlist target');
    assert.equal(received.length, 0, 'the real server must never be hit for an off-allowlist target');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: a non-https download URL is REJECTED (400), no request', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: {} });
  await assert.rejects(
    () => invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'http://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    ),
    (e) => e.status === 400 && /https/i.test(e.message),
  );
  assert.equal(calls.length, 0, 'a non-https target must produce NO request');
});

test('Bug3 invokeDirect: a textual content-type download returns the TEXT shape (no body_encoding)', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('plain download body');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  try {
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET], credential: DRIVE_CRED,
      },
      { fetchImpl: impl, audit: quietAudit },
    );
    assert.equal(out.status_code, 200);
    assert.equal(out.body, 'plain download body');
    assert.ok(!('body_encoding' in out), 'a textual download must NOT carry a body_encoding discriminator');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3 invokeDirect: absent _download → the normal action-template flow is unaffected', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await invokeDirect(
    {
      orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
      params: { fileId: 'ABC' }, catalog: [DRIVE_GET], credential: DRIVE_CRED,
    },
    { fetchImpl: impl, audit: quietAudit },
  );
  assert.equal(calls[0].url, 'https://www.googleapis.com/drive/v3/files/ABC', 'normal template assembly, no download branch');
  assert.equal(calls[0].opts.method, 'GET');
});

test('Bug3 invokeDirect: the download host allowlist also derives from a connection base_url (self-hosted)', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from([0x01, 0x02, 0x03]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  // A "{base_url}"-templated action: the trusted host must come from url_placeholders.base_url.
  const SELF = { toolkit: 'self', action: 'dl', method: 'GET', url_template: '{base_url}/api/files/{id}', input_schema: '' };
  const cred = { credential_mode: 'direct', token_type: 'api_key', access_token: 'K', url_placeholders: { base_url: 'https://files.selfhosted.example' } };
  try {
    // allowed: same host as base_url
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'self/dl',
        params: { _download: { url: 'https://files.selfhosted.example/raw/9' } }, catalog: [SELF], credential: cred,
      },
      { fetchImpl: impl, audit: quietAudit },
    );
    assert.equal(received.at(-1).auth, 'Bearer K', 'api_key token_type still injects a Bearer Authorization header');
    assert.equal(out.body_encoding, 'base64');

    // rejected: a different host entirely
    const before = calls.length;
    await assert.rejects(
      () => invokeDirect(
        {
          orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'self/dl',
          params: { _download: { url: 'https://other.example/raw/9' } }, catalog: [SELF], credential: cred,
        },
        { fetchImpl: impl, audit: quietAudit },
      ),
      (e) => e.status === 403,
    );
    assert.equal(calls.length, before, 'an off-provider host emits no request');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3-SEC P2 invokeDirect: an expired credential → download runs the PROACTIVE refresh, then succeeds with the new token', async () => {
  const now = 2_000_000_000_000;
  const rawBytes = Buffer.from([0xff, 0x00, 0x10]);
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(rawBytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  const acquired = [];
  const saved = [];
  try {
    const out = await invokeDirect(
      {
        orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET],
        credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD', expires_at: now + 1_000 },
      },
      {
        fetchImpl: impl, now: () => now,
        acquire: async (oid, cid) => { acquired.push([oid, cid]); return { credential_mode: 'direct', token_type: 'bearer', access_token: 'NEW', expires_at: now + 3_600_000 }; },
        saveCache: (cid, cred) => saved.push([cid, cred.access_token]),
        audit: quietAudit,
      },
    );
    assert.deepEqual(acquired, [['org-1', 'conn-1']], 'the download must proactively refresh a near-expiry token BEFORE the GET');
    assert.deepEqual(saved, [['conn-1', 'NEW']], 'the refreshed token is re-saved');
    assert.equal(received.at(-1).auth, 'Bearer NEW', 'the download GET uses the refreshed token');
    assert.equal(out.status_code, 200);
    assert.ok(Buffer.from(out.body, 'base64').equals(rawBytes));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('D-1 invokeDirect: an EXPIRED credential whose download refresh 404s → connection_not_found, cache cleared, no GET', async () => {
  const now = 2_000_000_000_000;
  const { impl, calls } = fakeFetch({ status: 200, body: 'x', headers: { 'content-type': 'application/octet-stream' } });
  const cleared = [];
  await assert.rejects(
    () => invokeDirect(
      {
        orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET],
        credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD', expires_at: now - 1_000 },
      },
      {
        fetchImpl: impl, now: () => now, audit: quietAudit,
        acquire: async () => { throw Object.assign(new Error('connection not found'), { status: 404 }); },
        clearCache: (cid) => cleared.push(cid),
      },
    ),
    (e) => e.code === 'connection_not_found' && e.status === 404 && e.sent === false,
  );
  assert.equal(calls.length, 0, 'no download GET with the expired token');
  assert.deepEqual(cleared, ['conn-1']);
});

test('D-1 invokeDirect: a NEAR-expiry (still valid) credential whose download refresh fails → warn and GET with the current token', async () => {
  const now = 2_000_000_000_000;
  const { impl, calls } = fakeFetch({ status: 200, body: 'x', headers: { 'content-type': 'text/plain' } });
  const warned = [];
  const out = await invokeDirect(
    {
      orgId: 'org-1', connection: { id: 'conn-1', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
      params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
      catalog: [DRIVE_GET],
      credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD', expires_at: now + 1_000 },
    },
    {
      fetchImpl: impl, now: () => now, audit: quietAudit,
      acquire: async () => { throw coreErr(404, 'connection not found'); },
      clearCache: () => assert.fail('a still-valid token must not clear the cache'),
      warn: (m) => warned.push(m),
    },
  );
  assert.equal(out.status_code, 200);
  assert.equal(calls.length, 1, 'the download GET still runs');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer OLD');
  assert.equal(warned.length, 1);
});

test('Bug3-SEC P2 invokeDirect: a provider 401 on the download → exactly ONE acquire + ONE retry, then succeeds', async () => {
  const attempts = [];
  const server = http.createServer((req, res) => {
    attempts.push(req.headers.authorization);
    if (attempts.length === 1) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"expired"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  let acquires = 0;
  try {
    const out = await invokeDirect(
      {
        orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'googledrive/files_get',
        params: { _download: { url: 'https://www.googleapis.com/drive/v3/files/X?alt=media' } },
        catalog: [DRIVE_GET],
        credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD' }, // no expires_at → no proactive
      },
      {
        fetchImpl: impl,
        acquire: async () => { acquires += 1; return { credential_mode: 'direct', token_type: 'bearer', access_token: 'NEW' }; },
        audit: quietAudit,
      },
    );
    assert.equal(acquires, 1, 'exactly one reactive refresh');
    assert.equal(calls.length, 2, 'original + exactly one retry');
    assert.equal(attempts[0], 'Bearer OLD');
    assert.equal(attempts[1], 'Bearer NEW', 'the retry carries the refreshed token');
    assert.equal(out.status_code, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug3-SEC P2 invokeDirect: after a refresh that CHANGES url_placeholders so the target is no longer trusted, the retry is REFUSED (403) with ZERO second request', async () => {
  // {base_url}-templated action: the trusted origin comes from url_placeholders.
  const SELF = { toolkit: 'self', action: 'dl', method: 'GET', url_template: '{base_url}/api/files/{id}', input_schema: '' };
  let serverHits = 0;
  const server = http.createServer((req, res) => {
    serverHits += 1;
    res.writeHead(401, { 'content-type': 'application/json' }); // always 401 → triggers reactive refresh
    res.end('{"error":"expired"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { impl, calls } = forwardingFetch(`http://127.0.0.1:${server.address().port}`);
  let acquires = 0;
  try {
    await assert.rejects(
      () => invokeDirect(
        {
          orgId: 'o', connection: { id: 'c', applicationId: 'a' }, actionSlug: 'self/dl',
          params: { _download: { url: 'https://files.provider.example/raw/9' } },
          catalog: [SELF],
          // initial cred trusts files.provider.example; no expires_at → first GET runs, gets 401
          credential: { credential_mode: 'direct', token_type: 'bearer', access_token: 'OLD', url_placeholders: { base_url: 'https://files.provider.example' } },
        },
        {
          fetchImpl: impl,
          // the refresh returns a credential whose base_url has MOVED to a different origin
          acquire: async () => { acquires += 1; return { credential_mode: 'direct', token_type: 'bearer', access_token: 'NEW', url_placeholders: { base_url: 'https://elsewhere.example' } }; },
          audit: quietAudit,
        },
      ),
      (e) => e.status === 403 && /origin/i.test(e.message),
      'the retry must be refused because the refreshed credential no longer trusts the target origin',
    );
    assert.equal(acquires, 1, 'the reactive refresh happened once');
    assert.equal(serverHits, 1, 'ONLY the first (401) request hit the server — the retry was refused before any second GET');
    assert.equal(calls.length, 1, 'no second fetch was issued with the new token to the now-untrusted origin');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
//  x-query-style — per-property query value serialization declared in the
//  action's input_schema. `"x-query-style":"json"` JSON-encodes array/object
//  QUERY placeholder values; no declaration keeps String(v) byte-for-byte.
//  Path/header placeholders, body fields and `_query` are unaffected.
// ---------------------------------------------------------------------------

const QS_SCHEMA = {
  type: 'object',
  properties: {
    account_id: { type: 'integer' },
    fields: { type: 'array', items: { type: 'string' }, 'x-query-style': 'json' },
    date_range: { type: 'object', 'x-query-style': 'json' },
    plain: { type: 'array', items: { type: 'string' } },
  },
};
const qsDef = (input_schema, url_template = 'https://ads.example/v3/get?account_id={account_id}&fields={fields}&date_range={date_range}&plain={plain}') => ({
  toolkit: 'ads', action: 'get', method: 'GET', url_template, input_schema,
});
const qsParam = (url, name) => new URL(url).search.slice(1).split('&').find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1);

test('x-query-style json: an array query value is JSON-encoded', () => {
  const req = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, fields: ['a', 'b'] }, 'T');
  assert.equal(qsParam(req.url, 'fields'), '%5B%22a%22%2C%22b%22%5D');
  assert.equal(qsParam(req.url, 'account_id'), '1', 'undeclared-style scalar unchanged');
});

test('x-query-style json: an object query value is JSON-encoded', () => {
  const dr = { start_date: '2026-10-01', end_date: '2026-10-14' };
  const req = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, date_range: dr }, 'T');
  assert.equal(qsParam(req.url, 'date_range'), encodeURIComponent(JSON.stringify(dr)));
  assert.equal(decodeURIComponent(qsParam(req.url, 'date_range')), '{"start_date":"2026-10-01","end_date":"2026-10-14"}');
});

test('x-query-style json: a string value passes through unchanged (pre-encoded JSON still works)', () => {
  const native = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, fields: ['a', 'b'] }, 'T');
  const str = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, fields: '["a","b"]' }, 'T');
  assert.equal(qsParam(str.url, 'fields'), '%5B%22a%22%2C%22b%22%5D');
  assert.equal(str.url, native.url, 'native array and JSON string produce byte-identical URLs');
  const scalar = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, fields: 'x', date_range: 7 }, 'T');
  assert.equal(qsParam(scalar.url, 'fields'), 'x');
  assert.equal(qsParam(scalar.url, 'date_range'), '7');
});

test('x-query-style absent: an array query value keeps the default String(v) → "a,b" (locked)', () => {
  const declaredNoStyle = assembleRequest(qsDef(QS_SCHEMA), { account_id: 1, plain: ['a', 'b'] }, 'T');
  assert.equal(qsParam(declaredNoStyle.url, 'plain'), 'a%2Cb');
  const noSchema = assembleRequest(qsDef(''), { account_id: 1, fields: ['a', 'b'], date_range: { k: 1 } }, 'T');
  assert.equal(qsParam(noSchema.url, 'fields'), 'a%2Cb');
  assert.equal(qsParam(noSchema.url, 'date_range'), encodeURIComponent('[object Object]'));
});

test('x-query-style: schema as JSON string / object / "" / invalid JSON / null never throws', () => {
  const p = { account_id: 1, fields: ['a', 'b'] };
  const asString = assembleRequest(qsDef(JSON.stringify(QS_SCHEMA)), p, 'T');
  const asObject = assembleRequest(qsDef(QS_SCHEMA), p, 'T');
  assert.equal(qsParam(asString.url, 'fields'), '%5B%22a%22%2C%22b%22%5D', 'JSON-string schema (catalog form) is honored');
  assert.equal(asString.url, asObject.url);
  for (const bad of ['', '   ', '{not json', 'null', '[]', '{"properties":"x"}', null, undefined, 42]) {
    const req = assembleRequest(qsDef(bad), p, 'T');
    assert.equal(qsParam(req.url, 'fields'), 'a%2Cb', `schema ${JSON.stringify(bad)} → default String(v)`);
  }
});

test('x-query-style: ignored on a PATH placeholder', () => {
  const schema = { type: 'object', properties: { id: { type: 'array', 'x-query-style': 'json' } } };
  const def = qsDef(schema, 'https://ads.example/v3/items/{id}');
  const req = assembleRequest(def, { id: ['a', 'b'] }, 'T');
  const baseline = assembleRequest(qsDef('', 'https://ads.example/v3/items/{id}'), { id: ['a', 'b'] }, 'T');
  assert.equal(req.url, baseline.url);
  assert.ok(!req.url.includes('%5B'), 'no JSON encoding in the path');
});

test('x-query-style: ignored on a BODY field (body stays native JSON)', () => {
  const schema = { type: 'object', properties: { tags: { type: 'array', 'x-query-style': 'json' } } };
  const def = { toolkit: 'ads', action: 'create', method: 'POST', url_template: 'https://ads.example/v3/create', input_schema: schema };
  const req = assembleRequest(def, { tags: ['a', 'b'] }, 'T');
  assert.deepEqual(req.body, { tags: ['a', 'b'] });
  assert.equal(req.url, 'https://ads.example/v3/create');
});

test('x-query-style: _query passthrough is unaffected (array → repeated pairs, no JSON)', () => {
  const schema = { type: 'object', properties: { extra: { type: 'array', 'x-query-style': 'json' } } };
  const def = qsDef(schema, 'https://ads.example/v3/get');
  const req = assembleRequest(def, { _query: { extra: ['a', 'b'] } }, 'T');
  const baseline = assembleRequest(qsDef('', 'https://ads.example/v3/get'), { _query: { extra: ['a', 'b'] } }, 'T');
  assert.equal(req.url, 'https://ads.example/v3/get?extra=a&extra=b');
  assert.equal(req.url, baseline.url);
});
