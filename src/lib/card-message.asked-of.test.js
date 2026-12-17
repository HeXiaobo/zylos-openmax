/**
 * A choice card tells the server whose answer it waits for: `askedOf` goes out
 * as `choice.asked_of` (member ids only, not in a DM), and a server that does
 * not know the field gets the card once more without it.
 */
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';

import { CARD_PREFIX, parseCardMessage, sendCardMessage } from './card-message.js';

const A = '019f0000-aaaa-7bbb-8ccc-0000000000a1';
const B = '019f0000-aaaa-7bbb-8ccc-0000000000b2';

const asMessage = (askedOf) => `${CARD_PREFIX}${JSON.stringify({
  kind: 'upgrade', askedOf, title: '要升级吗', text: 'x', options: ['升级', '先不升'],
})}`;

const RES = { data: { message_id: 'c1', action_ids: ['opt_1', 'opt_2'] } };

// No cell may reach the network: the conversation-type lookup is stubbed.
const realFetch = globalThis.fetch;
let unplannedFetches = [];
beforeEach(() => {
  unplannedFetches = [];
  globalThis.fetch = async (url) => { unplannedFetches.push(String(url)); throw new Error(`unplanned network I/O: ${url}`); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  assert.deepEqual(unplannedFetches, [], 'a unit cell reached the network');
});

function stubPost(reply = () => RES) {
  const calls = [];
  const fn = async (url, body) => { calls.push({ url, body: structuredClone(body) }); return reply(calls.length); };
  fn.calls = calls;
  return fn;
}

async function send(askedOf, { type = 'group', post = stubPost(), record = () => {} } = {}) {
  const warnings = [];
  await sendCardMessage('grp-1', parseCardMessage(asMessage(askedOf)), {
    post,
    recordQuestion: record,
    conversationType: typeof type === 'function' ? type : async () => type,
    warn: (m) => warnings.push(m),
  });
  return { post, warnings };
}

test('group: askedOf goes out as a list of member ids; other values are dropped with a warning', async () => {
  const one = await send(A);
  assert.deepEqual(one.post.calls[0].body.choice.asked_of, [A]);
  assert.deepEqual(one.warnings, []);

  const recorded = [];
  const mixed = await send([A, 'kevin', B], { record: (r) => recorded.push(r.askedOf) });
  assert.deepEqual(mixed.post.calls[0].body.choice.asked_of, [A, B]);
  assert.equal(mixed.warnings.length, 1);
  assert.match(mixed.warnings[0], /kevin/);
  // The local record keeps what the Agent wrote.
  assert.deepEqual(recorded, [[A, 'kevin', B]]);

  const none = await send('kevin');
  assert.equal(none.post.calls.length, 1);
  assert.equal('asked_of' in none.post.calls[0].body.choice, false);
});

test('DM: asked_of is not sent; a failed type lookup still sends it', async () => {
  const dm = await send(A, { type: 'dm' });
  assert.equal('asked_of' in dm.post.calls[0].body.choice, false);

  const failed = await send(A, { type: async () => { throw new Error('down'); } });
  assert.deepEqual(failed.post.calls[0].body.choice.asked_of, [A]);
});

test('a 422 naming asked_of: the same card is sent once more without it', async () => {
  const post = stubPost((n) => {
    if (n === 1) throw Object.assign(new Error('validation failed'), { status: 422, body: { error: { errors: [{ message: 'unexpected property', location: 'body.choice.asked_of' }] } } });
    return RES;
  });
  const recorded = [];
  await send(A, { post, record: (r) => recorded.push(r.cardMessageId) });
  assert.equal(post.calls.length, 2);
  assert.deepEqual(post.calls[0].body.choice.asked_of, [A]);
  assert.equal('asked_of' in post.calls[1].body.choice, false);
  assert.equal(post.calls[1].body.client_msg_id, post.calls[0].body.client_msg_id);
  assert.deepEqual(recorded, ['c1']);
});

test('a 422 that does not name asked_of is not retried', async () => {
  const post = stubPost(() => { throw Object.assign(new Error('title too long'), { status: 422, body: { error: { detail: 'title too long' } } }); });
  await assert.rejects(send(A, { post }), /title too long/);
  assert.equal(post.calls.length, 1);
});

test('a 422 on another body.choice field is not retried, though it echoes asked_of', async () => {
  const echoed = { title: 'x'.repeat(80), asked_of: [A] };
  const post = stubPost(() => {
    throw Object.assign(new Error('validation failed'), {
      status: 422,
      body: { error: { errors: [{ message: 'expected length <= 64', location: 'body.choice.title', value: echoed }] } },
    });
  });
  await assert.rejects(send(A, { post }), /validation failed/);
  assert.equal(post.calls.length, 1);
});

test('an uppercase member id is sent lowercased', async () => {
  const { post } = await send(A.toUpperCase());
  assert.deepEqual(post.calls[0].body.choice.asked_of, [A]);
});
