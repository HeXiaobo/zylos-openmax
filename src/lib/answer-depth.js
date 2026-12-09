/**
 * Answer depth: the level a person picked in the OpenMax input box for the one
 * message they send (fast / medium / deep).
 *
 * It arrives as an `answer-depth` item of `metadata.context`:
 *
 *   { type: "answer-depth", audience: "agent", attrs: { level: "fast" | "deep" } }
 *
 * Medium is the default and is never sent: no item means medium, today's
 * behaviour. The bridge renders the level as a structural
 * <answer-depth level="..."/> element in the inbound header, so typed text
 * cannot forge it. The value comes from the sender's client, so only the two
 * known levels are rendered; "medium", a missing item or any other value
 * renders nothing (read as medium).
 */

import { agentContextItem } from './message-context.js';

const LEVELS = new Set(['fast', 'deep']);

/** The answer depth of a message: 'fast', 'deep', or null (medium). */
export function answerDepthOf(msg) {
  const level = agentContextItem(msg, 'answer-depth')?.attrs.level;
  return LEVELS.has(level) ? level : null;
}

/** Render the <answer-depth level="..."/> element; '' for medium / unknown. */
export function formatAnswerDepth(level) {
  return LEVELS.has(level) ? `<answer-depth level="${level}"/>` : '';
}
