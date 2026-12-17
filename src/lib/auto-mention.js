/**
 * Outbound `@name` → structured mention (auto-attach).
 *
 * cws-comm only notifies the members a message's `mentions` name; it never
 * reads `@name` out of the text. An Agent that writes "@小B 请看" without the
 * matching `mentions` entry wakes nobody. So before a plain-text or
 * `[STRUCTURED]` send, every `@name` in the text is looked up in the target
 * conversation's roster (GET /conversations/{id}/members, read through the
 * caller's org-scoped `get`) and the member is added to `mentions` as
 * `{type:"member", member_id}`.
 *
 * Rules:
 *   - A name matches its roster display_name case-insensitively with the same
 *     word boundary as textHasAtName (send-body.js), so an attached mention
 *     always passes assertMentionsInText: a name ending in an ASCII letter,
 *     digit or "_" must not run into a letter, digit, "_", "-" or "."+letter/
 *     digit ("@luna.coco" is not "@luna"); names may hold spaces, dots and
 *     hyphens ("@zylos-Journeys", "@noah.yang", "@vega noah").
 *   - The longest matching name wins ("@noah.yang" → noah.yang, not noah).
 *   - Two members with that name (ambiguous), or no member at all
 *     (unresolved): no mention for that token, a stderr warning naming it.
 *   - Never a broadcast: "@所有人" / "@all" / "@所有Agent" … stay plain text
 *     (a broadcast is only ever explicit, see assertMayBroadcast).
 *   - "@" inside inline code, a fenced code block, or right after a letter,
 *     digit or ._%+- (an e-mail address such as a@b.com) is not a mention;
 *     nor is one right after "/" or ":" in a link (a run holding "://" or a
 *     host.tld, such as medium.com/@nova), or an npm scope (lower-case
 *     "@scope/name", such as @zylos/cli). "@小B/@小C", "cc:@nova" and
 *     "a/b/@nova" are mentions.
 *   - Explicit mentions are kept as given; a member already in them is not
 *     added again.
 *   - Fail-open: a roster that cannot be read (error, or no answer within
 *     ROSTER_TIMEOUT_MS) warns and the text is sent with only its explicit
 *     mentions. Nothing here ever blocks a send.
 */

import { rosterOf, ALL_WORD_RE, ALL_AGENTS_WORD_RE, normalizeMentions } from './send-body.js';

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
// Built on first use: send-body.js imports this module, so its regexes are
// not initialized yet while this one is evaluated.
let broadcastAtRe;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._%+-]/;
// The text run before an "@" that follows "/" or ":" is a link when it holds
// "://" or a host.tld ("medium.com/@nova"); "a/b/@nova", "cc:@nova" are not.
const LINK_RUN_RE = /:\/\/|[A-Za-z0-9-]\.[A-Za-z]{2,}/;
// An npm scope ("@zylos/cli"). All-lowercase "@nova/lidar" also reads as one.
const NPM_SCOPE_RE = /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9]/;
// The roster read is best effort: a hanging GET must not hold the send.
export const ROSTER_TIMEOUT_MS = 3000;

/** `text` with fenced blocks and inline code spans blanked (same length). */
export function maskCode(text) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  const lines = text.split('\n');
  let fence = null;
  const out = lines.map((line) => {
    const m = FENCE_RE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.slice(m[0].length).trim()) fence = null;
      return blank(line);
    }
    if (m && !(m[1][0] === '`' && line.slice(m[0].length).includes('`'))) {
      fence = m[1];
      return blank(line);
    }
    return line;
  }).join('\n');
  return out.replace(/(`+)[\s\S]*?\1/g, blank);
}

/** Start indices of every "@" that may be a member mention. */
function atCandidates(masked) {
  const at = [];
  for (let i = masked.indexOf('@'); i !== -1; i = masked.indexOf('@', i + 1)) {
    if (i > 0 && EMAIL_LOCAL_RE.test(masked[i - 1])) continue;
    if (i > 0 && (masked[i - 1] === '/' || masked[i - 1] === ':')) {
      const run = masked.slice(0, i).match(/\S*$/)[0];
      if (!run.startsWith('@') && LINK_RUN_RE.test(run)) continue;
    }
    if (!/[^\s@]/.test(masked[i + 1] || '')) continue;
    if (NPM_SCOPE_RE.test(masked.slice(i))) continue;
    broadcastAtRe ||= new RegExp(`(?:${ALL_WORD_RE.source})|(?:${ALL_AGENTS_WORD_RE.source})`, 'iy');
    broadcastAtRe.lastIndex = i;
    if (broadcastAtRe.test(masked)) continue;
    at.push(i);
  }
  return at;
}

function endsAtWordEdge(text, end, name) {
  if (!/[A-Za-z0-9_]$/.test(name)) return true;
  const rest = text.slice(end);
  return !/^[A-Za-z0-9_-]/.test(rest) && !/^\.[A-Za-z0-9]/.test(rest);
}

/**
 * Resolve the `@name` tokens of `text` against `roster` (Map member_id →
 * display_name, from rosterOf).
 * @returns {{memberIds: string[], unresolved: string[], ambiguous: string[]}}
 */
export function resolveAtMentions(text, roster) {
  const masked = maskCode(typeof text === 'string' ? text : '');
  const byName = new Map(); // lower-cased name → {name, ids}
  for (const [id, name] of roster) {
    const key = name.toLowerCase();
    if (!byName.has(key)) byName.set(key, { name, ids: [] });
    byName.get(key).ids.push(id);
  }
  const names = [...byName.values()].sort((a, b) => b.name.length - a.name.length);
  const memberIds = [];
  const unresolved = [];
  const ambiguous = [];
  for (const i of atCandidates(masked)) {
    const hit = names.find(({ name }) => masked.slice(i + 1, i + 1 + name.length).toLowerCase() === name.toLowerCase()
      && endsAtWordEdge(masked, i + 1 + name.length, name));
    const token = masked.slice(i).match(/^@[^\s@]{1,40}/)[0];
    if (!hit) unresolved.push(token);
    else if (hit.ids.length > 1) ambiguous.push(`@${hit.name}`);
    else if (!memberIds.includes(hit.ids[0])) memberIds.push(hit.ids[0]);
  }
  return { memberIds, unresolved: [...new Set(unresolved)], ambiguous: [...new Set(ambiguous)] };
}

/**
 * The `mentions` of each text in `texts`: its explicit mentions (wire form)
 * plus a `{type:"member", member_id}` for every resolved `@name` not already
 * in them. Reads the roster once, and only when some text has an "@" that
 * may be a mention. A text with nothing to add keeps `explicit` as given
 * (undefined stays undefined). Never throws for a roster problem.
 */
export async function autoMentions(conversationId, texts, explicit, verb, { get, apiPath }) {
  const wanted = texts.map((t) => typeof t === 'string' && atCandidates(maskCode(t)).length > 0);
  if (!wanted.some(Boolean)) return texts.map(() => explicit);
  let roster = null;
  try {
    roster = rosterOf(await get(apiPath(`/conversations/${conversationId}/members`), undefined, { timeoutMs: ROSTER_TIMEOUT_MS }));
    if (!roster) console.warn(`${verb} conversation ${conversationId} returned no member list; "@name" sent as plain text, no mention added`);
  } catch (e) {
    console.warn(`${verb} could not read the members of conversation ${conversationId} (${e.message}); "@name" sent as plain text, no mention added`);
  }
  if (!roster) return texts.map(() => explicit);
  const base = normalizeMentions(explicit) || [];
  return texts.map((t, k) => {
    if (!wanted[k]) return explicit;
    const { memberIds, unresolved, ambiguous } = resolveAtMentions(t, roster);
    for (const tok of ambiguous) {
      console.warn(`${verb} ${tok} matches more than one member of conversation ${conversationId}; sent without that mention (mention the member_id explicitly)`);
    }
    for (const tok of unresolved) {
      console.warn(`${verb} ${tok} matches no member of conversation ${conversationId}; sent without that mention`);
    }
    const have = new Set(base.filter((m) => m?.type === 'member').map((m) => m.member_id));
    const added = memberIds.filter((id) => !have.has(id)).map((member_id) => ({ type: 'member', member_id }));
    return added.length ? [...base, ...added] : explicit;
  });
}
