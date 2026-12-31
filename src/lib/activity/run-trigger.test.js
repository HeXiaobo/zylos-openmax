import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRunTrigger } from './run-trigger.js';

const findRun = (message, convType, selfMemberId, mentionIds) =>
  describeRunTrigger({ message, convType, selfMemberId, mentionIds }).mayHaveRun;
const trigger = (message, conversationId, messageId) =>
  describeRunTrigger({ message, conversationId, messageId }).trigger;

test('classifies backend run candidates independently of plugin group policy', () => {
  const self = 'agent';
  const peer = { sender_id: 'peer' };
  assert.equal(findRun(peer, 'dm', self, []), true);
  assert.equal(findRun({ sender_id: self }, 'dm', self, []), false);
  assert.equal(findRun(peer, 'group', self, [self]), true);
  assert.equal(findRun(peer, 'group', self, ['human']), false);
  assert.equal(findRun({ ...peer, addressed_member_ids: ['other', self] }, 'group', self, []), true);
  assert.equal(findRun({ ...peer, addressed_member_ids: ['other'] }, 'group', self, []), false);
});


test('a topic root is resolved by topic and root ID in both live and replay paths', () => {
  const expected = { conversation_id: 'topic', trigger_message_id: '123' };
  assert.deepEqual(trigger({ topic_conversation_id: 'topic' }, 'parent', '123'), expected);
  const replay = { message: { posted_as_topic: true, topic: { subconversation_id: 'topic' } } };
  assert.deepEqual(trigger(replay, 'parent', '123'), expected);
  assert.deepEqual(trigger({ message: { origin: { conversation_id: 'card' } } }, 'system', '456'), {
    conversation_id: 'system', trigger_message_id: '456',
  });
});

test('unreadable group messages from other senders are candidates for run lookup', () => {
  const selfMemberId = 'agent';
  const unreadableGroupMessage = { convType: 'group', selfMemberId, contentUnavailable: true };
  assert.equal(describeRunTrigger({
    ...unreadableGroupMessage,
    message: { sender_id: 'peer' },
  }).mayHaveRun, true);
  assert.equal(describeRunTrigger({
    ...unreadableGroupMessage,
    message: { sender_id: selfMemberId },
  }).mayHaveRun, false);
});
