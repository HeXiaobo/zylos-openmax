import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSandboxed } from '../lib/sandbox.js';
import { ConfigError, EXIT_CONFIG, EXIT_GUARDED, SETUP_PENDING_FILE, loadRuntimeConfig, resolveDataDir, zylosDirOf } from './config.js';
import { checkStandaloneGuard, describeGuard, guardFailure, recordGuard } from './guard.js';
import { CLIENT_VERSION } from './version.js';
import { createLogger } from './logger.js';
import { createScheduler, POLL_INTERVAL_MS } from './scheduler.js';
import { WATCH_INTERVAL_MS, createProposalWatch } from './agent/proposal-watch.js';
import { createAuth } from './auth.js';
import { createMarketHttp } from './http.js';
import { createMarketApi } from './market-api.js';
import { StateLockedError, openState, writeJsonAtomic } from './state.js';
import { createOrgs } from './orgs.js';
import { createIntentPuller } from './intents.js';
import { createRevocationPuller } from './revocations.js';
import { createSkills } from './skills.js';
import { createTemplates } from './templates.js';
import { STARTER_CHECK_MS, createStarter } from './starter.js';
import { createOpenmaxIm } from './starter/im.js';
import { createReconciler } from './reconcile.js';
import { ACTIVATION_CHECK_MS, createActivation } from './activation.js';
import { RETRY_BACKOFF_MS, RETRY_WINDOW_MS, WELCOME_POLL_MS } from './group-activation.js';
import { runSetupInWorker } from './setup.js';
import { createDashboard, readKey } from './dashboard.js';
import { sessionMode, usesSessionGroups } from './zylos-mode.js';
import { createLocalSkillReporter } from './localscan.js';
import { defaultZylosDir } from './shards.js';
import { vendoredPolicyMatchesPin } from './policy/pin.js';
import { EXIT, execute, spool } from './commands.js';

// Revocations are pulled before intents in every round so that a later install sees the newest revoked set; then the
// queued skill intents run, then at most one template intent, then the queued starter messages, then reconcile when it
// is due (reconcile.maybeRun), so a scan never runs alongside an install; the local skill report comes last, on the
// same cadence. A round is skipped while the token's member id contradicts the configured one.
export function pollRound(logger, { revocations, intents, skills, templates, starter, reconcile, localSkills, identity, now = Date.now } = {}) {
  return async () => {
    if (!revocations || !intents) return logger.debug('poll: not wired');
    if (identity && !(await identity())) return undefined;
    try {
      await revocations.pull();
    } finally {
      await intents.pull();
    }
    try {
      try {
        await skills?.runRound();
      } finally {
        try {
          await templates?.runNext();
        } finally {
          await starter?.runAll();
        }
      }
    } finally {
      try {
        await reconcile?.maybeRun();
      } finally {
        await localSkills?.maybeRun();
      }
    }
    return { minDelayMs: Math.max(revocations.notBefore?.() ?? 0, intents.notBefore?.() ?? 0) - now() };
  };
}

// CLI requests waiting in `commands` run first, one at a time; a sync request is answered when the round ends.
// pollNow runs the poll round at once (an install request was confirmed). guardCheck, when given, runs every
// GUARD_RECHECK_MS (see runtimeGuard).
export function buildTasks(logger, runtime = {}, commands = null, { pollNow = () => {}, guardCheck = null } = {}) {
  const round = pollRound(logger, runtime);
  const starterTask = runtime.starter ? [{ name: 'starter', baseMs: STARTER_CHECK_MS, run: () => runtime.starter.runWaiting() }] : [];
  // Independent of the poll round: confirms template activation, or asks the idle Agent for a new session.
  const activationTask = runtime.activation
    ? [{ name: 'activation', baseMs: ACTIVATION_CHECK_MS, run: () => runtime.activation.tick() }] : [];
  // On zylos-core 1.x, while a starter message waits for its DM session group: checked every WELCOME_POLL_MS.
  const welcomeTask = runtime.activation?.holding && runtime.starter
    ? [{
      name: 'welcome',
      baseMs: WELCOME_POLL_MS,
      run: async () => {
        if (!runtime.activation.holding()) return;
        await runtime.activation.holdTick();
        await runtime.starter.runHeld();
      },
    }] : [];
  const proposalTask = runtime.proposals ? [{ name: 'proposals', baseMs: WATCH_INTERVAL_MS, run: () => runtime.proposals.tick({ onConfirmed: pollNow }) }] : [];
  const guardTask = guardCheck ? [{ name: 'guard', baseMs: GUARD_RECHECK_MS, run: guardCheck }] : [];
  return [
    ...guardTask,
    ...activationTask,
    ...starterTask,
    ...welcomeTask,
    ...proposalTask,
    {
      name: 'poll',
      baseMs: POLL_INTERVAL_MS,
      run: async () => {
        const reqs = commands?.claim() ?? [];
        const syncs = reqs.filter((r) => r.cmd === 'sync');
        for (const r of reqs.filter((x) => x.cmd !== 'sync')) {
          let res;
          try { res = await execute(runtime, r); } catch (err) { res = { code: EXIT.FAILED, message: err.message }; }
          commands.answer(r.id, res);
        }
        try {
          const out = await round();
          for (const r of syncs) commands.answer(r.id, { code: EXIT.OK, message: 'poll round finished' });
          return out;
        } catch (err) {
          for (const r of syncs) commands.answer(r.id, { code: EXIT.FAILED, message: `poll round failed: ${err.message}` });
          throw err;
        }
      },
    },
  ];
}

// New revocations uninstall installed skills first, then quarantine template adoptions. Both always run; a failure is
// rethrown afterwards so the revocation cursor stays put and the page is enforced again. The skills' uninstall reports
// (reason 'revoked') wait in the outbox for the skills round that follows; urgent template items are reported at once.
export function revocationEnforcer({ skills, templates, reconcile = () => null }) {
  return async () => {
    let failure = null;
    for (const step of [() => skills?.enforceRevocations(), () => templates()?.sweepRevoked()]) {
      try { step(); } catch (err) { failure ??= err; }
    }
    await reconcile()?.flushUrgent();
    if (failure) throw failure;
  };
}

// Install-time variables must not linger in the service env; only names are logged.
export function scrubInstallEnv(env, logger) {
  const names = Object.keys(env).filter((k) => k.startsWith('COCO_')).sort();
  if (names.length) {
    logger.warn(`ignoring and removing install-time variables from the environment: ${names.join(', ')}; unset them after install`);
    for (const k of names) delete env[k];
  }
  return names;
}

// Checks once per process that the org-scoped token belongs to the configured member, so a key of another agent never
// continues this agent's cursors. A token without a member id claim, or a failed exchange, does not block.
function identityCheck({ config, auth, state, logger }) {
  let verified = false;
  return async () => {
    if (verified) return true;
    let claim;
    try {
      claim = await auth.memberId(config.org_id);
    } catch {
      return true;
    }
    if (claim && claim !== config.member_id) {
      const msg = `the API key belongs to member ${claim}, not the configured member ${config.member_id}; pulling is stopped until the configuration is fixed`;
      if (state.setAlert('identity_mismatch', msg)) logger.error(msg);
      return false;
    }
    verified = true;
    state.clearAlert('identity_mismatch');
    return true;
  };
}

// Opens the state store (single-instance lock) and builds the pull loops; aborting `signal` cancels in-flight requests.
export function createRuntime({
  config, dataDir, logger, fetchImpl, signal = null, skillsDir = path.join(process.env.HOME || os.homedir(), 'zylos', '.claude', 'skills'),
  zylosDir = defaultZylosDir(),
  sandboxed = isSandboxed(),
}) {
  const state = openState(dataDir, { bffUrl: config.bff_url, orgId: config.org_id, memberId: config.member_id });
  try {
    const pinned = vendoredPolicyMatchesPin();
    if (!pinned) {
      state.setAlert('policy_pin', 'vendored skill policy does not match its pin; installs are refused');
      logger.error('vendored skill policy does not match its pin; installs are refused');
    } else {
      state.clearAlert('policy_pin');
    }
    const auth = createAuth({ bffUrl: config.bff_url, apiKey: config.api_key, tokenDir: path.join(dataDir, 'tokens'), fetchImpl, logger, signal });
    const http = createMarketHttp({ bffUrl: config.bff_url, auth, fetchImpl, logger, signal });
    const api = createMarketApi({ http });
    const orgs = createOrgs({ config, state, auth, logger });
    let activation = null;
    const skills = createSkills({
      api, state, orgs, logger, bffUrl: config.bff_url, skillsDir, dataDir, emulatorOrigin: config.storage_emulator_origin ?? null, fetchImpl, signal,
      installsAllowed: pinned,
      // A skill turned off, uninstalled or uninstalled on its revocation: the running session is renewed once the Agent is idle.
      onSkillsChanged: ({ at }) => activation?.recordSkillChange({ at }),
    });
    let templates = null;
    let reconcile = null;
    const revocations = createRevocationPuller({
      api, state, orgs, logger, enforce: revocationEnforcer({ skills, templates: () => templates, reconcile: () => reconcile }),
    });
    const im = createOpenmaxIm({ zylosDir });
    const dashboard = createDashboard({ zylosDir, dataDir, fetchImpl, signal, sandboxed });
    // The host config is absent in the sandbox. Share one refresh between the two runtime tasks.
    let sandboxMode = null;
    let modeRequest;
    const sessionMode = sandboxed ? {
      mode: () => sandboxMode,
      refreshMode() {
        modeRequest ??= dashboard.sessionMode().then(mode => { sandboxMode = mode; }).catch(err => {
          sandboxMode = null;
          logger.debug(`activation: Dashboard session mode unavailable (${err.message})`);
        }).finally(() => { modeRequest = undefined; });
        return modeRequest;
      },
    } : {};
    activation = createActivation({
      state, dataDir, zylosDir, logger, im, flush: () => reconcile?.flushUrgent(), dashboard, ...sessionMode,
    });
    const starter = createStarter({
      api, state, orgs, logger, im, enabled: config.starter_message?.enabled !== false, activation,
      structured: config.starter_message?.structured !== false,
    });
    templates = createTemplates({
      api, state, orgs, logger, dataDir, zylosDir, revocations, emulatorOrigin: config.storage_emulator_origin ?? null, fetchImpl, signal, starter,
      activation, ...sessionMode,
    });
    reconcile = createReconciler({ api, state, orgs, skills, templates, logger, onInjectMissing: (id) => activation.dropTarget(id) });
    return {
      state,
      api,
      orgs,
      skills,
      identity: identityCheck({ config, auth, state, logger }),
      intents: createIntentPuller({ api, state, orgs, logger }),
      revocations,
      templates,
      starter,
      activation,
      reconcile,
      localSkills: createLocalSkillReporter({ api, state, orgs, logger, skillsDir, zylosDir }),
      proposals: createProposalWatch({ http, dataDir, logger }),
    };
  } catch (err) {
    state.close();
    throw err;
  }
}

const LOCK_RETRY_MS = 2000;
const SPOOL_CHECK_MS = 1000;

// Only a configuration error stops the service under pm2 (exit 78); any other start-up error restarts it.
const startupExit = (err) => (err instanceof ConfigError ? EXIT_CONFIG : EXIT.FAILED);

// Signal handlers are installed before any state is opened, so a stop request during start-up still releases the lock.
export const SUPERVISED_ENV = 'OPENMAX_MARKET_SUPERVISED';
export const IPC_SYNC = 'market.sync';
export const IPC_SYNC_DONE = 'market.sync.done';

/**
 * Under the openmax comm-bridge supervisor (fork with IPC and SUPERVISED_ENV=1):
 * a {type:'market.sync', id} message runs a poll round and is answered with
 * {type:'market.sync.done', id, ok, error?}; losing the channel (the parent
 * died) shuts the module down. Does nothing for a standalone run. Returns a
 * function that removes the listeners.
 */
export function attachSupervisorIpc({ getScheduler, shutdown, logger, proc = process, env = process.env }) {
  if (env[SUPERVISED_ENV] !== '1' || typeof proc.send !== 'function') return () => {};
  const reply = (msg) => {
    try {
      if (proc.connected) proc.send(msg);
    } catch (err) {
      logger.warn(`cannot answer the supervisor: ${err?.message || err}`);
    }
  };
  const onMessage = async (msg) => {
    if (!msg || msg.type !== IPC_SYNC) return;
    const scheduler = getScheduler();
    if (!scheduler) return reply({ type: IPC_SYNC_DONE, id: msg.id, ok: false, error: 'market module is still starting' });
    const res = await scheduler.runAndWait('poll');
    reply({ type: IPC_SYNC_DONE, id: msg.id, ok: res.ok, ...(res.ok ? {} : { error: res.error }) });
  };
  const onDisconnect = () => shutdown('disconnect');
  proc.on('message', onMessage);
  proc.once('disconnect', onDisconnect);
  return () => {
    proc.off('message', onMessage);
    proc.off('disconnect', onDisconnect);
  };
}

// Runs the standalone-client guard and records its result; true when the module may start. A guard check that throws
// counts as a tripped guard (guard_check_failed): the module stays off and exits 75, and the supervisor's re-check
// starts it once the check runs again. Failing to record guard.json is only logged. skipLog ({ last }), when given,
// logs the skipped checks only when they differ from the last call's (the re-check while running, so a missing pm2 is
// not logged every minute).
export async function passesGuard({ dataDir, logger, guard = checkStandaloneGuard, env = process.env, skipLog = null }) {
  let result;
  try {
    result = await guard({ zylosDir: zylosDirOf(env) });
  } catch (err) {
    result = guardFailure(err);
  }
  const skipped = (result.skipped ?? []).map((s) => `standalone-client guard: ${s.check} check skipped (${s.error})`);
  if (!skipLog || skipLog.last !== skipped.join('\n')) for (const line of skipped) logger.warn(line);
  if (skipLog) skipLog.last = skipped.join('\n');
  try {
    recordGuard(dataDir, result);
  } catch (err) {
    logger.warn(`cannot record the guard result: ${err.message}`);
  }
  if (!result.blocked) return true;
  if (result.reasons[0]?.code === 'guard_check_failed') {
    logger.warn(`standalone-client guard check could not run (${result.reasons[0].detail}); the market module stays off until a re-check passes`);
  } else {
    logger.warn(`the standalone om-marketplace-client is present (${describeGuard(result)}); the market module stays off. Remove it with \`zylos remove om-marketplace-client\`.`);
  }
  return false;
}

// A deferred setup (setup-pending.json) is tried at each module start and, while the module runs, again after these
// delays, the last one repeated (group-activation's restart retry schedule and window): 1, 2, 5, 10 and 30 min, then
// every 30 min, until the next try would come SETUP_RETRY_WINDOW_MS (24 h) or later after the first; then it is given
// up. A start tries at once but not after the window either. first_attempt_at, attempts, last_attempt_at, last_result,
// next_attempt_at and given_up_at are kept in the pending file, so restarts keep to the window. Once given up nothing
// tries it again and SETUP_GIVEN_UP_ALERT is raised; the file written anew by the next install or upgrade hook starts
// over, and the file removed by a setup that completed (also `node hooks/lib/market-setup.js`) clears the alert.
export const SETUP_RETRY_BACKOFF_MS = RETRY_BACKOFF_MS;
export const SETUP_RETRY_WINDOW_MS = RETRY_WINDOW_MS;
export const SETUP_GIVEN_UP_ALERT = 'setup_pending_given_up';

const pendingFile = (dataDir) => path.join(dataDir, SETUP_PENDING_FILE);

function readPendingSetup(dataDir) {
  try { return JSON.parse(fs.readFileSync(pendingFile(dataDir), 'utf8')); } catch { return null; }
}

const setupAttempts = (rec) => (Number.isSafeInteger(rec?.attempts) && rec.attempts > 0 ? rec.attempts : 0);
const iso = (ms) => new Date(ms).toISOString();

const setupGivenUp = (rec) => `deferred market setup (template shards, Dashboard key) given up after ${setupAttempts(rec)} attempt(s)`
  + ` in ${SETUP_RETRY_WINDOW_MS / 3600000} h (last: ${rec.last_result ?? 'unknown'}); run \`node hooks/lib/market-setup.js\``
  + ' in the openmax skill directory to try again';

function writePending(dataDir, rec, logger) {
  try {
    writeJsonAtomic(pendingFile(dataDir), rec);
    return true;
  } catch (err) {
    logger.warn(`cannot record the deferred setup attempt: ${err.message}`);
    return false;
  }
}

// True when the pending setup is given up: marked so, or its window has passed (it is then marked).
function pendingGivenUp(dataDir, rec, { logger, now }) {
  if (!rec || rec.given_up_at) return Boolean(rec);
  const first = Date.parse(rec.first_attempt_at);
  if (!Number.isFinite(first) || now() - first < SETUP_RETRY_WINDOW_MS) return false;
  writePending(dataDir, { ...rec, next_attempt_at: null, given_up_at: iso(now()) }, logger);
  return true;
}

// Counts a setup attempt that did not complete in the pending file, unless the setup removed the file meanwhile.
function recordSetupAttempt(dataDir, result, { logger, now }) {
  const cur = readPendingSetup(dataDir);
  if (!cur) return;
  const attempts = setupAttempts(cur) + 1;
  const first = Date.parse(cur.first_attempt_at);
  const firstAt = Number.isFinite(first) && attempts > 1 ? first : now();
  const delay = SETUP_RETRY_BACKOFF_MS[Math.min(attempts, SETUP_RETRY_BACKOFF_MS.length) - 1];
  const last = now() + delay - firstAt >= SETUP_RETRY_WINDOW_MS;
  const rec = {
    ...cur, first_attempt_at: iso(firstAt), attempts, last_attempt_at: iso(now()), last_result: result,
    next_attempt_at: last ? null : iso(now() + delay), given_up_at: last ? iso(now()) : null,
  };
  // Given up: the running module raises SETUP_GIVEN_UP_ALERT at its next guard check, which logs it.
  if (writePending(dataDir, rec, logger) && !last) logger.warn(`deferred market setup tried again in ${delay / 60000} min (attempt ${attempts})`);
}

// The Dashboard key is issued only by openmax's install / upgrade hook, and only on zylos-core 1.x (a session_mode is
// set). Installed on 0.9.x the hook issues none ('legacy') and leaves nothing pending; Core's own upgrade to 1.x runs
// no component hook, it only restarts the services (cws-marketplace #174). So at each start and each runtimeGuard
// tick (session_mode can appear after the start), on 1.x (single / multi)
// without a usable key, the key is recorded as a deferred setup (reason dashboard_key_missing) for finishPendingSetup
// to issue, with its retries and its 24 h window. An existing pending file is left as it is (also a given-up one: it is
// not started over by a restart). Not in the sandbox (the host gateway stands in for the key) nor when the mode is
// legacy or unreadable. Never throws; returns true when the file was written.
export const DASHBOARD_KEY_MISSING = 'dashboard_key_missing';

export function markMissingDashboardKey({ dataDir, zylosDir = zylosDirOf(process.env), logger, sandboxed = isSandboxed(), now = Date.now }) {
  try {
    if (sandboxed || fs.existsSync(pendingFile(dataDir))) return false;
    if (!usesSessionGroups(sessionMode(zylosDir)) || readKey(dataDir)) return false;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!writePending(dataDir, { reason: DASHBOARD_KEY_MISSING, at: iso(now()) }, logger)) return false;
    logger.warn('no Dashboard API key on zylos-core 1.x (openmax was set up on Core 0.9.x, or the key was removed);'
      + ' issuing it as a deferred market setup');
    return true;
  } catch (err) {
    logger.warn(`cannot check the Dashboard API key (${err.message})`);
    return false;
  }
}

// Data dirs whose deferred setup is running, so two runs never overlap.
const setupRunning = new Set();

// Finishes a pending market setup (deferred by openmax's install/upgrade hook while the standalone client was present,
// cws-marketplace #158, or recorded by markMissingDashboardKey, cws-marketplace #174), in a worker (runSetupInWorker),
// only when <dataDir>/setup-pending.json exists; never throws.
// retry: the call from the running module, made only once next_attempt_at has passed ('waiting' before). A given-up
// setup is not run ('given_up'), nor one already running ('running'). Aborting `signal` stops waiting for it
// ('aborted', not counted).
export async function finishPendingSetup({ dataDir, logger, env = process.env, retry = false, now = Date.now, signal = null, run = runSetupInWorker }) {
  if (!fs.existsSync(pendingFile(dataDir))) return null;
  const key = path.resolve(dataDir);
  if (setupRunning.has(key)) return 'running';
  const rec = readPendingSetup(dataDir);
  if (pendingGivenUp(dataDir, rec, { logger, now })) {
    if (!retry) logger.warn(setupGivenUp(readPendingSetup(dataDir) ?? rec));
    return 'given_up';
  }
  if (retry && now() < (Date.parse(rec?.next_attempt_at) || 0)) return 'waiting';
  setupRunning.add(key);
  let result;
  try {
    result = await run({ env, dataDir, logger, signal });
  } catch (err) {
    if (signal?.aborted) return 'aborted';
    logger.warn(`deferred market setup could not run (${err.message})`);
    result = 'failed';
  } finally {
    setupRunning.delete(key);
  }
  // 'guarded': the standalone client is back and the hook wrote the file anew; the guard stops the module.
  if (result !== null && result !== 'done' && result !== 'guarded') recordSetupAttempt(dataDir, result, { logger, now });
  return result;
}

// While the module runs the standalone-client guard is checked again every GUARD_RECHECK_MS (the module's other
// state checks run every 30 s; this one asks pm2, so twice that), so a standalone client installed or started after
// this start is handled as at start: guard.json and the same warning, then onGuarded stops the module with
// EXIT_GUARDED and the supervisor's 10-minute re-check starts it again once the client is gone. While the guard
// passes, a missing Dashboard key is recorded (markMissingDashboardKey, with zylosDir), a deferred setup is retried
// when due (finishPendingSetup) and SETUP_GIVEN_UP_ALERT follows the pending file. The key is checked on each tick,
// not only at start: after Core's self-upgrade 0.9.x -> 1.x the module restarts before session_mode is written (the
// supervisor's migration writes it later and restarts only c4-dispatcher), so the start still sees legacy
// (cws-marketplace #174). Recording is idempotent (an existing pending file is left as it is), so the key setup
// itself runs only on finishPendingSetup's backoff.
export const GUARD_RECHECK_MS = 60 * 1000;

export function runtimeGuard({
  dataDir, logger, state, onGuarded, guard, env = process.env, pendingSetup = finishPendingSetup, now = Date.now, signal = null,
  zylosDir = null, sandboxed,
}) {
  const skipLog = { last: '' };
  return async () => {
    if (!(await passesGuard({ dataDir, logger, guard, env, skipLog }))) {
      logger.warn('market module stopping: the standalone-client guard tripped while it was running');
      onGuarded();
      return;
    }
    if (zylosDir) markMissingDashboardKey({ dataDir, zylosDir, logger, sandboxed, now });
    await pendingSetup({ dataDir, logger, env, retry: true, now, signal });
    const rec = readPendingSetup(dataDir);
    if (rec?.given_up_at) {
      const msg = setupGivenUp(rec);
      if (state.setAlert(SETUP_GIVEN_UP_ALERT, msg)) logger.error(msg);
    } else {
      state.clearAlert(SETUP_GIVEN_UP_ALERT);
    }
  };
}

export async function main({ dataDir, guard, pendingSetup = finishPendingSetup, zylosDir = zylosDirOf(process.env), sandboxed } = {}) {
  scrubInstallEnv(process.env, createLogger());
  dataDir ??= resolveDataDir(process.env);
  let config;
  try {
    config = loadRuntimeConfig({ dataDir, zylosDir });
  } catch (err) {
    createLogger().error(`cannot start: ${err.message}`);
    return startupExit(err);
  }
  if (config.mode === 'off') {
    createLogger().info('market.mode is "off" in the openmax config; not starting');
    return EXIT_CONFIG;
  }
  const logger = createLogger(config.log_level);
  if (!(await passesGuard({ dataDir, logger, guard }))) return EXIT_GUARDED;
  markMissingDashboardKey({ dataDir, zylosDir, logger, sandboxed });
  await pendingSetup({ dataDir, logger });

  let runtime = null;
  let scheduler = null;
  let keepAlive = null;
  let lockWait = null;
  let stopping = false;
  let detachIpc = () => {};
  const abort = new AbortController();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const shutdown = async (signal, code = 0) => {
    if (stopping) return;
    stopping = true;
    logger.info(code === EXIT_GUARDED ? 'shutting down (standalone-client guard)' : `${signal} received, shutting down`);
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
    clearInterval(keepAlive);
    lockWait?.();
    abort.abort();
    await scheduler?.stop();
    runtime?.state.close();
    detachIpc();
    finish(code);
  };
  const onTerm = () => shutdown('SIGTERM');
  const onInt = () => shutdown('SIGINT');
  process.once('SIGTERM', onTerm);
  process.once('SIGINT', onInt);
  detachIpc = attachSupervisorIpc({ getScheduler: () => scheduler, shutdown, logger });

  logger.info(`openmax market module ${CLIENT_VERSION} starting (bff_url=${config.bff_url}, org_id=${config.org_id})`);
  // A CLI command may hold the lock for a while; wait for it rather than exit.
  for (let waited = false; !stopping && !runtime;) {
    try {
      runtime = createRuntime({ config, dataDir, logger, signal: abort.signal });
    } catch (err) {
      if (err instanceof StateLockedError) {
        if (!waited) logger.warn(`${err.message}; waiting for it to finish`);
        waited = true;
        await new Promise((r) => { lockWait = r; setTimeout(r, LOCK_RETRY_MS); });
        continue;
      }
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      detachIpc();
      logger.error(`cannot start: ${err.message}`);
      return startupExit(err);
    }
  }
  if (stopping) {
    runtime?.state.close();
    return done;
  }
  const commands = spool(dataDir);
  // Not awaited: shutdown waits for the running tasks, the guard task among them.
  const guardCheck = runtimeGuard({
    dataDir, logger, state: runtime.state, guard, pendingSetup, zylosDir, sandboxed, signal: abort.signal, onGuarded: () => { shutdown('guard', EXIT_GUARDED); },
  });
  scheduler = createScheduler(buildTasks(logger, runtime, commands, { pollNow: () => scheduler?.runNow('poll'), guardCheck }), { logger });
  scheduler.start();
  keepAlive = setInterval(() => { if (commands.pending()) scheduler.runNow('poll'); }, SPOOL_CHECK_MS);
  return done;
}
