import fs from 'node:fs';
import path from 'node:path';
import { COMPONENT_NAME } from './config.js';
import { createPm2, SERVICE_NAME } from './service.js';
import { verifiedLockHolder, writeJsonAtomic } from './state.js';

// The module and a standalone om-marketplace-client must never run for the same agent: both would pull and run the
// same install orders. Before the module starts it checks for the standalone client; any sign of it keeps the module
// off and the reasons are kept in <dataDir>/guard.json for `market status`.
//
// Reason codes:
//   standalone_installed     <zylos>/.zylos/components.json lists om-marketplace-client
//   standalone_pm2_process   pm2 knows the app zylos-om-marketplace-client (any status)
//   standalone_lock_held     a live process holds the standalone client's state lock
//   guard_check_failed       the check itself threw; treated as blocked (fail-closed), see guardFailure
//
// Two states of om-marketplace-client 0.13.1 are not the standalone client (cws-marketplace#166), as long as no pm2
// process of it may be running (only stopped or errored, or none) and no live process holds its state lock:
//   - a shell: its post-install refuses to install next to openmax's built-in Market client and exits before it writes
//     <zylos>/components/om-marketplace-client/config.json, but zylos may still list the component;
//   - yielded: an installed client that found the built-in module's lock held exits 78 and leaves YIELD_FILE
//     ({"yielded_to": "openmax-builtin", version, at, reason}) next to its config.json; it removes it when it starts
//     normally. An unreadable marker, or one naming anything else, does not count.
// Then standalone_installed and a stopped pm2 process are not reasons. A running pm2 process or a held lock always
// blocks, with every reason found.
export const GUARD_FILE = 'guard.json';
export const STANDALONE_DATA_REL = path.join('components', COMPONENT_NAME);
export const YIELD_FILE = 'yielded.json';
// pm2 statuses of an app that is not running.
const PM2_NOT_RUNNING = new Set(['stopped', 'errored']);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function yieldedToBuiltin(dataDir) {
  const data = readJson(path.join(dataDir, YIELD_FILE));
  return Boolean(data && typeof data === 'object' && data.yielded_to === 'openmax-builtin');
}

function listedInComponents(zylosDir) {
  const data = readJson(path.join(zylosDir, '.zylos', 'components.json'));
  return Boolean(data && typeof data === 'object' && Object.hasOwn(data, COMPONENT_NAME));
}

// Returns { blocked, reasons: [{ code, detail? }], skipped: [{ check, error }] }. A check that cannot run (pm2
// missing or failing) is skipped, never treated as blocking. The pm2 check only runs inside a zylos install
// (<zylos>/.zylos exists): outside one nothing could have started the standalone app under pm2.
export async function checkStandaloneGuard({
  zylosDir,
  pm2 = createPm2(),
  lockHolder = verifiedLockHolder,
} = {}) {
  const reasons = [];
  const skipped = [];
  if (listedInComponents(zylosDir)) reasons.push({ code: 'standalone_installed' });
  let running = false;
  if (fs.existsSync(path.join(zylosDir, '.zylos'))) {
    try {
      const status = await pm2.status(SERVICE_NAME);
      if (status !== null) reasons.push({ code: 'standalone_pm2_process', detail: `pm2 status ${status}` });
      running = status !== null && !PM2_NOT_RUNNING.has(status);
    } catch (err) {
      skipped.push({ check: 'standalone_pm2_process', error: String(err?.message || err) });
    }
  }
  const dataDir = path.join(zylosDir, STANDALONE_DATA_REL);
  const pid = lockHolder(dataDir);
  if (pid) reasons.push({ code: 'standalone_lock_held', detail: `pid ${pid}` });
  else if (!running && (!fs.existsSync(path.join(dataDir, 'config.json')) || yieldedToBuiltin(dataDir))) reasons.length = 0;
  return { blocked: reasons.length > 0, reasons, skipped };
}

// The result used when checkStandaloneGuard itself throws: the module and the CLI write commands treat it as a
// tripped guard (fail-closed). The module's 10-minute re-check (exit 75) recovers on its own once the check runs again.
export function guardFailure(err) {
  return { blocked: true, reasons: [{ code: 'guard_check_failed', detail: String(err?.message || err) }], skipped: [] };
}

// Keeps <dataDir>/guard.json in step with the last check (0600). Written while blocked, and also while clear but with
// a skipped check (reasons empty, skipped listed), so `status` can show the degraded check; removed when clear and
// complete. The first-seen time of a block survives re-checks with the same reason codes.
export function recordGuard(dataDir, result, { now = () => new Date() } = {}) {
  const file = path.join(dataDir, GUARD_FILE);
  const skipped = result.skipped ?? [];
  if (!result.blocked && skipped.length === 0) {
    try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return null;
  }
  const at = now().toISOString();
  let record;
  if (result.blocked) {
    const codes = result.reasons.map((r) => r.code).join(',');
    const prev = readGuard(dataDir);
    const since = prev && prev.reasons.map((r) => r.code).join(',') === codes ? prev.since : at;
    record = { reasons: result.reasons, since, checked_at: at };
  } else {
    record = { reasons: [], checked_at: at };
  }
  if (skipped.length) record.skipped = skipped;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(file, record);
  return record;
}

function readGuardRecord(dataDir) {
  const data = readJson(path.join(dataDir, GUARD_FILE));
  return data && Array.isArray(data.reasons) ? data : null;
}

// The recorded block, or null when the last check did not block.
export function readGuard(dataDir) {
  const data = readGuardRecord(dataDir);
  return data && data.reasons.length > 0 ? data : null;
}

// Checks the last guard run skipped ([{ check, error }]), with when it ran; null when none were skipped.
export function readGuardSkipped(dataDir) {
  const data = readGuardRecord(dataDir);
  return data && Array.isArray(data.skipped) && data.skipped.length ? { skipped: data.skipped, checked_at: data.checked_at ?? null } : null;
}

export function describeGuard(record) {
  return record.reasons.map((r) => (r.detail ? `${r.code} (${r.detail})` : r.code)).join(', ');
}
