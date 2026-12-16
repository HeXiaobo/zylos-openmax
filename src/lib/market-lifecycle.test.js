/**
 * Real-process lifecycle tests for the embedded market module (design v1.3 §10.3).
 *
 * Unlike market-supervisor.test.js (fake fork, fake timers) these fork the real
 * src/market/main.js against a temp data dir and check the state lock on disk:
 *   1. upgrade success: old supervisor stops → lock free → new one starts → one module
 *   2. upgrade failure + rollback: a crashing module, then the real one → one module
 *   3. comm-bridge crash: the parent is SIGKILLed → the child exits on IPC disconnect
 *   4. child SIGKILL → the stale embedded lock is taken over by the restart
 *
 * The data dir holds an override config.json (loadRuntimeConfig), so no openmax
 * config is read. ZYLOS_DIR is a temp dir without .zylos, so the standalone
 * guard skips its pm2 check and finds nothing. bff_url is a dead local port:
 * the module runs and retries, it never reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createMarketSupervisor } from './market-supervisor.js';
import { writeConfig } from '../market/config.js';
import { lockDataDir, lockHolderInfo, LOCK_KIND } from '../market/state.js';
import { readGuard } from '../market/guard.js';
import { VALID_ENV, tmpHome, delay, within } from '../market/test-support/helpers.js';
import { setFakeCoreVersion } from '../market/test-support/fake/zylos.js';

const SUPERVISOR_URL = pathToFileURL(path.join(import.meta.dirname, 'market-supervisor.js')).href;

function sandbox() {
  const home = tmpHome();
  const dataDir = path.join(home, 'market');
  const zylosDir = path.join(home, 'zylos');
  fs.mkdirSync(zylosDir);
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'http://127.0.0.1:9/' }, dataDir);
  const env = { PATH: process.env.PATH, HOME: home, ZYLOS_DIR: zylosDir, OM_MARKETPLACE_CLIENT_HOME: dataDir };
  return { home, dataDir, env };
}

function supervisor(env, opts = {}) {
  const lines = [];
  const sup = createMarketSupervisor({
    env,
    log: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    restartDelayMs: 50,
    stopGraceMs: 3000,
    ...opts,
  });
  sup.lines = lines;
  return sup;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(cond, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = cond();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${ms} ms`);
    await delay(25);
  }
}

// The module holds the lock once its runtime is up; its pid must be the supervisor's child.
async function holdsLock(dataDir, pid, what) {
  const info = await until(() => {
    const h = lockHolderInfo(dataDir);
    return h && h.pid === pid ? h : null;
  }, 10_000, what);
  assert.equal(info.kind, LOCK_KIND);
}

function assertLockFree(dataDir) {
  const release = lockDataDir(dataDir); // throws StateLockedError while a live process holds it
  release();
}

test('upgrade success: old instance stops, lock is free, new instance runs as the only module', async (t) => {
  const { dataDir, env } = sandbox();
  const a = supervisor(env);
  t.after(() => a.stop());
  a.start();
  const pidA = a.status().pid;
  await holdsLock(dataDir, pidA, 'A holds the lock');

  await within(a.stop(), 5000, 'A.stop');
  assert.equal(alive(pidA), false);
  assertLockFree(dataDir);

  const b = supervisor(env);
  t.after(() => b.stop());
  b.start();
  const pidB = b.status().pid;
  await holdsLock(dataDir, pidB, 'B holds the lock');
  assert.notEqual(pidB, pidA);
  assert.equal(a.status().pid, null);

  await within(b.stop(), 5000, 'B.stop');
  assertLockFree(dataDir);
});

test('upgrade failure + rollback: a crashing new module gives up, the restored one runs alone', async (t) => {
  const { home, dataDir, env } = sandbox();
  const a = supervisor(env);
  t.after(() => a.stop());
  a.start();
  await holdsLock(dataDir, a.status().pid, 'A holds the lock');
  await within(a.stop(), 5000, 'A.stop');

  const broken = path.join(home, 'broken-main.js');
  fs.writeFileSync(broken, "console.error('boom'); process.exit(1);\n");
  const b = supervisor(env, { modulePath: broken, maxRestarts: 2 });
  t.after(() => b.stop());
  b.start();
  await until(() => b.status().state === 'gave-up', 10_000, 'B gives up');
  assert.equal(b.status().pid, null);
  assert.ok(b.lines.some((l) => l.includes('[market] boom')));
  assertLockFree(dataDir);
  await b.stop();

  const c = supervisor(env);
  t.after(() => c.stop());
  c.start();
  await holdsLock(dataDir, c.status().pid, 'C holds the lock');
  await within(c.stop(), 5000, 'C.stop');
  assertLockFree(dataDir);
});

test('comm-bridge crash: the module exits on IPC disconnect and the lock can be taken again', async (t) => {
  const { home, dataDir, env } = sandbox();
  const parentScript = path.join(home, 'parent.mjs');
  fs.writeFileSync(parentScript, [
    `import { createMarketSupervisor } from ${JSON.stringify(SUPERVISOR_URL)};`,
    'const sup = createMarketSupervisor({ env: process.env, log: (m) => console.log(m), warn: (m) => console.log(m) });',
    'sup.start();',
    'console.log(`child-pid ${sup.status().pid}`);',
    'setInterval(() => {}, 1 << 30);',
    '',
  ].join('\n'));
  const parent = spawn(process.execPath, [parentScript], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { parent.kill('SIGKILL'); } catch {} });
  let out = '';
  parent.stdout.setEncoding('utf8');
  parent.stdout.on('data', (d) => { out += d; });
  const childPid = Number((await until(() => /child-pid (\d+)/.exec(out), 10_000, 'parent reports child'))[1]);
  t.after(() => { try { process.kill(childPid, 'SIGKILL'); } catch {} });
  await holdsLock(dataDir, childPid, 'child holds the lock');

  parent.kill('SIGKILL');
  await until(() => !alive(childPid), 5000, 'child exits after the parent dies');
  assertLockFree(dataDir);

  const next = supervisor(env);
  t.after(() => next.stop());
  next.start();
  await holdsLock(dataDir, next.status().pid, 'new instance holds the lock');
  await within(next.stop(), 5000, 'next.stop');
});

test('child SIGKILL: the lock it leaves behind is taken over by the restarted module', async (t) => {
  const { dataDir, env } = sandbox();
  const sup = supervisor(env);
  t.after(() => sup.stop());
  sup.start();
  const first = sup.status().pid;
  await holdsLock(dataDir, first, 'first child holds the lock');

  const lockFile = path.join(dataDir, 'state', 'lock');
  process.kill(first, 'SIGKILL');
  await until(() => !alive(first), 5000, 'first child dies');
  assert.equal(fs.existsSync(lockFile), true, 'SIGKILL leaves the lock file');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, first);

  const second = await until(() => { const p = sup.status().pid; return p && p !== first ? p : null; }, 5000, 'restart');
  await holdsLock(dataDir, second, 'restarted child takes over the stale lock');
  await within(sup.stop(), 5000, 'sup.stop');
  assertLockFree(dataDir);
});

// cws-marketplace #158: openmax is upgraded while the standalone om-marketplace-client is installed, then the client is
// removed. The real upgrade hook (hooks/lib/market-setup.js) runs as its own process; the module is the real one under
// the supervisor. PATH is empty so neither pm2 nor the zylos hook sync can be reached from the sandbox (the pm2 check
// is skipped). Without a Core version record, the shard step fails and the pending file stays. After Core 1.1.0 is
// recorded, the next start finishes setup using the manifest.
test('standalone client installed at upgrade, then removed: built-in skills land at once, the guard re-check starts the module, a failed deferred setup is kept and the next start finishes it (cws-marketplace #158)', async (t) => {
  const { dataDir, env: base } = sandbox();
  const env = { ...base, PATH: '' };
  const zylosDir = env.ZYLOS_DIR;
  const components = path.join(zylosDir, '.zylos', 'components.json');
  fs.mkdirSync(path.dirname(components), { recursive: true });
  fs.writeFileSync(components, JSON.stringify({ openmax: { version: '2.41.0' }, 'om-marketplace-client': { version: '0.13.0' } }));
  // Its post-install wrote its config.json (without one the listed component is a refused install's shell, #166).
  fs.mkdirSync(path.join(zylosDir, 'components', 'om-marketplace-client'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, 'components', 'om-marketplace-client', 'config.json'), '{}');

  const hook = path.join(import.meta.dirname, '..', '..', 'hooks', 'lib', 'market-setup.js');
  const r = spawnSync(process.execPath, [hook], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['expert-builder', 'skill-builder']) {
    assert.ok(fs.existsSync(path.join(zylosDir, '.claude', 'skills', name, 'SKILL.md')), `${name} installed by the upgrade hook`);
  }
  assert.match(r.stdout, /standalone om-marketplace-client is present \(standalone_installed\); it is superseded/);
  assert.ok(fs.existsSync(path.join(dataDir, 'setup-pending.json')), 'shards and Dashboard key deferred');

  const sup = supervisor(env, { guardRecheckMs: 300 });
  t.after(() => sup.stop());
  sup.start();
  await until(() => sup.status().state === 'guarded', 10_000, 'module kept off by the guard');
  assert.deepEqual(readGuard(dataDir).reasons.map((x) => x.code), ['standalone_installed']);

  // `zylos remove om-marketplace-client`: its components.json entry goes (its pm2 app and lock are gone too).
  fs.writeFileSync(components, JSON.stringify({ openmax: { version: '2.41.0' } }));
  const pid = await until(() => (sup.status().state === 'running' ? sup.status().pid : null), 10_000, 'guard re-check starts the module');
  await holdsLock(dataDir, pid, 'the re-checked module runs');
  assert.equal(readGuard(dataDir), null, 'guard.json reflects the new check (no block; only the pm2 check skipped)');
  assert.ok(sup.lines.some((l) => /finishing the market setup deferred/.test(l)), sup.lines.join('\n'));
  assert.ok(sup.lines.some((l) => /template shards not set up/.test(l)), 'the shard step was attempted by the module');
  assert.ok(sup.lines.some((l) => /deferred setup not finished \(incomplete\)/.test(l)), sup.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(dataDir, 'setup-pending.json')), true, 'failed deferred setup kept for the next start');
  await within(sup.stop(), 5000, 'sup.stop');

  const skills = path.join(zylosDir, '.claude', 'skills');
  setFakeCoreVersion(zylosDir, '1.1.0');
  fs.symlinkSync(path.join(import.meta.dirname, '..', '..'), path.join(skills, 'openmax'));
  const again = supervisor(env, { guardRecheckMs: 300 });
  t.after(() => again.stop());
  again.start();
  const pid2 = await until(() => (again.status().state === 'running' ? again.status().pid : null), 10_000, 'next start runs the module');
  await holdsLock(dataDir, pid2, 'the restarted module runs');
  await until(() => !fs.existsSync(path.join(dataDir, 'setup-pending.json')), 10_000, 'deferred setup done at the next start');
  assert.ok(again.lines.some((l) => /finishing the market setup deferred/.test(l)), again.lines.join('\n'));
  const manifest = fs.readFileSync(path.join(skills, 'openmax', 'SKILL.md'), 'utf8');
  const shards = manifest.match(/^  session_start_shards:\n((?:    - .*\n)+)/m)?.[1] ?? '';
  for (const n of [1, 2, 3, 4]) {
    assert.match(shards, new RegExp(`name: market-template-${n},.*entry: src/market/shards/session-start-${n}\\.js`));
  }
  assert.equal(fs.existsSync(path.join(zylosDir, '.zylos', 'shards.d')), false);
  await within(again.stop(), 5000, 'again.stop');
});
