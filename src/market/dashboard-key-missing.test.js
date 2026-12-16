// cws-marketplace #174: openmax set up on zylos-core 0.9.x gets no Dashboard key ('legacy') and nothing pending; Core's
// own upgrade to 1.x runs no component hook. The market module's start records the missing key as a deferred setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VALID_ENV, tmpHome } from './test-support/helpers.js';
import { fakeZylos } from './test-support/fake/zylos.js';
import { DASHBOARD_KEY_MISSING, finishPendingSetup, main, markMissingDashboardKey } from './app.js';
import { EXIT_CONFIG, SETUP_PENDING_FILE, writeConfig } from './config.js';
import { keyFile, readKey, writeKey } from './dashboard.js';
import { zylosConfigFile } from './zylos-mode.js';
import { apiKeyScript } from './hooks/lib/dashboard-key.js';

const KEY = 'zylos_ak_TESTKEY174000000abcdef'; // gitleaks:allow (fake test fixture)
const T0 = Date.parse('2026-12-16T06:41:01Z');
const MIN = 60_000;

function memLogger() {
  const lines = [];
  return { lines, info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]), error: (m) => lines.push(['error', m]), debug: () => {} };
}

// A zylos dir as after Core's self-upgrade 0.9.x → 1.x: .zylos/config.json has session_mode (or none: 'none' writes a
// config without it, null writes no config); the openmax data dir has no dashboard-key.json.
function upgradedHost({ sessionMode = 'multi', version = '1.1.0' } = {}) {
  const zylosDir = fakeZylos({ version, registry: false });
  if (sessionMode !== null) {
    fs.mkdirSync(path.dirname(zylosConfigFile(zylosDir)), { recursive: true });
    fs.writeFileSync(zylosConfigFile(zylosDir), JSON.stringify(sessionMode === 'none' ? { runtime: 'claude' } : { runtime: 'claude', session_mode: sessionMode }));
  }
  const dataDir = path.join(zylosDir, 'components', 'openmax', 'market');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const file = path.join(dataDir, SETUP_PENDING_FILE);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { zylosDir, dataDir, file, read };
}

const mark = (h, o = {}) => markMissingDashboardKey({ dataDir: h.dataDir, zylosDir: h.zylosDir, logger: o.logger ?? memLogger(), sandboxed: false, now: () => T0, ...o });

test('on 1.x (single / multi) without a Dashboard key, the start records it as a deferred setup (cws-marketplace #174)', () => {
  for (const sessionMode of ['multi', 'single']) {
    const h = upgradedHost({ sessionMode });
    const logger = memLogger();
    assert.equal(mark(h, { logger }), true, sessionMode);
    assert.deepEqual(h.read(), { reason: DASHBOARD_KEY_MISSING, at: new Date(T0).toISOString() });
    assert.equal(DASHBOARD_KEY_MISSING, 'dashboard_key_missing');
    assert.ok(logger.lines.some(([l, m]) => l === 'warn' && /no Dashboard API key on zylos-core 1\.x/.test(m)), JSON.stringify(logger.lines));
  }
});

test('nothing is recorded with a usable key, on legacy / unreadable mode, or in the sandbox (cws-marketplace #174)', () => {
  const keyed = upgradedHost();
  writeKey(keyed.dataDir, KEY);
  assert.equal(mark(keyed), false);
  assert.equal(fs.existsSync(keyed.file), false, 'a usable key');
  for (const sessionMode of ['none', null, 'bogus']) {
    const h = upgradedHost({ sessionMode });
    assert.equal(mark(h), false, String(sessionMode));
    assert.equal(fs.existsSync(h.file), false, `session mode ${sessionMode}`);
  }
  const sandbox = upgradedHost();
  assert.equal(mark(sandbox, { sandboxed: true }), false);
  assert.equal(fs.existsSync(sandbox.file), false, 'sandbox: the host gateway stands in for the key');
});

test('an existing pending file is left as it is: no restart starts a failing or given-up key setup over (cws-marketplace #174)', () => {
  for (const rec of [
    { reason: 'standalone-client', guard: ['standalone_installed'] },
    { reason: DASHBOARD_KEY_MISSING, first_attempt_at: new Date(T0 - 60 * MIN).toISOString(), attempts: 4, last_result: 'incomplete', next_attempt_at: new Date(T0 + 10 * MIN).toISOString(), given_up_at: null },
    { reason: DASHBOARD_KEY_MISSING, first_attempt_at: new Date(T0 - 25 * 60 * MIN).toISOString(), attempts: 52, given_up_at: new Date(T0 - 60 * MIN).toISOString(), next_attempt_at: null },
  ]) {
    const h = upgradedHost();
    fs.writeFileSync(h.file, JSON.stringify(rec));
    const before = fs.readFileSync(h.file, 'utf8');
    assert.equal(mark(h), false);
    assert.equal(fs.readFileSync(h.file, 'utf8'), before);
  }
});

// Runs main against host h until it reaches pendingSetup (which throws a sentinel there), so the module itself never
// starts. Returns what the pending file held when pendingSetup was called.
async function mainUntilPendingSetup(h, { sandboxed = false } = {}) {
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, h.dataDir);
  const sentinel = new Error('pending setup reached');
  let seen;
  const pendingSetup = async () => { seen = fs.existsSync(h.file) ? h.read() : null; throw sentinel; };
  const guard = async () => ({ blocked: false, reasons: [], skipped: [] });
  await assert.rejects(main({ dataDir: h.dataDir, zylosDir: h.zylosDir, guard, pendingSetup, sandboxed }), (err) => err === sentinel);
  return seen;
}

test('main records the missing key before it finishes the pending setup, so that setup issues the key (cws-marketplace #174)', async () => {
  const h = upgradedHost();
  assert.equal((await mainUntilPendingSetup(h))?.reason, DASHBOARD_KEY_MISSING);
  const keyed = upgradedHost();
  writeKey(keyed.dataDir, KEY);
  assert.equal(await mainUntilPendingSetup(keyed), null);
  assert.equal(await mainUntilPendingSetup(upgradedHost(), { sandboxed: true }), null);
  assert.equal(await mainUntilPendingSetup(upgradedHost({ sessionMode: 'none' })), null);
});

test('main with market.mode "off" records nothing (cws-marketplace #174)', async () => {
  const h = upgradedHost();
  fs.writeFileSync(path.join(h.zylosDir, 'components', 'openmax', 'config.json'), JSON.stringify({
    server: { bff_url: 'https://127.0.0.1:9' },
    agent: { api_key: VALID_ENV.COCO_API_KEY, identity_id: VALID_ENV.COCO_IDENTITY_ID },
    orgs: { [VALID_ENV.COCO_ORG_ID]: { org_id: VALID_ENV.COCO_ORG_ID, self: { member_id: VALID_ENV.COCO_MEMBER_ID } } },
    market: { mode: 'off' },
  }), { mode: 0o600 });
  const pendingSetup = async () => assert.fail('pendingSetup with market.mode off');
  assert.equal(await main({ dataDir: h.dataDir, zylosDir: h.zylosDir, guard: async () => assert.fail('guard'), pendingSetup, sandboxed: false }), EXIT_CONFIG);
  assert.equal(fs.existsSync(h.file), false);
});

// The key setup end to end with the real hook code in the setup worker: a `zylos` on PATH answers the Core version and
// the Dashboard's api-key.js (run by node) issues a key, or fails while `fail` exists.
function withKeyTools(h, { coreVersion = '1.1.2' } = {}) {
  const bin = path.join(tmpHome(), 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'zylos'), `#!/bin/sh\necho ${coreVersion}\n`, { mode: 0o755 });
  const script = apiKeyScript(h.zylosDir);
  const fail = path.join(path.dirname(script), 'fail');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `import fs from 'node:fs';
if (process.argv[2] === 'revoke') process.exit(1);
if (fs.existsSync(${JSON.stringify(fail)})) { process.stderr.write('Database not found\\n'); process.exit(1); }
process.stdout.write('API key created: x\\nKey: ${KEY}\\nStore this key securely.\\n');
`);
  fs.writeFileSync(path.join(path.dirname(script), 'package.json'), JSON.stringify({ type: 'module' }));
  return { env: { HOME: path.dirname(h.zylosDir), ZYLOS_DIR: h.zylosDir, PATH: `${bin}:/usr/bin:/bin` }, fail };
}

test('the recorded key setup issues dashboard-key.json in the setup worker and removes the pending file (cws-marketplace #174)', { timeout: 30_000 }, async () => {
  const h = upgradedHost();
  const { env } = withKeyTools(h);
  const logger = memLogger();
  assert.equal(mark(h, { logger }), true);
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env, now: () => T0 }), 'done');
  assert.equal(fs.existsSync(h.file), false);
  assert.equal(readKey(h.dataDir)?.key, KEY);
  assert.equal(fs.statSync(keyFile(h.dataDir)).mode & 0o777, 0o600);
  assert.ok(logger.lines.some(([, m]) => /no Dashboard API key on zylos-core 1\.x; finishing the market setup to issue it/.test(m)), JSON.stringify(logger.lines));
  assert.ok(!logger.lines.some(([, m]) => m.includes(KEY)), 'the key is never logged');
  assert.equal(mark(h), false, 'the next start finds the key');
});

test('a key setup that keeps failing follows the existing retry window: a restart neither rewrites nor restarts it (cws-marketplace #174)', { timeout: 30_000 }, async () => {
  const h = upgradedHost();
  const { env, fail } = withKeyTools(h);
  fs.writeFileSync(fail, '');
  const logger = memLogger();
  assert.equal(mark(h), true);
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env, now: () => T0 }), 'incomplete');
  const rec = h.read();
  assert.equal(rec.reason, DASHBOARD_KEY_MISSING);
  assert.equal(rec.attempts, 1);
  assert.equal(rec.next_attempt_at, new Date(T0 + MIN).toISOString());
  // A restart 30 s later: the record (and its window) stays, and the retry is not due yet.
  assert.equal(mark(h, { now: () => T0 + 30_000 }), false);
  assert.deepEqual(h.read(), rec);
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env, retry: true, now: () => T0 + 30_000 }), 'waiting');
  // 24 h after the first try it is given up, and a restart does not start it over.
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env, now: () => T0 + 24 * 60 * MIN }), 'given_up');
  const givenUp = fs.readFileSync(h.file, 'utf8');
  assert.equal(mark(h, { now: () => T0 + 25 * 60 * MIN }), false);
  assert.equal(fs.readFileSync(h.file, 'utf8'), givenUp);
  assert.equal(readKey(h.dataDir), null);
  // Fixed by hand (node hooks/lib/market-setup.js removes the file once the key is issued): nothing more to record.
  fs.unlinkSync(fail);
  fs.unlinkSync(h.file);
  writeKey(h.dataDir, KEY);
  assert.equal(mark(h), false);
});

test('a Core version the service cannot read (no `zylos` on its PATH) keeps the key setup in the retry window (cws-marketplace #174)', { timeout: 30_000 }, async () => {
  const h = upgradedHost();
  const { env } = withKeyTools(h);
  const noZylos = { ...env, PATH: path.join(tmpHome(), 'empty-bin') };
  const logger = memLogger();
  assert.equal(mark(h), true);
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env: noZylos, now: () => T0 }), 'incomplete');
  assert.equal(h.read().attempts, 1);
  assert.equal(h.read().next_attempt_at, new Date(T0 + MIN).toISOString());
  assert.ok(logger.lines.some(([, m]) => /version unknown/.test(m)), JSON.stringify(logger.lines));
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env: noZylos, retry: true, now: () => T0 + MIN }), 'incomplete');
  assert.equal(h.read().attempts, 2);
  // Once `zylos` is found the next retry issues the key.
  assert.equal(await finishPendingSetup({ dataDir: h.dataDir, logger, env, retry: true, now: () => T0 + 3 * MIN }), 'done');
  assert.equal(readKey(h.dataDir)?.key, KEY);
  assert.equal(fs.existsSync(h.file), false);
});
