// Bounded wait for shutdown work. pm2 SIGKILLs the service after
// kill_timeout (5 s, ecosystem.config.cjs); waiting on cleanup with no
// limit lets one stuck HTTP call turn a clean stop into a kill. This waits
// for every promise to settle, or for the deadline, whichever comes first.

export const SHUTDOWN_DEADLINE_MS = 4500;

/**
 * @param {Array<Promise<unknown>>} promises
 * @param {number} [ms]
 * @returns {Promise<{ timedOut: boolean }>}
 */
export function settleWithin(promises, ms = SHUTDOWN_DEADLINE_MS) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  const settled = Promise.allSettled(promises).then(() => ({ timedOut: false }));
  return Promise.race([settled, deadline]).finally(() => clearTimeout(timer));
}
