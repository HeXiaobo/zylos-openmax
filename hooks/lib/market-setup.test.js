import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PREFIX, marketMode, setupMarket, teardownMarket } from './market-setup.js';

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

test('setup is skipped while the standalone client is present', async () => {
  const h = zylosHome(null);
  const f = fakes({ blocked: true });
  assert.equal(await setupMarket({ ...h, ...f.deps }), 'guarded');
  assert.deepEqual(f.calls, ['guard', ['builtinSkip', 'skipped-standalone-client', h.dataDir]]);
  assert.match(f.logs.join('\n'), /standalone om-marketplace-client present.*market-setup\.js/);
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

test('setup with market.mode off or the standalone client records the real built-in skills as skipped, keeping earlier hashes', async () => {
  const h = zylosHome(null);
  const f = fakes();
  const { builtins, builtinSkip, ...deps } = f.deps;
  assert.ok(builtins && builtinSkip);
  assert.equal(await setupMarket({ ...h, ...deps }), 'done');
  const files = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8')).skills['expert-builder'].files;
  const guarded = fakes({ blocked: true });
  const { builtinSkip: _g, ...gdeps } = guarded.deps;
  assert.equal(await setupMarket({ ...h, ...gdeps }), 'guarded');
  let doc = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'builtin-skills.json'), 'utf8'));
  assert.deepEqual(Object.values(doc.skills).map((s) => s.state), ['skipped-standalone-client', 'skipped-standalone-client']);
  assert.deepEqual(doc.skills['expert-builder'].files, files);
  assert.match(guarded.logs.join('\n'), /builtin skill expert-builder \S+ skipped: the standalone om-marketplace-client is present/);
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
