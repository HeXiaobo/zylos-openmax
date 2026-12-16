import { Worker } from 'node:worker_threads';

// The deferred setup's steps run commands with spawnSync (30 s timeout each): run in a worker, they never block the
// module's event loop. A run that has not finished after SETUP_TIMEOUT_MS fails; the worker is terminated, which takes
// effect once a running command returns.
export const SETUP_TIMEOUT_MS = 5 * 60 * 1000;
const WORKER = new URL('./setup-worker.js', import.meta.url);

// Resolves to runPendingSetup's result; its log lines go to logger (info / warn). Rejects when the worker fails, times
// out or `signal` aborts.
export function runSetupInWorker({ env, dataDir, logger, signal = null, timeoutMs = SETUP_TIMEOUT_MS, workerUrl = WORKER }) {
  return new Promise((resolve, reject) => {
    const w = new Worker(workerUrl, { workerData: { env: { ...env }, dataDir } });
    let timer;
    const settle = (fn, v) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      w.removeAllListeners();
      w.on('error', () => {});
      w.terminate().catch(() => {});
      fn(v);
    };
    const onAbort = () => settle(reject, new Error('setup aborted'));
    timer = setTimeout(() => settle(reject, new Error(`setup did not finish within ${timeoutMs / 1000} s`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    w.on('message', (m) => {
      if (m?.log) return void logger[m.log[0] === 'warn' ? 'warn' : 'info'](m.log[1]);
      if (m && 'result' in m) settle(resolve, m.result);
    });
    w.once('error', (err) => settle(reject, err));
    w.once('exit', (code) => settle(reject, new Error(`setup worker exited (${code})`)));
    return undefined;
  });
}
