/**
 * Market sync on push (`agent.config.market_sync_requested`).
 *
 * The frame only says "something changed in the market for this Agent"; the
 * embedded market module then pulls the actual changes itself. Nothing from
 * the frame is passed on: runSync takes no arguments.
 *
 * - Dedupe by request_id (last 256 ids, 10 minutes).
 * - Leading-edge coalescing: the first request runs at once. A request during
 *   a run queues one follow-up that starts when the run ends; a request within
 *   the cooldown after a run queues one follow-up at the end of the cooldown.
 *   At most one follow-up is queued.
 * - runSync is the supervisor's requestSync (IPC to the market module). When
 *   the module is not running the request is only logged; the supervisor owns
 *   restarts and the module polls on its own schedule once it is back.
 */

import { MarketNotRunningError } from './market-supervisor.js';

export const MARKET_SYNC_EVENT = 'agent.config.market_sync_requested';

const KNOWN_REASONS = new Set(['hire', 'update', 'uninstall']);
const DEDUPE_MAX = 256;
const DEDUPE_TTL_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 2000;
// request_id is a UUID; anything outside this set is rejected (it is logged).
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Validates the frame data. Requires agent_member_id to equal self (a missing
 * one is rejected too). Extra fields are ignored; reason is only logged.
 */
export function parseMarketSyncRequest(data, selfMemberId) {
  if (!data || typeof data !== 'object') return { ok: false, error: 'missing data' };
  if (!selfMemberId || data.agent_member_id !== selfMemberId) return { ok: false, error: 'not for this agent' };
  const requestId = data.request_id;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid request_id' };
  }
  const reason = KNOWN_REASONS.has(data.reason) ? data.reason : 'unknown';
  return { ok: true, requestId, reason };
}

export function handleMarketSyncEvent(data, { selfMemberId, controller, slug = '?', warn = () => {} }) {
  const parsed = parseMarketSyncRequest(data, selfMemberId);
  if (!parsed.ok) {
    warn(`[${slug}] market_sync_requested ignored: ${parsed.error}`);
    return;
  }
  controller.request(parsed.requestId, { reason: parsed.reason, slug });
}

export function createMarketSyncController({
  runSync,
  log = () => {},
  warn = () => {},
  now = () => Date.now(),
  cooldownMs = COOLDOWN_MS,
} = {}) {
  if (typeof runSync !== 'function') throw new TypeError('createMarketSyncController: runSync is required');
  const seen = new Map(); // request id -> first seen at
  let running = false;
  let cooldownTimer = null;
  let pending = null; // label of the queued follow-up
  let resyncCounter = 0;

  function isDuplicate(id) {
    const t = now();
    for (const [k, at] of seen) {
      if (t - at <= DEDUPE_TTL_MS) break;
      seen.delete(k);
    }
    if (seen.has(id)) return true;
    seen.set(id, t);
    while (seen.size > DEDUPE_MAX) seen.delete(seen.keys().next().value);
    return false;
  }

  function startCooldown() {
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      if (pending) {
        const label = pending;
        pending = null;
        run(label);
      }
    }, cooldownMs);
    cooldownTimer.unref?.();
  }

  async function run(label) {
    running = true;
    try {
      await runSync();
      log(`market sync: ${label} done`);
    } catch (err) {
      if (err instanceof MarketNotRunningError) {
        warn(`market sync: ${label} skipped, market module not running (${err.message})`);
      } else {
        warn(`market sync: ${label} failed (${err?.message || err})`);
      }
    } finally {
      running = false;
    }
    if (pending) {
      const next = pending;
      pending = null;
      run(next);
    } else {
      startCooldown();
    }
  }

  function enqueue(label) {
    if (running || cooldownTimer) {
      const already = pending !== null;
      pending = label;
      return already ? 'coalesced' : 'queued';
    }
    run(label);
    return 'started';
  }

  return {
    // Returns 'started' | 'queued' | 'coalesced' | 'duplicate'. Never throws.
    request(requestId, { reason = 'unknown', slug = '?' } = {}) {
      if (isDuplicate(requestId)) return 'duplicate';
      return enqueue(`[${slug}] request=${requestId} reason=${reason}`);
    },
    // Not deduped: each call is a fresh synthetic request.
    requestResync(source = 'resync', { slug = '?' } = {}) {
      resyncCounter += 1;
      return enqueue(`[${slug}] request=${source}-${resyncCounter}`);
    },
  };
}
