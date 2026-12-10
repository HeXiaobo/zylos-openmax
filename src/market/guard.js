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
export const GUARD_FILE = 'guard.json';
export const STANDALONE_DATA_REL = path.join('components', COMPONENT_NAME);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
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
  if (fs.existsSync(path.join(zylosDir, '.zylos'))) {
    try {
      const status = await pm2.status(SERVICE_NAME);
      if (status !== null) reasons.push({ code: 'standalone_pm2_process', detail: `pm2 status ${status}` });
    } catch (err) {
      skipped.push({ check: 'standalone_pm2_process', error: String(err?.message || err) });
    }
  }
  const pid = lockHolder(path.join(zylosDir, STANDALONE_DATA_REL));
  if (pid) reasons.push({ code: 'standalone_lock_held', detail: `pid ${pid}` });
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
