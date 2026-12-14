import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpHome } from '../helpers.js';
import { declaration, shardsDir, SLOT_COUNT, shardName } from '../../shards.js';

export function seedLegacyDeclarations(zylosDir) {
  const dir = shardsDir(zylosDir);
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; n <= SLOT_COUNT; n++) {
    fs.writeFileSync(path.join(dir, `${shardName(n)}.json`), JSON.stringify(declaration(n)));
  }
}

export function setFakeCoreVersion(zylosDir, version) {
  const packageRoot = path.join(zylosDir, 'core');
  const recordDir = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', '.zylos');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.mkdirSync(recordDir, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'zylos', version }));
  fs.writeFileSync(path.join(recordDir, 'core-package.json'), JSON.stringify({ v: 1, packageRoot }));
}

// What the zylos hook sync writes for the four slot shards into the hook file of `runtime`.
export function writeSlotHooks(z, { runtime = 'claude', slots = [1, 2, 3, 4] } = {}) {
  const file = runtime === 'codex' ? path.join(z, '.codex', 'hooks.json') : path.join(z, '.claude', 'settings.json');
  const orchestrator = `node ${path.join(z, '.claude', 'skills', 'activity-monitor', 'scripts', 'session-start-orchestrator.js')}`;
  const hooks = ['identity', ...slots.map((n) => `market-template-${n}`)].map((name) => ({ type: 'command', command: `${orchestrator} --shard ${name}`, timeout: 20000 }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks }] } }));
}

// A zylos dir with the shard registry and the client installed (as a link) under .claude/skills; with `hooks`, the
// slot hooks are in settings.json as after a hook sync.
export function fakeZylos({ installed = true, registry = true, hooks = false, version = '1.0.5' } = {}) {
  const z = path.join(tmpHome(), 'zylos');
  const skills = path.join(z, '.claude', 'skills');
  fs.mkdirSync(path.join(skills, 'activity-monitor', 'scripts'), { recursive: true });
  if (registry) fs.writeFileSync(path.join(skills, 'activity-monitor', 'scripts', 'shard-registry.js'), '');
  // The openmax repo root (ROOT is its src/market) stands in for the installed openmax skill.
  if (installed) fs.symlinkSync(path.resolve(ROOT, '..', '..'), path.join(skills, 'openmax'));
  setFakeCoreVersion(z, version);
  if (hooks) writeSlotHooks(z);
  return z;
}
