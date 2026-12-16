import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { FAKE_KEY, VALID_ENV, baseEnv, tmpHome } from './test-support/helpers.js';
import { startFakeMarket } from './test-support/fake/market.js';
import { fakeZylos, seedLegacyDeclarations, writeSlotHooks } from './test-support/fake/zylos.js';
import { AGENT, ORG, U } from './test-support/fake/pull.js';
import { loadConfig, writeConfig } from './config.js';
import { StateLockedError, openState, processStartId, setLockHooks, writeJsonAtomic } from './state.js';
import { declaration, readSlots, shardName, shardsDir, staleDeclaration, writeSlots } from './shards.js';
import { dropUninstalledRecords, preUninstall, whenUnlocked } from './hooks/lib/uninstall.js';
import { apiKeyScript } from './hooks/lib/dashboard-key.js';
import { keyFile, writeKey } from './dashboard.js';

const ADOPTION = U(20);
const C10 = `/api/v1/orgs/${ORG}/agents/${AGENT}/reconcile`;
const VID = U(2);
const markedSkill = (dir, skillId = U(1)) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.market-managed'), JSON.stringify({ skill_id: skillId, version_no: 1, package_sha256: 'a'.repeat(64) }));
};
const QDIR = (dataDir, name = `1-${VID}`) => path.join(dataDir, 'quarantine', 'market--demo', name);
const declarations = (zylosDir) => fs.readdirSync(shardsDir(zylosDir)).filter((n) => n.startsWith('market-template-'));

async function setup(t, c10) {
  const fake = await startFakeMarket({ apiKey: FAKE_KEY, memberId: AGENT });
  t.after(fake.close);
  fake.script('POST', C10, c10);
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: fake.url }, dataDir);
  const zylosDir = fakeZylos();
  seedLegacyDeclarations(zylosDir);
  fs.writeFileSync(path.join(shardsDir(zylosDir), 'other.json'), '{}');
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  markedSkill(path.join(skillsDir, 'market--demo'));
  fs.mkdirSync(path.join(skillsDir, 'market--manual'));
  fs.mkdirSync(path.join(dataDir, 'templates', ADOPTION), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'templates', ADOPTION, 'inject.md'), 'x');
  writeSlots(dataDir, { 1: { adoption_id: ADOPTION, inject_sha256: 'b'.repeat(64) } });
  const state = openState(dataDir, { bffUrl: loadConfig(dataDir).bff_url, orgId: ORG, memberId: AGENT });
  state.write('adoptions', { [ADOPTION]: { adoption_id: ADOPTION, org_id: ORG, state: 'active' } });
  state.write('installs', { [U(1)]: { org_id: ORG, slug: 'demo', skill_version_id: VID, version_no: 1, package_sha256: 'a'.repeat(64), state: 'enabled' } });
  return { fake, dataDir, zylosDir, skillsDir, state };
}

test('pre-uninstall waits for the stopped service, quarantines market content, drops the declarations and reports', async (t) => {
  const s = await setup(t, (req) => ({ status: 200, json: { results: req.json.items.map((_, index) => ({ index, outcome: 'recorded' })) } }));
  markedSkill(path.join(s.skillsDir, 'market--foreign'), U(3));
  fs.symlinkSync(path.join(s.skillsDir, 'market--foreign'), path.join(s.skillsDir, 'market--link'));
  fs.mkdirSync(QDIR(s.dataDir), { recursive: true });
  fs.writeFileSync(path.join(QDIR(s.dataDir), 'earlier'), 'kept');
  const calls = [];
  const lines = [];
  const ok = await preUninstall({
    env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: (l) => lines.push(l),
    stop: () => { calls.push('stop'); setTimeout(() => s.state.close(), 300); },
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, ['stop']);
  assert.ok(!fs.existsSync(path.join(s.skillsDir, 'market--demo')));
  assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--manual')), 'unmarked directory left alone');
  assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--foreign')), 'a marker of a skill not in the inventory is left alone');
  assert.ok(fs.lstatSync(path.join(s.skillsDir, 'market--link')).isSymbolicLink(), 'a link is left alone');
  assert.equal(fs.readFileSync(path.join(QDIR(s.dataDir), 'earlier'), 'utf8'), 'kept', 'an earlier quarantined copy is not replaced');
  assert.ok(fs.existsSync(path.join(QDIR(s.dataDir, `1-${VID}.2`), '.market-managed')));
  assert.ok(fs.existsSync(path.join(s.dataDir, 'quarantine', ADOPTION, 'inject.md')));
  assert.ok(Object.values(readSlots(s.dataDir)).every((v) => v === null));
  assert.deepEqual(fs.readdirSync(shardsDir(s.zylosDir)), ['other.json']);
  assert.deepEqual(s.fake.market().filter((r) => r.path === C10).map((r) => r.json), [{ items: [{ kind: 'client_uninstalled' }] }]);
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'state', 'lock')), 'lock released');
  const st = openState(s.dataDir, { bffUrl: loadConfig(s.dataDir).bff_url, orgId: ORG, memberId: AGENT });
  assert.equal(st.read('adoptions', {})[ADOPTION].state, 'quarantined');
  st.close();
});

test('pre-uninstall bounds the report and leaves content in place while the lock stays held', async (t) => {
  const s = await setup(t, { status: 200, delayMs: 5000, json: { results: [] } });
  s.state.close();
  const started = Date.now();
  const opts = { env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: () => {}, stop: () => {}, reportTimeoutMs: 300 };
  assert.equal(await preUninstall(opts), true);
  assert.ok(Date.now() - started < 3000, 'report abandoned after its timeout');

  const again = await setup(t, { status: 200, json: { results: [] } });
  const held = { ...opts, dataDir: again.dataDir, zylosDir: again.zylosDir, lockWaitMs: 200 };
  assert.equal(await preUninstall(held), false);
  assert.ok(fs.existsSync(path.join(again.skillsDir, 'market--demo')));
  assert.deepEqual(declarations(again.zylosDir), [], 'declarations go even when the lock is unavailable');
  again.state.close();
});

test('a failed client_uninstalled report does not block the uninstall', async (t) => {
  const s = await setup(t, { status: 500, json: { error: 'boom' } });
  s.state.close();
  const lines = [];
  const ok = await preUninstall({ env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: (l) => lines.push(l), stop: () => {} });
  assert.equal(ok, true);
  assert.ok(!fs.existsSync(path.join(s.skillsDir, 'market--demo')));
  assert.ok(fs.existsSync(path.join(QDIR(s.dataDir), '.market-managed')), 'the skill is still quarantined');
  assert.ok(fs.existsSync(path.join(s.dataDir, 'quarantine', ADOPTION, 'inject.md')), 'the template is still quarantined');
  assert.ok(lines.some((l) => /client_uninstalled not reported/.test(l)), 'the failure is only logged');
});

test('pre-uninstall revokes the Dashboard API key after stopping the service and removes its file', async (t) => {
  const s = await setup(t, (req) => ({ status: 200, json: { results: req.json.items.map((_, index) => ({ index, outcome: 'recorded' })) } }));
  s.state.close();
  writeKey(s.dataDir, 'zylos_ak_TESTKEY0123456789abcdef'); // gitleaks:allow (fake test fixture)
  fs.mkdirSync(path.dirname(apiKeyScript(s.zylosDir)), { recursive: true });
  fs.writeFileSync(apiKeyScript(s.zylosDir), '');
  const calls = [];
  const run = (file, args) => { calls.push(args.slice(1)); return { status: 0, stdout: '', stderr: '' }; };
  const ok = await preUninstall({
    env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: () => {}, stop: () => calls.push('stop'), run,
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, ['stop', ['revoke', 'openmax-market']]);
  assert.equal(fs.existsSync(keyFile(s.dataDir)), false);
});

test('pre-uninstall works without a usable config: skills are quarantined by marker, links are not moved', async () => {
  const home = tmpHome();
  const dataDir = path.join(home, 'd');
  const zylosDir = path.join(home, 'zylos');
  fs.mkdirSync(dataDir, { recursive: true });
  markedSkill(path.join(zylosDir, '.claude', 'skills', 'market--demo'));
  markedSkill(path.join(home, 'elsewhere'), U(4));
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(zylosDir, '.claude', 'skills', 'market--alias'));
  const logs = [];
  const run = () => ({ status: 0, stdout: '', stderr: '' });
  const call = () => preUninstall({
    env: baseEnv(dataDir), dataDir, zylosDir, log: (l) => logs.push(l), stop: () => logs.push('stop'), run,
  });
  assert.equal(await call(), true);
  assert.equal(logs[0], 'stop');
  assert.ok(fs.existsSync(path.join(QDIR(dataDir, '1-unrecorded'), '.market-managed')));
  assert.ok(fs.lstatSync(path.join(zylosDir, '.claude', 'skills', 'market--alias')).isSymbolicLink(), 'a link is not moved');
  assert.ok(logs.some((l) => /no usable config/.test(l)));
  writeJsonAtomic(path.join(dataDir, 'config.json'), { broken: true });
  assert.equal(await call(), true);
});

const opts = (s, extra = {}) => ({
  env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: () => {}, stop: () => {}, reportTimeoutMs: 300, ...extra,
});
const recordAll = (req) => ({ status: 200, json: { results: req.json.items.map((_, index) => ({ index, outcome: 'recorded' })) } });

test('a corrupt adoptions file still removes the declarations and quarantines skills', async (t) => {
  const s = await setup(t, recordAll);
  fs.writeFileSync(path.join(s.state.dir, 'adoptions.json'), '{broken');
  s.state.close();
  assert.equal(await preUninstall(opts(s)), true);
  assert.deepEqual(declarations(s.zylosDir), []);
  assert.ok(fs.existsSync(path.join(QDIR(s.dataDir), '.market-managed')));
});

test('an edited declaration is not removed', async (t) => {
  const s = await setup(t, recordAll);
  s.state.close();
  const file = path.join(shardsDir(s.zylosDir), `${shardName(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...declaration(2), order: 1 }));
  await preUninstall(opts(s));
  assert.deepEqual(declarations(s.zylosDir), [`${shardName(2)}.json`]);
});

test('sandbox pre-uninstall leaves legacy declarations for Core host cleanup', async () => {
  const zylosDir = fakeZylos({ version: '1.1.0' });
  seedLegacyDeclarations(zylosDir);
  const before = declarations(zylosDir);
  assert.equal(before.length, 4);
  assert.equal(await preUninstall({
    env: { PATH: '' }, zylosDir, dataDir: path.join(zylosDir, 'components', 'openmax', 'market'),
    sandboxed: true, stop: () => {}, log: () => {}, keepContent: true,
  }), true);
  assert.deepEqual(declarations(zylosDir), before);
});

test('Core refresh after OpenMax removal drops its session-start hooks', async () => {
  const zylosDir = fakeZylos({ version: '1.1.0' });
  const dataDir = path.join(zylosDir, 'components', 'openmax', 'market');
  const manifest = path.join(zylosDir, '.claude', 'skills', 'openmax', 'SKILL.md');
  const hookFile = path.join(zylosDir, '.codex', 'hooks.json');
  seedLegacyDeclarations(zylosDir);
  // Model Core's hook sync from the installed manifest and legacy registry.
  const refresh = () => {
    const slots = [1, 2, 3, 4].filter((n) => fs.existsSync(manifest)
      || fs.existsSync(path.join(shardsDir(zylosDir), `${shardName(n)}.json`)));
    writeSlotHooks(zylosDir, { runtime: 'codex', slots });
    return JSON.parse(fs.readFileSync(hookFile, 'utf8')).hooks.SessionStart[0].hooks.map((h) => h.command.split(' --shard ').at(-1));
  };
  assert.deepEqual(refresh(), ['identity', ...[1, 2, 3, 4].map(shardName)]);

  assert.equal(await preUninstall({ env: { PATH: '' }, zylosDir, dataDir, sandboxed: false, stop: () => {}, log: () => {}, keepContent: true }), true);
  assert.deepEqual(declarations(zylosDir), []);
  assert.deepEqual(refresh(), ['identity', ...[1, 2, 3, 4].map(shardName)]);
  fs.unlinkSync(path.dirname(manifest));
  assert.deepEqual(refresh(), ['identity']);
});

test('Core before 1.1.0: pre-uninstall removes our current and pre-2.42.0 declarations and runs the hook sync itself (#433)', async () => {
  for (const [version, syncs] of [['0.9.6', 1], ['1.1.0', 0]]) {
    const zylosDir = fakeZylos({ version });
    seedLegacyDeclarations(zylosDir);
    fs.writeFileSync(path.join(shardsDir(zylosDir), `${shardName(4)}.json`), JSON.stringify(staleDeclaration(4)));
    const calls = [];
    assert.equal(await preUninstall({
      env: { PATH: '' }, zylosDir, dataDir: path.join(zylosDir, 'components', 'openmax', 'market'),
      sandboxed: false, stop: () => {}, log: () => {}, keepContent: true, sync: (z) => calls.push(z),
    }), true);
    assert.deepEqual(declarations(zylosDir), [], version);
    assert.equal(calls.length, syncs, version);
  }
});

test('without a config the data dir lock is still required', async (t) => {
  const s = await setup(t, recordAll);
  fs.rmSync(path.join(s.dataDir, 'config.json'));
  assert.equal(await preUninstall(opts(s, { lockWaitMs: 200, termGraceMs: 200 })), false);
  assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--demo')));
  assert.ok(fs.existsSync(path.join(s.dataDir, 'templates', ADOPTION)));
  s.state.close();
});

function sleeper() {
  const c = spawn('sleep', ['30'], { stdio: 'ignore' });
  return c;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('without start times anywhere (no /proc), a lock holder is never signalled', async (t) => {
  setLockHooks({ startId: () => null });
  t.after(() => setLockHooks({ startId: processStartId }));
  const s = await setup(t, recordAll);
  s.state.close();
  const other = sleeper();
  t.after(() => other.kill('SIGKILL'));
  fs.writeFileSync(path.join(s.dataDir, 'state', 'lock'), JSON.stringify({ pid: other.pid, start: null, nonce: 'x' }));
  assert.equal(await preUninstall(opts(s, { lockWaitMs: 200, termGraceMs: 300 })), false);
  assert.ok(alive(other.pid));
});

test('a lock naming an unrelated process without a start time, or with another one, is never signalled', async (t) => {
  for (const start of [null, 'not-its-boot:1']) {
    const s = await setup(t, recordAll);
    s.state.close();
    const other = sleeper();
    t.after(() => other.kill('SIGKILL'));
    const lock = path.join(s.dataDir, 'state', 'lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: other.pid, start, nonce: 'x' }));
    const r = await preUninstall(opts(s, { lockWaitMs: 200, termGraceMs: 300 }));
    assert.ok(alive(other.pid), `start ${start}: unrelated process was not signalled`);
    if (start === null) {
      assert.equal(r, false);
      assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--demo')));
    } else assert.equal(r, true, 'a lock whose start time does not match is stale');
  }
});

// A child that holds the state lock and exits exitAfterMs after SIGTERM (or never), recording each SIGTERM.
async function holder(t, s, { exitAfterMs = 1500, ignore = false } = {}) {
  const log = path.join(path.dirname(s.dataDir), 'signals.log');
  const code = `
    import fs from 'node:fs';
    import { openState } from ${JSON.stringify(fileURLToPath(new URL('./state.js', import.meta.url)))};
    const st = openState(${JSON.stringify(s.dataDir)}, ${JSON.stringify({ bffUrl: loadConfig(s.dataDir).bff_url, orgId: ORG, memberId: AGENT })});
    process.on('SIGTERM', () => {
      fs.appendFileSync(${JSON.stringify(log)}, 'SIGTERM,');
      if (!${ignore}) setTimeout(() => { st.close(); process.exit(0); }, ${exitAfterMs});
    });
    process.stdout.write('READY');
    setInterval(() => {}, 1000);
  `;
  const c = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => c.kill('SIGKILL'));
  let err = '';
  c.stderr.on('data', (d) => { err += d; });
  await new Promise((resolve, reject) => {
    c.stdout.on('data', (d) => { if (String(d).includes('READY')) resolve(); });
    c.on('exit', () => reject(new Error(`holder exited: ${err}`)));
  });
  return { child: c, signals: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(',').filter(Boolean) : []) };
}

test('a verified lock holder gets one SIGTERM and a bounded grace period to exit', async (t) => {
  const s = await setup(t, recordAll);
  s.state.close();
  const h = await holder(t, s, { exitAfterMs: 1500 });
  const started = Date.now();
  assert.equal(await preUninstall(opts(s, { lockWaitMs: 200, termGraceMs: 5000 })), true);
  assert.deepEqual(h.signals(), ['SIGTERM']);
  assert.ok(Date.now() - started >= 1500, 'waited for the holder to exit');
  assert.ok(fs.existsSync(path.join(QDIR(s.dataDir), '.market-managed')));

  const g = await setup(t, recordAll);
  g.state.close();
  const stubborn = await holder(t, g, { ignore: true });
  const t0 = Date.now();
  assert.equal(await preUninstall(opts(g, { lockWaitMs: 200, termGraceMs: 600 })), false);
  assert.ok(Date.now() - t0 < 3000, 'the grace period is bounded');
  assert.deepEqual(stubborn.signals(), ['SIGTERM'], 'signalled once');
  assert.ok(alive(stubborn.child.pid));
  assert.ok(fs.existsSync(path.join(g.skillsDir, 'market--demo')));
});

test('a lock released just as the wait runs out is still taken, once; a lock still held is not', async () => {
  const quiet = { waitMs: 0, termGraceMs: 0, log: () => {} };
  let released = false;
  let opens = 0;
  const open = () => { opens += 1; if (!released) throw new StateLockedError(4242); return 'opened'; };
  const holder = () => { released = true; return null; };
  assert.equal(await whenUnlocked(open, '/unused', { ...quiet, holder }), 'opened');
  assert.equal(opens, 2);
  opens = 0;
  assert.equal(await whenUnlocked(() => { opens += 1; throw new StateLockedError(4242); }, '/unused', { ...quiet, holder: () => null }), null);
  assert.equal(opens, 2);
});

test('pre-uninstall with keepContent stops, revokes and drops only the declarations', async (t) => {
  const s = await setup(t, () => { throw new Error('no report expected'); });
  s.state.close();
  const calls = [];
  const ok = await preUninstall({
    env: baseEnv(s.dataDir), dataDir: s.dataDir, zylosDir: s.zylosDir, log: () => {}, keepContent: true,
    stop: () => calls.push('stop'),
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, ['stop']);
  assert.deepEqual(declarations(s.zylosDir), []);
  assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--demo')), 'skills stay with the standalone client');
  assert.ok(fs.existsSync(path.join(s.dataDir, 'templates', ADOPTION, 'inject.md')), 'templates stay');
  assert.equal(s.fake.requests?.filter?.((r) => r.path === C10)?.length ?? 0, 0);
});

test('#155: pre-uninstall drops the install records of moved skills (also disabled ones) and keeps them aside', async (t) => {
  const s = await setup(t, recordAll);
  const rec = (slug, vid, extra = {}) => ({ org_id: ORG, slug, skill_version_id: vid, version_no: 1, package_sha256: 'a'.repeat(64), state: 'enabled', ...extra });
  markedSkill(path.join(s.skillsDir, 'market--two'), U(5));
  markedSkill(path.join(s.skillsDir, 'market--kept'), U(6));
  markedSkill(path.join(s.dataDir, 'disabled', 'market--off'), U(8));
  // market--kept cannot be moved (its quarantine path is taken by a file), so it stays installed with its record.
  fs.mkdirSync(path.join(s.dataDir, 'quarantine'), { recursive: true });
  fs.writeFileSync(path.join(s.dataDir, 'quarantine', 'market--kept'), 'x');
  const installs = {
    [U(1)]: s.state.read('installs', {})[U(1)], [U(5)]: rec('two', U(15)), [U(6)]: rec('kept', U(16)),
    [U(8)]: rec('off', U(18), { state: 'disabled' }),
  };
  s.state.write('installs', installs);
  s.state.close();
  assert.equal(await preUninstall(opts(s)), true);
  assert.ok(fs.existsSync(path.join(s.skillsDir, 'market--kept', '.market-managed')));
  assert.ok(fs.existsSync(path.join(s.dataDir, 'quarantine', 'market--two', `1-${U(15)}`, '.market-managed')));
  assert.ok(fs.existsSync(path.join(s.dataDir, 'quarantine', 'market--off', `1-${U(18)}`, '.market-managed')));
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'disabled', 'market--off')));
  const st = openState(s.dataDir, { bffUrl: loadConfig(s.dataDir).bff_url, orgId: ORG, memberId: AGENT });
  assert.deepEqual(st.read('installs', {}), { [U(6)]: installs[U(6)] }, 'only the record of the skill left in place stays');
  st.close();
  const archived = fs.readdirSync(path.join(s.dataDir, 'uninstalled'));
  assert.equal(archived.length, 1);
  assert.match(archived[0], /^installs-.*\.json$/);
  const { [U(6)]: _kept, ...dropped } = installs;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'uninstalled', archived[0]), 'utf8')), dropped);
  assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'quarantine')).filter((n) => n.endsWith('.json')), [], 'nothing beside the quarantined copies');
});

test('#155: dropUninstalledRecords keeps every record whose copy is in place and writes nothing', async (t) => {
  const s = await setup(t, recordAll);
  const before = s.state.read('installs', {});
  const lines = [];
  assert.equal(dropUninstalledRecords(s.state, { skillsDir: s.skillsDir, dataDir: s.dataDir, log: (l) => lines.push(l) }), 0);
  assert.deepEqual(s.state.read('installs', {}), before);
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'uninstalled')));
  fs.rmSync(path.join(s.skillsDir, 'market--demo'), { recursive: true });
  const now = () => Date.UTC(2026, 11, 8);
  assert.equal(dropUninstalledRecords(s.state, { skillsDir: s.skillsDir, dataDir: s.dataDir, now, log: (l) => lines.push(l) }), 1);
  s.state.write('installs', before);
  assert.equal(dropUninstalledRecords(s.state, { skillsDir: s.skillsDir, dataDir: s.dataDir, now, log: (l) => lines.push(l) }), 1);
  assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'uninstalled')).sort(),
    ['installs-2026-12-08T00-00-00-000Z.2.json', 'installs-2026-12-08T00-00-00-000Z.json'], 'an earlier archive is not replaced');
  assert.deepEqual(s.state.read('installs', {}), {});
  s.state.close();
});
