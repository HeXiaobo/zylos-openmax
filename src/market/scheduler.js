export const POLL_INTERVAL_MS = 5 * 60 * 1000;
export const JITTER_RATIO = 0.2;

// Returns baseMs scaled uniformly into [1 - JITTER_RATIO, 1 + JITTER_RATIO].
export function jittered(baseMs, rand = Math.random) {
  const r = Math.min(Math.max(Number(rand()) || 0, 0), 1);
  return Math.round(baseMs * (1 - JITTER_RATIO + 2 * JITTER_RATIO * r));
}

/**
 * Runs each task once at start, then again after a jittered delay measured
 * from the end of the previous run, so runs of one task never overlap. A run
 * resolving to { minDelayMs } is not rescheduled sooner than that.
 */
export function createScheduler(tasks, {
  rand = Math.random,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger,
} = {}) {
  const timers = new Map();
  const inflight = new Set();
  const running = new Set();
  const again = new Set();
  const nextWaiters = new Map(); // name -> resolvers waiting for the next run to finish
  let stopped = false;

  function settle(list, result) {
    for (const resolve of list) resolve(result);
  }

  function schedule(task, delay) {
    if (stopped) return;
    const t = setTimer(() => run(task), delay);
    t?.unref?.();
    timers.set(task.name, t);
  }

  async function run(task) {
    timers.delete(task.name);
    if (stopped) return;
    running.add(task.name);
    const waiters = nextWaiters.get(task.name) || [];
    nextWaiters.delete(task.name);
    let failure = null;
    const p = Promise.resolve()
      .then(() => task.run())
      .catch((err) => {
        failure = err;
        logger?.error(`${task.name} failed: ${err?.message || err}`);
      });
    inflight.add(p);
    const res = await p;
    inflight.delete(p);
    running.delete(task.name);
    settle(waiters, failure ? { ok: false, error: String(failure?.message || failure) } : { ok: true });
    if (again.delete(task.name)) return schedule(task, 0);
    const min = Number(res?.minDelayMs);
    schedule(task, Math.max(jittered(task.baseMs, rand), Number.isFinite(min) ? min : 0));
  }

  return {
    start() {
      for (const task of tasks) schedule(task, 0);
    },
    // Runs a task now, or right after its current run; the regular cadence resumes from there.
    runNow(name) {
      const task = tasks.find((x) => x.name === name);
      if (!task || stopped) return;
      if (running.has(name)) return void again.add(name);
      clearTimer(timers.get(name));
      schedule(task, 0);
    },
    // Like runNow, but resolves to { ok, error? } once a run that started after this call has finished.
    runAndWait(name) {
      if (stopped) return Promise.resolve({ ok: false, error: 'stopped' });
      if (!tasks.some((x) => x.name === name)) return Promise.resolve({ ok: false, error: `unknown task ${name}` });
      const p = new Promise((resolve) => {
        if (!nextWaiters.has(name)) nextWaiters.set(name, []);
        nextWaiters.get(name).push(resolve);
      });
      this.runNow(name);
      return p;
    },
    async stop() {
      stopped = true;
      for (const list of nextWaiters.values()) settle(list, { ok: false, error: 'stopped' });
      nextWaiters.clear();
      for (const t of timers.values()) clearTimer(t);
      timers.clear();
      await Promise.allSettled([...inflight]);
    },
  };
}
