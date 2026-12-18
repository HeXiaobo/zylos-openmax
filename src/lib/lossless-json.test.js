import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isUnsafeIntegerLiteral, parseJsonLossless, quoteUnsafeIntegers, rawifyUnsafeIntegers } from './lossless-json.js';
import { assembleRequest, sendDirect, validateParams } from './direct-exec.js';

// Shopee batch_add_item, INT 2026-12-17: JSON.parse turned this task_id into
// 202612170000131360, which looked up another shop's task.
const TASK_ID = '202612170000131371';
const RAW = `{"error":"","message":"","warning":"","request_id":"e3e3e7f362d0efc0e91eda14922f3500","response":{"task_id":${TASK_ID}}}`;

test('parseJsonLossless keeps an unsafe integer as its exact digits', () => {
  const v = parseJsonLossless(RAW);
  assert.equal(v.response.task_id, TASK_ID);
  assert.equal(v.request_id, 'e3e3e7f362d0efc0e91eda14922f3500');
});

test('parseJsonLossless leaves safe integers, decimals, exponents and strings alone', () => {
  const text = '{"a":9007199254740991,"b":-9007199254740991,"c":1.5,"d":1e21,"e":"12345678901234567890","f":[0,-1,42],"g":true,"h":null}';
  assert.deepEqual(parseJsonLossless(text), JSON.parse(text));
});

test('parseJsonLossless handles negatives, arrays, nesting and escaped quotes in strings', () => {
  const text = '{"s":"a\\"b 99999999999999999999 c","n":[-9007199254740993,9007199254740993],"o":{"x":18446744073709551615}}';
  assert.deepEqual(parseJsonLossless(text), {
    s: 'a"b 99999999999999999999 c',
    n: ['-9007199254740993', '9007199254740993'],
    o: { x: '18446744073709551615' },
  });
});

test('quoteUnsafeIntegers returns the same text when nothing changes; invalid JSON still throws', () => {
  const safe = '{"a":1,"b":"x"}';
  assert.equal(quoteUnsafeIntegers(safe), safe);
  assert.throws(() => parseJsonLossless('{"a":'), SyntaxError);
});

test('isUnsafeIntegerLiteral', () => {
  assert.equal(isUnsafeIntegerLiteral(TASK_ID), true);
  assert.equal(isUnsafeIntegerLiteral('9007199254740991'), false);
  assert.equal(isUnsafeIntegerLiteral('9007199254740992'), true);
  assert.equal(isUnsafeIntegerLiteral('1e30'), false);
  assert.equal(isUnsafeIntegerLiteral('01234567890123456789'), false);
  assert.equal(isUnsafeIntegerLiteral(123), false);
});

test('rawifyUnsafeIntegers emits exact numbers only where the schema says integer / number', { skip: typeof JSON.rawJSON !== 'function' }, () => {
  const schema = {
    type: 'object',
    properties: {
      task_id: { type: 'integer' },
      label: { type: 'string' },
      ids: { type: 'array', items: { type: 'integer' } },
      nested: { type: 'object', properties: { id: { type: 'number' } } },
    },
  };
  const body = { task_id: TASK_ID, label: TASK_ID, ids: [TASK_ID, 5], nested: { id: TASK_ID }, other: TASK_ID };
  assert.equal(
    JSON.stringify(rawifyUnsafeIntegers(body, schema)),
    `{"task_id":${TASK_ID},"label":"${TASK_ID}","ids":[${TASK_ID},5],"nested":{"id":${TASK_ID}},"other":"${TASK_ID}"}`,
  );
  const plain = { task_id: 5, label: 'x' };
  assert.equal(rawifyUnsafeIntegers(plain, schema), plain, 'unchanged body is returned as-is');
});

test('validateParams accepts an unsafe integer given as its digits for an integer / number property', () => {
  const schema = { type: 'object', properties: { task_id: { type: 'integer' }, n: { type: 'number' } } };
  assert.equal(validateParams({ task_id: TASK_ID, n: TASK_ID }, schema).ok, true);
  assert.equal(validateParams({ task_id: '12' }, schema).ok, false, 'a safe digit string is still not an integer');
});

const SHOPEE_POST = {
  name: 'shopee_test/post',
  method: 'POST',
  url_template: 'https://partner.shopeemobile.com/api/v2/test/post',
  input_schema: JSON.stringify({ type: 'object', properties: { task_id: { type: 'integer' }, note: { type: 'string' } } }),
  auth_injection: null,
};
const SHOPEE_GET = {
  name: 'shopee_test/get',
  method: 'GET',
  url_template: 'https://partner.shopeemobile.com/api/v2/test/get?task_id={task_id}',
  input_schema: JSON.stringify({ type: 'object', properties: { task_id: { type: 'integer' } } }),
  auth_injection: null,
};

function rawFetch(text) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { impl, calls };
}

test('sendDirect: a JSON response keeps the exact unsafe integer', async () => {
  const { impl } = rawFetch(RAW);
  const out = await sendDirect(assembleRequest(SHOPEE_GET, { task_id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.equal(out.body.response.task_id, TASK_ID);
});

test('request: a lossless-parsed param goes out exactly, in the query and as a raw JSON number in the body', async () => {
  const params = parseJsonLossless(`{"task_id":${TASK_ID},"note":"n"}`);
  assert.equal(params.task_id, TASK_ID);

  const get = assembleRequest(SHOPEE_GET, params, 'TOK');
  assert.match(get.url, new RegExp(`task_id=${TASK_ID}(&|$)`));

  const { impl, calls } = rawFetch('{}');
  await sendDirect(assembleRequest(SHOPEE_POST, params, 'TOK'), { fetchImpl: impl });
  const sent = calls[0].opts.body;
  if (typeof JSON.rawJSON === 'function') {
    assert.equal(sent, `{"task_id":${TASK_ID},"note":"n"}`);
  } else {
    assert.equal(JSON.parse(sent).task_id, TASK_ID, 'without JSON.rawJSON the exact digits go as a string');
  }
});

test('request: a body without unsafe integers serializes exactly as before', async () => {
  const { impl, calls } = rawFetch('{}');
  await sendDirect(assembleRequest(SHOPEE_POST, { task_id: 7, note: 'n' }, 'TOK'), { fetchImpl: impl });
  assert.equal(calls[0].opts.body, JSON.stringify({ task_id: 7, note: 'n' }));
});

test('sendDirect: Shopee "content-type: CONTENT_TYPE_JSON" is decoded as JSON, not base64', async () => {
  const impl = async () => new Response('{"error":"","response":{"holiday_mode_on":false}}', { status: 200, headers: { 'content-type': 'CONTENT_TYPE_JSON' } });
  const out = await sendDirect(assembleRequest(SHOPEE_GET, { task_id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.equal(out.body_encoding, undefined);
  assert.deepEqual(out.body, { error: '', response: { holiday_mode_on: false } });
});

test('sendDirect: a real binary content-type still goes base64', async () => {
  const impl = async () => new Response(Buffer.from([0xff, 0xfe, 0x00]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  const out = await sendDirect(assembleRequest(SHOPEE_GET, { task_id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.equal(out.body_encoding, 'base64');
});

test('sendDirect: a binary type that merely contains "json" stays base64 (e.g. application/x-ubjson)', async () => {
  const impl = async () => new Response(Buffer.from([0x7b, 0xff, 0x00]), { status: 200, headers: { 'content-type': 'application/x-ubjson' } });
  const out = await sendDirect(assembleRequest(SHOPEE_GET, { task_id: '1' }, 'TOK'), { fetchImpl: impl });
  assert.equal(out.body_encoding, 'base64');
});
