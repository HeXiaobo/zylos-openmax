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
 * <answer-depth level="...">rule</answer-depth> element in the inbound header,
 * so typed text cannot forge it. The value comes from the sender's client, so
 * only the two known levels are rendered; "medium", a missing item or any
 * other value renders nothing (read as medium).
 *
 * The element carries the level's core rule, because the header is the one
 * place the Agent reads on every message; the full rule stays in
 * references/message-context.md.
 */

import { agentContextItem } from './message-context.js';
import { agentTimeZone, isValidTimeZone, zonedFields } from './local-time.js';

const NAMES = 'Name levels only as the person sees them (快 / 中 / 深, Fast / Medium / Deep).';
const RETRY = '[STRUCTURED]{"content":"SENTENCE","metadata":{"answer_depth_retry":{"level":"deep","source_message_id":"SOURCE_ID"}}}';
const FAST_RULE = 'Decide before any tool call. To find the answer, do not search the knowledge base, records or product FAQ, call a connector, read files or run anything: '
  + 'answer from what you already know, in one or two sentences. A question that needs a check first (product FAQ, usage or billing numbers, owner or permission checks), '
  + `or one you cannot answer from what you know, gets one sentence only, sent as ${RETRY}, SOURCE_ID being the source-message-id of message-context. `
  + 'level stays "deep", the value the button is shown for; the button resends the message at medium. ' + NAMES;
const LEVELS = new Set(['fast', 'deep']);

/**
 * The time and zone label the deep first line is written in: the Agent's
 * configured TZ (local-time.js), or UTC, labelled as such, when none is
 * configured or it is not a zone name. The one place that picks the source.
 */
export function depthClock(now = new Date(), timeZone = agentTimeZone()) {
  const zone = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  const f = zonedFields(now.getTime(), zone);
  const pad = (n) => String(n).padStart(2, '0');
  const off = Math.abs(f.offsetMinutes);
  const label = f.offsetMinutes === 0 ? 'UTC'
    : `UTC${f.offsetMinutes > 0 ? '+' : '-'}${Math.floor(off / 60)}${off % 60 ? `:${pad(off % 60)}` : ''}`;
  return { time: `${pad(f.hour)}:${pad(f.minute)}`, zone: label };
}

function deepRule({ time, zone }) {
  return `First reply right away with one line, 「在做，约 HH:MM（${zone}）交」 in Chinese or "On it, ready around HH:MM (${zone})" in English, `
    + `HH:MM being when you expect to finish. The message arrived at ${time} ${zone}; count from it, or from a later time if you know one. `
    + 'Then look things up fully, check them, and send the result as a new reply (see Message Context). ' + NAMES;
}

/** The answer depth of a message: 'fast', 'deep', or null (medium). */
export function answerDepthOf(msg) {
  const level = agentContextItem(msg, 'answer-depth')?.attrs.level;
  return LEVELS.has(level) ? level : null;
}

/** Render the <answer-depth level="...">rule</answer-depth> element; '' for medium / unknown. */
export function formatAnswerDepth(level, clock = depthClock) {
  if (level === 'fast') return `<answer-depth level="fast">${FAST_RULE}</answer-depth>`;
  if (level !== 'deep') return '';
  const c = clock();
  return `<answer-depth level="deep" now="${c.time}" zone="${c.zone}">${deepRule(c)}</answer-depth>`;
}
