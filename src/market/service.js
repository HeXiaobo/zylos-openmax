import { execFile } from 'node:child_process';

// The pm2 app name of the standalone om-marketplace-client component. The embedded module runs inside zylos-openmax;
// guard.js uses this name to detect a standalone client that is still installed.
export const SERVICE_NAME = 'zylos-om-marketplace-client';
const PM2_TIMEOUT_MS = 30 * 1000;

// pm2 through its CLI. status(name) is the app's pm2 status (online, stopped, errored, ...) or null when pm2 does not
// know it.
export function createPm2({ run = execFile, bin = 'pm2' } = {}) {
  const call = (args) => new Promise((resolve, reject) => {
    run(bin, args, { timeout: PM2_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`pm2 ${args[0]} failed: ${String(stderr ?? '').trim().split('\n').at(-1) || err.message}`));
      return resolve(String(stdout ?? ''));
    });
  });
  return {
    async status(name) {
      const out = await call(['jlist']);
      const start = out.indexOf('[');
      let list;
      try { list = JSON.parse(out.slice(start)); } catch { throw new Error('pm2 jlist output unreadable'); }
      if (start < 0 || !Array.isArray(list)) throw new Error('pm2 jlist output unreadable');
      return list.find((p) => p?.name === name)?.pm2_env?.status ?? null;
    },
  };
}
