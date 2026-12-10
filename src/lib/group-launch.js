/**
 * Start a new OpenMax session group with the model cws-core chose for the
 * conversation (conv-model-at-creation plan v0.4, §3.1 / §3.4.3 / §5.2).
 *
 * Runs in forwardToC4 after the session group is known and before
 * c4-receive, on a multi-session Core only. For a group this process has not
 * seen yet:
 *
 *   1. GET /api/groups/<ns>%3A<G> on the local Dashboard (<ns> is the
 *      namespace Core assigned to this component, usually `openmax`; asked
 *      from Core, never hard-coded, see core-session-group.js). 200: the group
 *      exists, remember it, nothing else. 404: a new group. Anything else:
 *      deliver as today.
 *   2. New group: read the conversation's launch model from cws-core (the
 *      Agent's own GET …/conversations/{C}/model-config, field `launch`).
 *   3. With a launch model, POST /api/groups/<ns>%3A<G>/actions/start
 *      {model, effort} (zylos-core >= 1.0.5, PR #1825: the override and the
 *      start marker are committed together, so the first round runs it).
 *      accepted / already_running: done. Anything else: fall back.
 *   4. c4-receive delivers the message (forwardToC4, unchanged).
 *
 * Self-heal (no report-back to cws-core): when reading the launch model
 * failed (timeout, 5xx, network) or start fell back (no_capacity, a rejection,
 * an unknown result), the group is remembered for repair. The next message for
 * it, within REPAIR_WINDOW_MS, reads the launch model again and, when the
 * group still runs the default model (no model of any kind is set for it),
 * writes it with PUT /api/groups/:id/config {kind:"model", runtime, model,
 * effort, confirmed:false}. Unconfirmed on purpose (owner decision, #382
 * review P2-1 option b): a running group is never restarted for this. Core
 * stores the pair at once for a stopped group (used by its next start) and
 * refuses with 409 CONFIRMATION_REQUIRED, storing nothing, while the group
 * runs. After that refusal the group stays queued and a later message (at most
 * one try per IDLE_RETRY_MS, for up to IDLE_REPAIR_WINDOW_MS) tries again;
 * it succeeds once Core has released the idle group, which closes the gap
 * between the model cws-core shows and the one the session runs. When the
 * group config already reports the group running, the PUT is skipped. A
 * passing failure (cws-core timeout / 5xx, Dashboard 5xx or error, a
 * RESULT_UNKNOWN write) keeps the group queued the same way. Giving up after
 * the window logs a warning. The queue lives in memory: a plugin restart
 * drops it, and the group keeps the default model until someone switches it.
 *
 * Never throws and never decides whether a message is delivered: every
 * failure is logged and the message goes on to c4-receive as before. Every
 * request is bounded (Dashboard client timeout, cws-core LAUNCH_TIMEOUT_MS).
 *
 * Out of scope: `sub-<S>` app sub-conversations (Workflows etc., owner Q9:
 * keep as is), single-session Cores, Cores below 1.0.5, and a message
 * rerouted to a declared delivery session (#372, e.g. `svc-wf-butler`):
 * forwardToC4 does not call prepare for it, because that session is shared by
 * many conversations and must not take one conversation's launch model. The
 * next ordinary message of the same conversation is prepared as usual. A Dashboard key
 * without the groups.* permissions (403) or a Dashboard without the start
 * route (404 / 405) turns the feature off for the rest of the process.
 */
import { parseEndpoint } from './message.js';
import { compareCoreVersions } from './core-version.js';
import { FALLBACK_NAMESPACE } from './core-session-group.js';

/** The first zylos-core with POST /api/groups/:id/actions/start {model, effort} (#1825). */
export const START_WITH_MODEL_MIN_CORE_VERSION = '1.0.5';
/** Budget for reading the launch model from cws-core (plan §5.2). */
export const LAUNCH_TIMEOUT_MS = 2500;
/** A fallback is repaired only by a message within this window (plan §5.2). */
export const REPAIR_WINDOW_MS = 10 * 60 * 1000;
/** A repair that could not land yet (group running, or a passing failure) is retried for this long. */
export const IDLE_REPAIR_WINDOW_MS = 24 * 60 * 60 * 1000;
/** ...at most once per this interval (a cws-core read, a config GET and, unless the group is running, a PUT per try). */
export const IDLE_RETRY_MS = 60 * 1000;
/** Re-read the installed Core version at most this often. */
export const CORE_VERSION_TTL_MS = 60 * 1000;
/** Used only when Core cannot name this component's namespace (core-session-group.js FALLBACK_NAMESPACE). */
export const GROUP_NAMESPACE = FALLBACK_NAMESPACE;

const START_OK = new Set(['accepted', 'already_running']);

/** Whether this Core version takes a model on a group start; unknown is false. */
export function coreStartsWithModel(version) {
  const c = compareCoreVersions(version, START_WITH_MODEL_MIN_CORE_VERSION);
  return c !== null && c >= 0;
}

/** `/api/groups/<namespace>%3A<G><suffix>` */
export function groupApiPath(localGroup, suffix = '', namespace = GROUP_NAMESPACE) {
  return `/api/groups/${encodeURIComponent(`${namespace}:${localGroup}`)}${suffix}`;
}

/**
 * The launch pair of a model-config answer (`{data: {launch: {model_id,
 * reason_effort?}}}`, or the bare view), or null when it names none.
 * A model without an effort is not usable: Core takes the pair or nothing.
 */
export function launchPairOf(answer) {
  const view = answer && typeof answer === 'object' && answer.data && typeof answer.data === 'object'
    ? answer.data : answer;
  const launch = view?.launch;
  if (!launch || typeof launch !== 'object') return null;
  const model = typeof launch.model_id === 'string' ? launch.model_id.trim() : '';
  const effort = typeof launch.reason_effort === 'string' ? launch.reason_effort.trim() : '';
  if (!model) return null;
  return effort ? { model, effort } : { model, effort: '' };
}

const isTransient = (err) => !Number.isInteger(err?.status) || err.status >= 500;

async function bodyOf(res) {
  try { return await res.json(); } catch { return null; }
}

/**
 * @param {object} deps
 * @param {{request: Function}} deps.dashboard - createDashboardClient() with the groups key
 * @param {() => number} [deps.dashboardPort]
 * @param {(args: {conversationId: string, endpoint: string, timeoutMs: number}) => Promise<object|null>} deps.fetchLaunch
 *   cws-core model-config answer for the Agent itself; throws on failure (err.status for HTTP errors)
 * @param {() => string|null} deps.readCoreVersion
 * @param {() => Promise<string>} [deps.namespace] - this component's Core
 *   namespace (comm-bridge passes coreSessionGroups.namespace()); a failure or
 *   an empty answer uses GROUP_NAMESPACE
 * @param {() => number} [deps.now]
 * @param {Function} [deps.log] / [deps.warn]
 */
export function createGroupLauncher({
  dashboard, dashboardPort = () => undefined, fetchLaunch, readCoreVersion,
  namespace = async () => GROUP_NAMESPACE,
  now = Date.now, log = () => {}, warn = () => {},
  launchTimeoutMs = LAUNCH_TIMEOUT_MS, repairWindowMs = REPAIR_WINDOW_MS,
  idleRepairWindowMs = IDLE_REPAIR_WINDOW_MS, idleRetryMs = IDLE_RETRY_MS,
} = {}) {
  const known = new Set();          // local group names that exist in Core
  const repair = new Map();         // local group name -> fallback time (number) or {until, next} while waiting for the group to stop
  const inflight = new Map();       // local group name -> Promise (one check per new group)
  let disabled = null;              // reason the feature is off for this process
  let coreCheck = null;             // { at, ok }

  const disable = (reason) => {
    if (disabled) return;
    disabled = reason;
    warn(`session-group launch model off until restart: ${reason}`);
  };

  function coreReady() {
    if (coreCheck && now() - coreCheck.at < CORE_VERSION_TTL_MS) return coreCheck.ok;
    let version = null;
    try { version = readCoreVersion(); } catch { version = null; }
    coreCheck = { at: now(), ok: coreStartsWithModel(version) };
    return coreCheck.ok;
  }

  async function resolveNamespace() {
    try {
      const ns = await namespace();
      if (typeof ns === 'string' && ns) return ns;
    } catch { /* fall through */ }
    return GROUP_NAMESPACE;
  }

  async function readLaunch(conversationId, endpoint) {
    try {
      const answer = await fetchLaunch({ conversationId, endpoint, timeoutMs: launchTimeoutMs });
      return { ok: true, pair: launchPairOf(answer) };
    } catch (err) {
      // A 4xx is an answer (no launch model for us); a timeout, network error
      // or 5xx may pass, so the group is queued for repair.
      return { ok: !isTransient(err), pair: null, error: err };
    }
  }

  async function newGroup(group, conversationId, endpoint, ns) {
    const launch = await readLaunch(conversationId, endpoint);
    if (!launch.ok) {
      warn(`launch model for ${group} unavailable (${launch.error?.message || launch.error}); starting with the default, repair on the next message`);
      repair.set(group, now());
      return;
    }
    if (!launch.pair) return; // none chosen: the default, as today
    if (!launch.pair.effort) {
      warn(`launch model for ${group} has no reasoning effort; starting with the default`);
      return;
    }
    const { model, effort } = launch.pair;
    let res;
    try {
      res = await dashboard.request(dashboardPort(), 'POST', groupApiPath(group, '/actions/start', ns),
        { body: { model, effort }, readBody: true });
    } catch (err) {
      warn(`start ${group} with ${model}/${effort} failed (${err?.message || err}); repair on the next message`);
      repair.set(group, now());
      return;
    }
    if (!res) { repair.set(group, now()); return; }
    if (res.status === 404 || res.status === 405) { disable(`Dashboard has no group start (HTTP ${res.status})`); return; }
    if (res.status === 403) { disable('Dashboard key lacks groups.control (HTTP 403)'); return; }
    const body = await bodyOf(res);
    const result = body?.result;
    if (res.ok && body?.ok === true && START_OK.has(result)) {
      log(`started ${group} with ${model}/${effort} (${result})`);
      return;
    }
    const why = result || body?.reason || body?.error?.code || body?.error || body?.submission || `HTTP ${res.status}`;
    warn(`start ${group} with ${model}/${effort} fell back (${typeof why === 'string' ? why : JSON.stringify(why)}); repair on the next message`);
    repair.set(group, now());
  }

  async function check(group, conversationId, endpoint) {
    const ns = await resolveNamespace();
    let res;
    try {
      res = await dashboard.request(dashboardPort(), 'GET', groupApiPath(group, '', ns), { readBody: true });
    } catch (err) {
      warn(`session group ${group} lookup failed (${err?.message || err}); delivering as before`);
      return;
    }
    if (!res) return;
    if (res.status === 200) { known.add(group); return; }
    if (res.status === 403) { disable('Dashboard key lacks groups.read (HTTP 403)'); return; }
    if (res.status !== 404) return;
    await newGroup(group, conversationId, endpoint, ns);
    known.add(group);
  }

  async function heal(group, conversationId, endpoint) {
    const entry = repair.get(group);
    if (typeof entry === 'object') {
      if (now() > entry.until) {
        repair.delete(group);
        warn(`repair ${group}: gave up after ${Math.round(idleRepairWindowMs / 3600000)}h; the group still runs the default model while cws-core shows its launch model`);
        return;
      }
      if (now() < entry.next) return;
    } else if (now() - entry > repairWindowMs) { repair.delete(group); return; }
    repair.delete(group);
    const waitForStop = () => repair.set(group, {
      until: typeof entry === 'object' ? entry.until : now() + idleRepairWindowMs,
      next: now() + idleRetryMs,
    });
    // A passing failure (cws-core timeout or 5xx, Dashboard error, unknown
    // result) keeps the group queued like a running group does.
    const retryLater = (why) => {
      warn(`repair ${group}: ${why}; trying again on a later message`);
      waitForStop();
    };
    const launch = await readLaunch(conversationId, endpoint);
    if (!launch.ok) { retryLater(`launch model unavailable (${launch.error?.message || launch.error})`); return; }
    if (!launch.pair?.effort) return;
    const { model, effort } = launch.pair;
    const ns = await resolveNamespace();
    try {
      const res = await dashboard.request(dashboardPort(), 'GET', `${groupApiPath(group, '', ns)}?include=config`, { readBody: true });
      if (!res) { warn(`repair ${group}: no Dashboard token`); return; }
      if (res.status !== 200) {
        if (res.status >= 500) retryLater(`group config unreadable (HTTP ${res.status})`);
        else warn(`repair ${group}: group config unreadable (HTTP ${res.status})`);
        return;
      }
      const data = (await bodyOf(res))?.config?.model?.data;
      const runtime = typeof data?.runtime === 'string' ? data.runtime : '';
      if (!runtime) { warn(`repair ${group}: no runtime in group config`); return; }
      const desired = data.desired;
      // Any model already set for this group (a local `zylos group model set`, a
      // Workspace switch cws-core has not confirmed yet, or this very pair) wins:
      // the repair only fills a group that still runs the default.
      if (desired?.mode === 'override') return;
      // Core reports a running group with the config: skip the write it would refuse.
      const runningStatus = data.running?.status;
      if (runningStatus === 'applied' || runningStatus === 'pending') {
        if (typeof entry !== 'object') log(`repair ${group}: group is running, ${model}/${effort} will be saved once it has stopped`);
        waitForStop();
        return;
      }
      const put = await dashboard.request(dashboardPort(), 'PUT', groupApiPath(group, '/config', ns),
        { body: { kind: 'model', runtime, model, effort, confirmed: false }, readBody: true });
      if (!put) { warn(`repair ${group}: no Dashboard token`); return; }
      if (put.status === 403) { disable('Dashboard key lacks groups.settings (HTTP 403)'); return; }
      const answer = await bodyOf(put);
      if (put.status === 409 && answer?.error?.code === 'CONFIRMATION_REQUIRED') {
        // Running: not restarted for this (P2-1 b); try again once it has stopped.
        if (typeof entry !== 'object') log(`repair ${group}: group is running, ${model}/${effort} will be saved once it has stopped`);
        waitForStop();
        return;
      }
      if (put.ok && answer?.ok !== false) log(`repaired ${group}: model ${model}/${effort} saved for ${runtime}`);
      else if (put.status >= 500 || answer?.error?.code === 'RESULT_UNKNOWN') retryLater(`config write not confirmed (${answer?.error?.code || `HTTP ${put.status}`})`);
      else warn(`repair ${group}: config write refused (${answer?.error?.code || `HTTP ${put.status}`})`);
    } catch (err) {
      retryLater(`failed (${err?.message || err})`);
    }
  }

  /**
   * Prepare the session group of one inbound message. Resolves when the
   * message may be delivered; never rejects.
   * Not called for a message rerouted to a declared delivery session (#372,
   * forwardToC4): that session is shared by many conversations.
   * @param {string} group - the local session-group name (without the namespace)
   * @param {string} endpoint - the message's reply endpoint
   */
  async function prepare(group, endpoint) {
    try {
      if (disabled || typeof group !== 'string' || !group || group.startsWith('sub-')) return;
      let conversationId;
      try { conversationId = parseEndpoint(endpoint).conversationId; } catch { return; }
      // A check or repair in progress for this group: wait for it, whatever the
      // queues say (heal drops the repair entry before its first await).
      if (inflight.has(group)) { await inflight.get(group); return; }
      if (repair.has(group)) {
        const p = heal(group, conversationId, endpoint).finally(() => inflight.delete(group));
        inflight.set(group, p);
        await p;
        return;
      }
      if (known.has(group)) return;
      if (!coreReady()) return;
      const p = check(group, conversationId, endpoint).finally(() => inflight.delete(group));
      inflight.set(group, p);
      await p;
    } catch (err) {
      warn(`session-group launch for ${group} skipped: ${err?.message || err}`);
    }
  }

  return { prepare, _state: () => ({ known: new Set(known), repair: new Map(repair), disabled }) };
}
