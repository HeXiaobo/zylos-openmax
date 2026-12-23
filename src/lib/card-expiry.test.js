/**
 * Card expiry: `expiresIn` on the send, the server's `expiresAt` on the local
 * record, and the notice that moves it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildChoiceRequest, buildDisplayRequest, buildFormRequest, InteractionRequestError } from './interaction-request.js';
import { CARD_PREFIX, parseCardMessage, sendCardMessage } from './card-message.js';
import {
  formGroupStatus, isCardExpired, isExpired, recordPendingQuestion, findPendingQuestion, updatePendingExpiry,
} from './pending-question.js';
import {
  answeredCardOf, cardExpiryChangeFacts, CARD_EXPIRY_CHANGED_SCHEMA, formatReceiptForModel, receiptFacts,
} from './interaction-receipt.js';
import { formatInboundForC4 } from './message.js';
import { applyCardExpiryNotice } from './card-expiry-notice.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

test('expiresIn goes out as expires_in_minutes on choice and form cards; a bad duration is refused', () => {
  const choice = { title: 't', text: 'x', options: ['a', 'b'] };
  const form = { title: 't', fields: [{ key: 'q', label: 'q?', options: ['a', 'b'] }] };
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '90m' }).expires_in_minutes, 90);
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '2h' }).expires_in_minutes, 120);
  assert.equal(buildFormRequest({ ...form, expiresIn: '1d' }).expires_in_minutes, 1440);
  assert.equal('expires_in_minutes' in buildChoiceRequest(choice), false);
  for (const bad of ['1.5h', '0m', '2w', 90, 'tomorrow']) {
    assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: bad }), (e) => e instanceof InteractionRequestError && e.field === 'expiresIn', String(bad));
  }
  // The range is checked before anything is sent, and the message states it.
  for (const bad of ['9m', '31d', '43201m', '1000d']) {
    assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: bad }), (e) => e.field === 'expiresIn' && /10 minutes and 30 days/.test(e.message), bad);
  }
  assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: 'tomorrow' }), (e) => /10 minutes and 30 days/.test(e.message));
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '10m' }).expires_in_minutes, 10);
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '30d' }).expires_in_minutes, 43200);
  // A display card has nothing to answer, so nothing to expire.
  assert.throws(() => buildDisplayRequest({ title: 't', text: 'x', expiresIn: '2h' }), (e) => e.field === 'expiresIn');
});

test('[CARD]: the declared expiry is sent and the server\'s expires_at is recorded', async () => {
  const msg = `${CARD_PREFIX}${JSON.stringify({ kind: 'deploy', askedOf: 'm-1', title: 'ship?', text: 'x', options: ['yes', 'no'], expiresIn: '2h' })}`;
  const bodies = [];
  const recorded = [];
  await sendCardMessage('dm-1', parseCardMessage(msg), {
    post: async (_url, body) => { bodies.push(body); return { data: { message_id: 'c1', action_ids: ['o1', 'o2'], expires_at: '2026-12-20T10:00:00Z' } }; },
    recordQuestion: (r) => recorded.push(r),
    conversationType: async () => 'dm',
  });
  assert.equal(bodies[0].expires_in_minutes, 120);
  assert.equal(recorded[0].expiresAt, '2026-12-20T10:00:00.000Z');
});

test('a display card with options refuses expiresIn: nothing is posted', async () => {
  const card = { cardKind: 'onboarding.partner', title: 't', text: 'x', options: [{ label: 'add', behavior: 'open_create_agent' }], expiresIn: '2h' };
  let posted = 0;
  await assert.rejects(
    sendCardMessage('dm-1', parseCardMessage(`${CARD_PREFIX}${JSON.stringify(card)}`), { post: async () => { posted += 1; return {}; } }),
    (e) => e.field === 'expiresIn',
  );
  assert.equal(posted, 0);
});

test('a card past its expiresAt is expired; a receipt read after it is not refused within the 30-day window', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const rec = { askedAt: new Date(now - 3 * HOUR).toISOString(), expiresAt: new Date(now - HOUR).toISOString() };
  assert.equal(isCardExpired(rec, now), true);
  // The moment of expiry itself counts as expired.
  assert.equal(isCardExpired({ ...rec, expiresAt: new Date(now).toISOString() }, now), true);
  // The server refused anything after the expiry, so a receipt here was in time.
  assert.equal(isExpired(rec, now), false);
  assert.equal(isCardExpired({ ...rec, expiresAt: new Date(now + HOUR).toISOString() }, now), false);
  // No expiresAt (a record from before expiries): the window from askedAt.
  assert.equal(isCardExpired({ askedAt: new Date(now - 31 * DAY).toISOString() }, now), true);
  assert.equal(isCardExpired({ askedAt: new Date(now - DAY).toISOString() }, now), false);
  // An expiry moved past 30 days keeps a late receipt acceptable until then.
  assert.equal(isExpired({ askedAt: new Date(now - 31 * DAY).toISOString(), expiresAt: new Date(now + HOUR).toISOString() }, now), false);
});

test('updatePendingExpiry moves the record\'s expiresAt; a split group reads it', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-expiry-')), 'pending.json');
  const now = Date.now();
  const card = (index, expiresAt) => ({
    kind: 'k', interactionType: 'form', askedOf: ['m-1'], conversationId: 'g-1', cardMessageId: `f${index}`,
    askedAt: new Date(now - HOUR).toISOString(), expiresAt, group: { id: 'grp', index, total: 2 },
    fields: { q: ['o1', 'o2'] }, questions: { q: { label: 'q?', required: true, optionKeys: ['', ''], optionLabels: ['a', 'b'] } },
  });
  recordPendingQuestion(card(1, new Date(now + HOUR).toISOString()), { file });
  recordPendingQuestion(card(2, new Date(now - 60_000).toISOString()), { file });
  assert.deepEqual(formGroupStatus('g-1', 'grp', now, { file }).expired, [2]);

  assert.equal(updatePendingExpiry('f2', '2026-12-31T00:00:00+08:00', '2026-12-19T08:00:00Z', { file }), true);
  assert.equal(findPendingQuestion('f2', { file }).expiresAt, '2026-12-30T16:00:00.000Z');
  assert.equal(updatePendingExpiry('not-on-file', '2026-12-31T00:00:00Z', '2026-12-19T08:00:00Z', { file }), false);
  assert.equal(updatePendingExpiry('f1', 'soon', '2026-12-19T08:00:00Z', { file }), false);
});

test('an expiry notice for an older change arriving after a newer one is ignored; a later change may shorten', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-expiry-')), 'pending.json');
  recordPendingQuestion({
    kind: 'k', askedOf: 'm-1', conversationId: 'g-1', cardMessageId: 'c1', actionIds: ['o1'],
    askedAt: '2026-12-22T09:00:00.000Z', expiresAt: '2026-12-22T09:30:00.000Z',
  }, { file });
  // Later change first (expiry 11:00), then the replayed earlier one (expiry 10:20).
  assert.equal(updatePendingExpiry('c1', '2026-12-22T11:00:00Z', '2026-12-22T09:20:00Z', { file }), true);
  assert.equal(updatePendingExpiry('c1', '2026-12-22T10:20:00Z', '2026-12-22T09:10:00Z', { file }), false);
  assert.equal(findPendingQuestion('c1', { file }).expiresAt, '2026-12-22T11:00:00.000Z');
  assert.equal(isCardExpired(findPendingQuestion('c1', { file }), Date.parse('2026-12-22T10:30:00Z')), false);
  // The same notice again changes nothing; a genuinely later change wins even when it shortens.
  assert.equal(updatePendingExpiry('c1', '2026-12-22T11:00:00Z', '2026-12-22T09:20:00Z', { file }), true);
  assert.equal(updatePendingExpiry('c1', '2026-12-22T10:00:00Z', '2026-12-22T09:40:00Z', { file }), true);
  assert.equal(findPendingQuestion('c1', { file }).expiresAt, '2026-12-22T10:00:00.000Z');
  assert.equal(findPendingQuestion('c1', { file }).expiryChangedAt, '2026-12-22T09:40:00.000Z');
  // A notice without a readable change time cannot be ordered: applied, and the kept time stays.
  assert.equal(updatePendingExpiry('c1', '2026-12-22T12:00:00Z', undefined, { file }), true);
  assert.equal(findPendingQuestion('c1', { file }).expiresAt, '2026-12-22T12:00:00.000Z');
  assert.equal(findPendingQuestion('c1', { file }).expiryChangedAt, '2026-12-22T09:40:00.000Z');
});

test('applyCardExpiryNotice: moves the expiry, and an out-of-order notice is dropped; it answers nothing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-expiry-')), 'pending.json');
  recordPendingQuestion({
    kind: 'k', askedOf: 'm-1', conversationId: 'origin-1', cardMessageId: 'c1', actionIds: ['o1'],
    askedAt: '2026-12-19T00:00:00.000Z', expiresAt: '2026-12-20T10:00:00.000Z',
  }, { file });
  const logs = [];
  const newer = expiryNotice({ expires_at: '2026-12-25T10:00:00Z', changed_at: '2026-12-19T09:00:00Z' });
  const older = expiryNotice({ expires_at: '2026-12-22T10:00:00Z', changed_at: '2026-12-19T08:00:00Z' });
  assert.deepEqual(applyCardExpiryNotice(newer, { file, log: (m) => logs.push(m) }), { answeredCard: undefined });
  assert.deepEqual(applyCardExpiryNotice(older, { file, log: (m) => logs.push(m) }), { answeredCard: undefined });
  assert.equal(findPendingQuestion('c1', { file }).expiresAt, '2026-12-25T10:00:00.000Z');
  assert.equal(logs.length, 1);
  // A receipt that is not a notice is passed through as the card it answers.
  const receipt = { ...newer, content: { content_type: 'interaction_receipt', body: { origin: { conversation_id: 'o', message_id: 'c9' }, action_id: 'opt_0', selected_action_ids: ['opt_0'] } } };
  assert.equal(applyCardExpiryNotice(receipt, { file }).answeredCard, 'c9');
});

function expiryNotice(body = {}) {
  return {
    id: '1789889353000',
    type: 'INTERACTION_RECEIPT',
    sender_type: 'SYSTEM',
    conversation_id: 'sys-dm-1',
    content: {
      content_type: 'interaction_receipt',
      body: {
        schema: CARD_EXPIRY_CHANGED_SCHEMA,
        text: 'Ann changed the expiry of "ship?" from 12/20 10:00 to 12/22 18:00.',
        origin: { conversation_id: 'origin-1', message_id: 'c1' },
        title: 'ship?',
        previous_expires_at: '2026-12-20T10:00:00Z',
        expires_at: '2026-12-22T10:00:00Z',
        changed_by: { member_id: 'm-ann', kind: 'human' },
        changed_at: '2026-12-19T08:00:00Z',
        ...body,
      },
    },
  };
}

test('an expiry-change notice: facts, a rendering, a header element, and no answered card', () => {
  const msg = expiryNotice();
  const facts = cardExpiryChangeFacts(msg);
  assert.deepEqual(facts, {
    cardConversationId: 'origin-1', cardMessageId: 'c1', expiresAt: '2026-12-22T10:00:00Z',
    previousExpiresAt: '2026-12-20T10:00:00Z', changedByMemberId: 'm-ann', changedByKind: 'human', changedAt: '2026-12-19T08:00:00Z',
  });
  assert.match(formatReceiptForModel(msg), /^\[card expiry changed\] Ann changed/);
  assert.equal(receiptFacts(msg), null);
  // It names a card but answers nothing: the lost-receipt watcher must not count it.
  assert.equal(answeredCardOf(msg), undefined);
  assert.equal(answeredCardOf({ ...expiryNotice(), content: { content_type: 'interaction_receipt', body: { origin: { conversation_id: 'o', message_id: 'c9' }, action_id: 'opt_0', selected_action_ids: ['opt_0'] } } }), 'c9');

  const header = formatInboundForC4({ type: 'dm', id: 'sys-dm-1' }, { displayName: 'system' }, { content: 'x', messageId: 'm1' }, [], { cardExpiryChange: facts });
  assert.match(header, /<card-expiry-changed expires-at="2026-12-22T10:00:00Z" previous-expires-at="2026-12-20T10:00:00Z" card-conversation-id="origin-1" card-message-id="c1" changed-by-member-id="m-ann" changed-by-kind="human" changed-at="2026-12-19T08:00:00Z"\/>/);

  // Not trusted from a non-system sender, and not without a usable new time.
  assert.equal(cardExpiryChangeFacts({ ...msg, sender_type: 'HUMAN' }), null);
  assert.equal(cardExpiryChangeFacts(expiryNotice({ expires_at: 'later' })), null);
});

test('the card-expiry reference says a change on the card has the 10-minute floor and what to tell the person', () => {
  const doc = fs.readFileSync(fileURLToPath(new URL('../../references/reply-cards.md', import.meta.url)), 'utf8');
  const section = doc.slice(doc.indexOf('**Card expiry.**'), doc.indexOf('**Answers cannot be edited on the card.**'));
  assert.ok(section.length > 0);
  assert.match(section, /earliest time it accepts is 10 minutes from now/);
  assert.match(section, /Never suggest changing it on the card to an earlier time/);
});
