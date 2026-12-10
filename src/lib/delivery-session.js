/**
 * Delivery session (#372): a platform message that names the session group it
 * should be delivered to.
 *
 * It arrives as a `delivery` item of `metadata.context`, written by the
 * platform scheduler (cws-work) on a System Member DM:
 *
 *   { type: "delivery", audience: "agent", source: "platform",
 *     attrs: { session: "svc-wf-butler" } }
 *
 * `source` is stamped by cws-comm. `platform` is not proof of a System Member
 * on its own (cws-comm also stamps it on items such as `forwarded`), so the
 * sender check below is required as well.
 * On a multi-session Core such a message is handed to c4-receive with
 * `--session-group <session>` instead of the group its endpoint names
 * (`dm-<D>`), so it does not queue behind whatever the DM's thread is busy
 * with. Only the session group changes: the endpoint (the `reply via`
 * address) is untouched and still belongs to `dm-<D>` — scripts/session-group.js
 * answers from the endpoint alone — so Core refuses a reply sent from the svc
 * thread into that DM (CROSS_SESSION_OUTBOUND). The bridge therefore adds a
 * <delivery-context> element (message.js formatDeliveryContext) telling the
 * Agent not to reply there.
 *
 * A message is rerouted only when ALL of these hold (deliverySessionOf);
 * otherwise it is delivered exactly as before, with no error:
 *   - the sender is a platform System Member (isSystemSender);
 *   - the delivery item has audience=agent and source=platform;
 *   - the name matches DELIVERY_SESSION_PATTERN (a strict subset of Core's
 *     group-name rule, no `:`; the `svc-` prefix never collides with dm- /
 *     group- / sub-) and passes isValidSessionGroup;
 *   - the name is in the local allow list `delivery.allowed_sessions`
 *     (default ["svc-wf-butler"]), so a wrong upstream value can at most reach
 *     a group this machine already accepts, never create arbitrary new ones
 *     (each group is its own AI session);
 *   - the installed Core takes `--session-group` (readInboundCaps).
 *
 * Priority is not changed here: the `priority` item of a System Member
 * message still decides it (system-message.js inboundPriority).
 *
 * TEMPORARY fallback (`delivery.legacy_wf_butler_title`, default on): until
 * the upstream chain (282 workflows → cws-core → cws-work) writes the delivery
 * item, a System Member message with no delivery item that has the shape of
 * a butler dispatch goes to `svc-wf-butler`, if that name is allowed
 * (isLegacyWfButlerDispatch): the title token `[wf-butler <id> <id>]` (282
 * dispatch/butler.go) in the body AND, as the actual last line, the
 * `ref: event=task.assigned …` line cws-work appends to every scheduler DM
 * (scheduler_notifier.go appendRef). Other scheduler DMs that quote member
 * text — a comment notice (its excerpt is collapsed to one line, so it cannot
 * add a line of its own) or an Issue notice whose title has the token — end
 * with their own `ref: event=…` line and are not matched. Any task.assigned
 * DM still matches when the Task title it carries (the dispatched Task's own,
 * or an upstream Task's in a dependency-ready notice) has the token: titles
 * are written by whoever created the Task, so this is weaker than the item.
 * Worst case is a misrouted notice; nothing gains access. REMOVE this fallback and its config key once the delivery item ships
 * in PROD (plan §7).
 */

import { isSystemSender } from './system-message.js';
import { agentContextItem } from './message-context.js';
import { isValidSessionGroup } from './session-group.js';

/** Names a delivery item may give: `svc-` + lowercase letters, digits, hyphens (≤ 52 chars). */
export const DELIVERY_SESSION_PATTERN = /^svc-[a-z0-9][a-z0-9-]{0,47}$/;

/** `delivery.allowed_sessions` when not configured. */
export const DEFAULT_ALLOWED_SESSIONS = Object.freeze(['svc-wf-butler']);

/** TEMPORARY (see header): the title marker and the group it maps to. */
export const LEGACY_WF_BUTLER_TOKEN = /\[wf-butler [A-Za-z0-9][A-Za-z0-9_-]* [A-Za-z0-9][A-Za-z0-9_-]*\]/;
const TASK_ASSIGNED_REF_LINE = /^ref: event=task\.assigned(?: [a-z]+=[^\s]+)*$/;
export const LEGACY_WF_BUTLER_SESSION = 'svc-wf-butler';

/**
 * TEMPORARY: whether a System Member text is a butler dispatch — the
 * `[wf-butler <id> <id>]` token above the last line, and the last line (after
 * trailing whitespace) is exactly the scheduler's `ref: event=task.assigned …`.
 * @param {string} text - the raw message text (line breaks kept)
 */
export function isLegacyWfButlerDispatch(text) {
  if (typeof text !== 'string') return false;
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length < 2) return false;
  const last = lines.pop();
  return TASK_ASSIGNED_REF_LINE.test(last) && LEGACY_WF_BUTLER_TOKEN.test(lines.join('\n'));
}

/** Whether `name` may be used as a delivery session at all (before the allow list). */
export function isDeliverySessionName(name) {
  return typeof name === 'string' && DELIVERY_SESSION_PATTERN.test(name) && isValidSessionGroup(name);
}

/**
 * The effective `delivery` config block. Not in DEFAULT_CONFIG; defaults live
 * here (same style as resolveDmSeenConfig):
 *   - allowed_sessions: an array of names; entries that are not valid delivery
 *     session names are dropped. `[]` allows none (turns rerouting off). Not an
 *     array (absent, wrong type) → DEFAULT_ALLOWED_SESSIONS.
 *   - legacy_wf_butler_title: TEMPORARY fallback switch, on unless `false`.
 * @param {object} [deliveryConfig] - config.delivery
 * @returns {{allowedSessions: string[], legacyWfButlerTitle: boolean}}
 */
export function resolveDeliveryConfig(deliveryConfig) {
  const c = deliveryConfig && typeof deliveryConfig === 'object' ? deliveryConfig : {};
  const allowedSessions = Array.isArray(c.allowed_sessions)
    ? c.allowed_sessions.filter(isDeliverySessionName)
    : [...DEFAULT_ALLOWED_SESSIONS];
  return { allowedSessions, legacyWfButlerTitle: c.legacy_wf_butler_title !== false };
}

/**
 * The session group a message asks to be delivered to, when every condition in
 * the header holds; otherwise undefined (deliver as usual).
 *
 * @param {object} msg - the fetched message (sender_type, metadata)
 * @param {object} opts
 * @param {string} [opts.text] - the message text (for the temporary title fallback)
 * @param {{sessionGroup:boolean}} opts.caps - readInboundCaps() of this message
 * @param {object} [opts.config] - config.delivery (resolved here)
 * @returns {{session: string, via: 'delivery'|'legacy-title'}|undefined}
 */
export function deliverySessionOf(msg, { text = '', caps, config } = {}) {
  if (!caps?.sessionGroup) return undefined;
  if (!isSystemSender(msg)) return undefined;
  const { allowedSessions, legacyWfButlerTitle } = resolveDeliveryConfig(config);
  const allowed = (name) => isDeliverySessionName(name) && allowedSessions.includes(name);

  const item = agentContextItem(msg, 'delivery');
  if (item) {
    // A delivery item decides on its own: when it is present but not usable,
    // the message is delivered as usual (the title fallback does not apply).
    const session = item.attrs.session;
    if (item.source === 'platform' && allowed(session)) return { session, via: 'delivery' };
    return undefined;
  }

  // TEMPORARY: remove with `delivery.legacy_wf_butler_title` (see header).
  if (legacyWfButlerTitle && allowed(LEGACY_WF_BUTLER_SESSION) && isLegacyWfButlerDispatch(text)) {
    return { session: LEGACY_WF_BUTLER_SESSION, via: 'legacy-title' };
  }
  return undefined;
}
