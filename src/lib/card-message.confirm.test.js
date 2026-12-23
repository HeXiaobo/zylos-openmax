/**
 * OPENM-1239 / OPENM-1667: a `connector.write_confirm` card has a fixed shape
 * (a one-question form with answerers = [the requester], options 确认执行 /
 * 取消, meta.actions from conn.confirm_prepare) because
 * conn.invoke's gate reads it back. A malformed one is refused before it is
 * posted; a well-formed one is posted and recorded like any card.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CARD_PREFIX, CardMessageError, parseCardMessage, sendCardMessage } from './card-message.js';
import { findPendingQuestion } from './pending-question.js';
import { paramsDigest } from './conn-effect.js';
import { CONFIRM_CARD_BODY_MAX_BYTES, CONNECTOR_CONFIRM_TTL_MS } from './connector-confirm.js';

const action = (extra = {}) => ({
  app: 'shopify-app', action: 'shopify-app-products/update-variant', connectionId: 'c1',
  summary: '夏季亚麻衬衫 价格 199.00 → 179.10', effect: 'write', digest: paramsDigest({ a: 1 }), ...extra,
});
const confirmField = (extra = {}) => ({
  key: 'confirm', label: '是否执行以上操作？', required: true, allow_other: false,
  options: [{ label: '确认执行' }, { label: '取消' }], ...extra,
});
const confirmCard = (extra = {}) => ({
  kind: 'connector.write_confirm',
  askedOf: 'u-req',
  answerers: ['u-req'],
  title: '请确认：Shopify 改价 1 个商品',
  summary: '操作人：林店主\n连接：Shopify · lin-store',
  blocks: [{ type: 'markdown', text: '· 夏季亚麻衬衫 价格 ¥199.00 → ¥179.10' }],
  fields: [confirmField()],
  meta: { actions: [action()] },
  ...extra,
});
const asMessage = (payload) => `${CARD_PREFIX}${JSON.stringify(payload)}`;
const refused = (payload, re) => assert.throws(() => parseCardMessage(asMessage(payload)),
  (e) => e instanceof CardMessageError && /connector\.write_confirm/.test(e.message) && re.test(e.message));

async function send(payload, convType = 'group') {
  const parsed = parseCardMessage(asMessage(payload));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-confirm-')), 'pending.json');
  const calls = [];
  const res = await sendCardMessage('cv-1', parsed, {
    post: async (url, body) => { calls.push(body); return { message_id: 'msg-c', form_option_ids: { confirm: ['o1', 'o2'] } }; },
    conversationType: async () => convType,
    now: () => '2026-11-23T10:00:00.000Z',
    recordOptions: { file },
  });
  return { res, body: calls[0], rec: findPendingQuestion('msg-c', { file }) };
}

test('a well-formed confirmation card is a form only the requester can answer; posted and recorded with its meta.actions', async () => {
  const { res, body, rec } = await send(confirmCard());
  assert.equal(res.message_id, 'msg-c');
  assert.equal(body.interaction_type, 'form');
  assert.deepEqual(body.form.answerers, ['u-req'], 'in a group the platform lets only the requester submit (OPENM-1667)');
  assert.equal(body.form.fields.length, 1);
  assert.equal(body.form.fields[0].key, 'confirm');
  assert.equal(body.form.fields[0].required, true);
  assert.equal(body.form.fields[0].allow_other, false);
  assert.deepEqual(body.form.fields[0].options.map((o) => o.label), ['确认执行', '取消']);
  assert.equal(rec.kind, 'connector.write_confirm');
  assert.equal(rec.interactionType, 'form');
  assert.deepEqual(rec.askedOf, ['u-req']);
  assert.deepEqual(rec.fields, { confirm: ['o1', 'o2'] });
  assert.deepEqual(rec.meta.actions, [action()]);
});

test('in a DM the answerers are dropped as for any form; askedOf still names the requester', async () => {
  const { body, rec } = await send(confirmCard(), 'dm');
  assert.equal(body.form.answerers, undefined);
  assert.deepEqual(rec.askedOf, ['u-req']);
});

test('askedOf may be left out: answerers stand in for it', async () => {
  const { askedOf: _a, ...rest } = confirmCard();
  const { rec } = await send(rest);
  assert.deepEqual(rec.askedOf, ['u-req']);
});

test('a quick-reply card (options) can no longer be a confirmation card (OPENM-1667)', () => {
  const { fields: _f, answerers: _an, ...rest } = confirmCard();
  refused({ ...rest, options: [{ label: '确认执行' }, { label: '取消' }] }, /not a quick-reply card/);
  refused({ ...rest, interactionType: 'choice', options: ['确认执行', '取消'] }, /not a quick-reply card/);
});

test('answerers must be exactly the requester', () => {
  refused(confirmCard({ answerers: undefined }), /answerers must be exactly \["u-req"\]/);
  refused(confirmCard({ answerers: ['u-req', 'u-2'] }), /answerers/);
  refused(confirmCard({ answerers: ['u-2'] }), /answerers/);
});

test('the one question: key confirm, required, no other, options exactly 确认执行 / 取消 in that order', () => {
  refused(confirmCard({ fields: [confirmField({ options: [{ label: '取消' }, { label: '确认执行' }] })] }), /options/);
  refused(confirmCard({ fields: [confirmField({ options: [{ label: '确认' }, { label: '取消' }] })] }), /options/);
  refused(confirmCard({ fields: [confirmField({ options: ['确认执行', '取消', '稍后'] })] }), /options/);
  refused(confirmCard({ fields: [confirmField({ key: 'ok' })] }), /key "confirm"/);
  refused(confirmCard({ fields: [confirmField(), confirmField({ key: 'more' })] }), /exactly one question/);
  refused(confirmCard({ fields: [confirmField({ required: undefined })] }), /required: true/);
  refused(confirmCard({ fields: [confirmField({ allow_other: true })] }), /allow_other: false/);
  refused(confirmCard({ fields: [confirmField({ selection_mode: 'multiple' })] }), /single-choice/);
  refused(confirmCard({ group: { id: 'g', index: 1, total: 2 } }), /group/);
  // String options with the right labels are fine.
  assert.ok(parseCardMessage(asMessage(confirmCard({ fields: [confirmField({ options: ['确认执行', '取消'] })] }))));
});

test('askedOf must be one member id (the requester)', () => {
  refused(confirmCard({ askedOf: ['u-req', 'u-2'] }), /ONE member/);
  // A one-element list names one member.
  assert.ok(parseCardMessage(asMessage(confirmCard({ askedOf: ['u-req'] }))));
});

test('meta.actions must be non-empty and each carry app/action/connectionId/summary/digest', () => {
  refused(confirmCard({ meta: undefined }), /meta\.actions/);
  refused(confirmCard({ meta: { actions: [] } }), /meta\.actions/);
  refused(confirmCard({ meta: { actions: [action({ summary: '' })] } }), /summary/);
  refused(confirmCard({ meta: { actions: [action({ digest: 'sha256:short' })] } }), /digest/);
  const noConn = action(); delete noConn.connectionId;
  refused(confirmCard({ meta: { actions: [noConn] } }), /connectionId/);
});

test('other kinds are not affected', () => {
  const { fields: _f, answerers: _an, ...rest } = confirmCard();
  assert.ok(parseCardMessage(asMessage({ ...rest, options: ['确认执行', '取消'], kind: 'something-else', meta: {} })));
});

test('OPENM-1668 #6: a confirmation card\'s summary and blocks are kept on its record; other kinds keep none; an oversized body is not kept', async () => {
  const { rec } = await send(confirmCard());
  assert.equal(rec.summary, '操作人：林店主\n连接：Shopify · lin-store');
  assert.deepEqual(rec.blocks, [{ type: 'markdown', text: '· 夏季亚麻衬衫 价格 ¥199.00 → ¥179.10' }]);
  assert.equal(rec.title, '请确认：Shopify 改价 1 个商品');

  // A 17 KB body (e.g. two quoted customer emails) is kept: the cap is cws-comm's 64 KB card body.
  const mid = await send(confirmCard({ blocks: [{ type: 'quote', text: 'a'.repeat(8_000) }, { type: 'quote', text: 'b'.repeat(8_000) }, { type: 'text', text: 'c'.repeat(1_000) }] }));
  assert.equal(mid.rec.blocks.length, 3);
  assert.equal(mid.rec.bodyOmitted, undefined);
  const big = await send(confirmCard({ blocks: [{ type: 'text', text: 'x'.repeat(CONFIRM_CARD_BODY_MAX_BYTES) }] }));
  assert.equal(big.rec.blocks, undefined);
  assert.equal(big.rec.summary, undefined);
  assert.equal(big.rec.bodyOmitted, 'too_large');

  const parsed = parseCardMessage(asMessage({
    kind: 'some.other', askedOf: 'u-req', answerers: ['u-req'], title: 't', summary: 's', blocks: [{ type: 'text', text: 'b' }],
    fields: [{ key: 'q', label: 'q?', options: [{ label: 'a' }, { label: 'b' }] }],
  }));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-confirm-')), 'pending.json');
  await sendCardMessage('cv-1', parsed, {
    post: async () => ({ message_id: 'msg-o', form_option_ids: { q: ['o1', 'o2'] } }),
    conversationType: async () => 'group',
    recordOptions: { file },
  });
  const other = findPendingQuestion('msg-o', { file });
  assert.equal(other.blocks, undefined);
  assert.equal(other.summary, undefined);
});

test('OPENM-1668 #7: options with keys confirm / cancel are posted with their keys and recorded; the answer is still read by position', async () => {
  const keyed = confirmField({ options: [{ key: 'confirm', label: '确认执行' }, { key: 'cancel', label: '取消' }] });
  const { body, rec } = await send(confirmCard({ fields: [keyed] }));
  assert.deepEqual(body.form.fields[0].options, [{ key: 'confirm', label: '确认执行' }, { key: 'cancel', label: '取消' }]);
  assert.deepEqual(rec.questions.confirm.optionKeys, ['confirm', 'cancel']);
  assert.deepEqual(rec.fields.confirm, ['o1', 'o2']);
  refused(confirmCard({ fields: [confirmField({ options: [{ key: 'cancel', label: '确认执行' }, { key: 'confirm', label: '取消' }] })] }), /options/);
  // 继续执行 / 取消 is a re-confirmation card's: without meta.reconfirmOf it is refused before posting.
  const proceed = confirmField({ options: [{ key: 'proceed', label: '继续执行' }, { key: 'cancel', label: '取消' }] });
  refused(confirmCard({ fields: [proceed] }), /needs meta\.reconfirmOf/);
});

// OPENM-1905 (wsb#1012): the confirmation card expires CONNECTOR_CONFIRM_TTL_MS after it is sent.
test('a confirmation card is posted with expires_in_minutes = CONNECTOR_CONFIRM_TTL_MS in minutes (30)', async () => {
  const { body } = await send(confirmCard());
  assert.equal(body.expires_in_minutes, CONNECTOR_CONFIRM_TTL_MS / 60000);
  assert.equal(body.expires_in_minutes, 30);
});

test('a non-confirmation form card carries no expires_in_minutes', async () => {
  const { body } = await send({
    kind: 'x.other', askedOf: 'u-req', answerers: ['u-req'], title: 't',
    fields: [confirmField()], meta: {},
  });
  assert.equal(body.expires_in_minutes, undefined);
});

test('a server that refuses expires_in_minutes (422 at body.expires_in_minutes): sent again without it, same client_msg_id', async () => {
  const parsed = parseCardMessage(asMessage(confirmCard()));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-confirm-')), 'pending.json');
  const calls = [];
  const res = await sendCardMessage('cv-1', parsed, {
    post: async (url, body) => {
      calls.push(body);
      if (body.expires_in_minutes !== undefined) {
        throw Object.assign(new Error('422'), { status: 422, body: { errors: [{ location: 'body.expires_in_minutes', message: 'unexpected property' }] } });
      }
      return { message_id: 'msg-c', form_option_ids: { confirm: ['o1', 'o2'] } };
    },
    conversationType: async () => 'group',
    now: () => '2026-11-23T10:00:00.000Z',
    recordOptions: { file },
  });
  assert.equal(res.message_id, 'msg-c');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].expires_in_minutes, undefined);
  assert.equal(calls[1].client_msg_id, calls[0].client_msg_id);
  assert.ok(findPendingQuestion('msg-c', { file }));
});

test('any other 422 is not retried', async () => {
  const parsed = parseCardMessage(asMessage(confirmCard()));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-confirm-')), 'pending.json');
  let n = 0;
  await assert.rejects(sendCardMessage('cv-1', parsed, {
    post: async () => { n += 1; throw Object.assign(new Error('422'), { status: 422, body: { errors: [{ location: 'body.form.title' }] } }); },
    conversationType: async () => 'group',
    recordOptions: { file },
  }));
  assert.equal(n, 1);
});

test('a confirmation card refuses a caller expiresIn instead of replacing it; the post is never made', async () => {
  let n = 0;
  await assert.rejects(
    sendCardMessage('cv-1', parseCardMessage(asMessage(confirmCard({ expiresIn: '2h' }))), {
      post: async () => { n += 1; return {}; },
      conversationType: async () => 'group',
    }),
    (e) => e.field === 'expiresIn' && /30 minutes/.test(e.message),
  );
  assert.equal(n, 0);
});

test('a caller expiresIn on another card kind that the server refuses (422) is not dropped: the send fails', async () => {
  const parsed = parseCardMessage(asMessage({
    kind: 'x.other', askedOf: 'u-req', answerers: ['u-req'], title: 't',
    fields: [confirmField()], meta: {}, expiresIn: '2h',
  }));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-confirm-')), 'pending.json');
  const calls = [];
  await assert.rejects(sendCardMessage('cv-1', parsed, {
    post: async (url, body) => {
      calls.push(body);
      throw Object.assign(new Error('422'), { status: 422, body: { errors: [{ location: 'body.expires_in_minutes' }] } });
    },
    conversationType: async () => 'group',
    recordOptions: { file },
  }), (e) => e.status === 422);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].expires_in_minutes, 120);
  assert.ok(!findPendingQuestion('msg-c', { file }));
});
