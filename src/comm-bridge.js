#!/usr/bin/env node

/**
 * Communication bridge — PM2 service entry point.
 *
 * Multi-org architecture:
 *   1. Reads `config.orgs.*` (enabled entries only).
 *   2. Opens ONE WebSocket per enabled org. Each connection is independent:
 *      its own urlProvider (per-org ws-ticket), its own message handler bound
 *      to that org's identity and access policy, its own reconnect lifecycle.
 *   3. Inbound `message` frames go through per-org `shouldHandleMessage`
 *      (lark-style dmPolicy / groupPolicy / per-group config / owner) before
 *      being forwarded to C4.
 *   4. A single org going terminal (4002/4005/4006) only stops that org's
 *      WS; other orgs keep running. The process exits only if every enabled
 *      org has gone terminal.
 *
 * Conversation type lookup: when an inbound message arrives, the frame
 * carries conversation_id but not the conversation type. We fetch the
 * conversation via REST once and cache it for the dedup TTL window.
 */

import path from 'path';
import { execFile } from 'child_process';

import { loadConfig, watchConfig, enabledOrgs, bindOwner, setOwner, updateOwnerName, setSelfDisplayName, updateConfig } from './lib/config.js';
import {
  POLICY_UPDATED_EVENT, handlePolicyUpdated, handleLegacyPolicyEvent, buildReportedPolicy,
} from './lib/agent-policy.js';
import { registerConvOrg, lookupConvOrg, lookupConvRecord, convRecordFields } from './lib/conv-org.js';
import { endpointOf, endpointOfRecord, sessionGroupFromEndpoint } from './lib/session-group.js';
import {
  forwardToC4, readInboundCaps, fetchConversationRecord, conversationKindPending, getC4ReceivePath, CARD_RETRY, TRY_LATER,
} from './lib/c4-receive.js';
import { createSelfNameHydrator } from './lib/self-name-hydration.js';
import { WsClient, createDeduper } from './lib/ws.js';
import { resolveInboundContent } from './lib/inbound-content.js';
import {
  unreadableReasonOf, routeContentFetchFailure, MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP,
} from './lib/unreadable-message.js';
import { formatInboundForC4, formatEndpoint, newClientMsgId, senderText } from './lib/message.js';
import { isSystemSender, senderMemberFrom, inboundPriority } from './lib/system-message.js';
import { deliverySessionOf } from './lib/delivery-session.js';
import {
  handleImOwnerNotice, createDedup, refreshOwnerEndpoint, IM_OWNER_NOTICE_TYPE,
} from './lib/im-owner-notice.js';
import { createImOwnerNoticeReporter } from './lib/im-owner-notice-reporter.js';
import { classifySystemEvent, isSenderlessUpdate, routeImOwnerNotice } from './lib/system-event-routing.js';
import { cardExpiryChangeFacts, formatReceiptForModel, isReceiptRedirect, receiptFacts, resolveReplyTarget } from './lib/interaction-receipt.js';
import { connectorPreferenceOf } from './lib/connector-preference.js';
import { skillPreferenceOf, skillPreferenceApplies } from './lib/skill-preference.js';
import { registerSkillTurn, dropSkillTurn, noteSkillTurnSessionGroup } from './lib/activity/skills-used.js';
import {
  createSkillUsageReporter, isSkillUsageTurn, forwardDropsSkillTurn, skillTurnSessionGroup, SKILL_USAGE_TICK_MS,
} from './lib/skill-usage-reporter.js';
import { workflowRefOf } from './lib/wf-context.js';
import { genericAgentContextItems } from './lib/message-context.js';
import {
  prereadForMessage, wantsPreread, prereadRoomEstimate, isDmRecord, createOrderLock,
  DEFAULT_TIMEOUT_MS as PREREAD_DEFAULT_TIMEOUT_MS,
} from './lib/context-preread.js';
import { answerDepthOf } from './lib/answer-depth.js';
import { quoteExcerptOf, quoteItemsOf, quotedMessageText } from './lib/quote-excerpt.js';
import { chatHistoryOf, isChatHistory, FORWARDED_CONVERSATION } from './lib/forwarded.js';
import { formatStructuredForModel } from './lib/structured-body.js';
import { isSiblingAgentSender } from './lib/dm-access.js';
import { decideGroupAccess, NOTICE_KIND_GROUP_NOT_ENABLED, resolveGroupNotEnabledNotice } from './lib/group-access.js';
import { subConversationOf, fetchesConversationContext } from './lib/subconversation.js';
import { downloadInboundAttachment, collectInboundMedia } from './lib/inbound-media.js';
import { getForOrg, postForOrg, putForOrg, delForOrg, apiPath, getForOrgWithHeaders } from './lib/client.js';
import { createChannelInstaller } from './lib/channel-connector.js';
import {
  createBrowserRemoteConnector, isBrowserRemoteCommand, relayUrlFromBase, BROWSER_RECONCILE_INTERVAL_MS,
  NO_PUBLIC_DOMAIN_NOTICE, createRelayUrlResolver,
} from './lib/browser-remote-connector.js';
import { enqueueControl } from './lib/session-control.js';
import { isSandboxed, zylosDir } from './lib/sandbox.js';
import { createCoreSessionGroups } from './lib/core-session-group.js';
import { createComputerRemoteConnector, isComputerRemoteCommand } from './lib/computer-remote-connector.js';
import { logSystemFrame } from './lib/system-events.js';
import { createReceiptWatcher, CARD_RECORDED_EVENT } from './lib/receipt-watch.js';
import { createDmSeenWatcher, resolveDmSeenConfig, drainSentMarkers, buildUnseenPrompt, SENT_DIR } from './lib/dm-seen-watch.js';
import { applyCardExpiryNotice } from './lib/card-expiry-notice.js';
import { findPendingQuestion } from './lib/pending-question.js';
import { recordConfirmReceiptWithHint } from './lib/connector-confirm.js';
import { createConnectResultQueue, CONNECT_RESULT_RESEND_INTERVAL_MS } from './lib/connect-result-queue.js';
import { createOnlineReporter } from './lib/online-report.js';
import { createMarketSupervisor, hasSelfMemberId } from './lib/market-supervisor.js';
import { createMarketSyncController, handleMarketSyncEvent, MARKET_SYNC_EVENT } from './lib/market-sync.js';
import { createDefaultReadinessGate, createGatedOnlineReporter } from './lib/agent-readiness.js';
import { createReadinessTrigger } from './lib/readiness-trigger.js';
import { getAccessToken, getWsTicket, invalidate as invalidateToken, onMemberIdWriteBack } from './lib/token.js';
import fs from 'fs';
import { loadOrgSession, saveOrgSession, RUNTIME_DIR } from './lib/session.js';
import { decideOpenPath, canCatchUp, isBootstrappedFor, beginRebindReplay, markBootstrappedIfCompleted, recordSeqOrReleaseId, routeSync } from './lib/sync-bootstrap.js';
import {
  handleConnectionEventSerialized, sendOwnerReauthDm, buildConnectionAuthorizedNotice,
  enqueueOwnerSessionNotice, browserNoticeOrg,
} from './lib/connection-events.js';
import { createInboxLedger } from './lib/inbox-ledger.js';
import { seedSessionFromLedger, commitIdentityRebind } from './lib/inbox-rebind.js';
import { deliverWithInSweepRetry } from './lib/sync-head-retry.js';
import { logAndRecord, ensureReplay, setLimits } from './lib/group-history.js';
import { gatherRecentContext } from './lib/conversation-context.js';
import { checkForUpdates, notifyUpgradeComplete, startAutoUpgradeSchedule } from './lib/auto-upgrade.js';
import { createMetricsReporter, createMetricsReadinessEvaluator } from './lib/metrics-reporter.js';
import { createChannelLivenessReporter } from './lib/channel-liveness-reporter.js';
import { createDashboardClient, createDashboardSocket, persistKeyToConfigSection } from './lib/dashboard-client.js';
import { createGroupLauncher, LAUNCH_TIMEOUT_MS } from './lib/group-launch.js';
import { readCoreVersion } from './lib/core-version.js';
import { getDashboardPort } from './lib/dashboard-address.js';
import { createTaskInventoryCollector, createTaskInventoryReporter } from './lib/task-inventory-reporter.js';
import TaskRegistry from './lib/task-registry.js';
import { startLogRotation } from './lib/log-rotate.js';
import { settleWithin } from './lib/shutdown-deadline.js';
import { isOrgLLMSuspended, OVERDUE_NOTICE, shouldSendOverdueNotice } from './lib/billing-status.js';
import {
  AGENT_DIAGNOSTICS_CONFIG_EVENT,
  applyDiagnosticsConfig,
  createDiagnosticsHandler,
} from './lib/diagnostics.js';
import { isSelfAddressed, isSelfMentioned } from './lib/self-mention.js';
import { createActivity } from './lib/activity/index.js';
import { createRunApi } from './lib/activity/run-api.js';
import { describeRunTrigger } from './lib/activity/run-trigger.js';
import { createGroupEventsReader } from './lib/activity/group-events.js';
import { groupsReadNotice } from './lib/groups-read-notice.js';
import { alignSkillManifest } from './market/skill-manifest.js';

const LOG_PREFIX = '[comm-bridge]';

// Once at start, before anything can fail: openmax's own auto-upgrade (--mode overwrite) brings the shipped
// c4.session_start_shards back, and on Core 1.0.x / 1.1.0-beta that fails every C4 send until post-upgrade removes it
// again; an upgrade killed before post-upgrade would leave it so (#433). See src/market/skill-manifest.js.
alignSkillManifest({ log: (l) => console.log(`${LOG_PREFIX} ${l}`), error: (l) => console.error(`${LOG_PREFIX} ${l}`) });
const CHANNEL = 'openmax';

// Hardcoded message defaults (aligned with zylos-lark). `config.message.*`
// may override either; if absent, these apply. Operator-edited config.json
// files don't need to mention `message` at all.
const DEFAULT_CONTEXT_MESSAGES = 5;
const DEFAULT_CONTEXT_MAX_MESSAGES = 15;
// (DEFAULT_DEDUP_TTL_MS removed — deduper is count-based, ttlMs was dead code)
const DEFAULT_DEDUP_MAX_ENTRIES = 3000;
// Inbound content-fetch retry. A WS "message" frame carries only metadata; the
// body is fetched via GET /messages/{id}. On a transient GET failure we retry
// once before giving up (and skipping the empty forward). Overridable via
// `config.message.{content_fetch_retries,content_fetch_retry_delay_ms}`.
const DEFAULT_CONTENT_FETCH_RETRIES = 1;        // extra attempts after the first
const DEFAULT_CONTENT_FETCH_RETRY_DELAY_MS = 400;
// In-sweep retry of a content-fetch-failing catch-up head (see sync-head-retry.js).
// Drives the durable give-up counter to its threshold within a SINGLE /sync
// sweep so a permanently-unfetchable head is skipped even on a stable connection
// that never reconnects (the catch-up wedge). The attempt cap is a safety net;
// it comfortably exceeds the give-up threshold (MAX_CONTENT_FETCH_ATTEMPTS=5 in
// content-fetch-giveup.js), so the normal path ends on giveUp, not the cap.
const DEFAULT_SYNC_HEAD_RETRY_DELAY_MS = 400;
const SYNC_HEAD_MAX_INSWEEP_ATTEMPTS = 10;
// Whole-sweep backstop: total in-sweep RE-attempts (attempts beyond each event's
// first) budgeted across one /sync sweep. One permanently-bad head costs
// (give-up threshold − 1) = 4 retries before it is skipped; a budget of 20 lets
// several distinct bad heads be skipped in a single sweep while bounding the
// worst-case added latency (~budget × backoff). Once exhausted, later transient
// failures in the same sweep halt (deferred to the next reconnect) instead of
// retrying in-sweep — so a pathological backlog of many bad heads can't drag one
// catch-up sweep out indefinitely while holding the _syncInFlight guard.
const SYNC_SWEEP_MAX_RETRY_BUDGET = 20;

// #148 identity-rebind: bounded deadline for the GET /api/v1/sync/status probe
// used to re-seed the watermark after a member_id change. On timeout/error the
// rebind is NOT performed (logged, retried next reconnect — owner decision: no
// blind degrade), so this must never hang the onOpen recovery path.
const DEFAULT_SYNC_STATUS_TIMEOUT_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Hardcoded WS operational defaults. `config.server.{reconnect_max_delay,
// heartbeat_interval}` may override either; if absent, these apply.
const DEFAULT_WS_RECONNECT_MAX_MS = 30 * 1000;    // 30_000
const DEFAULT_WS_HEARTBEAT_MS     = 30 * 1000;    // 30_000
// Client-initiated WS ping cadence. Must stay comfortably below the ws.js
// frame-watchdog window (heartbeatIntervalMs*2 + 5s = 65s at defaults) so the
// watchdog never starves when server pings don't reach us. Overridable via
// `config.server.ws_ping_interval_seconds` (seconds).
const DEFAULT_WS_PING_INTERVAL_MS = 20 * 1000;    // 20_000
// Stall supervisor. A dial stuck in CONNECTING is not "disconnected" — no close
// arrives, so the reconnect path is never entered — hence a phase-based check
// rather than a liveness one. The threshold must sit above ws.js's own dial
// deadline so this only ever catches what that missed.
const WS_STALL_CHECK_INTERVAL_MS = 30 * 1000;
const WS_STALL_THRESHOLD_MS      = 90 * 1000;

const tasks = new TaskRegistry();

// Skills used per Web DM turn (OPENM-1396): turns are registered by the
// message handler and reported to cws-core after their turn_end by the
// 'skill-usage' task below. Not gated on OPENMAX_ACTIVITY.
const skillUsage = createSkillUsageReporter({ log, warn });

const handleAgentDiagnostics = createDiagnosticsHandler({
  isEnabled: () => config.diagnostics?.enabled === true,
  postForOrg,
  apiPath,
  log,
  warn,
});

const C4_CONTROL = path.join(
  zylosDir(process.env, process.env.HOME || ''),
  '.claude/skills/comm-bridge/scripts/c4-control.js',
);

function log(...a)  { console.log(LOG_PREFIX, ...a); }
function warn(...a) { console.warn(LOG_PREFIX, ...a); }

const coreSessionGroups = createCoreSessionGroups({ execFile, warn });

async function enqueueSessionNotice(content, group, label) {
  const namespace = isSandboxed() ? await coreSessionGroups.namespace() : undefined;
  return enqueueControl(content, { execFile, controlPath: C4_CONTROL, group, namespace, label, log, warn });
}

function notifyOwnerSession(orgConfig, content, label) {
  return enqueueOwnerSessionNotice(orgConfig, content, label, {
    enqueue: enqueueSessionNotice,
    // Same launch step as ordinary inbound messages (forwardInbound): when the
    // notice is the first message of the owner DM group, the group starts with
    // the conversation's launch model instead of the default (#382).
    prepareGroup: (sessionGroup, ep) => getGroupLauncher().prepare(sessionGroup, ep),
    registerConv: (conversationId, orgId, conv) => registerConvOrg(conversationId, orgId, convRecordFields(conv)),
    warn,
  });
}

let config = loadConfig();
const skillUsageEnabled = config.skillUsage?.enabled === true;
// Agent execution-process visibility (agent_activity frames + reply
// top-level agent_run). Off by default in this fork. Explicit OPENMAX_ACTIVITY
// or config.activity.enabled can enable it; a recognized env value wins.
// A change needs a restart. Its timers are TaskRegistry tasks on `tasks` (activity-cleanup
// hourly; activity-emit / -poll / -discovery only while a run is open).
// Multi-session hosts take steps from Core's events of each run's own session
// group (#497), read through the shared Dashboard client created below (only
// called once a run is open, long after start-up).
let groupEventsReader = null;
const activity = createActivity({
  config, log, warn, tasks,
  runApi: createRunApi({ postForOrg, putForOrg, apiPath }),
  readGroupEvents: (group, query) => (groupEventsReader ??= createGroupEventsReader({
    dashboard: dashboardClient, port: () => getDashboardPort(),
  }))(group, query),
  // Without groups.read, cards show status only. When activity is explicitly
  // enabled, the owner is told once per plugin version how to grant it.
  onGroupsReadDenied: () => {
    void processImOwnerNotice({ slug: 'openmax' }, groupsReadNotice()).catch(() => warn('groups.read notice failed'));
  },
});
setLimits(
  config.message?.context_messages ?? DEFAULT_CONTEXT_MESSAGES,
  config.message?.context_max_messages ?? DEFAULT_CONTEXT_MAX_MESSAGES,
);
// Persist the deduper's seen-id window to disk (runtime/dedup.json) so a
// restart/reconnect catch-up re-pull is deduped by message_id. Retention is
// count-based: keep the most recent `maxEntries` ids (default 3000, covering
// 1.5× SYNC_MAX_EVENTS). Overridable via `config.message.dedup_max_entries`.
const DEDUP_PATH = path.join(RUNTIME_DIR, 'dedup.json');
const dedupe = createDeduper({
  persistPath: DEDUP_PATH,
  maxEntries: config.message?.dedup_max_entries ?? DEFAULT_DEDUP_MAX_ENTRIES,
});

// org_id → cached Conversation row (response_mode no longer used for filter
// but other fields like `type` are still useful)
const conversationCache = new Map();

// `${orgId}:${memberId}` → resolved display name. Member display names are
// stable for the life of the process; caching avoids a /members/{id} lookup
// per inbound message (and per context line) for the same sender.
const memberNameCache = new Map();

// message_id → { text, ts }. TTL slightly over 2 min (the recall window).
const MSG_TEXT_TTL_MS = 130_000;
const recentMsgTextCache = new Map();

function cacheMessageText(messageId, text) {
  if (!messageId || !text) return;
  recentMsgTextCache.set(messageId, { text, ts: Date.now() });
  // Lazy eviction: prune expired entries when cache grows past 500
  if (recentMsgTextCache.size > 500) {
    const now = Date.now();
    for (const [k, v] of recentMsgTextCache) {
      if (now - v.ts > MSG_TEXT_TTL_MS) recentMsgTextCache.delete(k);
    }
  }
}

function getCachedMessageText(messageId) {
  const entry = recentMsgTextCache.get(messageId);
  if (!entry) return '';
  if (Date.now() - entry.ts > MSG_TEXT_TTL_MS) {
    recentMsgTextCache.delete(messageId);
    return '';
  }
  return entry.text;
}

// =============================================================================
// REST helpers
// =============================================================================

/**
 * Resolve a member's display name from cws-core, cached per process.
 * Returns null when the member can't be resolved (caller falls back to the id).
 */
async function fetchMemberName(orgId, memberId) {
  if (!memberId) return null;
  const key = `${orgId}:${memberId}`;
  if (memberNameCache.has(key)) return memberNameCache.get(key);
  try {
    const m = await getForOrg(orgId, apiPath(`/members/${memberId}`));
    const name = m?.display_name || m?.username || null;
    if (name) memberNameCache.set(key, name);
    return name;
  } catch (e) {
    warn(`fetchMemberName ${memberId} failed:`, e.message);
    return null;
  }
}

// `${orgId}:${memberId}` → { ownerId, ts }. A member's owner_member_id can
// change via cws-core transfer-owner, so — unlike display names — this is cached
// with a short TTL and refreshed on expiry. Empty owner ("") is cached too, to
// avoid re-hitting cws-core for senders that legitimately have no owner.
const MEMBER_OWNER_TTL_MS = 300_000;
const memberOwnerCache = new Map();

// fetchMemberOwner reads a member's owner_member_id from cws-core, the
// authoritative source for ownership. Used by the DM sibling-agent exemption:
// the inbound frame carries sender_type/sender_id (cws-comm sets them from the
// authenticated principal, so they're trustworthy) but NOT the sender's owner,
// so we resolve it here — the same member lookup syncOwnerFromCore already uses.
// Returns "" on miss/error so callers treat "owner unknown" as "not a sibling"
// (fail-closed).
async function fetchMemberOwner(orgId, memberId) {
  if (!memberId) return '';
  const key = `${orgId}:${memberId}`;
  const hit = memberOwnerCache.get(key);
  if (hit && Date.now() - hit.ts < MEMBER_OWNER_TTL_MS) return hit.ownerId;
  try {
    const m = await getForOrg(orgId, apiPath(`/members/${memberId}`));
    const ownerId = m?.owner_member_id || '';
    memberOwnerCache.set(key, { ownerId, ts: Date.now() });
    return ownerId;
  } catch (e) {
    warn(`fetchMemberOwner ${memberId} failed:`, e.message);
    return '';
  }
}

async function fetchConversation(orgId, conversationId) {
  if (conversationCache.has(conversationId)) return conversationCache.get(conversationId);
  try {
    const conv = await getForOrg(orgId, apiPath(`/conversations/${conversationId}`));
    conversationCache.set(conversationId, conv);
    return conv;
  } catch (e) {
    warn(`fetchConversation ${conversationId} failed:`, e.message);
    return null;
  }
}

// probeConversationAccess re-checks whether this agent can still read a
// conversation after one of its messages failed with 403/404 (#182 in
// coco-workspace/cws-zylos-runtime). Unlike fetchConversation it bypasses
// conversationCache (which may still hold the record from when the agent was a
// member) and does not swallow the error: the caller needs its status.
async function probeConversationAccess(orgId, conversationId) {
  try {
    await getForOrg(orgId, apiPath(`/conversations/${conversationId}`), undefined, { quietStatuses: [403, 404, 410] });
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error };
  }
}

async function fetchRecentMessages(orgId, conversationId, beforeSeq, limit) {
  try {
    const r = await getForOrg(orgId, apiPath(`/conversations/${conversationId}/messages`), {
      before_seq: beforeSeq,
      limit:      limit || 10,
    });
    return r?.data || [];
  } catch (e) {
    warn('fetchRecentMessages failed:', e.message);
    return [];
  }
}

/**
 * Whether this agent sent the card a `card.interaction.recorded` event names.
 * A pending question on file is ours by construction; otherwise read the card
 * and compare its sender to self. Unknown (no self id / fetch failed) is "no".
 */
async function isOwnCard(orgConfig, { messageId, conversationId }) {
  if (findPendingQuestion(messageId)) return true;
  const selfMemberId = orgConfig.self?.member_id;
  if (!selfMemberId || !conversationId) return false;
  const detail = await fetchMessageDetail(orgConfig.org_id, conversationId, messageId);
  const sender = detail?.sender_id || detail?.message?.sender_id;
  return !!sender && String(sender) === String(selfMemberId);
}

async function fetchMessageDetail(orgId, conversationId, messageId) {
  try {
    return await getForOrg(orgId, apiPath(`/conversations/${conversationId}/messages/${messageId}`));
  } catch (e) {
    warn(`fetchMessageDetail conv=${conversationId} msg=${messageId} failed:`, e.message);
    return null;
  }
}

/**
 * Send a brief refusal back to the sender when shouldHandleMessage drops a
 * message with a userNotice set. Posted as a reply (parent_id = original) so
 * the sender sees it in-thread on clients that render reply chains. Errors
 * are logged and swallowed — we never want a reject-notice failure to mask
 * the underlying drop decision.
 */
async function sendRejectNotice(orgConfig, msg, text) {
  try {
    await postForOrg(
      orgConfig.org_id,
      apiPath(`/conversations/${msg.conversation_id}/messages`),
      {
        client_msg_id: newClientMsgId(),
        type:          'AGENT_TEXT',
        content: {
          content_type: 'text',
          body:         { text },
          attachments:  [],
        },
        // cws-core's sendMessageRequest expects parent_id as a string. The
        // notification frame may carry numeric `id` (e.g. real-time WS) or a
        // string `id` (e.g. sync catch-up); normalize to avoid HTTP 422
        // "expected string, location body.parent_id".
        parent_id: String(msg.id),
      },
    );
  } catch (e) {
    warn(`[${orgConfig.slug}] reject notice for msg=${msg.id} failed: ${e.message}`);
  }
}

/**
 * The refusal text for a dropped message. The group not-enabled refusal is
 * localized to the asker's UI language (then the owner's, then English) and
 * names the owner (OPENM-869); member reads are uncached so a changed
 * language applies to the next @, and any read failure falls back to English /
 * neutral wording. Every other notice is the decision's fixed text.
 */
async function rejectNoticeText(orgConfig, msg, decision) {
  if (decision.noticeKind !== NOTICE_KIND_GROUP_NOT_ENABLED) return decision.userNotice;
  return resolveGroupNotEnabledNotice({
    askerId: msg.sender_id,
    owner: orgConfig.owner,
    // Bounded: a hung member read must not hold the refusal (falls back to en).
    getMember: (id) => getForOrg(orgConfig.org_id, apiPath(`/members/${id}`), undefined, { timeoutMs: 3000 }),
  });
}

let imOwnerNotices;
function getImOwnerNotices() {
  if (!imOwnerNotices) {
    const dedup = createDedup();
    imOwnerNotices = { dedup, reporter: createImOwnerNoticeReporter({ dedup, postForOrg, apiPath, warn }) };
  }
  return imOwnerNotices;
}

async function processImOwnerNotice(orgConfig, imNotice) {
  const { dedup, reporter } = getImOwnerNotices();
  await handleImOwnerNotice(imNotice, {
    dedup,
    resultReporter: reporter,
    selfMemberId: orgConfig.self?.member_id,
    log: (m) => log(`[${orgConfig.slug}] ${m}`),
    warn: (m) => warn(`[${orgConfig.slug}] ${m}`),
  });
}

/**
 * The conversation's platform type, lower-cased: from its record, else the
 * type stored for it in conv-org-map.json (types never change), else 'dm'
 * (the long-standing default when neither is known).
 */
function convTypeOf(conv, conversationId) {
  return (conv?.type || lookupConvRecord(conversationId)?.type || '').toLowerCase() || 'dm';
}

/**
 * The session-group kind of a conversation (dm / group / sub): from its record
 * when there is one, else from the type stored for it. null when neither says
 * (or it is a type with no session group: STRAT, BROADCAST, BRIDGE).
 */
/**
 * The endpoint fields naming a conversation's session group on a
 * multi-session Core: `{endpointType, parentConversationId?}` (the parent only
 * for a platform topic), or null when it has none. From the record when we
 * have it, else from the stored type.
 */
function conversationEndpointOf(conv, conversationId) {
  return conv ? endpointOfRecord(conv) : endpointOf(lookupConvRecord(conversationId));
}

// Keep full-access calls in the main service. Only legacy HTTP needs separate keys.
const dashboardSocket = createDashboardSocket({
  notify: notice => processImOwnerNotice({ slug: 'openmax' }, notice),
  warn,
});

// Conversation model at creation (plan conv-model-at-creation v0.4 §5.2): a
// new session group starts with the model cws-core chose for the conversation.
// Created on first use. On older Core it has its own key (openmax-groups,
// groups.read / groups.control / groups.settings), separate from the read-only
// metrics key.
let groupLauncher = null;
function getGroupLauncher() {
  if (groupLauncher) return groupLauncher;
  const dashboard = createDashboardClient({
    dashboardSocket,
    log, warn,
    dashboardApiKey: config.groupLaunch?.dashboardApiKey || '',
    keyName: 'openmax-groups',
    keyScope: 'groups.read,groups.control,groups.settings',
    persistKey: persistKeyToConfigSection('groupLaunch'),
    configKey: 'groupLaunch.dashboardApiKey',
    purpose: 'starting new session groups with their conversation model',
  });
  groupLauncher = createGroupLauncher({
    dashboard,
    dashboardPort: () => getDashboardPort(),
    readCoreVersion: () => readCoreVersion(),
    // Core assigns this component's namespace (#387/#389); never `openmax:` + name.
    namespace: () => coreSessionGroups.namespace(),
    log, warn,
    // The Agent's own read of the conversation's model (cws-core
    // get-agent-conversation-model-config); `launch` is only for the Agent itself.
    fetchLaunch: async ({ conversationId, timeoutMs = LAUNCH_TIMEOUT_MS }) => {
      const orgId = lookupConvOrg(conversationId);
      const orgConfig = [...activeOrgConfigs.values()].find((o) => o.org_id === orgId)
        || (activeOrgConfigs.size === 1 ? [...activeOrgConfigs.values()][0] : null);
      const memberId = orgConfig?.self?.member_id;
      if (!orgConfig || !memberId) return null;
      return getForOrg(orgConfig.org_id,
        apiPath(`/agents/${encodeURIComponent(memberId)}/conversations/${encodeURIComponent(conversationId)}/model-config`),
        undefined, { timeoutMs, quietOnSuccess: true });
    },
  });
  return groupLauncher;
}

function forwardInbound(endpoint, body, priority, caps, deliveryGroup) {
  return forwardToC4({ channel: CHANNEL, endpoint, content: body, priority, caps, deliveryGroup }, {
    log, warn,
    prepareGroup: (sessionGroup, ep) => getGroupLauncher().prepare(sessionGroup, ep),
  });
}

// =============================================================================
// Receive acknowledgement — react to an inbound message on receipt, remove on
// reply or timeout. Mirrors zylos-lark's typing-indicator pattern.
// =============================================================================
//
// cws-comm allows agent principals to add reactions as of PRD v2.5 (cws-comm
// MR !398; the prior human-only hard reject was removed). The reaction
// registry is deliberately kept at 8 keys — ⏳ (hourglass) is NOT registered —
// so the "received / processing" acknowledgement uses the closest registered
// code, `eyes` (👀). Overridable via config.message.receive_reaction_code
// (must be one of the registry keys: thumbs_up/smile/heart/tada/eyes/joy/
// fire/white_check_mark). Set to "" to disable. Fire-and-forget: a failed
// reaction must never delay or block delivering the message to the agent.
const DEFAULT_RECEIVE_REACTION = 'eyes';
const REACTION_TIMEOUT_MS = 120_000;

// messageId → { orgId, convId, code, timer }
const activeReactions = new Map();

function reactOnReceive(orgConfig, msg) {
  const code = config.message?.receive_reaction_code ?? DEFAULT_RECEIVE_REACTION;
  if (!code || !msg?.id) return;
  postForOrg(orgConfig.org_id, apiPath(`/messages/${msg.id}/reactions`), { reaction_code: code })
    .then(() => {
      log(`[${orgConfig.slug}] reacted '${code}' on msg=${msg.id}`);
      const timer = setTimeout(() => removeReaction(msg.id, 'timeout'), REACTION_TIMEOUT_MS);
      timer.unref();
      activeReactions.set(msg.id, { orgId: orgConfig.org_id, convId: msg.conversation_id, code, timer });
    })
    .catch(e => warn(`[${orgConfig.slug}] react-on-receive failed msg=${msg.id}: ${e.message}`));
}

function removeReaction(messageId, reason) {
  const state = activeReactions.get(messageId);
  if (!state) return;
  clearTimeout(state.timer);
  activeReactions.delete(messageId);
  delForOrg(state.orgId, apiPath(`/messages/${messageId}/reactions/${state.code}`))
    .then(() => log(`reaction removed msg=${messageId} (${reason})`))
    .catch(e => {
      warn(`reaction remove failed msg=${messageId}: ${e.message}, retrying...`);
      setTimeout(() => {
        delForOrg(state.orgId, apiPath(`/messages/${messageId}/reactions/${state.code}`))
          .catch(e2 => warn(`reaction remove retry failed msg=${messageId}: ${e2.message}`));
      }, 1000);
    });
}

// Typing-done marker directory: send.js writes `{id}.done` here after a
// successful reply; the poller below picks it up and calls removeReaction.
// The id can be a messageId (explicit reply-to) or a conversationId.
const TYPING_DIR = path.join(RUNTIME_DIR, 'typing');
fs.mkdirSync(TYPING_DIR, { recursive: true });
try { for (const f of fs.readdirSync(TYPING_DIR)) fs.unlinkSync(path.join(TYPING_DIR, f)); } catch {}

const TYPING_POLL_MS = 2000;
const TYPING_STALE_MS = 60_000;

function findReactionByConv(convId) {
  for (const [msgId, state] of activeReactions) {
    if (state.convId === convId) return msgId;
  }
  return null;
}

function pollTypingDone() {
  let files;
  try { files = fs.readdirSync(TYPING_DIR); } catch { return; }
  const now = Date.now();
  for (const f of files) {
    if (!f.endsWith('.done')) continue;
    const fp = path.join(TYPING_DIR, f);
    const id = f.slice(0, -5); // strip .done
    try {
      const ts = parseInt(fs.readFileSync(fp, 'utf8').trim(), 10) || 0;
      if (now - ts > TYPING_STALE_MS) {
        fs.unlinkSync(fp);
        continue;
      }
    } catch { /* file vanished between readdir and read — ignore */ }
    try { fs.unlinkSync(fp); } catch {}
    // Match by messageId first, then by conversationId
    if (activeReactions.has(id)) {
      removeReaction(id, 'reply');
    } else {
      const msgId = findReactionByConv(id);
      if (msgId) removeReaction(msgId, 'reply');
    }
  }
}
tasks.register('typing-poll', pollTypingDone, TYPING_POLL_MS);
tasks.start('typing-poll');

// Export path for send.js to import.
export { TYPING_DIR };

// =============================================================================
// Outbound DM seen-watch (workspace-backlog#11) — see src/lib/dm-seen-watch.js
// =============================================================================
//
// send.js / comm.send drop a marker per sent message into SENT_DIR. Markers
// left from a previous run are discarded: reactions that landed while we were
// down are gone, so re-arming them could only produce false alarms.
fs.mkdirSync(SENT_DIR, { recursive: true });
try { for (const f of fs.readdirSync(SENT_DIR)) fs.unlinkSync(path.join(SENT_DIR, f)); } catch {}

async function resolveAgentDmTarget(entry) {
  const orgs = enabledOrgs();
  const orgId = entry.orgId || lookupConvOrg(entry.conversationId) || (orgs.length === 1 ? orgs[0].org_id : '');
  const orgConfig = orgs.find(o => o.org_id === orgId);
  if (!orgConfig) return null;
  const conv = await fetchConversation(orgConfig.org_id, entry.conversationId);
  if ((conv?.type || '').toLowerCase() !== 'dm') return null;
  if (String(conv.dm?.peer_kind || '').toLowerCase() !== 'agent') return null;
  const endpoint = formatEndpoint({ conversationId: entry.conversationId, ...endpointOfRecord(conv) });
  const group = await coreSessionGroups.fullGroup(sessionGroupFromEndpoint(endpoint));
  return { orgId: orgConfig.org_id, orgSlug: orgConfig.slug, peerId: conv.dm.peer_member_id, peerName: conv.dm.peer_display_name || '', group };
}

// Session-level control inject, like notifyConnectionAuthorized: the prompt is
// about the DM, not a message in it, so the agent's answer must not be routed
// back to the peer.
function promptDmUnseen(entry, target, waitedMs) {
  const content = buildUnseenPrompt({
    peerName: target.peerName,
    peerId: target.peerId,
    conversationId: entry.conversationId,
    messageId: entry.messageId,
    waitedMs,
    reactionCodes: resolveDmSeenConfig(config.message).reactionCodes,
  });
  void enqueueSessionNotice(content, target.group, `[${target.orgSlug}] dm-unseen msg=${entry.messageId}`);
}

const dmSeenWatch = createDmSeenWatcher({
  getConfig: () => resolveDmSeenConfig(config.message),
  resolveTarget: resolveAgentDmTarget,
  onTimeout: promptDmUnseen,
  log,
  warn,
});

function pollDmSent() {
  for (const entry of drainSentMarkers(SENT_DIR)) {
    dmSeenWatch.watch(entry).catch(e => warn(`dm-seen-watch: watch msg=${entry.messageId} failed: ${e.message}`));
  }
}
tasks.register('dm-seen-poll', pollDmSent, TYPING_POLL_MS);
tasks.start('dm-seen-poll');

// =============================================================================
// Mark conversation as read — advance the agent's read cursor
// =============================================================================
//
// POST /api/v1/conversations/{id}/read — tells cws-comm that the agent has
// consumed messages up to the current point. Without this, the agent's read
// cursor stays at 0 and cws-fe shows perpetual "unread" badges.
// Fire-and-forget (like reactOnReceive): a failed mark-read must never block
// message delivery or outbound sends.

function markRead(orgConfig, conversationId, seq) {
  if (!conversationId || !seq) return;
  postForOrg(orgConfig.org_id, apiPath(`/conversations/${conversationId}/read`), { read_until_seq: seq })
    .then(() => log(`[${orgConfig.slug}] marked read conv=${conversationId} seq=${seq}`))
    .catch(e => warn(`[${orgConfig.slug}] mark-read failed conv=${conversationId}: ${e.message}`));
}

// =============================================================================
// Policy filter — lark-style, applied per inbound message
// =============================================================================

function extractMentions(msg) {
  const raw =
       msg.mentions
    || msg.mention_user_ids
    || msg.content?.mention_user_ids
    || msg.message?.mentions
    || [];
  // Normalize to a list of ID strings. cws-comm shape is {entity_id, ...};
  // raw string IDs and {id} variants are supported as fallbacks.
  return raw.map(m =>
    typeof m === 'string'
      ? m
      : String(m?.entity_id || m?.mentioned_id || m?.id || '')
  ).filter(Boolean);
}

// Detect @<selfName> in the message text body. See src/lib/self-mention.js —
// extracted so the @-boundary logic is unit-testable (issue #85).

// User-facing notice strings shown when a message is rejected. Mirrors the
// English copy in zylos-feishu/src/index.js — group rejections only fire when
// the sender actually @-mentioned us, so a non-@-ed group message that hits a
// policy gate stays silent (no userNotice set). DM rejections always notify.
function noticeDmNotAllowed(ownerName) {
  if (ownerName) return `Sorry, I'm not available for private messages. Please contact ${ownerName} to grant you access.`;
  return "Sorry, I'm not available for private messages. Please ask my owner to grant you access.";
}
// The group notices live with the group rules in src/lib/group-access.js.

/**
 * Apply DM / group access policy for a specific org. Returns:
 *   { handle: true, reason }   — message passes, agent should respond
 *   { handle: false, reason }  — message dropped (logged with reason)
 *   { handle: true, bindOwnerHint: {memberId, displayName} }
 *                              — pass + caller should auto-bind owner
 *
 * When a drop should be surfaced back to the sender as a polite refusal, the
 * decision additionally carries a `userNotice` string (mirrors
 * zylos-feishu replyToMessage / sendMessage rejection paths). Caller posts it
 * via the cws-core messages API; sync-replay frames are expected to skip the
 * notice to avoid spamming old conversations after a bug fix.
 */
async function shouldHandleMessage(msg, conv, orgConfig) {
  const selfMemberId = orgConfig.self?.member_id;

  // Skip self-echo: agent's own messages within this org.
  if (msg.sender_id && selfMemberId && msg.sender_id === selfMemberId) {
    return { handle: false, reason: 'self-echo' };
  }

  // System Member (调度中心 等平台播报源) is a trusted, write-only identity —
  // let it through unconditionally, bypassing dmPolicy / owner-binding /
  // groupPolicy, which only exist to filter human/agent senders. Without this
  // branch a system DM hits dmPolicy=owner and gets dropped (现象 2「agent 离开」),
  // and a first-DM from 调度中心 would auto-bind it as the owner, dropping the
  // human's later DMs. handle:true with no userNotice also guarantees we never
  // post a reject notice back to a system DM (现象 5). See zylos #58 /
  // v0.7-event-delivery-design.md §6.3.
  if (isSystemSender(msg)) {
    return { handle: true, reason: 'system-sender' };
  }

  const convType = convTypeOf(conv, msg.conversation_id);
  const access = orgConfig.access || {};
  const senderId = msg.sender_id;
  const senderName = msg.sender_display_name || msg.sender?.display_name || '';

  if (convType === 'dm') {
    const policy = access.dmPolicy || 'owner';
    // Owner is always allowed in DM, regardless of policy (mirrors the group
    // branch's owner @-mention exemption below). Without this, dmPolicy=allowlist
    // silently drops the bound owner's DMs unless their member_id was also
    // manually added to dmAllowFrom — the bug recorded as KB "CWS Issue 汇总" #34.
    const dmOwnerMemberId = orgConfig.owner?.member_id;
    if (dmOwnerMemberId && String(senderId) === String(dmOwnerMemberId)) {
      if (!orgConfig.owner.name && senderName) {
        orgConfig.owner.name = senderName;
        updateOwnerName(orgConfig.slug, senderName);
      }
      return { handle: true, reason: 'dm:owner-exempt' };
    }
    if (policy === 'open') return { handle: true, reason: 'dm:open' };
    // Sibling-agent exemption: agents under the same owner may DM each other by
    // default, regardless of dmPolicy. Checked here (before allowlist/owner
    // gates, after the cheap open short-circuit) so the cws-core owner lookup
    // only fires for AGENT senders that would otherwise be filtered. sender_type
    // and senderId on the frame are trustworthy (cws-comm sets them from the
    // authenticated principal); the frame just doesn't carry the sender's owner,
    // so we resolve it from cws-core — the same member lookup syncOwnerFromCore
    // already uses for ownership.
    const selfOwnerId = orgConfig.owner?.member_id;
    const senderType = String(msg.sender_type || msg.message?.sender_type || '').toUpperCase();
    if (selfOwnerId && senderType === 'AGENT') {
      const senderOwnerId = await fetchMemberOwner(orgConfig.org_id, senderId);
      if (isSiblingAgentSender({ senderType, senderOwnerId, selfOwnerId })) {
        return { handle: true, reason: 'dm:sibling-agent' };
      }
    }
    if (policy === 'allowlist') {
      const list = (access.dmAllowFrom || []).map(String);
      if (list.includes(String(senderId))) return { handle: true, reason: 'dm:allowlist' };
      const ownerName = orgConfig.owner?.name;
      return {
        handle: false,
        reason: `dm:allowlist (sender ${senderId} not listed)`,
        userNotice: noticeDmNotAllowed(ownerName),
      };
    }
    // policy === 'owner' — bound state is derived from owner.member_id
    const owner = orgConfig.owner || {};
    if (!owner.member_id) {
      // First DM ever for this org → auto-bind sender as owner and accept.
      return {
        handle: true,
        reason: 'dm:owner (auto-bind)',
        bindOwnerHint: { memberId: senderId, displayName: senderName },
      };
    }
    // A bound owner is already accepted by the owner-exempt check above; any
    // other sender under owner-policy is rejected.
    return {
      handle: false,
      reason: `dm:owner (sender ${senderId} != bound owner ${owner.member_id})`,
      userNotice: noticeDmNotAllowed(owner.name),
    };
  }

  // group / group sub-conversation — compute mentioned/owner once up
  // front so all gates and their userNotice decisions share the same view. A
  // sub-conversation is gated by its parent group's config (group-access.js).
  //
  // Mention detection is by stable member ID only — the message's structured
  // mentions[] (member UUIDs) is the authoritative and only mention source
  // (cws-comm does not parse @names from text). See src/lib/self-mention.js.
  // This is what stops "@luna.coco" from waking a bare "luna" (issue #85 /
  // cws-comm #329); @all/@all_agents are handled for free via id expansion.
  const mentions = extractMentions(msg).map(String);
  const ownerMemberId = orgConfig.owner?.member_id;
  return decideGroupAccess({
    access,
    conversationId: msg.conversation_id,
    sub: subConversationOf(conv),
    senderId,
    mentioned: isSelfMentioned({ mentionIds: mentions, selfMemberId }),
    addressed: isSelfAddressed({
      addressedIds: msg.addressed_member_ids || msg.message?.addressed_member_ids,
      selfMemberId,
    }),
    senderIsOwner: !!ownerMemberId && String(senderId) === String(ownerMemberId),
  });
}

// =============================================================================
// Per-org inbound message handler
// =============================================================================

// Order of one DM's messages into C4 while one waits on its component preread
// (context-preread.js createOrderLock).
const inboundOrder = createOrderLock();
// What a hold may take beyond the preread itself: formatting and the
// c4-receive spawn.
const PREREAD_FORWARD_MARGIN_MS = 1000;

function makeOrgMessageHandler(orgConfig, sessionRef, inboxLedger, wsRef, receiptWatch) {
  return async function handleIncomingMessage(payload) {
    const notification = payload?.payload || payload;
    const notifId = notification?.id;
    const notifConv = notification?.conversation_id;
    const notifSender = notification?.sender_id;
    log(`[ws] [${orgConfig.slug}] message frame: id=${notifId || '<missing>'} conv=${notifConv || '<missing>'} sender=${notifSender || '?'}`);
    if (!notifId || !notifConv) return;
    // First-boot replay: a comm-bridge started transiently during the runtime
    // prepare phase can persist a message id to the deduper (runtime/dedup.json)
    // and then fail to deliver it to an agent session (none exists yet) — the
    // C4 forward failure below only warns, it does not forget the id. That
    // stale mark would make the first-boot /sync replay skip the message as a
    // "duplicate", so a fresh agent would still never receive its onboarding /
    // activation DM (#79). On a genuine first boot nothing has been delivered,
    // so forget any such mark before the duplicate check. This is the id-level
    // counterpart to inboxLedger.resetReceived() on the same path.
    if (notification._firstBoot) dedupe.forget?.(notifId);
    if (dedupe(notifId)) {
      log(`[ws] [${orgConfig.slug}] msg=${notifId} duplicate, skipping`);
      return;
    }

    // Resolve the message body. The WS "message" frame carries only metadata
    // (id/conv/sender) — the body comes from GET /messages/{id}. Retry the
    // fetch once so a transient GET failure doesn't degrade to an EMPTY message
    // being forwarded to the agent (the historical bug: the real text only
    // arrived later, out of order, via the next /sync catch-up).
    const contentResult = await resolveInboundContent({
      // NB: this thunk THROWS on a fetch/HTTP error (getForOrg rejects on
      // non-2xx / network failure) — deliberately NOT fetchMessageDetail, which
      // swallows errors to a null return. resolveInboundContent needs the throw
      // to classify a TRANSIENT fetch failure ('error') distinctly from a
      // successful GET that yields an empty body ('skip-empty' / poison); only
      // the latter is skip-eligible. Collapsing both to null would let a brief
      // GET outage skip and permanently drop a legitimate message.
      getDetail: () => getForOrg(orgConfig.org_id, apiPath(`/conversations/${notification.conversation_id}/messages/${notification.id}`)),
      notification,
      retries: config.message?.content_fetch_retries ?? DEFAULT_CONTENT_FETCH_RETRIES,
      delayMs: config.message?.content_fetch_retry_delay_ms ?? DEFAULT_CONTENT_FETCH_RETRY_DELAY_MS,
    });

    if (contentResult.status !== 'ok') {
      // Content couldn't be resolved. Do NOT forward an empty message. Forget the
      // dedupe entry recorded above so a later re-pull isn't suppressed as a
      // duplicate. There are TWO distinct failure modes and they are handled
      // OPPOSITELY — conflating them is how a transient blip permanently drops a
      // real message (the PR#76 ordering contract):
      //
      //   • status 'error' = TRANSIENT fetch failure (GET threw: 5xx/429/network/
      //     404-replication-lag). Keep PR#76 ordering: do NOT advance the /sync
      //     cursor, do NOT count it toward the give-up budget, do NOT skip it —
      //     halt the sweep so it is re-pulled in seq order on the next reconnect
      //     (realtime still forces a reconnect). A valid message whose body just
      //     wasn't fetchable this instant must never be skipped.
      //
      //   • status 'skip-empty' = POISON: the GET SUCCEEDED but the body is
      //     empty/unusable (e.g. a message persisted with an empty body). Only
      //     this counts toward a DURABLE, bounded per-seq give-up counter
      //     (persisted in the inbox-ledger so it survives the connect→restart→
      //     reconnect legs of the wedge). Below the cap: halt-order like above
      //     (and in-sweep retry drives the counter up). At the cap: give up —
      //     advance the ledger watermark past it (gap-detector stops
      //     re-triggering /sync on it) and tell the sweep to skip+advance
      //     instead of halting; alarm-log the (possible, bounded) data loss.
      //
      //   • status 'unreadable' (cws-comm 403), or 'error' carrying
      //     unreadableReason 'not-found' (cws-comm 404/410) = the agent may no
      //     longer read this message (e.g. it was removed from the conversation;
      //     coco-workspace/cws-zylos-runtime#182). Only a D8 error envelope with
      //     code COMM_ERROR qualifies; a gateway / non-comm 403 stays transient.
      //     Re-check the conversation; routeContentFetchFailure then picks
      //     'skip' (conversation is a comm 403/404/410 too — skip now, capped at
      //     MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP conversations per sweep),
      //     'skip-cap-exceeded' (halt + one ALARM), 'count' (403 but the
      //     conversation is still readable — the bounded give-up counter above,
      //     one count per sweep), or 'transient' (unchanged).
      //
      // Only the /sync catch-up path carries an inbox seq at fetch-fail time; a
      // realtime failure has no seq so it is never counted/skipped here — after
      // its forced reconnect it re-appears on the /sync path WITH a seq.
      dedupe.forget?.(notifId);

      const isSync = notification._via === 'sync';
      const syncSeq = (isSync && typeof notification.seq === 'number') ? notification.seq : null;
      const sweepSkips = notification._unreadableSkips instanceof Set ? notification._unreadableSkips : null;

      const probe = unreadableReasonOf(contentResult)
        ? await probeConversationAccess(orgConfig.org_id, notifConv)
        : null;
      const route = routeContentFetchFailure({
        contentResult, probe, isSync, syncSeq, conversationId: notifConv, sweepSkips,
      });
      const probeStatus = probe?.error?.status ?? '?';
      const finishUnreadable = () => activity.finishIgnored({
        orgId: orgConfig.org_id,
        ...describeRunTrigger({
          message: notification, conversationId: notifConv, messageId: notifId,
          // Without content, a group notification cannot rule out a mention.
          selfMemberId: orgConfig.self?.member_id, contentUnavailable: true,
        }),
      });

      if (route.action === 'skip') {
        finishUnreadable();
        // Confirmed: the agent can no longer read this conversation. Skip this
        // message (logged once — the seq is consumed, so it is not re-pulled)
        // and let the sweep advance past it. Realtime has no seq: just drop it,
        // no reconnect (the /sync path skips it by seq if it comes back).
        conversationCache.delete(notifConv);
        if (syncSeq != null) {
          sweepSkips?.add(notifConv);
          inboxLedger?.skip(syncSeq);
        }
        warn(`[${orgConfig.slug}] SKIP unreadable msg=${notifId} conv=${notifConv} seq=${syncSeq ?? '-'} (HTTP ${contentResult.httpStatus} COMM_ERROR; conversation probe ${probeStatus} COMM_ERROR — agent can no longer read this conversation) — ` +
          (syncSeq != null ? 'advancing cursor' : 'not forwarded'));
        return { contentFetchFailed: true, giveUp: true, unreadable: true };
      }

      if (route.action === 'skip-cap-exceeded') {
        // Confirmed unreadable, but this sweep already skipped that many other
        // conversations: more likely a global comm refusal than removals. Do NOT
        // skip; halt the sweep here (cursor stays before this seq). Logged once
        // per sweep: the sweep stops at this event.
        warn(`[${orgConfig.slug}] ALARM unreadable-skip cap reached: msg=${notifId} conv=${notifConv} seq=${syncSeq} is unreadable (HTTP ${contentResult.httpStatus}; conversation probe ${probeStatus}) but this sweep already skipped ${sweepSkips?.size ?? 0} conversation(s) as unreadable (cap ${MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP}) — NOT skipping; halting the sweep, cursor not advanced (possible cws-comm permission or token problem)`);
        return { contentFetchFailed: true, transient: true, unreadableCapHit: true };
      }

      // 403 on a message in a conversation the agent can still read.
      const countUnreadable = route.action === 'count';

      // Only POISON (empty body) and a 403 in a still-readable conversation are
      // eligible for the give-up counter + skip, and only on the /sync path.
      const failSeq = route.countsTowardGiveUp ? syncSeq : null;
      const failure = (inboxLedger && failSeq != null)
        ? inboxLedger.recordContentFetchFailure(failSeq)
        : null;

      if (failure?.giveUp) {
        finishUnreadable();
        inboxLedger.skip(failSeq);
        warn(`[${orgConfig.slug}] ALARM gave up on msg=${notifId} conv=${notifConv} seq=${failSeq} after ${failure.failures} consecutive ` +
          (countUnreadable ? 'HTTP 403 fetch(es) (conversation still readable)' : 'EMPTY-BODY fetch(es)') +
          ` — SKIPPING it (possible data loss) and advancing past it so the rest of the backlog is delivered`);
        return { contentFetchFailed: true, giveUp: true };
      }

      if (countUnreadable) {
        // Below the give-up cap. Reported as transient so the in-sweep retry does
        // not burst it to the cap: one count per sweep. Realtime (no seq)
        // reconnects like any transient error so the message comes back on the
        // /sync path with a seq.
        warn(`[${orgConfig.slug}] msg=${notifId} conv=${notifConv} content fetch HTTP 403 but the conversation is still readable` +
          (failure ? ` (${failure.failures}/${failure.max} consecutive)` : '') +
          ` — cursor not advanced` +
          (route.forceReconnect ? '; forcing WS reconnect to trigger /sync catch-up' : ''));
        if (route.forceReconnect) {
          try { wsRef?.client?.forceReconnect('content-fetch-forbidden'); } catch {}
        }
        return { contentFetchFailed: true, transient: true };
      }

      if (route.action === 'transient') {
        // Transient: do not skip, do not count. Halt + re-pull in order.
        warn(`[${orgConfig.slug}] msg=${notifId} conv=${notifConv} content fetch ERRORED after ${contentResult.attempts} attempt(s) (${contentResult.error || 'fetch error'}) — TRANSIENT: not counted toward give-up, cursor not advanced, will re-pull in order` +
          (route.forceReconnect
            ? '; forcing WS reconnect to trigger /sync catch-up'
            : ' (sync-replay path — NOT re-terminating; relying on backoff + un-advanced cursor)'));
        if (route.forceReconnect) {
          try { wsRef?.client?.forceReconnect('content-fetch-transient-error'); } catch {}
        }
        // `transient: true` tells the in-sweep retry loop NOT to retry-to-give-up
        // (that would compress reconnect-spaced retries into a burst); the sweep
        // halts and re-pulls in order.
        return { contentFetchFailed: true, transient: true };
      }

      // POISON below the give-up cap.
      warn(`[${orgConfig.slug}] msg=${notifId} conv=${notifConv} EMPTY body after ${contentResult.attempts} attempt(s)` +
        (failure ? ` (${failure.failures}/${failure.max} consecutive)` : '') +
        ` — forwarding skipped, cursor not advanced` +
        (route.forceReconnect
          ? '; forcing WS reconnect to trigger /sync catch-up'
          : ' (sync-replay path — NOT re-terminating; relying on backoff + un-advanced cursor)'));
      if (route.forceReconnect) {
        try { wsRef?.client?.forceReconnect('empty-message-content-fetch-failed'); } catch {}
      }
      // Signal the /sync sweep (which awaits this handler) to leave its cursor
      // BEFORE this event. The realtime dispatcher ignores the return value.
      return { contentFetchFailed: true };
    }

    const detail = contentResult.detail;
    const msg = { ...notification, ...(detail || {}) };
    cacheMessageText(notification.id, msg.content?.body?.text);
    // Tell the lost-receipt watcher this card's receipt arrived (live or via
    // /sync) so it does not fire a catch-up for it. Noted before the inbox
    // dedupe below: a duplicate delivery still proves the receipt arrived.
    // A card's expiry-change notice comes as a receipt for the card but answers
    // nothing: it moves the expiry on the local record, and it must not tell
    // the lost-receipt watcher that the card's answer arrived.
    const { answeredCard } = applyCardExpiryNotice(msg, {
      log: (m) => log(`[${orgConfig.slug}] ${m}`),
      warn: (m) => warn(`[${orgConfig.slug}] ${m}`),
    });
    if (answeredCard) receiptWatch?.onReceipt(answeredCard);
    // OPENM-1239: a connector write-confirmation card's answer is written HERE,
    // from the system-sent receipt (receiptFacts returns null for anything
    // else), before the agent is woken — conn.invoke's gate trusts only this
    // outcome. The first receipt from the asked member wins; a tap by anyone
    // else is noted but not recorded as the answer; a redelivery writes nothing.
    // OPENM-1668: when this receipt records the requester's confirm, the
    // receipt the agent sees gets one line pointing at conn.confirm_actions (the original
    // params stay local; they are never put in the receipt).
    let confirmHint = null;
    if (answeredCard) {
      try {
        // The hint comes only with the requester's answer recorded just now:
        // a redelivered receipt or a bystander's tap gets none.
        const { outcome, hint } = recordConfirmReceiptWithHint(receiptFacts(msg));
        if (outcome?.ignored) log(`[${orgConfig.slug}] connector confirm card ${answeredCard}: tap by ${outcome.actorMemberId || '?'} not accepted as the answer (not the member it was asked of)`);
        else if (outcome) log(`[${orgConfig.slug}] connector confirm card ${answeredCard} answered by ${outcome.actorMemberId || '?'} option=${outcome.optionIndex}`);
        confirmHint = hint;
      } catch (e) {
        warn(`[${orgConfig.slug}] connector confirm receipt for card ${answeredCard} not recorded: ${e.message}`);
      }
    }

    // Multi-session Core (c4-receive takes --session-group, read once for this
    // message): the conversation's kind names the session group, so it must be
    // known before the message is acknowledged. The record is fetched with one
    // retry; with no record and no stored type, the message is treated exactly
    // like a TRANSIENT content-fetch failure above: the dedupe mark is released,
    // the inbox seq is not recorded and the /sync cursor is not advanced, so a
    // later catch-up fetches it again — never dropped in silence (an Agent or
    // System Member sender gets no notice). Old Core: nothing here runs.
    const caps = readInboundCaps();
    if (caps.sessionGroup) {
      const record = await fetchConversationRecord(() => fetchConversation(orgConfig.org_id, notifConv));
      if (conversationKindPending(caps, record, lookupConvRecord(notifConv))) {
        dedupe.forget?.(notifId);
        const isSync = notification._via === 'sync';
        warn(`[${orgConfig.slug}] msg=${notifId} conv=${notifConv}: conversation record unavailable and no stored type — not acknowledged, will re-pull` +
          (isSync ? ' (sync-replay path, cursor not advanced)' : '; forcing WS reconnect to trigger /sync catch-up'));
        if (!isSync) {
          try { wsRef?.client?.forceReconnect('conversation-record-unavailable'); } catch {}
        }
        return { contentFetchFailed: true, transient: true };
      }
    }

    // Inbox-seq ledger: record the inbox_seq for continuous-ack tracking.
    // Sources (in priority order):
    //   1. Sync catch-up events: notification.seq IS the inbox seq (from /sync)
    //   2. GetMessage response: detail.inbox_seq (when cws-comm deploys it)
    // When absent (WS realtime before server deploys inbox_seq), silently
    // skip — existing sync logic still works as fallback.
    const inboxSeq = (notification._via === 'sync' && typeof notification.seq === 'number')
      ? notification.seq
      : (detail?.inbox_seq ?? detail?.message?.inbox_seq ?? null);
    if (inboxLedger && inboxSeq != null) {
      // Successful processing resets this seq's consecutive content-fetch-failure
      // counter, so only truly-consecutive failures count toward the give-up cap.
      inboxLedger.clearContentFetchFailure(inboxSeq);
      // Not dispatched → the id-level dedupe mark set above is released, so a
      // frame blocked by a stale (pre-rebind) watermark is not later skipped as
      // a duplicate once the #148 rebind resets the ledger. See helper.
      if (!recordSeqOrReleaseId({ inboxLedger, dedupe, notifId, inboxSeq })) {
        log(`[ws] [${orgConfig.slug}] msg=${notifId} inbox_seq=${inboxSeq} already recorded, skipping`);
        return;
      }
    }

    // get-message envelope nests scalar message fields under `message`; for
    // real-time WS frames the notification already carries sender_id/seq/type
    // at the top level, but sync catch-up frames don't. Hoist them so
    // downstream consumers (shouldHandleMessage, msgType detection) see a
    // uniform shape regardless of arrival path.
    if (!msg.sender_id   && msg.message?.sender_id)   msg.sender_id   = msg.message.sender_id;
    if (msg.seq == null  && msg.message?.seq != null) msg.seq         = msg.message.seq;
    if (!msg.type        && msg.message?.type)        msg.type        = msg.message.type;
    if (!msg.parent_message_id && msg.message?.parent_message_id) {
      msg.parent_message_id = msg.message.parent_message_id;
    }
    dmSeenWatch.onPeerMessage(msg.conversation_id, msg.sender_id, orgConfig.self?.member_id);

    const conv = await fetchConversation(orgConfig.org_id, msg.conversation_id);
    if (conv) conv.id = conv.id || msg.conversation_id;
    // A sub-conversation (cws-comm#373), read from the conversation record only;
    // null for every other conversation (and when the record could not be read).
    const sub = subConversationOf(conv);

    // Record every group and sub-conversation message (a DM sub-conversation
    // too, under its own id; not a plain DM) to local history (memory + file)
    // BEFORE the policy filter, mirroring zylos-telegram's logAndRecord pattern
    // and zylos-lark's thread history. This ensures context is available even
    // for messages the bot doesn't handle.
    const earlyConvType = convTypeOf(conv, msg.conversation_id);
    if (fetchesConversationContext(earlyConvType, sub)) {
      const structured = (msg.content && typeof msg.content === 'object') ? msg.content : {};
      const entryText = structured.body?.text
        || (typeof msg.message?.content === 'string' ? msg.message.content : '')
        || (typeof msg.content === 'string' ? msg.content : '')
        || '';
      const msgType = (msg.type || msg.message?.type || '').toLowerCase();
      const atts = Array.isArray(structured.attachments) ? structured.attachments : [];
      const isImg = msgType === 'image' || msgType === 'agent_card';
      let histText = entryText;
      if ((isImg || atts.length > 0) && atts.length > 0) {
        const kind = isImg ? 'image' : 'file';
        const labels = atts.map(a => `[${kind}: ${a.artifact_id || '?'} | ${a.file_name || 'unknown'}]`);
        histText = labels.join(' ') + (entryText ? ' ' + entryText : '');
      } else if (isImg) {
        histText = '[image]' + (entryText ? ' ' + entryText : '');
      }
      // A merged forward is one line in context, never its expanded records.
      if (isChatHistory(msg)) histText = FORWARDED_CONVERSATION;
      ensureReplay(msg.conversation_id);
      const historySenderName = msg.sender_display_name
        || msg.sender?.display_name
        || (await fetchMemberName(orgConfig.org_id, msg.sender_id))
        || msg.sender_id;
      logAndRecord(msg.conversation_id, {
        timestamp: new Date().toISOString(),
        message_id: msg.id,
        sender_id: msg.sender_id,
        sender_name: historySenderName,
        text: histText,
        seq: msg.seq != null ? Number(msg.seq) : null,
        parent_id: msg.parent_message_id || msg.message?.parent_id || null,
        type: msgType || 'text',
      });
    }

    const decision = await shouldHandleMessage(msg, conv || {}, orgConfig);
    const runTrigger = describeRunTrigger({
      message: msg, conversationId: msg.conversation_id, messageId: msg.id,
      convType: earlyConvType, selfMemberId: orgConfig.self?.member_id, mentionIds: extractMentions(msg),
    });
    const finishIgnored = (reason) => activity.finishIgnored({ orgId: orgConfig.org_id, ...runTrigger, reason });
    if (!decision.handle) {
      finishIgnored();
      log(`drop [${orgConfig.slug}] msg=${msg.id}: ${decision.reason}`);
      // Send a polite refusal only when it actually helps the sender. Two
      // skips:
      //   - sync-replay frames re-process historic messages; a notice for
      //     each would spam stale apologies after a bug fix.
      //   - other agents (sender_type=AGENT) can DM us in normal workflows
      //     (e.g. cws-comm agent-to-agent). They don't read English copy
      //     and could auto-respond, producing reject-notice ping-pong.
      const senderType = String(msg.sender_type || msg.message?.sender_type || '').toUpperCase();
      const isSyncReplay = notification._via === 'sync';
      const isAgentSender = senderType === 'AGENT';
      if (decision.userNotice && !isSyncReplay && !isAgentSender) {
        rejectNoticeText(orgConfig, msg, decision)
          .then(text => sendRejectNotice(orgConfig, msg, text))
          .catch(() => {});
      }
      return;
    }

    // Credit-arrears gate. An org whose LLM is suspended for non-payment (欠费)
    // stays online and keeps receiving frames — arrears does NOT drop the WS;
    // only the LLM call is blocked at the gateway. Forwarding anyway would wake
    // the runtime and, because billing is metered post-hoc, dig the org deeper
    // into arrears. So — after shouldHandleMessage decided to HANDLE this real
    // user message, and BEFORE forwardToC4 — consult plan-state; if suspended,
    // notify the sender via the same reply path a policy drop uses and skip the
    // forward. Mirrors the drop path: no notice on sync-replay historic frames
    // (stale spam) or to agent senders (avoids reject-notice ping-pong).
    // isOrgLLMSuspended is fail-open (returns false on any billing-query error),
    // so a plan-state hiccup can never black-hole a user's messages.
    if (await isOrgLLMSuspended(orgConfig)) {
      finishIgnored();
      log(`overdue [${orgConfig.slug}] msg=${msg.id}: org LLM suspended for arrears, not forwarding`);
      const senderType = String(msg.sender_type || msg.message?.sender_type || '').toUpperCase();
      const isSyncReplay = notification._via === 'sync';
      const isAgentSender = senderType === 'AGENT';
      // Always skip forwarding. Send the notice at most once per throttle
      // window per (org + conversation); within the window silently skip the
      // send but still drop the message (no forward, no reaction, no markRead).
      if (!isSyncReplay && !isAgentSender && shouldSendOverdueNotice(orgConfig.org_id, msg.conversation_id)) {
        sendRejectNotice(orgConfig, msg, OVERDUE_NOTICE).catch(() => {});
      }
      return;
    }

    // Feature 1 (chat-features): acknowledge receipt by reacting to the inbound
    // message immediately (fire-and-forget, only for messages we actually
    // handle). See reactOnReceive — ⏳ is not registry-supported, so 👀 is used.
    reactOnReceive(orgConfig, msg);

    if (decision.bindOwnerHint) {
      // Fallback binding only: shouldHandleMessage emits bindOwnerHint solely
      // when no owner is bound, and the WS open-time syncOwnerFromCore has
      // already authoritatively applied any owner cws-core knows about. So we
      // only reach here when core ALSO has no owner — first-DM auto-bind then
      // takes over locally (bindOwner no-ops if a binding sneaked in meanwhile).
      const { memberId, displayName } = decision.bindOwnerHint;
      log(`bind owner (fallback, core had none) [${orgConfig.slug}] member_id=${memberId} name="${displayName}"`);
      bindOwner(orgConfig.slug, memberId, displayName);
      // Mutate the captured orgConfig so subsequent decisions see the new owner.
      orgConfig.owner = { member_id: memberId, name: displayName || '' };
    }

    let recent = [];
    const convType = convTypeOf(conv, msg.conversation_id);
    if (fetchesConversationContext(convType, sub)) {
      const gathered = await gatherRecentContext({
        conversationId: msg.conversation_id,
        messageId: msg.id,
        seq: msg.seq,
        parentId: msg.parent_message_id || msg.message?.parent_id,
        baseLimit: config.message?.context_messages ?? DEFAULT_CONTEXT_MESSAGES,
        maxLimit: config.message?.context_max_messages ?? DEFAULT_CONTEXT_MAX_MESSAGES,
        fetchRecent: (convId, beforeSeq, limit) => fetchRecentMessages(orgConfig.org_id, convId, beforeSeq, limit),
        resolveName: (memberId) => fetchMemberName(orgConfig.org_id, memberId),
        log,
      });
      recent = gathered.recent;
      log(`context [${orgConfig.slug}] conv=${msg.conversation_id} source=${gathered.source} count=${recent.length}${sub ? ` subconversation=${sub.ownerKind}` : ''}`);
    }

    // After `msg = { ...notification, ...detail }`, where detail is the
    // get-message response unwrapped from D8 envelope:
    //   msg.message  → { id, content: <string>, type, sender_id, seq, ... }
    //   msg.content  → { content_type, body: { text, ... }, attachments: [] }
    // Older bridge code assumed msg.content was a flat object with `.text`
    // and `.media_id`, which silently produced empty content under the
    // current cws-core schema.
    const structured = (msg.content && typeof msg.content === 'object') ? msg.content : {};
    // A receipt's answer lives in structured fields that the arms below cannot
    // reach — they read one string, and for a receipt that string is a human
    // sentence with no option id, no actor and no card in it. Render those
    // fields instead; anything that is not a trusted receipt returns null here
    // and takes the ordinary path unchanged.
    const receiptText = formatReceiptForModel(msg);
    const text =
        (receiptText && confirmHint ? `${receiptText}\n${confirmHint}` : receiptText)
     || structured.body?.text
     || (typeof msg.message?.content === 'string' ? msg.message.content : '')
     || (typeof msg.content === 'string' ? msg.content : '')
     // A card's prose is in `body.blocks[].text`, never `body.text`, so every arm
     // above misses it. Placed last so it changes nothing for a body that already
     // has text — it only fills the gap that used to forward an empty string.
     || formatStructuredForModel(msg)
     || '';

    const allAttachments = Array.isArray(structured.attachments) ? structured.attachments : [];
    // Legacy fallback: if no structured attachments, synthesize one from flat fields.
    if (!allAttachments.length && (structured.media_id || structured.filename)) {
      allAttachments.push({ artifact_id: structured.media_id, file_name: structured.filename });
    }
    const shouldDownload = allAttachments.length > 0 && (convType === 'dm' || decision.mentioned || decision.mode === 'smart');
    const mediaItems = await collectInboundMedia(orgConfig, allAttachments, { shouldDownload, warn });

    // Prefer an inline display name from the message; otherwise resolve the
    // sender member via cws-core (cached). Fall back to the raw id only when
    // no name is available — keeps the C4 envelope legible (issue #2).
    const senderName = msg.sender_display_name
                    || msg.sender?.display_name
                    || (await fetchMemberName(orgConfig.org_id, msg.sender_id))
                    || msg.sender_id;
    const msgType = (msg.type || msg.message?.type || '').toLowerCase();
    // Where our answer goes. Same as the message's own conversation except for
    // a message that started a topic, which is answered in that topic, and an
    // interaction receipt, which arrives in the read-only `interaction_center`
    // system DM and names the card's conversation in its body (see
    // src/lib/interaction-receipt.js). Answering the system DM would be
    // rejected by cws-comm, so the C4 envelope must carry the origin.
    const replyTarget = resolveReplyTarget(msg);
    const replyConvId = replyTarget.conversationId;
    // Everything the model is shown about "which conversation is this" has to
    // describe the conversation its answer lands in, or it is asked to approve
    // an irreversible action without being able to see who will read the
    // approval. Only the reply-facing view moves: the read watermark, local
    // history and the policy decision stay on the conversation the message
    // actually arrived in, which is where its seq and membership live.
    const replyConv = replyTarget.redirected
      ? await fetchConversation(orgConfig.org_id, replyConvId)
      : conv;
    const replyConvType = (replyConv?.type || lookupConvRecord(replyConvId)?.type || '').toLowerCase() || convType;
    if (replyTarget.redirected) {
      // A redirect whose target cannot be fetched still routes correctly — only
      // the framing degrades: to the type stored for the card's conversation,
      // else to the arrival conversation's type, which for a receipt is always
      // the system DM. That is a wrong label, not a harmless one, so say so
      // rather than logging a resolved-looking type.
      if (replyConv) {
        log(`redirect [${orgConfig.slug}] msg=${msg.id} reply target ${msg.conversation_id} -> ${replyConvId} (${replyConvType})`);
      } else {
        warn(`redirect [${orgConfig.slug}] msg=${msg.id} reply target ${replyConvId} could not be fetched; framing falls back to ${replyConvType}`);
      }
    }
    // Multi-session Core (`caps`, read once above): the endpoint names the reply
    // conversation's kind, and the session group follows from it. A
    // conversation whose kind is unknown (record, stored type and lookup all
    // failed — only a redirected card's conversation can still be here) or has
    // none (STRAT, …) is not forwarded — never guessed, never put in the
    // overall group. On an older Core nothing here changes: no kind, the
    // endpoint is as before.
    let sessionEndpoint;
    if (caps.sessionGroup) {
      sessionEndpoint = conversationEndpointOf(replyConv, replyConvId);
      if (!sessionEndpoint) {
        finishIgnored();
        warn(`no session group [${orgConfig.slug}] msg=${msg.id} conv=${replyConvId} type=${replyConv?.type || lookupConvRecord(replyConvId)?.type || 'unknown'}: not forwarding to C4`);
        removeReaction(msg.id, 'no-session-group');
        if (replyTarget.redirected) {
          // The answer belongs on the card: say so there, as a reply to it.
          if (replyTarget.cardMessageId) {
            sendRejectNotice(orgConfig, { conversation_id: replyConvId, id: replyTarget.cardMessageId }, CARD_RETRY).catch(() => {});
          }
        } else if (shouldNoticeInboundFailure(msg, notification)) {
          sendRejectNotice(orgConfig, msg, TRY_LATER).catch(() => {});
        }
        return;
      }
    }
    // The message this answer belongs to (OPENM-1337): the run's source and the
    // endpoint's `|msg:` segment are the same value, so the reply the agent
    // sends with this `reply via` selects exactly this message's run. A
    // redirected receipt is answered on its card, so it names the card.
    const sourceMessageId = String(replyTarget.redirected ? (replyTarget.cardMessageId || msg.id) : msg.id);
    const endpoint = formatEndpoint({
      type: replyConvType,
      ...sessionEndpoint,
      conversationId: replyConvId,
      sourceMessageId,
    });
    // smartHint mirrors zylos-feishu: only emitted when the group is in smart
    // mode AND the bot was NOT @-mentioned. When the bot was directly @-ed we
    // want a direct reply, not a "should I respond?" deliberation.
    const smartHint = decision.mode === 'smart' && !decision.mentioned;
    const groupName = decision.groupCfg?.name || replyConv?.name;

    // Quoted/reply: cws-comm marks a reply with parent_id (the WS notification
    // frame omits it, so it comes from the get-message detail merged into msg).
    // Fetch the quoted message and surface it as <replying-to>.
    let quotedContent;
    const quotedMsgId = msg.parent_id || msg.message?.parent_id || msg.parent_message_id;
    if (quotedMsgId) {
      const q = await fetchMessageDetail(orgConfig.org_id, msg.conversation_id, quotedMsgId);
      if (q) {
        const qStructured = (q.content && typeof q.content === 'object') ? q.content : {};
        let qText = quotedMessageText(q);
        // A quoted merged forward is one line, as in group context.
        if (isChatHistory(q)) qText = FORWARDED_CONVERSATION;
        // Quoted media: a quoted image/file with no caption yields empty text,
        // which would drop the whole quote. Label it ([image]/[file: name]) and
        // download the referenced attachment, appending `---- <kind>: <path>` so
        // the agent can actually READ the quoted media (not just know it exists).
        const qType = (q.message?.type || '').toLowerCase();
        const qIsImage = qType === 'image' || qType === 'agent_card';
        const qAllAtts = Array.isArray(qStructured.attachments) ? qStructured.attachments : [];
        if (!qAllAtts.length && qStructured.media_id) {
          qAllAtts.push({ artifact_id: qStructured.media_id, file_name: qStructured.filename });
        }
        const qKind = qIsImage ? 'image' : 'file';
        if (!qText && (qIsImage || qAllAtts.length > 0)) {
          qText = qAllAtts.map(a => `[${qKind}${a?.file_name ? ': ' + senderText(a.file_name) : ''}]`).join(' ') || `[${qKind}]`;
        }
        for (const qAtt of qAllAtts) {
          const qMediaId = qAtt?.artifact_id;
          if (!qMediaId) continue;
          try {
            const qOrigName = qAtt?.file_name;
            const qPath = await downloadInboundAttachment(orgConfig, qMediaId, qOrigName);
            if (qPath) {
              qText += ` ---- ${qKind}: ${qPath}`;
              if (qOrigName) qText += ` name="${senderText(qOrigName)}"`;
            }
          } catch (e) {
            warn('quoted media fetch failed:', qMediaId, e.message);
          }
        }
        const qSenderId = q.message?.sender_id;
        const qSender =
             q.message?.sender_display_name
          || (await fetchMemberName(orgConfig.org_id, qSenderId))
          || qSenderId;
        if (qText) quotedContent = { sender: qSender, text: qText };
      }
    }

    const isImage = msgType === 'image' || msgType === 'agent_card';
    const isFile = !isImage && mediaItems.length > 0;
    let displayContent = text;
    if (isImage || isFile) {
      const kind = isImage ? 'image' : 'file';
      const labels = mediaItems.map(it => `[${kind}${it.fileName ? ': ' + it.fileName : ''}]`);
      displayContent = labels.join(' ') + (text ? ' ' + text : '');
    }

    // Delivery session (#372): a System Member message may name the session
    // group it is delivered to (a `delivery` context item; TEMPORARILY also a
    // butler dispatch shape: `[wf-butler <id> <id>]` + `ref: event=task.assigned`). Only on a multi-session Core and only when every
    // check in delivery-session.js passes; the endpoint is unchanged, so the
    // reply address still belongs to this conversation's group. An interaction
    // receipt answered on its card is never rerouted.
    const delivery = replyTarget.redirected
      ? undefined
      : deliverySessionOf(msg, { text, caps, config: config.delivery });

    // Skills picked in the input box (OPENM-1396): rendered as
    // <skill-preference>. Every Web DM (and DM topic) turn from a human member
    // is registered — with or without picked skills — so that after its
    // turn_end the skills it used are reported to cws-core (skill-usage task,
    // activity/skills-used.js). Groups, other kinds and card receipts are not.
    // Registered before the forward, so the log offsets precede the turn.
    // A pick is only rendered for a DM (or DM topic) from a human member.
    // The conversation <message-context> names with the source message (see
    // below): the answered one, except for a message that started a topic.
    const contextConversationId = replyTarget.kind === 'topic' ? msg.conversation_id : replyConvId;
    const skillFacts = {
      endpointType: conversationEndpointOf(replyConv, replyConvId)?.endpointType,
      // A card receipt is not a Web turn; a message answered in the topic it
      // started is one, in that topic.
      redirected: isReceiptRedirect(replyTarget),
      senderMember: senderMemberFrom(msg),
      systemSender: isSystemSender(msg),
    };
    const preferredSkills = skillPreferenceApplies(skillFacts) ? skillPreferenceOf(msg) : null;
    const selectedSkillIds = preferredSkills ? preferredSkills.map((p) => p.skillId) : [];
    const skillTurn = skillUsageEnabled
      && isSkillUsageTurn(skillFacts)
      && skillUsage.shouldRegister(orgConfig.org_id, selectedSkillIds.length > 0)
      && registerSkillTurn({
        sourceMessageId, conversationId: replyConvId, orgId: orgConfig.org_id,
        memberId: orgConfig.self?.member_id, selectedSkillIds,
      });

    // Component preread: the content behind a declared agent-context
    // item, read before the envelope is built and passed in through opts.
    // Only in a DM whose conversation record was really fetched (fail closed:
    // the envelope treats an unknown type as dm), only from a human member,
    // never on a sync replay. Only a message that is preread, or one that
    // arrives while another of its DM is, takes the order lock (so it reaches
    // C4 after the earlier one); every other message runs exactly as before.
    // The longest wait is the preread limit plus the forward margin.
    const prereadTimeoutMs = Number.isInteger(config.context_preread?.timeout_ms) && config.context_preread.timeout_ms > 0
      ? config.context_preread.timeout_ms : PREREAD_DEFAULT_TIMEOUT_MS;
    const senderFacts = senderMemberFrom(msg);
    const prereadItems = genericAgentContextItems(msg);
    const prereadFacts = {
      isDm: isDmRecord(replyConv),
      viaSync: notification._via === 'sync',
      senderKind: senderFacts?.kind,
      senderMemberId: senderFacts?.memberId,
      conversationId: contextConversationId,
      messageId: replyTarget.cardMessageId || msg.id,
    };
    const willPreread = wantsPreread(prereadItems, prereadFacts);
    const releaseOrder = prereadFacts.isDm && (willPreread || inboundOrder.busy(replyConvId))
      ? await inboundOrder.acquire(replyConvId, prereadTimeoutMs + PREREAD_FORWARD_MARGIN_MS)
      : () => {};
    // From here to the forward, the order lock (if taken) is released
    // however this ends: forwarded, or a throw anywhere before it.
    let result;
    let run;
    try {
      let preread = [];
      if (willPreread) {
        try {
          preread = await prereadForMessage(prereadItems, prereadFacts, {
            timeoutMs: prereadTimeoutMs,
            maxBytes: prereadRoomEstimate({
              hasForward: !!chatHistoryOf(msg),
              contentBytes: Buffer.byteLength(displayContent || '', 'utf8'),
            }),
          });
        } catch (e) {
          // prereadForMessage never rejects by design; keep the message moving if it does.
          warn(`[${orgConfig.slug}] preread failed msg=${msg.id}:`, e.message);
        }
      }
      if (preread.length) {
        log(`[${orgConfig.slug}] preread msg=${msg.id} ${preread.map((r) => `${r.type}=${r.result}`).join(' ')}`);
      }

      const body = formatInboundForC4(
        { type: replyConvType, id: replyConvId, name: groupName },
        { displayName: senderName, id: msg.sender_id || msg.message?.sender_id },
        {
          content: displayContent,
          // <message-context> is the server-issued pair other verbs copy verbatim
          // (channel.connect, issue origins), and the server checks that the
          // message lives in the conversation (or links the two as given). So
          // the pair always names a message in its own conversation: a receipt
          // redirect carries the card's id with the card's conversation, and a
          // message that started a topic keeps its own conversation (the root
          // lives there, not in the topic it is answered in).
          messageId: replyTarget.cardMessageId || msg.id,
          conversationId: contextConversationId,
          type: isImage ? 'image' : (isFile ? 'file' : 'text'),
          mediaItems,
        },
        recent,
        {
          groupName, smartHint, quotedContent,
          // A sub-conversation's lines render as <subconversation-context>, in
          // <group-context>'s place.
          subConversation: !!sub,
          quotedExcerpt: quoteExcerptOf(msg, quotedMsgId),
          // Every quote and note (multi-quote); [] for the one-quote shape.
          quoteItems: quoteItemsOf(msg, quotedMsgId),
          chatHistory: chatHistoryOf(msg),
          orgId: orgConfig.org_id, orgName: orgConfig.org_name,
          receipt: receiptFacts(msg),
          cardExpiryChange: cardExpiryChangeFacts(msg),
          preferredConnectors: connectorPreferenceOf(msg),
          preferredSkills,
          wfRef: workflowRefOf(msg),
          agentContext: genericAgentContextItems(msg),
          preread,
          answerDepth: answerDepthOf(msg),
          systemSender: isSystemSender(msg)
            ? { memberId: msg.sender_id || msg.message?.sender_id }
            : undefined,
          senderMember: senderMemberFrom(msg),
          deliverySession: delivery?.session,
        },
      );

      // Agent activity: one run per DM, and per group message that
      // @-mentions this agent; the C4 body gets the [OM-RUN …] marker so the
      // collector can tie the runtime's steps back to it. Unregistered group
      // input (smart mode, not @-ed) is noted for send.js's guard. An
      // interaction receipt arrives in the read-only system DM but is answered
      // in the card's conversation, so its run is shown there, anchored on the card.
      // A rerouted message is handled in its delivery session, which does not
      // reply in this conversation, so no run is opened for it (it would never end).
      run = !delivery && activity.shouldRegister({ orgId: orgConfig.org_id, convType, decision, ...runTrigger })
        ? activity.registerRun({
          orgId: orgConfig.org_id,
          conversationId: replyTarget.redirected ? replyConvId : msg.conversation_id,
          contextConversationId,
          trigger: runTrigger.trigger,
          sourceMessageId,
          endpoint,
        })
        : null;
      // The id is the one <message-context> names: attribution reads it back
      // from the runtime log to know which smart-mode message a reply answered.
      if (activity.enabled && !run && convType !== 'dm') {
        activity.noteUnregisteredInput(endpoint, String(replyTarget.cardMessageId || msg.id));
      }

      registerConvOrg(msg.conversation_id, orgConfig.org_id, convRecordFields(conv));
      if (replyConvId !== msg.conversation_id) registerConvOrg(replyConvId, orgConfig.org_id, convRecordFields(replyConv));
      result = await forwardInbound(endpoint, run ? run.marker + body : body, inboundPriority(msg), caps, delivery?.session);
    } finally {
      // The next message of this DM may go now.
      releaseOrder();
    }
    // Skills used (OPENM-1396): a turn Core surely never got (not_stored,
    // no_group, failed with c4-receive never started) is dropped; any other
    // outcome (sent, stored, or unsure: uncertain / unknown / failed) keeps
    // it — an unsure one that never ran ends unreported after
    // TURN_END_WAIT_MS. The session group it went to tells the reporter which
    // session log to read (multi-session Core).
    if (skillTurn) {
      if (forwardDropsSkillTurn(result.outcome, result)) dropSkillTurn(sourceMessageId);
      else {
        const group = skillTurnSessionGroup(result, CHANNEL);
        if (group) noteSkillTurnSessionGroup(sourceMessageId, group);
      }
    }
    if (result.outcome === 'sent' || result.outcome === 'stored') {
      // Stored but reported as an error: Core has the message, so it is handled
      // like a success (nothing shown, nothing resent).
      if (run) activity.confirmRun(run.runId, result.stdout);
      else finishIgnored();
      log(`fwd [${orgConfig.slug}] ${convType} ${msg.conversation_id} msg=${msg.id} seq=${msg.seq}${result.sessionGroup ? ` group=${result.sessionGroup}` : ''}${delivery && result.sessionGroup === delivery.session ? ` (${delivery.via})` : ''}${result.outcome === 'stored' ? ' (stored, reported failed)' : ''}`);
      markRead(orgConfig, msg.conversation_id, msg.seq);
      return;
    }
    if (run) activity.failDelivery(run.runId);
    else finishIgnored('delivery_failed');
    removeReaction(msg.id, 'c4-failed');
    warn(`c4-receive ${result.outcome} [${orgConfig.slug}] msg=${msg.id} conv=${msg.conversation_id}`);
    if (result.notice && shouldNoticeInboundFailure(msg, notification)) {
      sendRejectNotice(orgConfig, msg, result.notice).catch(() => {});
    }
  };
}

/**
 * Whether to tell the sender their message could not be handed to the agent.
 * The reject-notice exemptions: not on a sync replay (stale apologies after a
 * fix), not to another agent (reject-notice ping-pong), not to a System Member
 * (write-only platform identity).
 */
function shouldNoticeInboundFailure(msg, notification) {
  const senderType = String(msg.sender_type || msg.message?.sender_type || '').toUpperCase();
  return notification._via !== 'sync' && senderType !== 'AGENT' && !isSystemSender(msg);
}

// =============================================================================
// Per-org WS frame dispatch
// =============================================================================

const _frameTypeCounts = Object.create(null);
const WS_METRIC_INTERVAL_MS = 5 * 60 * 1000;
function recordFrameType(slug, type) {
  const k = `${slug}/${type || '(missing-type)'}`;
  _frameTypeCounts[k] = (_frameTypeCounts[k] || 0) + 1;
}

function dumpFrameMetrics() {
  const entries = Object.entries(_frameTypeCounts);
  if (entries.length === 0) {
    log('ws frame metric: no frames received in this window');
    return;
  }
  entries.sort((a, b) => b[1] - a[1]);
  log(`ws frame metric (cumulative since boot): ${entries.map(([k, n]) => `${k}=${n}`).join(' ')}`);
  const activityLine = activity.statsLine();
  if (activityLine) log(`activity metric (cumulative since boot): ${activityLine}`);
}


// =============================================================================
// Policy config events — agent.config.* → update config.json + memory
// =============================================================================

const VALID_GROUP_MODES = new Set(['smart', 'mention', 'silent']);

function handleConfigUpdate(orgConfig, frame) {
  const { event, data } = frame.payload || {};
  if (!data) return;

  if (data.agent_member_id && data.agent_member_id !== orgConfig.self?.member_id) {
    log(`[${orgConfig.slug}] config event ${event} not for us (target=${data.agent_member_id}), skip`);
    return;
  }

  const slug = orgConfig.slug;

  switch (event) {
    case AGENT_DIAGNOSTICS_CONFIG_EVENT: {
      const result = applyDiagnosticsConfig(data, {
        agentMemberId: orgConfig.self?.member_id,
        update: updateConfig,
      });
      if (!result.applied) {
        warn(`[${slug}] diagnostics_changed rejected: ${result.reason}`);
        return;
      }
      // updateConfig refreshes its module cache, but diagnostics command
      // admission closes over this live variable. Assign synchronously instead
      // of relying on fs.watch after the atomic config-file rename.
      config = result.config;
      log(`[${slug}] config updated: diagnostics.enabled → ${result.enabled} (by ${data.changed_by || '?'})`);
      return;
    }

    case POLICY_UPDATED_EVENT: {
      // One web "Save" = one event carrying every changed item (OPENM-874).
      // Validated as a whole, written once, reported once.
      handlePolicyUpdated({
        slug,
        data,
        update: updateConfig,
        report: () => syncLiveAccessAndReport(orgConfig),
        log,
        warn,
      });
      return; // handlePolicyUpdated already ran the sync/report epilogue
    }

    case 'agent.config.dm_policy_changed':
    case 'agent.config.dm_allowlist_changed':
    case 'agent.config.group_scope_changed':
    case 'agent.config.group_allowlist_changed': {
      // Legacy per-field events. Under cws-comm dual-send each copy carries the
      // batch_id of the policy_updated event that already covers it → skipped
      // (no write, no report). An untagged one is ignored with a warning.
      handleLegacyPolicyEvent({ slug, event, data, log, warn });
      return; // nothing written, nothing to report
    }

    case 'agent.config.group_mode_changed': {
      const { mode, conversation_id: convId } = data;
      if (!VALID_GROUP_MODES.has(mode)) {
        warn(`[${slug}] group_mode_changed: invalid mode "${mode}"`);
        return;
      }
      if (!convId) {
        warn(`[${slug}] group_mode_changed: missing conversation_id`);
        return;
      }
      updateConfig(cfg => {
        const org = cfg.orgs?.[slug];
        if (!org) return;
        org.access = org.access || {};
        org.access.groups = org.access.groups || {};
        if (mode === 'silent') {
          delete org.access.groups[convId];
        } else {
          org.access.groups[convId] = org.access.groups[convId] || { allowFrom: ['*'] };
          org.access.groups[convId].mode = mode;
        }
      });
      log(`[${slug}] config updated: group ${convId} mode → ${mode} (by ${data.changed_by || '?'})`);
      break;
    }

    case 'agent.config.group_allowfrom_changed': {
      const { allow_from, conversation_id: convId } = data;
      if (!convId) {
        warn(`[${slug}] group_allowfrom_changed: missing conversation_id`);
        return;
      }
      if (!Array.isArray(allow_from)) {
        warn(`[${slug}] group_allowfrom_changed: allow_from is not an array`);
        return;
      }
      updateConfig(cfg => {
        const org = cfg.orgs?.[slug];
        if (!org) return;
        org.access = org.access || {};
        org.access.groups = org.access.groups || {};
        if (!org.access.groups[convId]) {
          org.access.groups[convId] = { mode: 'mention', allowFrom: allow_from };
        } else {
          org.access.groups[convId].allowFrom = [...allow_from];
        }
      });
      log(`[${slug}] config updated: group ${convId} allowFrom → ${JSON.stringify(allow_from)} (by ${data.changed_by || '?'})`);
      break;
    }

    case 'agent.config.owner_changed': {
      const { old_owner_member_id: oldOwner, new_owner_member_id: newOwner, changed_by, reason } = data;
      log(`[${slug}] owner_changed event: ${oldOwner || '(none)'} → ${newOwner || '(none)'} by=${changed_by || '?'} reason=${reason || '?'}`);
      if (oldOwner) memberOwnerCache.delete(`${orgConfig.org_id}:${oldOwner}`);
      if (newOwner) memberOwnerCache.delete(`${orgConfig.org_id}:${newOwner}`);
      syncOwnerFromCore(orgConfig).catch(e =>
        warn(`[${slug}] owner_changed sync failed: ${e.message}`));
      return; // skip the access-sync epilogue — owner is not an access field
    }

    case MARKET_SYNC_EVENT: {
      handleMarketSyncEvent(data, { selfMemberId: orgConfig.self?.member_id, controller: marketSync, slug, warn });
      return; // not an access field
    }

    default:
      warn(`[${slug}] unknown config event: ${event}`);
      return;
  }

  syncLiveAccessAndReport(orgConfig);
}

function syncLiveAccessAndReport(orgConfig) {
  const slug = orgConfig.slug;
  // updateConfig() persists to disk and updates currentConfig, but
  // shouldHandleMessage reads from activeOrgConfigs — a separate Map of
  // live references captured at boot. The watchConfig file watcher is
  // supposed to bridge the two, but fs.watch breaks after the first
  // atomic rename (inode change). Sync the live reference directly so
  // policy changes take effect immediately without a service restart.
  const live = activeOrgConfigs.get(slug);
  if (live) {
    const updated = loadConfig().orgs?.[slug];
    if (updated?.access) live.access = updated.access;
  }

  // Immediately report the updated policy back to cws-comm so the server
  // reflects the change without waiting for the 5-minute periodic sync.
  const syncTarget = live || orgConfig;
  syncConfigToComm(syncTarget).catch(e =>
    warn(`[${slug}] immediate config sync to comm failed: ${e.message}`));
}

// =============================================================================
// System events — message recall / edit → inject a notice to the agent
// =============================================================================
//
// cws-comm delivers non-create message lifecycle events (recalled / edited /
// deleted / reaction) as `system` frames — see cws-comm
// internal/transport/ws/gateway_consumer.go buildWSFrame(): "message.created"
// becomes a `message` frame, every other event becomes a `system` frame whose
// payload is { event, conversation_id, data }, where `data` is the raw event
// JSON (message_id, edited_by / deleted_by, new content, ...). We surface
// recall and edit to the agent as a synthetic inbound notice so it knows a
// prior message changed; reactions / read-state / other system events are
// logged and ignored (unchanged behavior).

// Event-name strings are cws-comm's authoritative domain event constants
// (cws-comm internal/domain/message_events.go, *.EventName()):
//   "message.recalled" / "message.deleted" -> recall
//   "message.updated"                       -> edit  (NB: cws-comm names edit
//                                              "updated", not "edited")
// Ignored (return null): message.created / .read / .delivered /
//   .reaction.added / .reaction.removed / .mention.created.
// Exact match keeps us in lock-step with the contract; the substring fallback
// only guards against a future rename (e.g. a "message.edited" alias).
// classifySystemEvent lives in lib/system-event-routing.js (unit-tested there).

async function handleSystemEvent(orgConfig, frame) {
  const payload = frame.payload || {};
  const kind = classifySystemEvent(payload.event);
  if (!kind) {
    // Benign INFO: an event kind we don't act on. The dispatcher already logged
    // the single line for this frame via logSystemFrame() (one "unhandled
    // system event: …" line for unknowns, nothing for benign no-ops), so we do
    // NOT log again here — doing so double-logged every unknown event. See task
    // #44 log hygiene.
    return;
  }

  // Consumed by the dispatcher (receipt watcher); never surfaced to the agent.
  if (kind === 'card_settled') return;

  // OPENM-936 v2: IM-owner notice — handled in code, never reaches the model.
  // System frames bypass the credit-arrears gate (that gate lives only in the
  // message path), so this still runs while the org is LLM-suspended.
  if (kind === IM_OWNER_NOTICE_TYPE) {
    await routeImOwnerNotice(frame, {
      onNotice: (notice) => processImOwnerNotice(orgConfig, notice),
      warn: (m) => warn(`[${orgConfig.slug}] ${m}`),
    });
    return;
  }

  if (kind === 'config_update') {
    handleConfigUpdate(orgConfig, frame);
    return;
  }

  if (kind === 'diagnostics') {
    await handleAgentDiagnostics(orgConfig, frame);
    return;
  }

  if (kind === 'connection') {
    handleConnectionEventForOrg(orgConfig, frame).catch(e =>
      warn(`[${orgConfig.slug}] handleConnectionEvent: ${e.message}`));
    return;
  }

  if (kind === 'channel' && isBrowserRemoteCommand(payload.data)) {
    // OpenMax Browser prepare / revoke (cws-connect channel_type browser-remote).
    browserRemote.handleCommand(orgConfig, frame).catch(e =>
      warn(`[${orgConfig.slug}] browser-remote command: ${e.message}`));
    return;
  }

  if (kind === 'channel' && isComputerRemoteCommand(payload.data)) {
    computerRemote.handleCommand(orgConfig, frame).catch(() =>
      warn(`[${orgConfig.slug}] computer-remote command failed`));
    return;
  }

  if (kind === 'channel') {
    // Fire-and-forget, best-effort install/uninstall of an IM channel component
    // (cws-connect → cws-comm → openmax). handleChannelCommand never throws.
    handleChannelCommand(orgConfig, frame).catch(e =>
      warn(`[${orgConfig.slug}] handleChannelCommand: ${e.message}`));
    return;
  }

  if (kind === 'edit' && isSenderlessUpdate(payload)) return;

  const data = payload.data || {};
  const conversationId = payload.conversation_id || data.conversation_id;
  if (!conversationId) {
    warn(`[${orgConfig.slug}] system ${payload.event}: missing conversation_id, skip`);
    return;
  }
  const messageId = data.message_id || data.id || data.msg_id || '';

  // Dedup so a reconnect/catch-up replay of the same lifecycle event does not
  // re-inject the notice. Keyed distinctly from message-create ids.
  const dedupKey = `sys:${kind}:${conversationId}:${messageId || payload.event}`;
  if (dedupe(dedupKey)) {
    log(`[${orgConfig.slug}] system ${kind} dedup msg=${messageId}`);
    return;
  }

  const orgId = orgConfig.org_id;
  const actorId = data.recalled_by || data.edited_by || data.sender_id || '';

  // Resolve conversation type and apply the same policy check as regular
  // messages. Without this, edit/recall events from groups not in the
  // allowlist would bypass shouldHandleMessage and reach the agent.
  const conv = await fetchConversation(orgId, conversationId);
  const convType = convTypeOf(conv, conversationId);
  const syntheticMsg = {
    conversation_id: conversationId,
    sender_id: actorId,
    sender_type: data.sender_type || 'HUMAN',
  };
  const decision = await shouldHandleMessage(syntheticMsg, conv || {}, orgConfig);
  if (!decision.handle) {
    log(`drop [${orgConfig.slug}] system ${kind} msg=${messageId}: ${decision.reason}`);
    return;
  }

  const actorName = (await fetchMemberName(orgId, actorId)) || actorId || '对方';

  let notice;
  if (kind === 'recall') {
    let originalText = messageId ? getCachedMessageText(messageId) : '';
    if (!originalText && messageId) {
      const detail = await fetchMessageDetail(orgId, conversationId, messageId);
      originalText = detail?.content?.body?.text || '';
    }
    notice = originalText
      ? `[Message Recalled] Do not act on it. (Original: ${originalText})`
      : `[Message Recalled] A message was recalled. Do not act on it.`;
  } else {
    let newText = '';
    if (messageId) {
      const detail = await fetchMessageDetail(orgId, conversationId, messageId);
      newText = detail?.content?.body?.text || '';
    }
    if (!newText) {
      newText = (typeof data?.content?.body?.text === 'string' && data.content.body.text)
        || (typeof data.new_content === 'string' && data.new_content)
        || (typeof data.text === 'string' && data.text)
        || '';
    }
    notice = newText
      ? `[Message Edited] ${newText}`
      : `[Message Edited] A message was edited. Use the latest content.`;
  }

  const convName = conv?.name || conv?.display_name || '';
  // Same rule as a message: on a multi-session Core the notice goes to the
  // conversation's own session group, and is dropped when its kind is unknown.
  const caps = readInboundCaps();
  const sessionEndpoint = caps.sessionGroup ? conversationEndpointOf(conv, conversationId) : undefined;
  if (caps.sessionGroup && !sessionEndpoint) {
    warn(`[${orgConfig.slug}] system ${kind} notice dropped: no session group for conv=${conversationId} (type ${conv?.type || 'unknown'})`);
    return;
  }
  const endpoint = formatEndpoint({ type: convType, ...sessionEndpoint, conversationId });
  const body = formatInboundForC4(
    { type: convType, id: conversationId, name: convName },
    { displayName: actorName, id: actorId },
    { content: notice, type: 'text' },
    [],
    { orgId: orgConfig.org_id, orgName: orgConfig.org_name },
  );
  registerConvOrg(conversationId, orgConfig.org_id, convRecordFields(conv));
  const result = await forwardInbound(endpoint, body, undefined, caps);
  if (result.outcome === 'sent' || result.outcome === 'stored') {
    log(`[${orgConfig.slug}] system ${kind} notice -> agent conv=${conversationId} msg=${messageId}`);
  } else {
    warn(`[${orgConfig.slug}] system ${kind} notice failed (${result.outcome})`);
  }
}

// =============================================================================
// Connection events — cws-connect credential lifecycle
// =============================================================================
// Logic lives in ./lib/connection-events.js (this file has side-effecting
// top-level startup code that makes it unsafe to import in a test); wire this
// module's log/warn in as the only override, production HTTP/storage defaults
// otherwise.

// SERIALIZED per (org + connection_id): the system-frame dispatch fires this
// fire-and-forget, so two events for the SAME connection (e.g. an in-flight
// credential_updated refresh and a following revoke) must not overlap and
// resurrect a torn-down MCP server. handleConnectionEventSerialized chains them in
// arrival order per key; different connections/orgs still run in parallel.
function handleConnectionEventForOrg(orgConfig, frame) {
  return handleConnectionEventSerialized(orgConfig, frame, {
    log, warn,
    notify: (info) => notifyConnectionAuthorized(orgConfig, info),
    notifyReauth: (info) => notifyReauthNeeded(orgConfig, info),
  });
}

// A connection needs re-authorization (its credential expired / was revoked
// upstream) → DM the owner (a real DM, not a session control inject) so a human
// can go re-authorize it in the connect UI. The DM send itself lives in
// connection-events.js (postForOrg-injectable, unit tested); this wraps it with
// production defaults + logging. Best-effort — never throws into the event
// handler (the handler already flagged the connection needs_reauth locally, so
// conn.invoke surfaces an actionable hint even if this DM fails).
async function notifyReauthNeeded(orgConfig, info = {}) {
  const ownerId = orgConfig.owner?.member_id;
  if (!ownerId) {
    warn(`[${orgConfig.slug}] reauth_needed: no owner bound — cannot DM (conn=${info.connectionId || '?'})`);
    return;
  }
  try {
    const r = await sendOwnerReauthDm(orgConfig, info);
    if (r.sent) log(`[${orgConfig.slug}] reauth owner DM sent conn=${info.connectionId || '?'} conv=${r.conversationId}`);
    else warn(`[${orgConfig.slug}] reauth owner DM not sent (${r.reason}) conn=${info.connectionId || '?'}`);
  } catch (e) {
    warn(`[${orgConfig.slug}] reauth owner DM failed conn=${info.connectionId || '?'}: ${e.message}`);
  }
}

// A browser connection could not be prepared because this Agent has no public URL
// → tell the bot session so it sets AGENT_PUBLIC_BASE_URL itself. The connector
// rate-limits on the returned enqueue result.
function notifyNoPublicDomain(meta) {
  const orgConfig = browserNoticeOrg(meta, enabledOrgs());
  return notifyOwnerSession(orgConfig, NO_PUBLIC_DOMAIN_NOTICE, 'no-public-domain');
}

// A connection was authorized to this agent → tell the bot session so it can act
// via conn.* immediately, instead of only discovering the connection if it happens
// to run conn.list. This notice has no conversation context.
function notifyConnectionAuthorized(orgConfig, info = {}) {
  const content = buildConnectionAuthorizedNotice(orgConfig, info);
  void notifyOwnerSession(orgConfig, content, `[${orgConfig.slug}] connection-authorized conn=${info.connectionId || '?'}`);
}

// =============================================================================
// Channel connector — cws-connect IM channel install/uninstall (Phase 1: feishu)
// =============================================================================
//
// Same command shape as connection events: cws-connect dispatches a `channel.*`
// system frame over cws-comm; we pull the bind credentials from cws-core and
// install/start the mapped zylos IM component. Best-effort; never throws.
// (Full flow, deps, and DEFERRED follow-ups documented in channel-connector.js.)
// Report the terminal connect/disconnect outcome back to cws-connect through
// the cws-core BFF passthrough. request_id is echoed so cws-connect can match it
// against the in-flight command (its authorization + idempotency check);
// binding_id addresses the row. Shared by the live report and the resend task so
// a queued result is delivered on exactly the same path it originally took.
// Bounded: native fetch has no deadline, and this call sits both inside the
// connector's retry loop and inside the interval-driven resend, so a connection
// that is accepted and never answered would stall the one and pile up runs of
// the other. 20s is well beyond a healthy round-trip; exceeding it is a failure
// worth retrying, which both callers already know how to do.
const CONNECT_RESULT_POST_TIMEOUT_MS = 20_000;

const postConnectResult = (r) => postForOrg(
  r.orgId,
  apiPath(`/connect/channel-bindings/${r.bindingId}/result`),
  { status: r.status, detail: r.detail || '', request_id: r.requestId || '' },
  { timeoutMs: CONNECT_RESULT_POST_TIMEOUT_MS },
);

// Results the connector could not deliver even after its own retries. The
// binding stays 'pending' until one lands, so the queue is on disk: a crash or
// restart must not turn a connected channel into a permanent spinner.
// The queue also carries undelivered OpenMax Browser prepare-results
// (kind 'browser-prepare', stored without the Key; see browser-remote-connector).
const connectResultQueue = createConnectResultQueue({
  sendResult: (r) => {
    if (r.kind === 'browser-prepare') return browserRemote.resendPrepare(r);
    if (r.kind === 'computer-connected') {
      const org = activeOrgConfigs.get(r.slug);
      if (!org?.self?.member_id) throw new Error('Waiting for the Computer Use Agent identity');
      if (org.org_id !== r.orgId || org.self.member_id !== r.memberId) return;
      return computerRemote.verifyConnected(r);
    }
    return postConnectResult(r);
  },
  log,
  warn,
});

const handleChannelCommand = createChannelInstaller({
  getForOrgWithHeaders,
  apiPath,
  dedupe,
  persistUndeliveredResult: async (r) => { connectResultQueue.queue(r); },
  reportResult: postConnectResult,
  // Relay a QR-login code (wechat/whatsapp) to the binding so the frontend can
  // render it while the card is in the connecting state. Same auth model as
  // /result (agent principal at cws-core + request_id one-shot at cws-connect).
  reportQR: async (r) => {
    await postForOrg(
      r.orgId,
      apiPath(`/connect/channel-bindings/${r.bindingId}/qr`),
      { qr_png_base64: r.qrPngBase64, request_id: r.requestId || '' },
    );
  },
  log,
  warn,
});

const browserRemote = createBrowserRemoteConnector({
  getForOrg,
  postForOrg,
  apiPath,
  dedupe,
  onNoPublicDomain: notifyNoPublicDomain,
  // Platform domain, else AGENT_PUBLIC_BASE_URL re-read from ~/zylos/.env (no restart).
  resolveRelayUrl: createRelayUrlResolver({ getForOrg, apiPath }),
  persistUndeliveredResult: async (r) => { connectResultQueue.queue(r); },
  readQueued: () => connectResultQueue.read(),
  log,
  warn,
});

const computerRemote = createComputerRemoteConnector({
  getForOrg,
  postForOrg,
  apiPath,
  persistConnectedCheck: (r) => connectResultQueue.queue(r),
  reportConnectedNow: (r) => connectResultQueue.resendComputerConnection(r),
  log,
  warn,
});

function makeOrgFrameDispatcher(orgConfig, onMessage, receiptWatch) {
  return function onFrame(frame) {
    const type = frame.type;
    recordFrameType(orgConfig.slug, type);
    switch (type) {
      case 'message':
        onMessage(frame).catch(e => warn(`[${orgConfig.slug}] handleIncomingMessage:`, e.message));
        break;
      case 'message_ack':
        log(`[${orgConfig.slug}] message_ack seq=${frame.payload?.seq} msg=${frame.payload?.message_id}`);
        break;
      case 'system':
        // Single stdout line per system frame: nothing for high-frequency
        // benign no-ops (reactions / read receipts / mention notices), one
        // `system event=…` for known events, one `unhandled system event: …`
        // for unknowns. handleSystemEvent no longer logs the unhandled case.
        // See task #44 log hygiene.
        logSystemFrame(log, orgConfig.slug, frame, classifySystemEvent);
        if (String(frame.payload?.event || '').toLowerCase() === CARD_RECORDED_EVENT) {
          receiptWatch?.onRecorded(frame.payload);
        }
        dmSeenWatch.onReaction(frame.payload, orgConfig.self?.member_id);
        handleSystemEvent(orgConfig, frame).catch(e => warn(`[${orgConfig.slug}] handleSystemEvent:`, e.message));
        break;
      case 'error':
        // An error caused by our own agent_activity frames is handled (and
        // logged at most once per connection / throttled) by the activity module.
        if (activity.onServerError(orgConfig.org_id, frame.payload || {})) break;
        warn(`[${orgConfig.slug}] server error frame:`, JSON.stringify(frame.payload || {}));
        break;
      case 'typing':
      case 'presence':
      case 'read_receipt':
      case 'read_state_update':
      // Other agents' activity relayed to us (relay only targets humans, but
      // an older relay may not filter): never surfaced, never logged.
      case 'agent_activity':
      case 'agent_event':
      // Delivery-watermark frame ({conversation_id, ack_until_seq}). cws-comm
      // pushes one per message in busy conversations; we don't surface delivery
      // state, so ignore it like the other non-surfaced state frames rather
      // than logging per-frame (which would just trade the old "unknown frame
      // type" warn-flood for a normal-log-flood). It stays discoverable via the
      // periodic frame-type metric (recordFrameType, above). (#78)
      case 'delivery_state_update':
        break;
      default:
        warn(`[${orgConfig.slug}] unknown frame type:`, type);
    }
  };
}

// =============================================================================
// Disconnect catch-up — pull missed events via POST /api/v1/sync
// =============================================================================

// Cap a single catch-up sweep to avoid pulling unbounded backlog after a
// very long outage. If there are more than this many events to catch up,
// the rest will be pulled on the next reconnect (or the operator can
// manually invoke `comm.sync` from the CLI).
const SYNC_PAGE_SIZE  = 100;
const SYNC_MAX_EVENTS = 2000;

// Per-org guard so a concurrent reconnect doesn't trigger overlapping syncs.
const _syncInFlight = new Set();

async function syncMissedEvents(orgConfig, sessionRef, onMessage, { fromStart = false } = {}) {
  // Normally a no-op on the first-ever connect (nothing to catch up). With
  // `fromStart`, replay the whole inbox from seq 0 and DISPATCH each event —
  // the first-boot path uses this to deliver a freshly provisioned agent's
  // backlog (owner welcome + activation DM) instead of discarding it (#79).
  // A bootstrapped org may legitimately sit at sync_seq 0 (its first-boot
  // replay found an empty inbox); it must still catch up / gap-fill from 0
  // (OPENM-1038), so the early return only applies before the bootstrap.
  //
  // Resolves to { completed } — true iff the sweep reached the end of the
  // inbox (no halt on a transient error, no failure, per-sweep cap not hit,
  // not skipped). The first-boot / rebind paths use it to mark the org
  // bootstrapped; other callers ignore it.
  // While a #148 rebind replay is owed, a plain sweep is refused outright
  // (callers route to the replay via routeSync; this is the backstop).
  if (!canCatchUp({
    fromStart,
    syncSeq: sessionRef.sync_seq,
    bootstrapped: sessionRef.bootstrapped,
    rebindReplayPending: sessionRef.rebindReplayPending,
  })) {
    if (!fromStart && sessionRef.rebindReplayPending) {
      log(`[${orgConfig.slug}] plain sync refused: identity-rebind replay still owed`);
    }
    return { completed: false };
  }
  if (_syncInFlight.has(orgConfig.slug)) {
    log(`[${orgConfig.slug}] sync already in flight, skipping`);
    return { completed: false };
  }
  _syncInFlight.add(orgConfig.slug);
  try {
    // A `fromStart` replay normally begins at 0 (genuine first boot, where
    // sync_seq is 0 anyway). The #148 identity rebind reuses this taint-clearing
    // replay but pre-seeds sessionRef.sync_seq to the new identity's server
    // anchor, so honor that anchor as the start position when present.
    const startSeq = fromStart ? (sessionRef.sync_seq || 0) : sessionRef.sync_seq;
    let sinceSeq = startSeq;
    let totalSynced = 0;
    let hasMore = true;
    let haltedOnEmpty = false;
    // Whole-sweep in-sweep-retry budget (see SYNC_SWEEP_MAX_RETRY_BUDGET). Shared
    // across every event in this sweep so a run of bad heads can't stack unbounded.
    let retryBudget = SYNC_SWEEP_MAX_RETRY_BUDGET;
    // Conversations this sweep has skipped as unreadable (#182 in
    // coco-workspace/cws-zylos-runtime). The handler reads it to cap immediate
    // skips at MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP and adds to it.
    const unreadableSkips = new Set();

    while (hasMore && totalSynced < SYNC_MAX_EVENTS) {
      const res = await postForOrg(orgConfig.org_id, apiPath('/sync'), {
        since_seq: sinceSeq,
        device_id: config.agent?.device_id || '',
        limit:     SYNC_PAGE_SIZE,
      });
      const events = Array.isArray(res?.events) ? res.events : [];
      hasMore = res?.has_more === true;
      if (events.length === 0) break;

      // Events of this page actually consumed (delivered or skipped); a halt
      // stops the count at the halting event so the log below is not inflated.
      let consumed = events.length;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (!ev?.message_id || !ev.conversation_id) continue;
        // Dispatch this event, RE-ATTEMPTING it in-sweep on a transient
        // content-fetch failure. A `fromStart` sweep only runs on (re)connect;
        // on a STABLE connection with sync_seq stuck at 0 no further sweep fires
        // (the in-connection gap-detector takes the non-fromStart path, which
        // returns early while sync_seq is 0 before the org is bootstrapped).
        // Without in-sweep retry a single
        // sweep would halt on a permanently-unfetchable HEAD at failure #1 and
        // wait forever for a reconnect that never comes — starving the whole
        // backlog behind it (the catch-up wedge; #79 follow-on). Re-attempting
        // here drives the DURABLE give-up counter to its threshold within one
        // sweep, so the head is skipped and the backlog flows, independent of
        // reconnects. Bounded by SYNC_HEAD_MAX_INSWEEP_ATTEMPTS as a safety net
        // for the case where the counter cannot advance (see sync-head-retry.js).
        // Cap this event's in-sweep attempts by BOTH the per-head cap and the
        // remaining whole-sweep retry budget, so a run of bad heads can't stack
        // unbounded. `budget + 1` because the budget counts RE-attempts (extras
        // beyond the first); once the budget is spent, maxAttempts collapses to 1
        // (no in-sweep retry) and a transient failure halts, deferring to the
        // next reconnect.
        const perHeadMax = Math.max(1, Math.min(SYNC_HEAD_MAX_INSWEEP_ATTEMPTS, retryBudget + 1));
        const { result: res2, attempts } = await deliverWithInSweepRetry(
          () => onMessage({
            id:              String(ev.message_id),
            conversation_id: ev.conversation_id,
            seq:             ev.seq,
            _via:            'sync',
            _unreadableSkips: unreadableSkips,
            // First-boot replay: tell the handler to clear any stale dedupe mark
            // for this id before its duplicate check (see the handler). A
            // prepare-phase bridge may have persisted the id to dedup.json
            // without ever delivering it; on a genuine first boot nothing was
            // delivered, so the replay must not be suppressed as a "duplicate".
            ...(fromStart ? { _firstBoot: true } : {}),
          }),
          {
            maxAttempts: perHeadMax,
            sleep: () => sleep(config.message?.content_fetch_giveup_retry_delay_ms
              ?? DEFAULT_SYNC_HEAD_RETRY_DELAY_MS),
          },
        );
        retryBudget -= Math.max(0, attempts - 1); // spend the re-attempts made
        // Content fetch failed for this event. Two cases:
        //   • Gave up (durable give-up threshold reached): the handler already
        //     alarm-logged and advanced the inbox-ledger watermark past this
        //     seq. SKIP it — advance the sweep cursor and continue — so a
        //     permanently-unfetchable head can't wedge the sweep and starve the
        //     backlog behind it forever (catch-up-wedge fix; follow-on to #79).
        //   • Still transient after the in-sweep bound (only reachable when the
        //     counter couldn't advance): leave the cursor BEFORE it (do NOT
        //     advance sinceSeq) and halt the sweep so the next reconnect re-pulls
        //     it in order. We do NOT force a WS disconnect here — that is the
        //     realtime path's job; on the sync-replay path the exponential
        //     reconnect backoff + this un-advanced cursor is the safety net.
        if (res2?.contentFetchFailed) {
          if (res2.giveUp) {
            log(`[${orgConfig.slug}] sync: ` + (res2.unreadable
              ? `skipping unreadable msg=${ev.message_id} seq=${ev.seq} (agent can no longer read its conversation) — advancing cursor past it`
              : `giving up on msg=${ev.message_id} seq=${ev.seq} after repeated content-fetch failures — skipping and advancing cursor past it`));
            if (typeof ev.seq === 'number' && ev.seq > sinceSeq) sinceSeq = ev.seq;
            continue;
          }
          // Reached here for a TRANSIENT fetch error (res2.transient — never
          // skipped, preserves ordering) or an empty body still below the
          // give-up cap after the in-sweep retry budget was spent. Either way,
          // halt and leave the cursor BEFORE this seq so the next reconnect
          // re-pulls it in order.
          log(`[${orgConfig.slug}] sync: ${res2.unreadableCapHit ? 'unreadable-skip cap reached' : res2.transient ? 'transient fetch error' : 'empty body (below give-up cap)'} for msg=${ev.message_id} seq=${ev.seq} — halting sweep, cursor stays at ${sinceSeq}`);
          haltedOnEmpty = true;
          consumed = i;
          break;
        }
        if (typeof ev.seq === 'number' && ev.seq > sinceSeq) sinceSeq = ev.seq;
      }
      totalSynced += consumed;
      if (haltedOnEmpty) break;
    }

    // Persist the sync cursor (inbox seq) so the next reconnect resumes here.
    if (sinceSeq > startSeq) {
      sessionRef.sync_seq = sinceSeq;
      saveOrgSession(orgConfig.slug, { sync_seq: sinceSeq });
    }

    if (totalSynced > 0) {
      log(`[${orgConfig.slug}] sync caught up ${totalSynced} event(s) since seq=${startSeq}, new sync_seq=${sinceSeq}` +
          (hasMore && totalSynced >= SYNC_MAX_EVENTS ? ` (hit per-sweep cap, more on next reconnect)` : ''));
    }
    // Ack the highest processed seq to cws-comm (best-effort).
    if (sinceSeq > 0) ackSync(orgConfig, sinceSeq);
    return { completed: !haltedOnEmpty && !(hasMore && totalSynced >= SYNC_MAX_EVENTS) };
  } catch (err) {
    warn(`[${orgConfig.slug}] sync failed: ${err.message} — will retry on next reconnect`);
    return { completed: false };
  } finally {
    _syncInFlight.delete(orgConfig.slug);
  }
}

// =============================================================================
// First-connect inbox replay
// =============================================================================
// On first-ever connect (sync_seq=0) the inbox of a freshly provisioned agent
// holds exactly the messages it must act on — the owner welcome DM and the
// scheduler/onboarding activation DM the platform sends at creation time.
//
// The old behavior seeked to the END of the inbox and DISCARDED that backlog,
// so a fresh agent silently never received its activation and sat idle (#79 /
// cws-fe #175 — greeting shows, onboarding guidance never arrives). We now
// replay the inbox from the start and dispatch each message instead; see the
// onOpen first-connect branch, which calls `syncMissedEvents(..., {fromStart})`.

// =============================================================================
// AckSync — tell cws-comm how far we've consumed (best-effort)
// =============================================================================

// =============================================================================
// Server inbox watermark — GET /api/v1/sync/status (cws-core BFF passthrough of
// cws-comm GetInboxStatus; principal-scoped — Legs A+B of #148)
// =============================================================================
//
// Used ONLY on an identity rebind (#148): after self.member_id changes the local
// watermark refers to the OLD identity's inbox, so we re-seed it from the NEW
// identity's real server position. We seed to `last_delivered_seq` (NOT
// `max_seq`): everything above it that is still pending is then delivered by the
// replay; seeding to max_seq would silently drop that pending window — the very
// inbound loss #148 is about.
//
// Returns { anchor, maxSeq } on SUCCESS (anchor = last_delivered_seq, which may
// be a legitimate 0), or null on FAILURE — endpoint not yet deployed (Leg A+B
// int cutover is held), network error, timeout, or an unusable payload. The
// caller MUST distinguish the two: on null it does NOT reset, reseed, or replay
// (per owner decision — no blind degrade); it logs and retries on a later
// reconnect. Bounded timeout so it never hangs the onOpen recovery path.
async function resolveInboxStatus(orgConfig) {
  try {
    const status = await getForOrg(
      orgConfig.org_id,
      apiPath('/sync/status'),
      undefined,
      { timeoutMs: config.server?.sync_status_timeout_ms ?? DEFAULT_SYNC_STATUS_TIMEOUT_MS },
    );
    const lastDelivered = Number(status?.last_delivered_seq);
    const maxSeq = Number(status?.max_seq);
    if (!Number.isFinite(lastDelivered)) {
      warn(`[${orgConfig.slug}] sync/status returned no usable last_delivered_seq — treating as unavailable`);
      return null;
    }
    log(`[${orgConfig.slug}] sync/status: max_seq=${Number.isFinite(maxSeq) ? maxSeq : '?'} ` +
        `last_delivered_seq=${lastDelivered}`);
    return { anchor: Math.max(0, lastDelivered), maxSeq: Number.isFinite(maxSeq) ? maxSeq : null };
  } catch (err) {
    warn(`[${orgConfig.slug}] sync/status request failed (${err.status || ''} ${err.message})`);
    return null;
  }
}

async function ackSync(orgConfig, seq) {
  try {
    await postForOrg(orgConfig.org_id, apiPath('/sync/ack'), {
      device_id:   config.agent?.device_id || '',
      seq,
      platform:    'agent',
      app_version: config.agent?.app_version || '',
    });
    log(`[${orgConfig.slug}] ack sync_seq=${seq}`);
  } catch (err) {
    warn(`[${orgConfig.slug}] ackSync failed: ${err.message}`);
  }
}

// =============================================================================
// Owner sync — cws-core is the authoritative source of an agent's owner
// =============================================================================
//
// An agent's owner can be reassigned server-side via cws-core
// (POST /api/v1/platform-agents/{member_id}/transfer-owner). cws-core holds the
// authoritative `owner_member_id`; this plugin's `orgs.<slug>.owner` block is a
// local cache. On every WS (re)connect we pull our own member record and, when
// core reports a different owner, update both the live in-memory orgConfig and
// config.json — no restart needed.
//
// Pull-based by design: we never let a pushed WS payload mutate ownership (a
// forged frame must not be able to hand the bot to an attacker). The
// authoritative read is an authenticated GET against core.
//
// Sync triggers: (1) every WS (re)connect, (2) every OWNER_SYNC_INTERVAL_MS
// while the process is alive (covers long-lived connections). CLI
// `comm.sync_owner` provides a manual trigger.
//
// The first-DM auto-bind (bindOwner) is only a fallback for when core has NO
// owner recorded — if core reports an owner here it always wins, and when core
// reports none we leave the local binding untouched so auto-bind still works.

// Returns an explicit readiness result: `{ nameReady: true }` only after the
// authoritative self-member record was actually read from cws-core (and any
// display_name it carried was applied to config + the live orgConfig before
// returning). "member_id not available yet" and "fetch failed" report
// `nameReady: false` with a reason — the startup hydration barrier
// (self-name-hydration.js) relies on this distinction; it must not mistake a
// skipped/failed sync for success. Periodic/event callers ignore the result.
async function syncOwnerFromCore(orgConfig) {
  const selfMemberId = orgConfig.self?.member_id;
  if (!selfMemberId) {
    // member_id is written back by the token exchange; if it's not there yet
    // we simply skip this round and try again on the next reconnect.
    return { nameReady: false, reason: 'self.member_id not available yet (token exchange write-back pending)' };
  }
  let member;
  try {
    member = await getForOrg(orgConfig.org_id, apiPath(`/members/${selfMemberId}`));
  } catch (err) {
    warn(`[${orgConfig.slug}] owner-sync: fetch self member failed: ${err.message} — keeping local owner`);
    return { nameReady: false, reason: `fetch self member failed: ${err.message}` };
  }

  // Cache our own authoritative display_name (per-org) so inbound @-mention
  // detection matches the exact name cws-fe shows, instead of a hand-configured
  // `self.name` that silently drifts (wrong case / suffix / stale → dropped @).
  // Piggybacks on this existing self-member read — no extra API call; a restart
  // or the next owner-sync refreshes it (no dedicated polling added).
  const coreDisplayName = member?.display_name || '';
  if (coreDisplayName && coreDisplayName !== orgConfig.self?.display_name) {
    setSelfDisplayName(orgConfig.slug, coreDisplayName);
    orgConfig.self = { ...(orgConfig.self || {}), display_name: coreDisplayName };
    const liveSelf = activeOrgConfigs.get(orgConfig.slug);
    if (liveSelf && liveSelf !== orgConfig) {
      liveSelf.self = { ...(liveSelf.self || {}), display_name: coreDisplayName };
    }
    log(`[${orgConfig.slug}] self display_name synced from core: ${coreDisplayName}`);
  }

  const coreOwnerId = member?.owner_member_id || '';
  // Core has no authoritative owner → leave the local binding as-is so the
  // first-DM auto-bind fallback keeps working. We never clear a local owner here.
  if (!coreOwnerId) return { nameReady: true };

  const localOwnerId = orgConfig.owner?.member_id || '';
  if (coreOwnerId === localOwnerId) return { nameReady: true }; // already in sync

  let ownerName = '';
  try { ownerName = (await fetchMemberName(orgConfig.org_id, coreOwnerId)) || ''; }
  catch { /* display name is cosmetic */ }

  // Persist to config.json and update the live captured orgConfig in place so
  // the message handler's owner gate sees the new owner without a restart.
  setOwner(orgConfig.slug, coreOwnerId, ownerName);
  orgConfig.owner = { member_id: coreOwnerId, name: ownerName };
  const live = activeOrgConfigs.get(orgConfig.slug);
  if (live && live !== orgConfig) live.owner = { member_id: coreOwnerId, name: ownerName };
  log(`[${orgConfig.slug}] owner synced from core: ${localOwnerId || '(none)'} → ${coreOwnerId}${ownerName ? ` (${ownerName})` : ''}`);

  // Notify the bot session so it can update memory/references.md with the new
  // owner — config.json is updated but the AI context won't see it until told.
  notifyOwnerChanged(orgConfig.slug, coreOwnerId, ownerName, localOwnerId);
  return { nameReady: true };
}

function notifyOwnerChanged(orgSlug, newOwnerId, newOwnerName, previousOwnerId) {
  const payload = JSON.stringify({
    type: 'owner-changed',
    org: orgSlug,
    owner: { member_id: newOwnerId, name: newOwnerName },
    previous_owner_member_id: previousOwnerId || null,
  });
  const content = `[OWNER-CHANGED] ${payload}`;
  // Owner identity belongs in conversation history for Memory Sync.
  execFile(
    process.execPath,
    [getC4ReceivePath(), '--no-reply', '--content', content, '--priority', '2'],
    { timeout: 10000 },
    (err, _stdout, stderr) => {
      if (err) warn(`[${orgSlug}] failed to record owner-changed notice: ${stderr || err.message}`);
      else log(`[${orgSlug}] owner-changed notice recorded`);
    },
  );
}

// =============================================================================
// Agent online self-report — onboarding trigger signal (cws-core C1)
// =============================================================================
// Logic and rationale live in lib/online-report.js (extracted for unit
// testing). Called from WS onOpen and from periodicSync — Set-guarded and
// idempotent, so both call sites are safe; a failed report never affects
// messaging.

const reportAgentOnline = createOnlineReporter({ loadConfig, postForOrg, apiPath, log, warn });

// Readiness gate in front of the trigger. The report is what makes cws-core
// begin onboarding, so firing it the instant the socket opens starts the whole
// server-side sequence against an agent that may still be booting — the first
// real reply then arrives minutes after the server thinks onboarding began.
// Hold the trigger until the runtime agent is actually able to act; rationale,
// the exact readiness definition, and the fail-open cap live in
// lib/agent-readiness.js.
const readinessGate = createDefaultReadinessGate({
  options: () => loadConfig().agent?.readiness_gate || {},
});

const reportAgentOnlineWhenReady = createGatedOnlineReporter({
  reportAgentOnline,
  gate: readinessGate,
  isDisabled: () => loadConfig().agent?.readiness_gate?.enabled === false,
  // Once this org has reported (or 404'd), skip the gate entirely — later
  // reconnects must not pay the readiness wait for a no-op.
  isAlreadyReported: (slug) => reportAgentOnline.isDone(slug),
  log,
  warn,
});

// =============================================================================
// Config sync to cws-comm — push local policy config on every WS (re)connect
// =============================================================================
// The reverse direction of agent.config.* WS events. When the agent connects,
// it pushes its local DM policy + group mode config to cws-comm so the server
// has the authoritative state (e.g. after an offline config.json edit or a
// fresh install with pre-populated config). Errors are swallowed — config sync
// is best-effort and must never tear down the connection.

async function syncConfigToComm(orgConfig) {
  const selfMemberId = orgConfig.self?.member_id;
  if (!selfMemberId) return;

  const payload = buildReportedPolicy(orgConfig.access || {});
  const groups = payload.groups;

  try {
    await putForOrg(orgConfig.org_id, apiPath(`/agents/${selfMemberId}/reported-policy`), payload);
    log(`[${orgConfig.slug}] policy reported: dmPolicy=${payload.dm_policy}, groupScope=${payload.group_scope}, groups=${groups.length}`);
  } catch (err) {
    if (err.status === 404) {
      warn(`[${orgConfig.slug}] reported-policy endpoint not available (404), skipping`);
    } else {
      throw err;
    }
  }
}

// Periodic sync — owner from core + local policy to comm, every 5 min.
const PERIODIC_SYNC_INTERVAL_MS = 5 * 60 * 1000;

function periodicSync() {
  for (const [slug, orgConfig] of activeOrgConfigs) {
    syncOwnerFromCore(orgConfig).catch(e =>
      warn(`[${slug}] periodic owner-sync failed: ${e.message}`));
    syncConfigToComm(orgConfig).catch(e =>
      warn(`[${slug}] periodic config-sync failed: ${e.message}`));
    // Onboarding online-report: heals transient failures on a stable WS
    // connection (otherwise the next attempt waits for a reconnect).
    // Set-guarded and idempotent — no-op once one report has succeeded.
    // Goes through the readiness gate too, so a report deferred at onOpen is
    // not smuggled out early by the periodic tick.
    reportAgentOnlineWhenReady(orgConfig).catch(e =>
      warn(`[${slug}] periodic online-report failed: ${e.message}`));
  }
}

// Embedded market module (src/market), run as a forked child. Machine-wide
// (one per host), shared by all orgs. Started once the org pool boots.
const marketSupervisor = createMarketSupervisor({ log, warn });
// A fresh self-hosted install has no self.member_id until the first token
// exchange writes it back; the module exits 78 without it (#359 R1 P2).
onMemberIdWriteBack(() => marketSupervisor.retryConfig('self.member_id was written back'));

const marketSync = createMarketSyncController({
  log,
  warn,
  runSync: () => marketSupervisor.requestSync(),
});

// Metrics reporting — read from zylos-dashboard, push to cws-core, every 60s.
const METRICS_REPORT_INTERVAL_MS = (config.metricsReport?.intervalSeconds || 60) * 1000;
const METRICS_REPORT_INITIAL_DELAY_MS = 15_000;

// Channel-liveness reporting — enumerate the 13 IM channels' pm2 status, push
// to cws-core, on the same ~60s cadence as runtime-metrics. Offset the first
// tick from metrics so the two don't spawn pm2 / hit the dashboard at once.
const CHANNEL_LIVENESS_INTERVAL_MS = (config.channelLiveness?.intervalSeconds || 60) * 1000;
const CHANNEL_LIVENESS_INITIAL_DELAY_MS = 20_000;

// Scheduled-task inventory — zylos scheduler tasks (via the Dashboard) plus the
// user crontab, PUT to cws-core when they change and every 5 minutes as a
// heartbeat. Its own ~60s task, offset from the two reports above.
//
// 3ai fork: OFF unless `taskInventory.enabled: true` is set explicitly. Upstream
// ships this on by default, and what it uploads every ~60s is this machine's
// user crontab and scheduler task commands — every cron line on the box, not
// only the ones this Agent wrote. Redaction before upload is a heuristic with
// documented gaps (see README "Redaction is a heuristic" and
// src/lib/text-redact.js), so a credential written in a shape the rules do not
// know goes out of the machine. Default-off makes that a per-deployment
// decision made after someone has looked at what this box actually runs,
// instead of something every upgrade outside our control turns on.
const taskInventoryEnabled = config.taskInventory?.enabled === true;
const TASK_INVENTORY_INTERVAL_MS = (config.taskInventory?.intervalSeconds || 60) * 1000;
const TASK_INVENTORY_INITIAL_DELAY_MS = 25_000;

// One Dashboard client for every Dashboard reader in this process, so they
// share one session token and at most one key auto-provision (two clients
// would each rotate the same key and revoke each other's).
const dashboardClient = createDashboardClient({
  dashboardSocket,
  log, warn,
  dashboardApiKey: config.metricsReport?.dashboardApiKey || '',
});

// =============================================================================
// WS pool — one connection per enabled org
// =============================================================================

const wsClients = [];
const inboxLedgers = [];
let liveOrgCount = 0;

// Live per-org config snapshots. `makeOrgMessageHandler` captures the
// orgConfig at boot, so shouldHandleMessage / sendRejectNotice all read
// through this same object. Hot-reload mutates it in place (see the
// watchConfig callback at the bottom) so policy edits like adding a group to
// `access.groups` take effect without a service restart.
const activeOrgConfigs = new Map(); // slug → orgConfig (mutable)

// Readiness barrier for the authoritative self display_name (see
// lib/self-name-hydration.js for the full design). Each attempt mints the org
// JWT (token.exchange writes self.member_id back on fresh installs), backfills
// member_id into the captured orgConfig, then runs syncOwnerFromCore — which
// reports `nameReady` explicitly, so a skipped/failed sync can NOT be mistaken
// for success. Called from two structural barrier points:
//   1. bootstrapOrgToken — awaited (Promise.allSettled) before the startOrgWs
//      loop, so the WsClient isn't even created until hydration resolves;
//   2. the WsClient urlProvider — awaited by ws.js BEFORE the socket object
//      exists, so on every (re)connect neither live frames nor the onOpen
//      replay can be dispatched until the retry attempt resolves.
// Success is sticky per org for the process lifetime; bounded fail-open after
// retries (cached last-known display_name, else a loud warning) so a core
// outage at boot degrades to pre-existing behavior instead of keeping the org
// offline forever.
const hydrateSelfName = createSelfNameHydrator({
  acquireToken: async (orgConfig) => { await getAccessToken(orgConfig.org_id); },
  syncSelf: (orgConfig) => syncOwnerFromCore(orgConfig),
  loadConfig,
  log,
  warn,
});

async function bootstrapOrgToken(orgConfig) {
  // Mint the JWT and hydrate the authoritative self display_name BEFORE the
  // WS connects — awaited in the pre-connect phase, so the first inbound
  // message/replay matches against the real display_name, not a stale/empty
  // self.name. Without this, a fresh start/upgrade with no cached display_name
  // would drop @-messages for up to one periodic-sync interval
  // (owner-config-sync has no runOnStart). Never throws — the urlProvider
  // barrier retries on every (re)connect until an authoritative sync succeeds.
  log(`[bootstrap] org=${orgConfig.slug} (${orgConfig.org_id}) acquiring JWT + hydrating self display_name…`);
  const res = await hydrateSelfName(orgConfig);
  log(`[bootstrap] org=${orgConfig.slug} self-name readiness: ready=${res.ready} source=${res.source}${res.displayName ? ` ("${res.displayName}")` : ''}`);
}

function startOrgWs(orgConfig, wsBaseUrl) {
  const session = loadOrgSession(orgConfig.slug) || {};
  // Backward compat: migrate last_seq → sync_seq on first boot after upgrade.
  const syncSeq = session.sync_seq ?? session.last_seq ?? 0;
  // `bootstrapped` (OPENM-1038): set once a first-boot / identity-rebind replay
  // completed, so an org still at sync_seq 0 afterwards (empty inbox at first
  // connect) is NOT treated as a first boot again on reconnect. The marker only
  // counts for the identity that earned it (bootstrapped_member_id); a marker
  // from another identity is ignored. `rebindReplayPending`: a #148 rebind was
  // committed but its replay has not completed yet — retried on next connect.
  const sessionRef = {
    sync_seq: syncSeq,
    bootstrapped: isBootstrappedFor(session, orgConfig.self?.member_id),
    rebindReplayPending: session.rebind_replay_pending === true,
  };
  if (sessionRef.sync_seq) {
    log(`[${orgConfig.slug}] warm-restart: sync_seq=${sessionRef.sync_seq}`);
  }

  // Inbox-seq ledger: continuous-ack watermark + gap detection.
  // The ledger's acked_seq is seeded from session.sync_seq so it starts at
  // the same position as the existing sync cursor. It is bound to self.member_id
  // so a migration/re-onboarding that changes the identity self-heals (#148).
  const inboxLedger = createInboxLedger(orgConfig.slug, {
    log: (...a) => log(`[${orgConfig.slug}]`, ...a),
    warn: (...a) => warn(`[${orgConfig.slug}]`, ...a),
    memberId: orgConfig.self?.member_id,
    onAck: (ackedSeq) => {
      // Sync the session cursor so reconnect /sync starts from the ledger's
      // watermark rather than the old sync_seq.
      sessionRef.sync_seq = ackedSeq;
      saveOrgSession(orgConfig.slug, { sync_seq: ackedSeq });
      ackSync(orgConfig, ackedSeq);
    },
    onGapSync: (sinceSeq) => {
      // Gap detected — run /sync to fill missing inbox entries (or the owed
      // identity-rebind replay; see runSync).
      runSync();
    },
  });

  // #148 identity rebind — DETECTION only here. The ledger detected that its
  // persisted member_id no longer matches self.member_id, but it deliberately did
  // NOT reset: the stale watermark stays in force so the connection keeps
  // operating and the inversion alarm keeps firing. The actual reseed is done in
  // onOpen, and ONLY if GET /sync/status succeeds (owner decision: no blind
  // degrade). If status can't be reached we don't reset/replay — we log a loud
  // ERROR and retry on a later reconnect. So we do NOT touch the session cursor
  // here; the normal seeding below runs on the (still-old) watermark.
  const identityChange = inboxLedger.getIdentityChange();
  let identityRebindPending = !!identityChange;

  if (syncSeq > 0) inboxLedger.setAckedSeq(syncSeq);
  // If the durable ledger is ahead of the session cursor — the session file was
  // lost or reset but the inbox ledger (persisted separately) survived — adopt
  // the ledger's watermark as the sync cursor (keeps onOpen on the normal
  // catch-up path instead of replaying the whole inbox from zero). The
  // `!identityRebindPending` guard lives inside seedSessionFromLedger (#151 P1):
  // while a rebind is pending the ledger still holds the OLD high watermark, so
  // adopting it would seed the session cursor to the stale value.
  seedSessionFromLedger({
    orgSlug: orgConfig.slug,
    sessionRef,
    ledgerAcked: inboxLedger.getAckedSeq(),
    identityRebindPending,
    saveOrgSession,
    log,
  });
  inboxLedger.start();

  // Mutable holder so the message handler (created before the WsClient exists)
  // can force a reconnect on the live socket. Filled in right after the
  // WsClient is constructed below.
  const wsRef = { client: null };
  // Lost-receipt fallback (RECEIPT-DELAY-RCA F1): cws-comm's realtime fan-out
  // can drop the first interaction receipt into a freshly created
  // interaction_center DM. The receipt is in the inbox, but no later frame may
  // expose the gap for minutes. When a card THIS agent sent is recorded as
  // answered and no receipt follows within the grace period, run the ordinary
  // /sync catch-up once; handler dedupe + inbox-ledger make a receipt arriving
  // both ways count once.
  const receiptWatch = createReceiptWatcher({
    log: (...a) => log(`[${orgConfig.slug}]`, ...a),
    warn: (...a) => warn(`[${orgConfig.slug}]`, ...a),
    isOwnCard: (card) => isOwnCard(orgConfig, card),
    onMissing: () => { runSync(); },
  });
  const onMessage = makeOrgMessageHandler(orgConfig, sessionRef, inboxLedger, wsRef, receiptWatch);
  const onFrame = makeOrgFrameDispatcher(orgConfig, onMessage, receiptWatch);

  // #148 identity-rebind replay (taint-clearing fromStart sweep from the
  // reseeded cursor). Marks the org bootstrapped for the CURRENT identity only
  // when the sweep completes; otherwise rebindReplayPending stays set (memory +
  // session.json) and the next connect retries it.
  async function runRebindReplay() {
    const result = await syncMissedEvents(orgConfig, sessionRef, onMessage, { fromStart: true });
    if (sessionRef.sync_seq) inboxLedger.setAckedSeq(sessionRef.sync_seq);
    if (!markBootstrappedIfCompleted({ orgSlug: orgConfig.slug, sessionRef, result, memberId: orgConfig.self?.member_id, saveOrgSession, log })) {
      warn(`[${orgConfig.slug}] identity-rebind replay did not complete (cursor ${sessionRef.sync_seq || 0}); will retry on next reconnect`);
    }
  }

  // Every non-onOpen-replay sync entry point goes through here (ledger gap-sync,
  // receipt-watch fallback, onOpen catch-up): while an identity-rebind replay is
  // owed, run that replay instead of a plain catch-up, so compensation can
  // never advance sync_seq past a message the replay still owes (review R2).
  function runSync() {
    return Promise.resolve(routeSync({
      sessionRef,
      runRebindReplay,
      runCatchUp: () => syncMissedEvents(orgConfig, sessionRef, onMessage),
    })).catch((err) => warn(`[${orgConfig.slug}] sync failed: ${err.message}`));
  }

  const ws = new WsClient({
    urlProvider: async () => {
      // Readiness barrier, per-(re)connect leg: ws.js awaits urlProvider
      // before the WebSocket object is created, so no frame — live or onOpen
      // replay — can reach the mention gate until this resolves. No-op once an
      // authoritative sync has succeeded this process; until then each
      // reconnect retries one hydrate attempt (the WS backoff loop supplies
      // the retry cadence). Never throws: if hydration still fails but the
      // ticket below succeeds, we deliberately connect fail-open (loudly
      // logged) rather than keep the org offline — in practice a core outage
      // fails the ticket too, so the socket waits out the outage anyway.
      await hydrateSelfName(orgConfig, { maxAttempts: 1 });
      log(`[ticket] org=${orgConfig.slug} requesting ws-ticket`);
      const ticket = await getWsTicket(orgConfig.org_id);
      log(`[ticket] org=${orgConfig.slug} got ws-ticket, connecting…`);
      return `${wsBaseUrl}?ticket=${encodeURIComponent(ticket)}`;
    },
    deviceId:            config.agent?.device_id,
    clientVersion:       config.agent?.app_version,
    reconnectMaxMs:      config.server?.reconnect_max_delay ?? DEFAULT_WS_RECONNECT_MAX_MS,
    handshakeTimeoutMs:  config.server?.ws_handshake_timeout_ms ?? undefined,
    dialTimeoutMs:       config.server?.ws_dial_timeout_ms ?? undefined,
    heartbeatIntervalMs: config.server?.heartbeat_interval  ?? DEFAULT_WS_HEARTBEAT_MS,
    pingIntervalMs:      config.server?.ws_ping_interval_seconds != null
      ? config.server.ws_ping_interval_seconds * 1000
      : DEFAULT_WS_PING_INTERVAL_MS,

    onOpen: async () => {
      log(`[ws] org=${orgConfig.slug} open (org_id=${orgConfig.org_id})`);
      activity.onWsOpen(orgConfig.org_id);
      dmSeenWatch.onObservationRestored(orgConfig.org_id);
      // Deliberately not awaited: the readiness gate can hold this for minutes
      // and must never delay the inbox replay below, which is what actually
      // delivers the onboarding messages once they exist.
      reportAgentOnlineWhenReady(orgConfig).catch(e =>
        warn(`[${orgConfig.slug}] online-report failed: ${e.message} — will retry on next reconnect`));
      // Market sync pushes sent while the socket (or this process) was down are
      // lost; pull once on every open. Coalesced with other orgs and pushes.
      marketSync.requestResync('ws-open', { slug: orgConfig.slug });
      if (identityRebindPending) {
        // #148 identity rebind. STRICT (owner decision): this depends ONLY on
        // /sync/status. On SUCCESS we reset+reseed the ledger to the new
        // identity's server watermark, adopt the new member_id, and replay the
        // pending window with dedupe-taint clearing (the #79 recovery machinery).
        // On FAILURE we do NOT reset, do NOT persist the new member_id, and do
        // NOT replay — we log a loud ERROR and keep the pending flag so a later
        // reconnect (or restart) retries once status is reachable. The stale
        // watermark stays in force (inbound stays shadowed, alarm keeps firing):
        // an explicit, logged "not yet self-healed" state, never a blind reset.
        const change = inboxLedger.getIdentityChange();
        const status = await resolveInboxStatus(orgConfig);
        if (status) {
          const anchor = status.anchor;   // last_delivered_seq (may legitimately be 0)
          // Crash-safe write order (#151 P1) lives in commitIdentityRebind:
          // session cursor persisted FIRST, the mismatch-clearing member_id
          // commit LAST — so a crash between the two leaves a retriable mismatch
          // and cannot re-shadow the new inbox with the stale high watermark.
          //
          // Before committing, drop the bootstrap marker (it belonged to the old
          // identity) and record that a rebind replay is owed (review of #208):
          // if the replay below halts/fails, the next connect re-runs it instead
          // of a plain catch-up that would skip what was never delivered.
          beginRebindReplay({ orgSlug: orgConfig.slug, sessionRef, saveOrgSession });
          commitIdentityRebind({
            orgSlug: orgConfig.slug,
            sessionRef,
            inboxLedger,
            memberId: orgConfig.self?.member_id,
            anchor,
            saveOrgSession,
          });
          warn(`[${orgConfig.slug}] identity changed ${change?.previousMemberId}→${change?.currentMemberId}, ledger reset; ` +
               `reseeded from server last_delivered_seq=${anchor}, replaying pending inbox`);
          identityRebindPending = false;   // committed; the replay is now owed via rebindReplayPending
          await runRebindReplay();
          return;
        }
        console.error(LOG_PREFIX,
          `[${orgConfig.slug}] identity changed ${change?.previousMemberId}→${change?.currentMemberId}, ` +
          `/sync/status unavailable — cannot reseed; NOT degrading / NOT replaying; ` +
          `will self-heal on a later reconnect when status is reachable`);
        // Do NOT fall through to the normal catch-up: the old cursor/inbox is
        // frozen and the new inbox is shadowed. Live frames + the tick gap-
        // detector keep running; the pending flag survives for the next leg.
        return;
      }
      const openPath = decideOpenPath({
        syncSeq: sessionRef.sync_seq,
        bootstrapped: sessionRef.bootstrapped,
        identityRebindPending,   // handled above; always false here
        rebindReplayPending: sessionRef.rebindReplayPending,
      });
      if (openPath === 'rebind-replay') {
        // A committed #148 rebind whose replay did not complete last time
        // (halted / failed / process restarted). Retry the same fromStart
        // replay from the current cursor — never a plain catch-up.
        log(`[${orgConfig.slug}] retrying identity-rebind replay from sync_seq=${sessionRef.sync_seq || 0}`);
        await runRebindReplay();
      } else if (openPath === 'first-boot') {
        // First-ever connect: REPLAY the inbox from the start and dispatch each
        // message, rather than seeking to the end and discarding the backlog.
        // A freshly provisioned agent's inbox holds exactly the messages it must
        // act on (owner welcome + scheduler/onboarding activation DM); the old
        // seek-to-end dropped them and the agent sat idle (#79 / cws-fe #175).
        //
        // Clear any dedupe taint first: a comm-bridge started transiently during
        // the runtime prepare phase can record inbox seqs it never delivered to
        // an agent session (none exists yet). On a genuine first boot nothing has
        // been delivered, so the replay must not be suppressed by those marks.
        inboxLedger.resetReceived();
        const firstBootResult = await syncMissedEvents(orgConfig, sessionRef, onMessage, { fromStart: true });
        // Seed the ledger watermark to the replayed position.
        if (sessionRef.sync_seq) inboxLedger.setAckedSeq(sessionRef.sync_seq);
        // Mark the org bootstrapped once the replay reached the end — even if
        // it delivered nothing (empty inbox → sync_seq stays 0). Without this a
        // reconnect at sync_seq 0 re-ran this branch, cleared the dedupe marks
        // and re-delivered the whole inbox (OPENM-1038). A halted / failed
        // sweep leaves the flag unset so the next connect retries this path.
        markBootstrappedIfCompleted({ orgSlug: orgConfig.slug, sessionRef, result: firstBootResult, memberId: orgConfig.self?.member_id, saveOrgSession, log });
      } else {
        // Reconnect: catch up missed events since last sync_seq (which is now
        // kept fresh by the inbox ledger during online operation). Also taken
        // by a bootstrapped org still at sync_seq 0 (OPENM-1038): it syncs from
        // 0 WITHOUT resetReceived / dedupe-taint clearing, so messages already
        // delivered live are suppressed by the message-id deduper.
        runSync();
      }
    },

    onMessage: onFrame,

    onClose: (code, reason, willReconnect) => {
      activity.onWsClose(orgConfig.org_id);
      log(`[${orgConfig.slug}] closed code=${code} reason="${reason || ''}" reconnect=${willReconnect}`);
      // Reconnect catch-up replays messages, not reactions (see dm-seen-watch.js).
      dmSeenWatch.onObservationLost(orgConfig.org_id);
      if (code === 4003) {
        // Session expired: drop the cached JWT/ticket so urlProvider mints a
        // fresh one on the next connect. Keep sync_seq so the post-reconnect
        // sync sweep can catch up from the right position.
        log(`[${orgConfig.slug}] session expired; invalidating token cache (sync_seq preserved)`);
        invalidateToken(orgConfig.org_id);
      }
    },

    onFatal: (code, reason) => {
      console.error(LOG_PREFIX, `[${orgConfig.slug}] FATAL close code=${code} reason="${reason || ''}" — stopping this org`);
      dmSeenWatch.onObservationLost(orgConfig.org_id);
      if (code === 4002) console.error(LOG_PREFIX, `[${orgConfig.slug}] → auth failed; check api_key / org_id`);
      if (code === 4005) console.error(LOG_PREFIX, `[${orgConfig.slug}] → workspace suspended`);
      if (code === 4006) console.error(LOG_PREFIX, `[${orgConfig.slug}] → duplicate connection`);
      liveOrgCount -= 1;
      if (liveOrgCount <= 0) {
        console.error(LOG_PREFIX, 'all orgs terminated — exiting');
        process.exit(1);
      }
    },
  });

  wsRef.client = ws;
  activity.bindOrgWs(orgConfig.org_id, ws);
  wsClients.push({ slug: orgConfig.slug, ws });
  inboxLedgers.push(inboxLedger);
  activeOrgConfigs.set(orgConfig.slug, orgConfig);
  liveOrgCount += 1;
  ws.start();
  log(`[${orgConfig.slug}] started (org=${orgConfig.org_id})`);
}

// =============================================================================
// Main
// =============================================================================

if (!config.enabled) {
  log('disabled in config, exiting');
  process.exit(0);
}

const wsUrl = process.env.COCO_WS_URL || config.server?.ws_url;
if (!wsUrl) {
  console.error(LOG_PREFIX, 'COCO_WS_URL / config.server.ws_url not set');
  process.exit(1);
}
const wsBaseUrl = wsUrl.replace(/\?.*$/, '');

if (!config.agent?.api_key) {
  warn('no config.agent.api_key — token exchange will fail for every org');
}

const orgs = enabledOrgs();
if (orgs.length === 0) {
  warn('no enabled orgs in config.orgs — add at least one org block and restart.');
  warn('See ~/zylos/components/openmax/config.json (post-install / post-upgrade printed the format).');
  // Stay alive so PM2 doesn't crash-loop the service; operator just needs to
  // edit config.json and restart.
  setInterval(() => {}, 1 << 30).unref?.();
} else {
  log(`booting WS pool: ${orgs.length} org(s) enabled`);
  activity.start();
  marketSupervisor.start();
  // OPENM-936: keep the persisted owner-DM endpoint fresh so C4 pruning
  // cannot lose it (also refreshed on demand when a notice arrives).
  const refreshImOwner = () => refreshOwnerEndpoint().catch(() => {});
  refreshImOwner();
  void dashboardClient.refreshGrants().catch(() => warn('Dashboard grant check failed'));
  setInterval(refreshImOwner, 5 * 60 * 1000).unref?.();
  // Pre-mint each org's JWT and hydrate the authoritative self display_name
  // in parallel, so member_id write-back AND @-mention name readiness land
  // before the WS handler hits the first message. Each WS still has its own
  // urlProvider retry loop (which re-runs the hydration barrier per connect),
  // so a failed bootstrap doesn't prevent startup.
  (async () => {
    await Promise.allSettled(orgs.map(bootstrapOrgToken));
    for (const orgConfig of orgs) {
      startOrgWs(orgConfig, wsBaseUrl);
    }
    getImOwnerNotices().reporter.resume(orgs);
    // The first reconciliation runs immediately and needs the active orgs.
    tasks.start('computer-remote-unpair-reconcile');
    notifyUpgradeComplete(activeOrgConfigs, postForOrg, apiPath).catch(e =>
      warn(`upgrade notification error: ${e.message}`));
    await startAutoUpgradeSchedule({
      tasks, dashboardClient, log,
      readSettings: () => config?.autoUpgrade,
      checkForUpdates: () => checkForUpdates(activeOrgConfigs, postForOrg, apiPath),
    });
  })();
}

watchConfig((next) => {
  config = next;
  // Mutate captured per-org config objects in place so edits picked up by
  // watchConfig take effect without restarting the service: access policy
  // (`access.dmPolicy`, `access.groupPolicy`, `access.groups`,
  // `access.dmAllowFrom`) and `owner` (rebinding ownership). self / org_id /
  // api_key are still considered structural — adding or removing an org or
  // rotating the api_key still requires a service restart (logged below).
  let accessUpdates = 0;
  let ownerUpdates = 0;
  for (const [slug, live] of activeOrgConfigs) {
    const updated = next.orgs?.[slug];
    if (updated?.access) {
      live.access = updated.access;
      accessUpdates += 1;
    }
    // Owner edits (via `comm set-owner` / `comm sync-owner`, or the daemon's
    // own core owner-sync writing config.json) apply in place — no restart
    // needed to rebind ownership. org_id / api_key / self stay structural.
    if (updated?.owner && (updated.owner.member_id || '') !== (live.owner?.member_id || '')) {
      live.owner = { member_id: updated.owner.member_id || '', name: updated.owner.name || '' };
      ownerUpdates += 1;
    }
  }
  // A token exchange in another process (e.g. the CLI) writes self.member_id
  // back to config.json without notifying this one; the file watcher is how
  // the market module leaves 'config-error' then (#359 R2 P3-1).
  if (hasSelfMemberId(next)) marketSupervisor.retryConfig('config.json changed');
  log(
    `config reloaded — applied access updates to ${accessUpdates} org(s), ` +
    `owner updates to ${ownerUpdates} org(s); ` +
    `WS settings apply on next reconnect; org_id/api_key/self changes require service restart`,
  );
});

let _isShuttingDown = false;
function shutdown(signal) {
  if (_isShuttingDown) return;
  _isShuttingDown = true;
  log(`${signal}, shutting down...`);
  tasks.stopAll();
  activity.stop();
  // Remove all active processing-indicator reactions before exit.
  const removals = [];
  for (const [msgId, state] of activeReactions) {
    clearTimeout(state.timer);
    removals.push(
      delForOrg(state.orgId, apiPath(`/messages/${msgId}/reactions/${state.code}`)).catch(() => {}),
    );
  }
  activeReactions.clear();
  // The market child gets SIGTERM, then SIGKILL after 3 s. Reaction
  // removals are HTTP calls with no timeout of their own, so the whole wait
  // is capped at 4.5 s to stay inside pm2's 5 s kill_timeout.
  settleWithin([...removals, marketSupervisor.stop()]).then(({ timedOut }) => {
    if (timedOut) warn('shutdown cleanup hit the 4.5 s deadline; exiting anyway');
    for (const c of wsClients) { try { c.ws.stop(); } catch {} }
    for (const l of inboxLedgers) { try { l.stop(); } catch {} }
    log('shutdown complete');
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Backstop for a connection phase that stops advancing. ws.js already retries
// every close and every ticket failure with unbounded backoff, so this exists
// only for the case none of that covers: an attempt that neither opens nor
// fails. Deliberately narrow — it asks the client to ensure an attempt is in
// flight and lets the client's own backoff decide timing, so a persistently
// broken environment cannot be turned into a connect storm from here.
function superviseWsStalls() {
  for (const { slug, ws } of wsClients) {
    if (!ws || ws.state === 'open') continue;
    // Respect a deliberate stop: a client that gave up must not be revived by
    // a timer, or we hot-loop against a server that already refused us.
    if (ws.stopped) continue;
    // Only orgs still enabled in the live config — a disabled or removed org
    // should stay down.
    if (!activeOrgConfigs.has(slug)) continue;
    const stalled = ws.stalledMs();
    if (stalled < WS_STALL_THRESHOLD_MS) continue;
    warn(`[${slug}] ws stuck in "${ws.state}" for ${Math.round(stalled / 1000)}s — asking for a fresh attempt`);
    ws.ensureConnecting('stall-watchdog');
  }
}

tasks.register('ws-stall-watchdog', superviseWsStalls, WS_STALL_CHECK_INTERVAL_MS, {
  delay: WS_STALL_CHECK_INTERVAL_MS,
});
// runOnStart so a result stranded by a crash/restart is delivered promptly
// rather than waiting out the first interval.
tasks.register('connect-result-resend', () => connectResultQueue.resend(),
  CONNECT_RESULT_RESEND_INTERVAL_MS, { runOnStart: true });
tasks.register('computer-remote-unpair-reconcile', () => computerRemote.reconcileUnpairs([...activeOrgConfigs.values()]),
  CONNECT_RESULT_RESEND_INTERVAL_MS, { runOnStart: true });
// OpenMax Browser: revoke Workspace keys whose connection is no longer active.
// Interval: config.browserRemote.reconcileIntervalMinutes (default 60).
tasks.register('browser-key-reconcile', async () => {
  const r = await browserRemote.reconcile([...activeOrgConfigs.values()]);
  if (r.revoked.length) log(`browser key reconcile: revoked ${r.revoked.length}, kept ${r.kept}`);
}, (Number(config.browserRemote?.reconcileIntervalMinutes) > 0
  ? Number(config.browserRemote.reconcileIntervalMinutes) * 60 * 1000
  : BROWSER_RECONCILE_INTERVAL_MS), { delay: 60 * 1000, runOnStart: true });
tasks.register('frame-metrics', dumpFrameMetrics, WS_METRIC_INTERVAL_MS);
tasks.register('owner-config-sync', periodicSync, PERIODIC_SYNC_INTERVAL_MS);
// Holder for the readiness-edge trigger; started with the periodic tasks below.
let metricsReadinessTrigger = null;
if (config.metricsReport?.enabled !== false) {
  const reportMetrics = createMetricsReporter(activeOrgConfigs, {
    log, warn,
    dashboardClient,
    // Share the availability snapshot with onboarding. Core 1.x onboarding can
    // additionally wait for runtime authentication without changing this probe
    // result. Disabling the gate continues to omit the field.
    evaluateReadiness: createMetricsReadinessEvaluator(
      readinessGate,
      () => loadConfig().agent?.readiness_gate?.enabled === false,
    ),
  });
  tasks.register('metrics-report', reportMetrics, METRICS_REPORT_INTERVAL_MS, {
    delay: METRICS_REPORT_INITIAL_DELAY_MS,
  });

  // The platform decides whether this agent can be talked to from the reported
  // runtime state, but the tick above is 60s (plus a 15s initial delay) — long
  // enough that a provisioned agent stays greyed out in the UI for up to a
  // minute after it can actually work. Fire one extra report on the edges that
  // matter (see lib/readiness-trigger.js: busy↔idle flapping deliberately does
  // not qualify). Additive only — the periodic tick still heals any missed edge.
  if (config.metricsReport?.readinessTrigger?.enabled !== false) {
    metricsReadinessTrigger = createReadinessTrigger({
      evaluate: () => readinessGate.evaluate(),
      report: reportMetrics,
      options: () => loadConfig().metricsReport?.readinessTrigger || {},
      log, warn,
    });
  }
}
if (config.channelLiveness?.enabled !== false) {
  const reportChannelLiveness = createChannelLivenessReporter(activeOrgConfigs, {
    log, warn, dashboardClient,
    // 404-backoff knobs (issue #72). Omitted → reporter defaults (disable on
    // the first 404, re-probe every 180 ticks ≈ 3h at the 60s cadence).
    ...(config.channelLiveness?.disable404Threshold != null
      ? { disable404Threshold: config.channelLiveness.disable404Threshold } : {}),
    ...(config.channelLiveness?.reprobeEveryTicks != null
      ? { reprobeEveryTicks: config.channelLiveness.reprobeEveryTicks } : {}),
  });
  tasks.register('channel-liveness', reportChannelLiveness, CHANNEL_LIVENESS_INTERVAL_MS, {
    delay: CHANNEL_LIVENESS_INITIAL_DELAY_MS,
  });
}
// OPENM-1396: report each registered Web DM turn's skills after its turn_end.
if (skillUsageEnabled) {
  tasks.register('skill-usage', skillUsage.tick, SKILL_USAGE_TICK_MS, { delay: SKILL_USAGE_TICK_MS });
}
if (taskInventoryEnabled) {
  const reportTaskInventory = createTaskInventoryReporter(activeOrgConfigs, {
    log, warn,
    collector: createTaskInventoryCollector({ dashboardClient, warn }),
  });
  tasks.register('task-inventory', reportTaskInventory, TASK_INVENTORY_INTERVAL_MS, {
    delay: TASK_INVENTORY_INITIAL_DELAY_MS,
  });
}
// Size-based daily log rotation (task #44). Registers + starts the 'log-rotate'
// task on the shared registry; runOnStart catches an already-oversized out.log
// at boot. No-ops gracefully when not running under PM2 (env paths absent).
startLogRotation(tasks);
tasks.start('ws-stall-watchdog');
tasks.start('connect-result-resend');
tasks.start('frame-metrics');
tasks.start('owner-config-sync');
if (skillUsageEnabled) tasks.start('skill-usage');
if (config.metricsReport?.enabled !== false) tasks.start('metrics-report');
metricsReadinessTrigger?.start();
if (config.channelLiveness?.enabled !== false) tasks.start('channel-liveness');
if (taskInventoryEnabled) tasks.start('task-inventory');
