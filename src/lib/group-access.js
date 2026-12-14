// Group access rules (group / group sub-conversation), pure so they
// can be unit-tested. The caller (comm-bridge.shouldHandleMessage) has already
// skipped self-echo, System Member and DM messages, and resolves who was
// mentioned and whether the sender is the owner.

import { groupScopeConversationId } from './subconversation.js';

export const NOTICE_GROUP_DISABLED =
  "Sorry, group chat is currently disabled.";
// The not-enabled refusal (group not in groups{}) is localized and names the
// owner (OPENM-869), so it is a kind here; the bridge renders the text with
// resolveGroupNotEnabledNotice once it knows the asker's language.
export const NOTICE_KIND_GROUP_NOT_ENABLED = 'group-not-enabled';
export const NOTICE_GROUP_SENDER_NOT_ALLOWED =
  "Sorry, you don't have permission to interact with me in this group.";

/**
 * Decide a group message. Returns the shape shouldHandleMessage returns:
 *   { handle: false, reason, userNotice?, noticeKind? }
 *   { handle: true, reason, mode, mentioned, groupCfg }
 *
 * A sub-conversation (`sub`, from subConversationOf) is gated exactly as a
 * message in its parent group: the parent's `groups{}` entry decides the
 * allowlist, mode and allowFrom, and the polite refusals are the parent's.
 * App and platform sub-conversations alike follow the parent's mode: in a
 * mention-mode group only an @ addresses the Agent.
 *
 * @param {object} p
 * @param {object} [p.access]          orgConfig.access
 * @param {string} p.conversationId    the conversation the message arrived in
 * @param {object|null} [p.sub]        subConversationOf(conv)
 * @param {string} [p.senderId]
 * @param {boolean} p.mentioned        structurally @-mentions this agent
 * @param {boolean} [p.addressed]      addressed to this agent without an @
 *                                     (addressed_member_ids, set by the server
 *                                     in a group topic where this agent is the
 *                                     one agent that has replied). In mention
 *                                     mode it counts as an @; in smart mode it
 *                                     changes nothing. It never earns a refusal
 *                                     notice or the owner's allowlist bypass.
 * @param {boolean} p.senderIsOwner
 */
export function decideGroupAccess({ access = {}, conversationId, sub = null, senderId, mentioned, addressed = false, senderIsOwner }) {
  const policy = access.groupPolicy || 'allowlist';
  const convId = groupScopeConversationId(conversationId, sub);
  const groupCfg = (access.groups || {})[convId];
  // Log label: names the parent when a sub-conversation is gated by it.
  const scope = convId === conversationId ? convId : `${convId} (parent of ${conversationId})`;

  if (policy === 'disabled') {
    return {
      handle: false,
      reason: 'group:disabled',
      userNotice: mentioned ? NOTICE_GROUP_DISABLED : undefined,
    };
  }

  // Owner @-mention bypasses the allowlist gate (mirrors zylos-feishu 1242).
  if (policy === 'allowlist' && !groupCfg && !(senderIsOwner && mentioned)) {
    return {
      handle: false,
      reason: `group:allowlist (${scope} not in groups{})`,
      ...(mentioned ? {
        userNotice: groupNotEnabledNotice({ lang: 'en' }),
        noticeKind: NOTICE_KIND_GROUP_NOT_ENABLED,
      } : {}),
    };
  }

  // mode: per-group `mode` if present, else default to 'mention'
  const mode = groupCfg?.mode || 'mention';
  const atted = mentioned || (mode === 'mention' && addressed);
  if (mode === 'mention' && !atted) {
    // No userNotice — this is normal background traffic, replying would spam.
    return { handle: false, reason: 'group:mention (not @-ed)' };
  }
  // mode === 'smart' bypasses the mention requirement

  // allowFrom: ['*'] / [] = all members allowed; otherwise restrict.
  // Owner is exempt from per-group allowFrom — matches zylos-feishu.
  const allowFrom = groupCfg?.allowFrom;
  if (allowFrom && allowFrom.length > 0 && !allowFrom.includes('*') && !senderIsOwner) {
    if (!allowFrom.map(String).includes(String(senderId))) {
      return {
        handle: false,
        reason: `group:allowFrom (sender ${senderId} not allowed in ${scope})`,
        userNotice: mentioned ? NOTICE_GROUP_SENDER_NOT_ALLOWED : undefined,
      };
    }
  }

  const ownerTag = (!groupCfg && senderIsOwner && mentioned) ? ' [owner-mention-bypass]' : '';
  return {
    handle: true,
    reason: `group:${policy}/${mode}${ownerTag}`,
    mode,
    mentioned: atted,
    groupCfg,
  };
}

// ── Not-enabled refusal (OPENM-869) ─────────────────────────────────────────

/**
 * A member locale (cws-core `locale`, the person's chosen UI language) as a
 * notice language: any zh / zh-* / zh_* → 'zh', any other set value → 'en',
 * unset / blank / not a string → null (unknown: the caller falls back).
 */
export function noticeLang(locale) {
  if (typeof locale !== 'string' || !locale.trim()) return null;
  return /^zh(?:$|[-_])/i.test(locale.trim()) ? 'zh' : 'en';
}

/** Asker's language → owner's language → English. */
export function pickNoticeLang({ askerLocale, ownerLocale } = {}) {
  return noticeLang(askerLocale) || noticeLang(ownerLocale) || 'en';
}

function cleanName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/\s+/g, ' ').trim().slice(0, 64);
}

/**
 * The text an asker sees when they @ the Agent in a group it is not enabled
 * in: ask the owner (by display name) to enable it in the group settings.
 * Without a name the wording stays neutral ("my owner" / "我的owner").
 */
export function groupNotEnabledNotice({ lang = 'en', ownerName } = {}) {
  const name = cleanName(ownerName);
  if (lang === 'zh') {
    return name
      ? `我还没在这个群开启。请联系我的owner ${name} 在群设置里为我开启后再 @ 我。`
      : '我还没在这个群开启。请联系我的owner 在群设置里为我开启后再 @ 我。';
  }
  return name
    ? `I'm not enabled in this group yet. Please ask my owner, ${name}, to enable me in the group settings, then @ me again.`
    : "I'm not enabled in this group yet. Please ask my owner to enable me in the group settings, then @ me again.";
}

/**
 * Render the not-enabled refusal for one asker. `getMember(id)` reads a
 * cws-core member (`{ display_name, locale, ... }`); a throw or empty result
 * counts as unknown and never fails the notice. The asker is read fresh each
 * time so a changed UI language applies to the next @. The owner is read only
 * when the asker's language or the owner's name is still unknown.
 *
 * @param {object} p
 * @param {string} [p.askerId]
 * @param {{member_id?: string, name?: string}} [p.owner]  orgConfig.owner
 * @param {(id: string) => Promise<object|null>} p.getMember
 * @returns {Promise<string>}
 */
export async function resolveGroupNotEnabledNotice({ askerId, owner = {}, getMember }) {
  const read = async (id) => {
    if (!id) return null;
    try { return (await getMember(id)) || null; } catch { return null; }
  };
  const asker = await read(askerId);
  let ownerName = cleanName(owner?.name);
  let ownerLocale;
  if (owner?.member_id && (!noticeLang(asker?.locale) || !ownerName)) {
    const o = await read(owner.member_id);
    ownerLocale = o?.locale;
    if (!ownerName) ownerName = cleanName(o?.display_name || o?.username);
  }
  return groupNotEnabledNotice({
    lang: pickNoticeLang({ askerLocale: asker?.locale, ownerLocale }),
    ownerName,
  });
}
