import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mode, tmpHome } from './test-support/helpers.js';
import { GUARD_FILE, STANDALONE_DATA_REL, checkStandaloneGuard, describeGuard, guardFailure, readGuard, readGuardSkipped, recordGuard } from './guard.js';
import { COMPONENT_NAME } from './config.js';

function zylosDir({ components } = {}) {
  const dir = path.join(tmpHome(), 'zylos');
  fs.mkdirSync(path.join(dir, '.zylos'), { recursive: true });
  if (components) fs.writeFileSync(path.join(dir, '.zylos', 'components.json'), JSON.stringify(components));
  return dir;
}
const pm2With = (status) => ({ calls: [], async status(name) { this.calls.push(name); return status; } });
const noLock = () => null;

test('a clean zylos install is not blocked', async () => {
  const pm2 = pm2With(null);
  const r = await checkStandaloneGuard({ zylosDir: zylosDir({ components: { openmax: {} } }), pm2, lockHolder: noLock });
  assert.deepEqual(r, { blocked: false, reasons: [], skipped: [] });
  assert.deepEqual(pm2.calls, ['zylos-om-marketplace-client']);
});

test('each sign of the standalone client blocks, with its own reason code', async () => {
  const dir = zylosDir({ components: { [COMPONENT_NAME]: { version: '1.0.0' } } });
  const seen = [];
  const r = await checkStandaloneGuard({
    zylosDir: dir,
    pm2: pm2With('stopped'),
    lockHolder: (d) => { seen.push(d); return 4242; },
  });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.reasons, [
    { code: 'standalone_installed' },
    { code: 'standalone_pm2_process', detail: 'pm2 status stopped' },
    { code: 'standalone_lock_held', detail: 'pid 4242' },
  ]);
  assert.deepEqual(seen, [path.join(dir, STANDALONE_DATA_REL)]);
  assert.equal(describeGuard(r), 'standalone_installed, standalone_pm2_process (pm2 status stopped), standalone_lock_held (pid 4242)');
});

test('a pm2 failure skips that check instead of blocking', async () => {
  const pm2 = { async status() { throw new Error('pm2: command not found'); } };
  const r = await checkStandaloneGuard({ zylosDir: zylosDir(), pm2, lockHolder: noLock });
  assert.equal(r.blocked, false);
  assert.deepEqual(r.skipped, [{ check: 'standalone_pm2_process', error: 'pm2: command not found' }]);
});

test('outside a zylos install pm2 is not asked; unreadable components.json is not a reason', async () => {
  const dir = path.join(tmpHome(), 'plain');
  fs.mkdirSync(dir);
  const pm2 = pm2With('online');
  const r = await checkStandaloneGuard({ zylosDir: dir, pm2, lockHolder: noLock });
  assert.equal(r.blocked, false);
  assert.deepEqual(pm2.calls, []);

  const bad = zylosDir();
  fs.writeFileSync(path.join(bad, '.zylos', 'components.json'), '{');
  assert.equal((await checkStandaloneGuard({ zylosDir: bad, pm2: pm2With(null), lockHolder: noLock })).blocked, false);
});

test('recordGuard writes guard.json 0600 while blocked, keeps since for the same codes, removes it when clear', () => {
  const dataDir = path.join(tmpHome(), 'd');
  let t = Date.parse('2026-12-04T10:00:00Z');
  const now = () => new Date(t);
  const blocked = (...codes) => ({ blocked: true, reasons: codes.map((code) => ({ code })), skipped: [] });

  const first = recordGuard(dataDir, blocked('standalone_installed'), { now });
  assert.equal(first.since, '2026-12-04T10:00:00.000Z');
  assert.equal(mode(path.join(dataDir, GUARD_FILE)), 0o600);
  assert.deepEqual(readGuard(dataDir), first);

  t += 60000;
  const again = recordGuard(dataDir, blocked('standalone_installed'), { now });
  assert.equal(again.since, '2026-12-04T10:00:00.000Z');
  assert.equal(again.checked_at, '2026-12-04T10:01:00.000Z');

  t += 60000;
  const changed = recordGuard(dataDir, blocked('standalone_installed', 'standalone_lock_held'), { now });
  assert.equal(changed.since, '2026-12-04T10:02:00.000Z');

  assert.equal(recordGuard(dataDir, { blocked: false, reasons: [], skipped: [] }, { now }), null);
  assert.equal(fs.existsSync(path.join(dataDir, GUARD_FILE)), false);
  assert.equal(readGuard(dataDir), null);
  assert.equal(recordGuard(dataDir, { blocked: false, reasons: [], skipped: [] }, { now }), null, 'clearing twice is fine');
});

test('recordGuard keeps a clear-but-skipped check on record for status; a complete clear check removes it', () => {
  const dataDir = path.join(tmpHome(), 'd');
  const now = () => new Date('2026-12-05T01:00:00Z');
  const skipped = [{ check: 'standalone_pm2_process', error: 'no pm2' }];
  const rec = recordGuard(dataDir, { blocked: false, reasons: [], skipped }, { now });
  assert.deepEqual(rec, { reasons: [], checked_at: '2026-12-05T01:00:00.000Z', skipped });
  assert.equal(mode(path.join(dataDir, GUARD_FILE)), 0o600);
  assert.equal(readGuard(dataDir), null, 'a skipped check alone is not a block');
  assert.deepEqual(readGuardSkipped(dataDir), { skipped, checked_at: '2026-12-05T01:00:00.000Z' });

  const blocked = recordGuard(dataDir, { blocked: true, reasons: [{ code: 'standalone_installed' }], skipped }, { now });
  assert.deepEqual(readGuard(dataDir), blocked);
  assert.deepEqual(readGuardSkipped(dataDir).skipped, skipped);

  assert.equal(recordGuard(dataDir, { blocked: false, reasons: [], skipped: [] }, { now }), null);
  assert.equal(fs.existsSync(path.join(dataDir, GUARD_FILE)), false);
  assert.equal(readGuardSkipped(dataDir), null);
});

test('guardFailure is a blocking result with the guard_check_failed code', () => {
  assert.deepEqual(guardFailure(new Error('boom')), { blocked: true, reasons: [{ code: 'guard_check_failed', detail: 'boom' }], skipped: [] });
  assert.equal(guardFailure('plain').reasons[0].detail, 'plain');
  assert.equal(describeGuard(guardFailure(new Error('x'))), 'guard_check_failed (x)');
});
