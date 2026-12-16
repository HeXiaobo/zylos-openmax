import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PREFIX, marketMode, readSetupPending, runPendingSetup, setupMarket, teardownMarket } from './market-setup.js';
import { checkStandaloneGuard } from '../../src/market/guard.js';
import { SETUP_PENDING_FILE } from '../../src/market/config.js';
import { installShards } from '../../src/market/hooks/lib/shards.js';
import { provisionDashboardKey } from '../../src/market/hooks/lib/dashboard-key.js';
import { setFakeCoreVersion, seedLegacyDeclarations } from '../../src/market/test-support/fake/zylos.js';
import { shardsDir } from '../../src/market/shards.js';

function zylosHome(market) {
  const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-setup-'));
  if (market !== undefined) {
    const dir = path.join(zylosDir, 'components', 'openmax');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(market === null ? {} : { market }));
  }
  return { zylosDir, dataDir: path.join(zylosDir, 'components', 'openmax', 'market'), env: { HOME: zylosDir, ZYLOS_DIR: zylosDir } };
}

function fakes({ blocked = false, guardThrows = false, shardsThrow = false } = {}) {
  const calls = [];
  const logs = [];
  const errors = [];
  return {
    calls, logs, errors,
    deps: {
      guard: async () => {
        calls.push('guard');
        if (guardThrows) throw new Error('pm2 missing');
        return blocked ? { blocked: true, reasons: ['standalone_installed'], skipped: [] } : { blocked: false, reasons: [], skipped: [] };
      },
      builtins: (o) => { calls.push(['builtins', o.skillsDir, o.dataDir]); },
      builtinSkip: (o) => { calls.push(['builtinSkip', o.state, o.dataDir]); },
      builtinRemove: (o) => { calls.push(['builtinRemove', o.skillsDir, o.dataDir]); return { skills: [] }; },
      shards: (o) => { calls.push(['shards', o.zylosDir]); if (shardsThrow) throw new Error('boom'); o.log(`${PREFIX} shards ok`); },
      dashboardKey: async (o) => { calls.push(['key', o.dataDir]); return 'kept'; },
      uninstall: async (o) => { calls.push(['uninstall', o.keepContent]); return true; },
      stop: () => calls.push('stop'),
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
    },
  };
}

test('marketMode reads market.mode from the openmax config, auto otherwise', () => {
  assert.equal(marketMode(zylosHome({ mode: 'off' }).zylosDir), 'off');
  assert.equal(marketMode(zylosHome({ mode: 'auto' }).zylosDir), 'auto');
  assert.equal(marketMode(zylosHome(null).zylosDir), 'auto');
  assert.equal(marketMode(zylosHome().zylosDir), 'auto');
});

test('setup is skipped when market.mode is off', async () => {
  const h = zylosHome({ mode: 'off' });
  const f = fakes();
  assert.equal(await setupMarket({ ...h, ...f.deps }), 'off');
  assert.deepEqual(f.calls, [['builtinSkip', 'skipped-module-off', h.dataDir]]);
  assert.match(f.logs.join('\n'), /market\.mode is off/);
});

test('standalone client present: built-in skills still installed, shards and key deferred to setup-pending.json (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  const f = fakes({ blocked: true });
  assert.equal(await setupMarket({ ...h, ...f.deps }), 'guarded');
  assert.deepEqual(f.calls, ['guard', ['builtins', path.join(h.zylosDir, '.claude', 'skills'), h.dataDir]],
    'built-in skills installed; no builtinSkip, no shards, no Dashboard key');
  assert.deepEqual(readSetupPending(h.dataDir).guard, ['standalone_installed']);
  assert.equal(fs.statSync(path.join(h.dataDir, SETUP_PENDING_FILE)).mode & 0o777, 0o600);
  assert.match(f.logs.join('\n'), /superseded by the market module built into openmax.*zylos remove om-marketplace-client.*Within 10 minutes/);
});

test('standalone client already removed but its pm2 process left over: the hook says to delete the pm2 process, not to run zylos remove (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  const f = fakes();
  const guard = async () => ({ blocked: true, reasons: [{ code: 'standalone_pm2_process', detail: 'pm2 status stopped' }], skipped: [] });
  assert.equal(await setupMarket({ ...h, ...f.deps, guard }), 'guarded');
  const out = f.logs.join('\n');
  assert.match(out, /delete its leftover pm2 process with `pm2 delete zylos-om-marketplace-client`/);
  assert.doesNotMatch(out, /zylos remove/);
  assert.deepEqual(readSetupPending(h.dataDir).guard, ['standalone_pm2_process']);
});

test('upgrade with the standalone client installed (real guard and real built-in skills): expert-builder and skill-builder land (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  fs.mkdirSync(path.join(h.zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(h.zylosDir, '.zylos', 'components.json'), JSON.stringify({ 'om-marketplace-client': { version: '0.13.0' } }));
  const f = fakes();
  const { builtins, builtinSkip, guard, ...deps } = f.deps;
  const realGuard = (o) => checkStandaloneGuard({ ...o, pm2: { status: async () => 'online' }, lockHolder: () => null });
  assert.equal(await setupMarket({ ...h, ...deps, guard: realGuard }), 'guarded');
  for (const name of ['expert-builder', 'skill-builder']) {
    assert.ok(fs.existsSync(path.join(h.zylosDir, '.claude', 'skills', name, 'SKILL.md')), name);
  }
  const doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.deepEqual(Object.values(doc.skills).map((s) => s.state), ['installed', 'installed']);
  assert.deepEqual(f.calls, [], 'shards and Dashboard key not touched while the standalone client is present');
  assert.deepEqual(readSetupPending(h.dataDir).guard, ['standalone_installed', 'standalone_pm2_process']);
  assert.match(f.logs.join('\n'), /`zylos remove om-marketplace-client` \(needs the owner's OK\); then delete its leftover pm2 process with `pm2 delete zylos-om-marketplace-client`/);
});

test('a setup that completes clears setup-pending.json', async () => {
  const h = zylosHome(null);
  assert.equal(await setupMarket({ ...h, ...fakes({ blocked: true }).deps }), 'guarded');
  assert.ok(readSetupPending(h.dataDir));
  assert.equal(await setupMarket({ ...h, ...fakes().deps }), 'done');
  assert.equal(readSetupPending(h.dataDir), null);
});

test('upgrade removes legacy shard declarations and completes deferred Marketplace setup', async () => {
  const h = zylosHome(null);
  setFakeCoreVersion(h.zylosDir, '1.1.0');
  seedLegacyDeclarations(h.zylosDir);
  const dir = shardsDir(h.zylosDir);
  fs.writeFileSync(path.join(dir, 'foreign.json'), '{}');
  const before = fs.readdirSync(dir).sort();
  const { deps } = fakes();
  const upgrade = { ...h, ...deps, upgrade: true, shards: installShards };

  assert.equal(await setupMarket({ ...upgrade, guard: fakes({ blocked: true }).deps.guard }), 'guarded');
  const pending = readSetupPending(h.dataDir);
  assert.equal(pending?.reason, 'standalone-client');
  assert.deepEqual(fs.readdirSync(dir).sort(), before);

  assert.equal(await setupMarket({ ...upgrade, dashboardKey: async () => 'failed' }), 'incomplete');
  assert.deepEqual(fs.readdirSync(dir), ['foreign.json']);
  assert.deepEqual(readSetupPending(h.dataDir), pending);

  assert.equal(await setupMarket(upgrade), 'done');
  assert.deepEqual(fs.readdirSync(dir), ['foreign.json']);
  assert.equal(readSetupPending(h.dataDir), null);
});

test('a Dashboard key the Core cannot issue (core_too_old, also an unreadable `zylos --version`) keeps the deferred setup pending (cws-marketplace #174)', async () => {
  const h = zylosHome(null);
  assert.equal(await setupMarket({ ...h, ...fakes({ blocked: true }).deps }), 'guarded');
  const pending = readSetupPending(h.dataDir);
  assert.equal(await setupMarket({ ...h, ...fakes().deps, dashboardKey: async () => 'core_too_old' }), 'incomplete');
  assert.deepEqual(readSetupPending(h.dataDir), pending);
  for (const result of ['legacy', 'mode_unreadable', 'sandbox_gateway', 'kept', 'generated', 'replaced']) {
    assert.equal(await setupMarket({ ...h, ...fakes({ blocked: true }).deps }), 'guarded');
    assert.equal(await setupMarket({ ...h, ...fakes().deps, dashboardKey: async () => result }), 'done', result);
    assert.equal(readSetupPending(h.dataDir), null, result);
  }
});

test('upgrade reports the Marketplace data override once when present', async () => {
  const h = zylosHome(null);
  const env = { ...h.env, OM_MARKETPLACE_CLIENT_HOME: path.join(h.zylosDir, 'custom') };
  const { deps, errors } = fakes();

  assert.equal(await setupMarket({ ...h, ...deps, upgrade: true }), 'done');
  assert.equal(await setupMarket({ ...h, ...deps, env }), 'done');
  assert.deepEqual(errors, []);

  assert.equal(await setupMarket({ ...h, ...deps, env, upgrade: true }), 'done');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /OM_MARKETPLACE_CLIENT_HOME is set/);
  assert.ok(errors[0].includes(h.dataDir));
});

test('runPendingSetup: nothing pending does nothing', async () => {
  const h = zylosHome(null);
  let called = 0;
  assert.equal(await runPendingSetup({ env: h.env, dataDir: h.dataDir, setup: async () => { called++; return 'done'; } }), null);
  assert.equal(called, 0);
});

test('runPendingSetup: after the standalone client is gone, the deferred shards and key are set up and the file cleared (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  const guarded = fakes({ blocked: true });
  await setupMarket({ ...h, ...guarded.deps });
  const clear = fakes();
  const logs = [];
  const r = await runPendingSetup({ env: h.env, dataDir: h.dataDir, log: (l) => logs.push(l), setup: (o) => setupMarket({ ...h, ...clear.deps, ...o }) });
  assert.equal(r, 'done');
  assert.deepEqual(clear.calls, ['guard', ['builtins', path.join(h.zylosDir, '.claude', 'skills'), h.dataDir], ['shards', h.zylosDir], ['key', h.dataDir]]);
  assert.equal(readSetupPending(h.dataDir), null);
  assert.match(logs.join('\n'), /finishing the market setup deferred/);
});

test('runPendingSetup: the real shard step failing (returns false, does not throw) keeps the file; setup is not done (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  await setupMarket({ ...h, ...fakes({ blocked: true }).deps });
  const f = fakes();
  const { shards: _s, ...deps } = f.deps;
  // The real installShards reports an unreadable host Core version by returning false.
  const r = await runPendingSetup({ env: h.env, dataDir: h.dataDir, log: f.deps.log, error: f.deps.error,
    setup: (o) => setupMarket({ ...h, ...deps, shards: installShards, ...o }) });
  assert.notEqual(r, 'done');
  assert.ok(readSetupPending(h.dataDir), 'setup-pending.json kept for the next start');
  assert.match(f.errors.join('\n'), /template shards not set up/);
  assert.match(f.errors.join('\n'), /deferred setup not finished \(incomplete\); it is tried again at the next start/);
});

test('runPendingSetup: the real Dashboard key step returning failed keeps the file; setup is not done (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  await setupMarket({ ...h, ...fakes({ blocked: true }).deps });
  // Session groups in use and a zylos-core new enough, but no Dashboard api-key.js script: the real
  // provisionDashboardKey reports 'failed' and does not throw.
  fs.mkdirSync(path.join(h.zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(h.zylosDir, '.zylos', 'config.json'), JSON.stringify({ session_mode: 'single' }));
  const run = () => ({ status: 0, stdout: '1.2.0\n', stderr: '' });
  const f = fakes();
  const { dashboardKey: _k, ...deps } = f.deps;
  let keyResult;
  const r = await runPendingSetup({ env: h.env, dataDir: h.dataDir, log: f.deps.log, error: f.deps.error,
    setup: (o) => setupMarket({ ...h, ...deps, dashboardKey: async (ko) => (keyResult = await provisionDashboardKey({ ...ko, run })), ...o }) });
  assert.equal(keyResult, 'failed', f.errors.join('\n'));
  assert.notEqual(r, 'done');
  assert.ok(readSetupPending(h.dataDir), 'setup-pending.json kept for the next start');
  assert.match(f.errors.join('\n'), /Dashboard API key not set up/);
});

test('runPendingSetup: a setup that throws keeps the file; it never throws', async () => {
  const h = zylosHome(null);
  await setupMarket({ ...h, ...fakes({ blocked: true }).deps });
  const bad = fakes({ shardsThrow: true });
  assert.equal(await runPendingSetup({ env: h.env, dataDir: h.dataDir, log: () => {}, error: () => {}, setup: (o) => setupMarket({ ...h, ...bad.deps, ...o }) }), 'failed');
  assert.ok(readSetupPending(h.dataDir));
  const errors = [];
  assert.equal(await runPendingSetup({ env: h.env, dataDir: h.dataDir, log: () => {}, error: (l) => errors.push(l), setup: async () => { throw new Error('kaboom'); } }), 'failed');
  assert.match(errors.join('\n'), /deferred setup failed \(kaboom\)/);
  assert.ok(readSetupPending(h.dataDir));
});

test('setup installs the real built-in skills into <zylosDir>/.claude/skills and records them', async () => {
  const h = zylosHome(null);
  const f = fakes();
  const { builtins, ...deps } = f.deps;
  assert.equal(typeof builtins, 'function');
  assert.equal(await setupMarket({ ...h, ...deps }), 'done');
  for (const name of ['expert-builder', 'skill-builder']) {
    assert.ok(fs.existsSync(path.join(h.zylosDir, '.claude', 'skills', name, 'SKILL.md')), name);
  }
  const doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.deepEqual(Object.values(doc.skills).map((s) => s.state), ['installed', 'installed']);
  assert.ok(f.logs.some((l) => /builtin skill expert-builder \S+ installed/.test(l)));
  assert.deepEqual(f.errors, []);
});

test('setup copies the builtin skills, declares the shards and provisions the key', async () => {
  const h = zylosHome(null);
  const f = fakes();
  assert.equal(await setupMarket({ ...h, ...f.deps }), 'done');
  assert.deepEqual(f.calls, ['guard', ['builtins', path.join(h.zylosDir, '.claude', 'skills'), h.dataDir], ['shards', h.zylosDir], ['key', h.dataDir]]);
  assert.ok(f.logs.every((l) => l.startsWith(PREFIX)));
});

test('a guard error does not block setup; a setup error never throws', async () => {
  const h = zylosHome(null);
  const ok = fakes({ guardThrows: true });
  assert.equal(await setupMarket({ ...h, ...ok.deps }), 'done');
  const bad = fakes({ shardsThrow: true });
  assert.equal(await setupMarket({ ...h, ...bad.deps }), 'failed');
  assert.match(bad.errors.join('\n'), /setup failed \(boom\)/);
});

test('teardown keeps market content while the standalone client is present', async () => {
  const h = zylosHome(null);
  const free = fakes();
  assert.equal(await teardownMarket({ ...h, ...free.deps }), 'done');
  const skills = path.join(h.zylosDir, '.claude', 'skills');
  assert.deepEqual(free.calls, ['guard', ['uninstall', false], ['builtinRemove', skills, h.dataDir]]);
  const guarded = fakes({ blocked: true });
  assert.equal(await teardownMarket({ ...h, ...guarded.deps }), 'done');
  assert.deepEqual(guarded.calls, ['guard', ['uninstall', true], ['builtinRemove', skills, h.dataDir]], 'built-in skills are removed either way');
});

test('teardown never throws', async () => {
  const h = zylosHome(null);
  const f = fakes();
  f.deps.uninstall = async () => { throw new Error('nope'); };
  assert.equal(await teardownMarket({ ...h, ...f.deps }), 'failed');
  assert.match(f.logs.join('\n'), /pre-uninstall: nope/);
  assert.deepEqual(f.calls.at(-1)[0], 'builtinRemove', 'a market teardown failure still removes the built-in skills');
  const g = fakes();
  g.deps.builtinRemove = () => { throw new Error('gone wrong'); };
  assert.equal(await teardownMarket({ ...h, ...g.deps }), 'failed');
  assert.match(g.logs.join('\n'), /pre-uninstall: builtin skills: gone wrong/);
});

test('setup with market.mode off records the real built-in skills as skipped, keeping earlier hashes; the standalone client no longer skips them (cws-marketplace #158)', async () => {
  const h = zylosHome(null);
  const f = fakes();
  const { builtins, builtinSkip, ...deps } = f.deps;
  assert.ok(builtins && builtinSkip);
  assert.equal(await setupMarket({ ...h, ...deps }), 'done');
  const files = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8')).skills['expert-builder'].files;
  const guarded = fakes({ blocked: true });
  const { builtinSkip: _g, builtins: _b, ...gdeps } = guarded.deps;
  assert.equal(await setupMarket({ ...h, ...gdeps }), 'guarded');
  let doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.ok(Object.values(doc.skills).every((s) => !s.state.startsWith('skipped')), JSON.stringify(doc.skills));
  assert.deepEqual(doc.skills['expert-builder'].files, files);
  assert.doesNotMatch(guarded.logs.join('\n'), /skipped: the standalone om-marketplace-client is present/);
  fs.writeFileSync(path.join(h.zylosDir, 'components', 'openmax', 'config.json'), JSON.stringify({ market: { mode: 'off' } }));
  const off = fakes();
  const { builtinSkip: _o, ...odeps } = off.deps;
  assert.equal(await setupMarket({ ...h, ...odeps }), 'off');
  doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.deepEqual(Object.values(doc.skills).map((s) => s.state), ['skipped-module-off', 'skipped-module-off']);
  assert.deepEqual(doc.skills['expert-builder'].files, files);
});

test('teardown removes the real built-in skills, keeping and listing a user-modified file', async () => {
  const h = zylosHome(null);
  const f = fakes();
  const { builtins, builtinRemove, ...deps } = f.deps;
  assert.ok(builtins && builtinRemove);
  assert.equal(await setupMarket({ ...h, ...deps }), 'done');
  const skills = path.join(h.zylosDir, '.claude', 'skills');
  fs.appendFileSync(path.join(skills, 'skill-builder', 'references', 'submit.md'), '\nmy note\n');
  const t = fakes();
  const { builtinRemove: _r, ...tdeps } = t.deps;
  assert.equal(await teardownMarket({ ...h, ...tdeps }), 'done');
  assert.equal(fs.existsSync(path.join(skills, 'expert-builder')), false);
  assert.deepEqual(fs.readdirSync(path.join(skills, 'skill-builder'), { recursive: true }).sort(), ['references', 'references/submit.md']);
  assert.match(t.logs.join('\n'), /\[openmax market\] builtin skill expert-builder removed \(\d+ file\(s\)\)/);
  assert.match(t.logs.join('\n'), /builtin skill skill-builder: \d+ file\(s\) removed; user-modified, kept in \S+skill-builder: references\/submit\.md/);
  const doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.deepEqual(Object.keys(doc.skills), ['skill-builder']);
  assert.equal(doc.skills['skill-builder'].state, 'uninstalled-user-modified-kept');
});
