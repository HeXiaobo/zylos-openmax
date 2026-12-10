/**
 * Runs the embedded market module (src/market/main.js) as a forked child of
 * comm-bridge (design v1.3 §2.2 / §10.3).
 *
 * - One child at a time. Its stdout/stderr lines go to the comm-bridge log
 *   with a "[market]" prefix.
 * - A crash restarts it after restartDelayMs. Crashes within minUptimeMs of
 *   the start count as unstable; after maxRestarts unstable crashes in a row
 *   it stays down (same limits as the standalone client's pm2 entry:
 *   max_restarts 10, restart_delay 5 s). EXIT_CONFIG (78) never restarts on
 *   its own; retryConfig() starts it again once the config may have changed.
 * - EXIT_GUARDED (75): the module found the standalone om-marketplace-client
 *   (installed, pm2 process or state lock) and stayed off. State 'guarded';
 *   re-forked after guardRecheckMs (10 min) and not counted as unstable.
 * - A fork failure is only logged; the message channel keeps running.
 * - stop(): SIGTERM, then SIGKILL after stopGraceMs (3 s), so comm-bridge
 *   ends inside pm2's 5 s kill_timeout. A lock left by SIGKILL is taken over
 *   by the next start (stale-lock takeover in the module).
 * - requestSync(): asks the child over IPC to run a poll round now; resolves
 *   when the child reports the round finished.
 */

import path from 'path';
import { fork as realFork } from 'child_process';
import { fileURLToPath } from 'url';

export const MARKET_MODULE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'market', 'main.js');
export const EXIT_CONFIG = 78;
// The module found the standalone om-marketplace-client and stayed off; re-checked after guardRecheckMs.
export const EXIT_GUARDED = 75;
export const IPC_SYNC = 'market.sync';
export const IPC_SYNC_DONE = 'market.sync.done';
// Tells the module it runs under this supervisor (IPC sync, exit on disconnect).
export const SUPERVISED_ENV = 'OPENMAX_MARKET_SUPERVISED';

// Never hand credentials to the child through its environment; it reads the openmax config itself.
const ENV_DENY_RE = /COCO_|API_KEY|TOKEN|SECRET|PASSWORD/i;

// True when some enabled org (the ones the market module reads: enabled !==
// false and an org id, which is org_id or else the entry's key, as in
// src/market/openmax-config.js) has a non-empty self.member_id, i.e. the
// module's configuration requirement may now be met.
export function hasSelfMemberId(config) {
  return Object.entries(config?.orgs || {}).some(([key, o]) =>
    o?.enabled !== false && (o?.org_id || key)
    && typeof o?.self?.member_id === 'string' && o.self.member_id.trim() !== '');
}

export function childEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!ENV_DENY_RE.test(k)) out[k] = v;
  return out;
}

export class MarketNotRunningError extends Error {
  constructor(message = 'market module is not running') {
    super(message);
    this.code = 'MARKET_NOT_RUNNING';
  }
}

function lineSink(write) {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trimEnd();
        buf = buf.slice(i + 1);
        if (line) write(line);
      }
    },
    flush() {
      if (buf.trim()) write(buf.trimEnd());
      buf = '';
    },
  };
}

export function createMarketSupervisor({
  fork = realFork,
  modulePath = MARKET_MODULE_PATH,
  env = process.env,
  log = () => {},
  warn = () => {},
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  restartDelayMs = 5000,
  minUptimeMs = 60_000,
  maxRestarts = 10,
  stopGraceMs = 3000,
  guardRecheckMs = 10 * 60_000,
} = {}) {
  let child = null;
  let startedAt = 0;
  let unstable = 0;
  let restartTimer = null;
  let configChanged = null; // reason string set by retryConfig() while a child runs
  let stopping = false;
  let lastExit = null;
  let state = 'idle'; // idle | running | waiting-restart | guarded | gave-up | config-error | stopped
  let nextSyncId = 0;
  const pendingSyncs = new Map(); // id -> { resolve, reject, timer }

  function failPending(err) {
    for (const [id, p] of pendingSyncs) {
      clearTimer(p.timer);
      p.reject(err);
      pendingSyncs.delete(id);
    }
  }

  function onMessage(msg) {
    if (!msg || msg.type !== IPC_SYNC_DONE) return;
    const p = pendingSyncs.get(msg.id);
    if (!p) return;
    pendingSyncs.delete(msg.id);
    clearTimer(p.timer);
    if (msg.ok) p.resolve({ ok: true });
    else p.reject(new Error(msg.error || 'market sync failed'));
  }

  function scheduleRestart(delayMs = restartDelayMs, next = 'waiting-restart') {
    state = next;
    restartTimer = setTimer(() => {
      restartTimer = null;
      if (!stopping) spawn();
    }, delayMs);
    restartTimer?.unref?.();
  }

  function onExit(proc, code, signal) {
    if (child !== proc) return;
    child = null;
    lastExit = { code, signal, at: now() };
    failPending(new MarketNotRunningError('market module exited before the sync finished'));
    if (stopping) return;
    const changed = configChanged;
    configChanged = null;
    if (code === EXIT_CONFIG && changed) {
      unstable = 0;
      log(`market: module exited with a configuration error (${EXIT_CONFIG}), but ${changed}; starting it again`);
      spawn();
      return;
    }
    if (code === EXIT_CONFIG) {
      state = 'config-error';
      warn(`market: module exited with a configuration error (${EXIT_CONFIG}); not restarting`);
      return;
    }
    if (code === EXIT_GUARDED) {
      // Not a crash: the guard ran and said no. Re-check later without counting it as unstable.
      unstable = 0;
      log(`market: module kept off by the standalone-client guard; re-checking in ${Math.round(guardRecheckMs / 1000)} s`);
      scheduleRestart(guardRecheckMs, 'guarded');
      return;
    }
    unstable = now() - startedAt < minUptimeMs ? unstable + 1 : 0;
    if (unstable > maxRestarts) {
      state = 'gave-up';
      warn(`market: module crashed ${unstable} times in a row (code=${code} signal=${signal}); not restarting`);
      return;
    }
    warn(`market: module exited (code=${code} signal=${signal}); restarting in ${restartDelayMs} ms`);
    scheduleRestart();
  }

  function spawn() {
    let proc;
    try {
      proc = fork(modulePath, [], {
        env: { ...childEnv(env), [SUPERVISED_ENV]: '1' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'json',
      });
    } catch (err) {
      state = 'gave-up';
      warn(`market: fork failed: ${err?.message || err}`);
      return;
    }
    child = proc;
    startedAt = now();
    state = 'running';
    const out = lineSink((l) => log(`[market] ${l}`));
    const errOut = lineSink((l) => warn(`[market] ${l}`));
    proc.stdout?.setEncoding?.('utf8');
    proc.stderr?.setEncoding?.('utf8');
    proc.stdout?.on('data', (c) => out.push(c));
    proc.stderr?.on('data', (c) => errOut.push(c));
    proc.on('message', onMessage);
    proc.on('error', (err) => warn(`market: child error: ${err?.message || err}`));
    proc.once('exit', (code, signal) => {
      out.flush();
      errOut.flush();
      onExit(proc, code, signal);
    });
    log(`market: module started (pid ${proc.pid})`);
  }

  return {
    start() {
      if (child || restartTimer || stopping) return;
      unstable = 0;
      spawn();
    },

    // Resolves once the child is gone. Safe to call more than once.
    stop() {
      stopping = true;
      state = 'stopped';
      if (restartTimer) {
        clearTimer(restartTimer);
        restartTimer = null;
      }
      const proc = child;
      if (!proc) return Promise.resolve();
      return new Promise((resolve) => {
        const kill = setTimer(() => {
          warn(`market: module did not stop within ${stopGraceMs} ms; SIGKILL`);
          try { proc.kill('SIGKILL'); } catch {}
        }, stopGraceMs);
        proc.once('exit', () => {
          clearTimer(kill);
          resolve();
        });
        try { proc.kill('SIGTERM'); } catch { clearTimer(kill); resolve(); }
      });
    },

    // Starts the module again after a configuration error once the config may
    // have changed (e.g. self.member_id written back after the first token
    // exchange on a fresh install; #359 R1 P2). No-op in any other state.
    retryConfig(reason = 'configuration changed') {
      if (stopping) return false;
      if (child) {
        // The running child may have read the old config; if it exits with a
        // configuration error, start it again instead of staying down.
        configChanged = reason;
        return false;
      }
      if (state !== 'config-error' || restartTimer) return false;
      log(`market: ${reason}; starting the module again`);
      unstable = 0;
      spawn();
      return true;
    },

    requestSync({ timeoutMs = 60_000 } = {}) {
      if (!child || !child.connected) return Promise.reject(new MarketNotRunningError());
      const id = ++nextSyncId;
      return new Promise((resolve, reject) => {
        const timer = setTimer(() => {
          pendingSyncs.delete(id);
          reject(new Error(`market sync timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer?.unref?.();
        pendingSyncs.set(id, { resolve, reject, timer });
        try {
          child.send({ type: IPC_SYNC, id });
        } catch (err) {
          clearTimer(timer);
          pendingSyncs.delete(id);
          reject(new MarketNotRunningError(`cannot reach the market module: ${err?.message || err}`));
        }
      });
    },

    status() {
      return { state, pid: child?.pid ?? null, unstable_restarts: unstable, last_exit: lastExit };
    },
  };
}
