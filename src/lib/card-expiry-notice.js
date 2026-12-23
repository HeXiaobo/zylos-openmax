/**
 * The bridge's handling of an interaction receipt that may be a card's
 * expiry-change notice: move the expiry on the local record, and say which
 * card (if any) the receipt answers. A notice answers nothing, so it must not
 * reach the lost-receipt watcher as the card's answer.
 */
import { answeredCardOf, cardExpiryChangeFacts } from './interaction-receipt.js';
import { updatePendingExpiry } from './pending-question.js';

export function applyCardExpiryNotice(msg, { file, log = () => {}, warn = () => {} } = {}) {
  const facts = cardExpiryChangeFacts(msg);
  if (facts?.cardMessageId) {
    try {
      if (updatePendingExpiry(facts.cardMessageId, facts.expiresAt, facts.changedAt, file ? { file } : undefined)) {
        log(`card ${facts.cardMessageId} now expires at ${facts.expiresAt}`);
      }
    } catch (e) {
      warn(`expiry change for card ${facts.cardMessageId} not recorded: ${e.message}`);
    }
  }
  return { answeredCard: answeredCardOf(msg) };
}
