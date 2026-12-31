/**
 * Agent execution-process visibility (agent_activity) — the only surface
 * comm-bridge uses.
 *
 * Off by default in this fork. Enable with OPENMAX_ACTIVITY=1|true|on|yes
 * or `activity.enabled: true` in config.json. A recognized env value takes
 * priority over config; explicit off values disable it. With no recognized
 * enablement, no [OM-RUN …] marker, collector, frames or run files are used,
 * so send.js attaches no run metadata. A change needs a restart.
 *
 * Data flow: comm-bridge registers a run per inbound message that should show
 * its process and prefixes the C4 body with the marker → the collector tails
 * the runtime log → attribution decides which run each step belongs to →
 * the emitter sends lossy agent_activity frames over the org's WS → send.js
 * attaches the compacted agent_run (top-level field) to the reply.
 *
 * Step source (#497), chosen once at creation from the host's session mode:
 *   - multi-session (zylos-core 1.x `session_mode: "multi"`, or a mode that
 *     cannot be read): session-events.js reads Core's events of each run's own
 *     session group (`readGroupEvents`);
 *   - single-session 1.x and 0.9.x (no session mode): the runtime-log
 *     collector + attribution.js, unchanged.
 * A host switched to multi-session after start shows status only for new
 * runs until openmax restarts.
 */

import fs from 'fs';
import path from 'path';
import { parseEndpoint } from '../message.js';
import { createRunStore, markStatusOnly } from './run-store.js';
import { createEmitter } from './emitter.js';
import { createRunCapability } from './run-capability.js';
import { createRunReporter } from './run-reporter.js';
import { createAttribution } from './attribution.js';
import { createCollector, readRuntimeName } from './collector.js';
import { createSessionEvents } from './session-events.js';
import { sessionMode } from '../../market/zylos-mode.js';
import { isSandboxed } from '../sandbox.js';
import { createThrottledLogger } from './throttled-log.js';
import TaskRegistry from '../task-registry.js';
import { newRunId, formatMarker, readSpillHead } from './marker.js';
import { isVisibleTool } from './present.js';
import {
  EMIT_TICK_MS, POLL_INTERVAL_MS, DISCOVERY_INTERVAL_MS, RUN_FILE_RETENTION_MS,
  REPLY_REF_WINDOW_MS, REPLY_SKIP_SLACK_MS, CONTINUATION_HOLD_MS, CONTINUATION_HOLD_MAX_MS,
} from './constants.js';

const OFF_VALUES = new Set(['0', 'false', 'off', 'no']);
const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
// Per conversation: smart-mode arrival records kept for the send guard.
const MAX_UNREG_ARRIVALS = 50;

/** TaskRegistry task names. The three hot ones run only while a run is open. */
export const ACTIVITY_TASKS = Object.freeze({
  poll: 'activity-poll',
  emit: 'activity-emit',
  discovery: 'activity-discovery',
  cleanup: 'activity-cleanup',
});
const HOT_TASKS = [ACTIVITY_TASKS.emit, ACTIVITY_TASKS.poll, ACTIVITY_TASKS.discovery];

/**
 * Where steps come from (#497): 'events' (Core's per-session-group events) on a
 * multi-session host or when the mode cannot be read (fail closed), 'log'
 * (the runtime logs) on single-session 1.x and 0.9.x. In the sandbox the
 * host's .zylos/config.json is not there (its absence would read as 0.9.x)
 * and the runtime logs are not either: always 'events', read through the
 * sandbox gateway, never the runtime logs.
 *
 * Sandbox is deliberately not decided by the host's session mode. The mode
 * can be read there (the market module reads it from the Dashboard API,
 * `instance.read`), but that does not help: the runtime logs are unreachable
 * from the sandbox under any mode, so the mode is not used to pick the source
 * and 'events' is the only source that can work. On a sandboxed single-session
 * host the session events are read for the origin group; if Core refuses that
 * read (no grant, or a group of another channel) this code treats it as a
 * sticky refusal: the cards show status only (never another session's steps)
 * and the warning is throttled.
 */
export function resolveStepSource(zylosDir, { sandboxed = isSandboxed() } = {}) {
  if (sandboxed) return 'events';
  const mode = sessionMode(zylosDir);
  return mode === 'single' || mode === 'legacy' ? 'log' : 'events';
}

function activitySetting(value) {
  const normalized = String(value).trim().toLowerCase();
  if (OFF_VALUES.has(normalized)) return 'off';
  if (ON_VALUES.has(normalized)) return 'explicit';
  return 'default';
}

/** A recognized OPENMAX_ACTIVITY value takes priority over activity.enabled. */
export function resolveActivitySetting({ env = process.env, config } = {}) {
  const fromEnv = activitySetting(env?.OPENMAX_ACTIVITY);
  if (fromEnv !== 'default') return fromEnv;

  const value = config?.activity?.enabled;
  if (value === false) return 'off';
  if (value === true) return 'explicit';
  if (typeof value === 'string' || typeof value === 'number') return activitySetting(value);
  return 'default';
}

export function resolveActivityEnabled(options) {
  return resolveActivitySetting(options) === 'explicit';
}

/**
 * How long a continuation run's live card is held (OPENM-1545):
 * `activity.continuation_hold_seconds` in config.json: 0 … 600 s, above that
 * → CONTINUATION_HOLD_MAX_MS (600 s); 0 shows it live at once. Missing,
 * negative or not a number → CONTINUATION_HOLD_MS (60 s).
 */
export function resolveContinuationHoldMs({ config } = {}) {
  const raw = config?.activity?.continuation_hold_seconds;
  const secs = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (!Number.isFinite(secs) || secs < 0) return CONTINUATION_HOLD_MS;
  return Math.min(Math.round(secs * 1000), CONTINUATION_HOLD_MAX_MS);
}

/**
 * Run registration rule: every DM; in a group only a message that
 * structurally @-mentions this agent (decision.mentioned from
 * shouldHandleMessage). Smart-mode messages without an @ are handled as
 * before, without a run.
 */
export function shouldRegisterRun({ enabled, convType, decision }) {
  if (!enabled) return false;
  return convType === 'dm' || decision?.mentioned === true;
}

/** The conversation send.js will post the reply to. */
export function replyConversationOf(endpoint) {
  try {
    const ep = parseEndpoint(endpoint);
    return ep.conversationId;
  } catch {
    return null;
  }
}

/** A tool step of `run` that has not ended yet. */
function hasOpenToolStep(run) {
  return (run.events || []).some((ev) => isVisibleTool(ev) && ev.ended_at == null);
}

function newStats() {
  return {
    runs_registered: 0,
    runs_skipped_not_mentioned: 0,
    frames_sent: 0,
    frames_dropped: 0,
    events_dropped: 0,
    attribution_unfocused_events: 0,
    unknown_frame_type: 0,
    parse_errors: 0,
    lines_oversized: 0,
    parse_unknown_shape: 0,
    focus_by_signal: {},
    marker_rejected: {},
    replied_via: {},
    runs_closed: {},
    run_reply_form: {},
    server_errors: {},
  };
}

function fmtCounts(obj) {
  const parts = Object.entries(obj).filter(([, n]) => n);
  return parts.length ? `{${parts.map(([k, n]) => `${k}:${n}`).join(',')}}` : '{}';
}

const DISABLED = Object.freeze({
  enabled: false,
  registerRun: () => null,
  shouldRegister: () => false,
  confirmRun: () => {},
  dropRun: () => {},
  failDelivery: () => {},
  noteUnregisteredInput: () => {},
  noteNotMentioned: () => {},
  bindOrgWs: () => {},
  onWsOpen: () => {},
  onWsClose: () => {},
  finishIgnored: () => {},
  onServerError: () => false,
  start: () => {},
  stop: () => {},
  statsLine: () => null,
});

export function createActivity({
  config,
  env = process.env,
  log = () => {},
  warn = () => {},
  now = Date.now,
  runsDir,
  homeDir = process.env.HOME || '/tmp',
  zylosDir,
  runtime,
  codexQuery,
  tasks = new TaskRegistry(),
  // Multi-session hosts: (group, query) → group-events.js result (comm-bridge
  // binds it to the shared Dashboard client).
  readGroupEvents,
  // On 403 API_NOT_ALLOWED (missing `groups.read`), comm-bridge tells the
  // owner once per plugin version when activity is explicitly enabled.
  onGroupsReadDenied,
  stepSource,
  runApi,
} = {}) {
  const setting = resolveActivitySetting({ env, config });
  // 3ai fork: only an explicit choice enables activity ('default' stays off).
  if (!resolveActivityEnabled({ env, config })) {
    // Disabled: nothing is registered on `tasks`, so no timer ever runs.
    // A run index left behind by an earlier enabled period must not keep
    // send.js attaching summaries while the feature is off.
    createRunStore(runsDir ? { dir: runsDir } : {}).removeActive();
    return DISABLED;
  }

  const zDir = zylosDir || path.join(homeDir, 'zylos');
  const source = stepSource || resolveStepSource(zDir);
  const store = createRunStore(runsDir ? { dir: runsDir } : {});
  const stats = newStats();
  const throttle = createThrottledLogger({ warn, now });
  const gates = {};
  const capabilityExpiresAt = runApi ? { ...store.readActive()?.capability_expires_at } : {};
  const unregistered = {};
  // conv → [{ id, at }] smart-mode inputs (server message id, bridge arrival)
  // not yet known answered — recorded whether or not a run is open, so the
  // acknowledgement of an older one never removes a newer one's record.
  // unregistered[conv] (send.js's guard) follows the latest outstanding one.
  const unregArrivals = {};
  // conv → true once a still-unanswered record was evicted (cap / 24 h): its
  // message may still be pending in the runtime, so settlements never lift
  // the guard again; it ends with the guard itself (no run of the
  // conversation listed any more — the guard's existing expiry).
  const unregEvicted = {};
  let lastActive = null;

  function openRuns() {
    return attribution.openRuns();
  }

  /** Open runs + runs closed on their reply still listed until their turn ends. */
  function trackedRuns() {
    return attribution.trackedRuns();
  }

  function syncActive() {
    const byConv = {};
    const t = now();
    // Open runs, plus runs closed on their delivered reply while their turn
    // lasts (a later reply of that turn still carries the reference form).
    const listed = [...attribution.runs.values()].filter((r) => (r.state === 'closed'
      ? r._refListed === true && t - (r.ended_at || 0) < REPLY_REF_WINDOW_MS
      : r.state !== 'created'));
    for (const r of listed) {
      const key = r.reply_conversation_id || r.conversation_id;
      (byConv[key] || (byConv[key] = [])).push(r.run_id);
    }
    for (const conv of Object.keys(unregistered)) if (!byConv[conv]) delete unregistered[conv];
    for (const conv of Object.keys(unregEvicted)) if (!byConv[conv]) delete unregEvicted[conv];
    const body = { v: 1, by_conversation: byConv, gate: { ...gates }, capability_expires_at: { ...capabilityExpiresAt }, unregistered: { ...unregistered } };
    const sig = JSON.stringify(body);
    if (sig === lastActive) return;
    try {
      store.writeActive({ ...body, updated_at: now() });
      lastActive = sig;
    } catch (err) {
      throttle.warn('active_index_write', `cannot write runs/active.json: ${err.message}`);
    }
  }

  function persistRun(run) {
    try {
      store.writeRun(run);
    } catch (err) {
      throttle.warn('run_file_write', `cannot write run ${run.run_id}: ${err.message}`);
      return false;
    }
    syncActive();
    return true;
  }

  function replyForm(run) {
    const claim = store.readClaim(run.run_id);
    if (claim?.state === 'delivered') return claim.kind === 'media' || claim.kind === 'card' ? claim.kind : 'text';
    if (claim?.state === 'pending') return 'unknown';
    if (store.formCardExists(run.run_id)) return 'card';
    return 'none';
  }

  /** A fresh run record (registerRun and continuation runs share it). */
  function newRun({ orgId, conversationId, replyConversationId, contextConversationId, sourceMessageId, endpoint }) {
    const runId = newRunId((id) => !!attribution.getRun(id) || fs.existsSync(store.runPath(id)));
    return {
      v: 1,
      ...(capabilityExpiresAt[orgId] > now() ? { reporting_mode: 'events' } : {}),
      run_id: runId,
      org_id: orgId,
      conversation_id: conversationId,
      reply_conversation_id: replyConversationId || replyConversationOf(endpoint) || conversationId,
      context_conversation_id: contextConversationId || conversationId,
      source_message_id: sourceMessageId != null ? String(sourceMessageId) : null,
      endpoint,
      c4_channel: 'openmax',
      c4_id: null,
      created_at: now(),
      state: 'created',
      turn_id: null,
      seq: 0,
      next_event: 1,
      events: [],
      dropped: 0,
      focus: false,
      status_only: false,
      replied_at: null,
      turn_ended_at: null,
      ended_at: null,
      reason: null,
    };
  }

  /**
   * OPENM-1089 ①: a continuation of `parent` (its reply already closed it):
   * same source message and destination, a new run_id. Tracked by the
   * emitter; attribution puts it in the turn, focuses it and sends its first
   * frame. Never throws (null: no continuation).
   */
  function spawnContinuation(parent) {
    try {
      const run = newRun({
        orgId: parent.org_id,
        conversationId: parent.conversation_id,
        replyConversationId: parent.reply_conversation_id,
        contextConversationId: parent.context_conversation_id,
        sourceMessageId: parent.source_message_id,
        endpoint: parent.endpoint,
      });
      run.continues = parent.run_id;
      run.segment = (Number.isInteger(parent.segment) ? parent.segment : 1) + 1;
      run.state = 'queued';
      run.exec_started_at = run.created_at;
      if (attribution.degraded) markStatusOnly(run, 'attribution_degraded');
      attribution.addRun(run);
      emitter.track(run);
      startHot();
      return run;
    } catch (err) {
      throttle.warn('continuation_run', err.message);
      return null;
    }
  }

  /**
   * OPENM-1089 ②: send.js's group guard skipped THIS send of the run — no
   * claim, and a skip file written inside the send call's own window as the
   * log records date it (startAt = the call record, endAt = its result),
   * so collection latency never matters. Returns the skip record or null.
   */
  function replySkipped(run, { startAt, endAt } = {}) {
    if (store.claimExists(run.run_id)) return null;
    const skip = store.readSkip(run.run_id);
    const at = Number(skip?.at);
    if (!Number.isFinite(at) || !Number.isFinite(startAt)) return null;
    if (at < startAt - REPLY_SKIP_SLACK_MS) return null;           // an earlier send's skip
    if (Number.isFinite(endAt) && at > endAt + REPLY_SKIP_SLACK_MS) return null;   // a later send's
    return skip;
  }

  const legacyEmitter = createEmitter({
    now,
    stats,
    throttle,
    persist: persistRun,
    onGateChange: (orgId, gate) => { gates[orgId] = gate; syncActive(); },
  });
  const capability = runApi && createRunCapability({
    api: runApi,
    warn,
    now,
    onExpiry: (orgId, expires) => {
      if (expires) capabilityExpiresAt[orgId] = expires;
      else delete capabilityExpiresAt[orgId];
      syncActive();
    },
    onUnsupported: (orgId) => reporter.stopOrg(orgId),
  });
  const reporter = runApi && createRunReporter({
    api: runApi,
    runs: () => attribution.runs.values(),
    persist: persistRun,
    now,
    warn,
    onUnsupported: (orgId) => { void capability.refresh(orgId); },
    redeclare: (orgId) => capability.redeclare(orgId),
  });
  const emitter = { ...legacyEmitter };
  for (const method of ['track', 'untrack', 'hold', 'unsent', 'touch', 'discard', 'emitNow', 'setState', 'pushEvent', 'finish']) {
    emitter[method] = (run, ...args) => (reporter && run.reporting_mode === 'events' ? reporter : legacyEmitter)[method](run, ...args);
  }
  emitter.tick = () => {
    legacyEmitter.tick();
    reporter?.tick();
  };

  const onRunClosed = (run) => {
    const form = replyForm(run);
    stats.run_reply_form[form] = (stats.run_reply_form[form] || 0) + 1;
    syncActive();
  };
  const attribution = source === 'events'
    ? createSessionEvents({
      now,
      emitter,
      stats,
      throttle,
      persist: persistRun,
      spawnContinuation,
      // A guard-skipped reply (OPENM-1089 ②) probably answered the run too.
      hasSkip: (run) => !store.claimExists(run.run_id) && store.readSkip(run.run_id) != null,
      continuationHoldMs: resolveContinuationHoldMs({ config }),
      readEvents: readGroupEvents,
      onAccessDenied: setting === 'explicit' ? onGroupsReadDenied : undefined,
      onRunClosed,
    })
    : createAttribution({
      now,
      emitter,
      stats,
      throttle,
      persist: persistRun,
      readSpillHead,
      spawnContinuation,
      replySkipped,
      continuationHoldMs: resolveContinuationHoldMs({ config }),
      // Called only when the guard-skipped reply acknowledged ONE smart-mode
      // message seen in the runtime log, identified by its server message id:
      // only THAT arrival record goes (none without an id, or for an id never
      // recorded). The guard stays at the latest outstanding arrival and is
      // lifted only when none is left.
      onAmbiguousReply: (conv, { msgId } = {}) => {
        const list = conv ? unregArrivals[conv] : null;
        if (!list || msgId == null) return;
        const i = list.findIndex((a) => a.id === String(msgId));
        if (i === -1) return;
        list.splice(i, 1);
        if (!list.length) delete unregArrivals[conv];
        // A record was evicted unanswered: no proof every outstanding message
        // was answered — the guard stays as it is.
        if (unregistered[conv] == null || unregEvicted[conv]) return;
        if (list.length) unregistered[conv] = Math.max(...list.map((a) => a.at));
        else delete unregistered[conv];
        syncActive();
      },
      onRunClosed,
    });
  const runtimeName = runtime || readRuntimeName(zDir);
  const collector = source === 'events' ? null : createCollector({
    runtime: runtimeName,
    homeDir,
    zylosDir: zDir,
    attribution,
    stats,
    warn: (msg) => throttle.warn('collector_state', msg),
    now,
    ...(codexQuery ? { codexQuery } : {}),
  });

  let started = false;
  let idleSeen = false;

  /**
   * send.js claims: a claim (pending) marks the run replied (signal ②); a
   * `delivered` claim (POST 2xx) ends the run done right away — the header
   * must not keep showing "processing" until the whole turn ends. A released
   * claim (certain rejection) changes nothing here.
   */
  function checkClaims() {
    for (const r of openRuns()) {
      if (r.state === 'created') continue;
      const claim = store.readClaim(r.run_id);
      if (claim?.state === 'delivered') attribution.noteReplyDelivered(r.run_id);
      else if (r.state !== 'replied' && (claim || store.claimExists(r.run_id))) attribution.noteReplyClaim(r.run_id);
    }
  }

  function pollTick() {
    if (!collector) {
      // Session events: claims and timers every tick; each group is read at
      // most every SESSION_EVENTS_POLL_MS, in the background.
      if (trackedRuns().length === 0) return;
      try {
        checkClaims();
        attribution.tick();
      } catch (err) {
        throttle.warn('session_events_tick', err.message);
      }
      void attribution.poll();
      return;
    }
    try {
      if (trackedRuns().length === 0) {
        collector.poll();          // lets the collector note it is idle
        return;
      }
      collector.poll();
      checkClaims();
      attribution.tick();
    } catch (err) {
      throttle.warn('collector_tick', err.message);
    }
  }

  /** Returned promise: TaskRegistry serializes overlapping discovery ticks. */
  async function discoveryTick() {
    if (!collector || trackedRuns().length === 0) return;
    try {
      await collector.discover();
    } catch (err) {
      throttle.warn('collector_discovery', err.message);
    }
  }

  // ── lazy hot timers ─────────────────────────────────────────────────────
  // emit / poll / discovery run only while a run is open (or the emitter
  // still has work: a sent probe awaiting confirmation). They start on the
  // first open run and stop on the second consecutive idle emit tick, so a
  // run closing and the next one arriving right after do not thrash them.

  const hotRunning = () => HOT_TASKS.some((n) => tasks.isRunning(n));

  function startHot() {
    idleSeen = false;
    if (!started) return;
    for (const n of HOT_TASKS) tasks.start(n);
  }

  function stopHot() {
    idleSeen = false;
    if (!hotRunning()) return;
    for (const n of HOT_TASKS) tasks.stop(n);
    // The next poll after a restart skips what the log gathered meanwhile.
    collector?.markIdle();
  }

  function emitTick() {
    try {
      emitter.tick();
    } catch (err) {
      throttle.warn('emitter_tick', err.message);
    }
    if (trackedRuns().length > 0 || emitter.hasPendingWork()) {
      idleSeen = false;
      return;
    }
    if (idleSeen) stopHot();
    else idleSeen = true;
  }

  tasks.register(ACTIVITY_TASKS.emit, emitTick, EMIT_TICK_MS);
  tasks.register(ACTIVITY_TASKS.poll, pollTick, POLL_INTERVAL_MS);
  tasks.register(ACTIVITY_TASKS.discovery, discoveryTick, DISCOVERY_INTERVAL_MS);
  tasks.register(ACTIVITY_TASKS.cleanup, () => { try { cleanup(); } catch {} }, CLEANUP_INTERVAL_MS);

  function cleanup() {
    const t = now();
    for (const id of store.listRunIds()) {
      const live = attribution.getRun(id);
      if (live && live.state !== 'closed') continue;
      const run = live || store.readRun(id);
      if (!run || run.outbox?.length || run.backend_run_pending || run._resolving) continue;
      const end = run.ended_at || run.created_at || 0;
      if (t - end >= RUN_FILE_RETENTION_MS) {
        store.removeRun(id);
        attribution.removeRun(id);
      }
    }
  }

  function recover() {
    const t = now();
    for (const id of store.listRunIds()) {
      const run = store.readRun(id);
      if (!run || run.run_id !== id) continue;
      if (run.reporting_mode === 'events' && run.continues && !run.client_run_key && run.state !== 'closed') {
        reporter?.discard(run);
        run.state = 'closed';
        run.ended_at = t;
        run.discarded = true;
        store.writeRun(run);
      }
      if (run.backend_run_pending && run.state === 'created') run.backend_lookup_only = true;
      if (run.state === 'closed') {
        attribution.addRun(run);
        continue;
      }
      if (t - (run.created_at || 0) >= RUN_FILE_RETENTION_MS) {
        run.state = 'closed';
        run.ended_at = t;
        run.reason = null;
        if (run.reporting_mode === 'events') {
          if (run.backend_run_id) reporter?.finish(run, 'done');
          else reporter?.discard(run);
        }
        for (const ev of run.events || []) {
          if (ev.kind === 'tool' && ev.ended_at == null) {
            ev.ended_at = Math.max(t, Number(ev.at) || 0);
            ev.error = false;
          }
        }
        try { store.writeRun(run); } catch {}
        attribution.addRun(run);
        continue;
      }
      run._restartPending = true;
      attribution.addRun(run);
    }
    cleanup();
  }

  return {
    enabled: true,
    /** 'events' (multi-session: Core's session-group events) or 'log' (runtime logs). */
    stepSource: source,
    stats,
    store,
    attribution,
    emitter,
    collector,
    tasks,

    shouldRegister({ orgId, convType, decision, mayHaveRun }) {
      return (mayHaveRun && capabilityExpiresAt[orgId] > now())
        || shouldRegisterRun({ enabled: true, convType, decision });
    },

    registerRun({ orgId, conversationId, contextConversationId, sourceMessageId, endpoint, trigger }) {
      try {
        const run = newRun({ orgId, conversationId, contextConversationId, sourceMessageId, endpoint });
        const runId = run.run_id;
        // Started single-session, the host is multi-session now: status only
        // until openmax restarts and takes the session-events source.
        if (source === 'log' && sessionMode(zDir) === 'multi') {
          markStatusOnly(run, 'session_mode_changed');
          throttle.warn('session_mode_changed', 'the host switched to multi-session mode; restart openmax to show progress steps');
        }
        attribution.addRun(run);
        store.writeRun(run);
        if (run.reporting_mode === 'events' && trigger) reporter.prepareResolution(run, trigger);
        stats.runs_registered += 1;
        startHot();
        return { runId, marker: formatMarker(runId) };
      } catch (err) {
        throttle.warn('register_run', err.message);
        return null;
      }
    },

    /** C4 accepted the message: the run is queued; the first frame goes out now. */
    confirmRun(runId, c4Stdout) {
      const run = attribution.getRun(runId);
      if (!run || run.state !== 'created') return;
      let out = null;
      try {
        out = typeof c4Stdout === 'string' ? JSON.parse(c4Stdout.trim().split('\n').pop()) : c4Stdout;
        if (out && out.id != null) run.c4_id = out.id;
      } catch {}
      if (source === 'events') attribution.bindRun(run, out?.sessionGroup);
      run.state = 'queued';
      if (run.reporting_mode === 'events') reporter.confirmDelivery(run, true);
      if (attribution.degraded) markStatusOnly(run, 'attribution_degraded');
      emitter.track(run);
      emitter.setState(run, 'queued');
      emitter.emitNow(run);
      persistRun(run);
      if (collector && collector.files.size === 0) void tasks.tickNow(ACTIVITY_TASKS.discovery);
      if (!collector) void attribution.poll();
    },

    failDelivery(runId) {
      const run = attribution.getRun(runId);
      if (!run || run.reporting_mode !== 'events') {
        this.dropRun(runId);
        return;
      }
      reporter.confirmDelivery(run, false);
      run.state = 'closed';
      run.ended_at = now();
      reporter.finish(run, 'failed', 'delivery_failed');
    },

    /** C4 did not take the message: forget the run, send nothing. */
    dropRun(runId) {
      const run = attribution.getRun(runId);
      if (run) {
        run._dropped = true;
        reporter?.cancelResolution(run);
      }
      if (run) emitter.untrack(run);
      attribution.removeRun(runId);
      store.removeRun(runId);
      syncActive();
    },

    /** An unregistered group input (smart mode, no @) was forwarded to C4. */
    noteUnregisteredInput(endpoint, sourceMessageId) {
      stats.runs_skipped_not_mentioned += 1;
      const conv = replyConversationOf(endpoint);
      if (!conv) return;
      const t = now();
      if (sourceMessageId != null) {
        const prev = unregArrivals[conv] || [];
        const list = prev.filter((a) => t - a.at < RUN_FILE_RETENTION_MS);
        list.push({ id: String(sourceMessageId), at: t });
        const kept = list.slice(-MAX_UNREG_ARRIVALS);
        if (kept.length < prev.length + 1) unregEvicted[conv] = true;
        unregArrivals[conv] = kept;
      }
      if (!openRuns().some((r) => (r.reply_conversation_id || r.conversation_id) === conv)) return;
      unregistered[conv] = t;
      syncActive();
    },

    finishIgnored({ orgId, mayHaveRun, trigger, reason }) {
      if (!(capabilityExpiresAt[orgId] > now()) || !mayHaveRun) return;
      try {
        const run = newRun({ orgId, conversationId: trigger.conversation_id });
        run.backend_lookup_only = true;
        run.state = 'closed';
        run.ended_at = now();
        attribution.addRun(run);
        reporter.finish(run, reason ? 'failed' : 'done', reason);
        reporter.prepareResolution(run, trigger);
      } catch (error) {
        throttle.warn('ignored_run', error.message);
      }
    },

    bindOrgWs(orgId, ws) {
      emitter.bindOrgWs(orgId, ws);
    },

    onWsOpen(orgId) {
      capability?.open(orgId);
      reporter?.open(orgId);
      emitter.onWsOpen(orgId);
      // Runs left open by a previous openmax process end now, once this org
      // can hear it. Only the plugin restarted (not the agent runtime), so
      // they end normally — done, no end reason, open steps ended (OPENM-1108).
      for (const run of [...attribution.runs.values()]) {
        if (run._restartPending && run.org_id === orgId && run.state !== 'closed') {
          run._restartPending = false;
          // The first frame after a connect is a step-less probe: when the run
          // has steps to end, send that probe first so the terminal frame can
          // carry them (the previous process already sent these steps here).
          const binding = emitter.bindings.get(orgId);
          if (run.reporting_mode !== 'events' && binding?.probePending && hasOpenToolStep(run)) {
            emitter.setState(run, 'thinking');
            emitter.emitNow(run);
          }
          if (run.reporting_mode === 'events' && run.state === 'created') {
            run.state = 'closed';
            run.ended_at = now();
            reporter.finish(run, 'failed', 'delivery_failed');
          } else {
            attribution.closeLeftoverRun(run);
          }
        }
      }
    },

    onWsClose(orgId) {
      capability?.close(orgId);
      reporter?.close(orgId);
    },

    onServerError(orgId, payload) {
      return emitter.onServerError(orgId, payload);
    },

    /**
     * Recover run files, start the hourly cleanup, and — only when recovery
     * left a run open — the hot timers. Registered on the injected TaskRegistry
     * (comm-bridge's `tasks`), so its stopAll() stops them too.
     */
    start() {
      if (started) return;
      recover();
      started = true;
      tasks.start(ACTIVITY_TASKS.cleanup);
      if (openRuns().length > 0) startHot();
      log(`[activity] agent activity reporting enabled (runtime=${runtimeName}, steps=${source === 'events' ? 'session events' : 'runtime log'})`);
    },

    stop() {
      started = false;
      capability?.stop();
      reporter?.stop();
      for (const n of Object.values(ACTIVITY_TASKS)) tasks.stop(n);
    },

    /** Whether the emit / poll / discovery timers are running (tests / stats). */
    get timersActive() {
      return hotRunning();
    },

    /** One collector poll + claim check + attribution timers (tests / manual use). */
    pollNow() {
      pollTick();
    },

    statsLine() {
      const send = store.readSendStats();
      return [
        `runs_active=${openRuns().length}`,
        `steps=${source}`,
        `timers=${hotRunning() ? 'on' : 'off'}`,
        `runs_registered=${stats.runs_registered}`,
        `runs_skipped_not_mentioned=${stats.runs_skipped_not_mentioned}`,
        `frames_sent=${stats.frames_sent}`,
        `frames_dropped=${stats.frames_dropped}`,
        `events_dropped=${stats.events_dropped}`,
        `unfocused_events=${stats.attribution_unfocused_events}`,
        `parse_errors=${stats.parse_errors}`,
        `lines_oversized=${stats.lines_oversized || 0}`,
        `parse_unknown_shape=${stats.parse_unknown_shape}`,
        `unknown_frame_type=${stats.unknown_frame_type}`,
        `focus_by_signal=${fmtCounts(stats.focus_by_signal)}`,
        `focus_none_runs=${stats.focus_none_runs || 0}/${stats.mixed_turn_runs || 0}`,
        `marker_rejected=${fmtCounts(stats.marker_rejected)}`,
        `replied_via=${fmtCounts(stats.replied_via)}`,
        `merged_inputs=${stats.merged_inputs || 0}`,
        `closed_on_reply=${fmtCounts(stats.closed_on_reply || {})}`,
        `reply_failed=${stats.reply_failed || 0}`,
        `continuations=${stats.continuations || 0}`,
        `runs_discarded=${stats.runs_discarded || 0}`,
        `reply_deferred_unregistered=${stats.reply_deferred_unregistered || 0}`,
        `stop_all_notices=${stats.stop_all_notices || 0}`,
        `runs_closed=${fmtCounts(stats.runs_closed)}`,
        `run_reply_form=${fmtCounts(stats.run_reply_form)}`,
        `server_errors=${fmtCounts(stats.server_errors)}`,
        ...(source === 'events' ? [
          `group_reads=${stats.session_events_reads || 0}`,
          `group_anchored=${stats.session_events_anchored || 0}`,
          `group_reanchored=${stats.session_events_reanchored || 0}`,
          `group_read_errors=${fmtCounts(stats.session_events_errors || {})}`,
          `group_read_busy=${stats.session_events_busy || 0}`,
        ] : []),
        `send=${fmtCounts(send)}`,
        `gate=${fmtCounts(Object.fromEntries(Object.entries(gates).map(([k, v]) => [k.slice(0, 8), v])))}`,
      ].join(' ');
    },
  };
}
