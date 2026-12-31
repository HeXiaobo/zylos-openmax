import { startedTopicOf } from '../interaction-receipt.js';
import { isSelfAddressed, isSelfMentioned } from '../self-mention.js';

export function describeRunTrigger({ message, conversationId, messageId, convType, selfMemberId, mentionIds, contentUnavailable = false }) {
  const sender = message.sender_id ?? message.message?.sender_id;
  const addressedIds = message.addressed_member_ids ?? message.message?.addressed_member_ids;
  const mayHaveRun = Boolean(selfMemberId) && sender !== selfMemberId && (
    contentUnavailable || convType === 'dm'
    || isSelfAddressed({ addressedIds, selfMemberId })
    || isSelfMentioned({ mentionIds, selfMemberId })
  );
  return {
    mayHaveRun,
    trigger: {
      conversation_id: startedTopicOf(message) || conversationId,
      trigger_message_id: String(messageId),
    },
  };
}
