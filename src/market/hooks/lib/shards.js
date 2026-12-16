import fs from 'node:fs';
import { isSandboxed } from '../../../lib/sandbox.js';
import { compareCoreVersions } from '../../../lib/core-version.js';
import {
  MIN_SHARD_CORE_VERSION, SLOT_COUNT, declaration, declarationsReady, defaultZylosDir, ensureDeclarations, hooksPresent,
  manifestCoreVersion, manifestShards, ownedDeclarations, shardName, syncHooks,
} from '../../shards.js';

// Core 1.1.1 and later remove matching legacy declarations themselves during a sandboxed upgrade; only Core 1.1.0 needs
// this command on the host.
function hostCleanupCommand() {
  const legacy = Array.from({ length: SLOT_COUNT }, (_, index) => JSON.stringify(declaration(index + 1)));
  return `node - <<'OPENMAX_SHARD_CLEANUP'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = process.env.ZYLOS_DIR || path.join(process.env.HOME || os.homedir(), 'zylos');
const dir = path.resolve(root, '.zylos', 'shards.d');
const legacy = [
  ${legacy.join(',\n  ')}
];
for (const expected of legacy) {
  const file = path.join(dir, expected.name + '.json');
  let actual;
  try {
    if (!fs.lstatSync(file).isFile()) continue;
    actual = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { continue; }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) continue;
  fs.rmSync(file, { force: true });
  console.log('Removed ' + file);
}
OPENMAX_SHARD_CLEANUP`;
}

function printApprovals(log, why) {
  log(`[openmax market] ${why} Use all to cover every session group. <digest> is the "digest" field inspect prints, not "sourceTreeSha256".`);
  for (let n = 1; n <= SLOT_COUNT; n++) {
    const hook = `session_start:${shardName(n)}`;
    log(`[openmax market] zylos sandbox hooks inspect openmax ${hook}`);
    log(`[openmax market] zylos sandbox hooks approve openmax ${hook} <digest> all`);
  }
}

// Core >= MIN_SHARD_CORE_VERSION reads the four shards from SKILL.md (c4.session_start_shards) and syncs the hooks:
// our own shards.d files are removed so a shard is not declared twice. An older Core, not sandboxed, reads them only
// from shards.d: the four declarations are written (one left by openmax 2.41.0 or older is already identical) and
// Core's hook sync runs when a declaration changed or a slot hook is missing. A sandbox cannot write the host's shards.d, so an older Core there is refused.
export function installShards({
  env = process.env, zylosDir = defaultZylosDir(env), sandboxed = isSandboxed(),
  log = console.log, error = console.error, ensure = ensureDeclarations, sync = syncHooks,
} = {}) {
  try {
    const version = manifestCoreVersion(zylosDir, env);
    const manifest = manifestShards(version);
    if (manifest === false && !sandboxed) {
      const written = ensure(zylosDir);
      if (written.length) log(`[openmax market] wrote template shard declaration(s) ${written.join(', ')} for Core ${version}`);
      if (written.length || !hooksPresent(zylosDir)) sync(zylosDir, { env });
      // The 1.1.0 betas run shards.d emitters through their script-hook runner, which needs the owner's approval of
      // each shard even outside a sandbox; without it Core leaves the shard out silently.
      if (compareCoreVersions(version, '1.1.0-0') >= 0) printApprovals(log, 'Core ' + version + ' runs each template shard only after owner approval.');
      if (!declarationsReady(zylosDir, { env, sandboxed, version })) {
        throw new Error('the session-start hooks of the template shards are still missing after the hook sync');
      }
      return true;
    }
    if (!declarationsReady(zylosDir, { env, sandboxed, version })) {
      throw new Error(`requires Core ${MIN_SHARD_CORE_VERSION} or later${sandboxed ? ' in a sandbox' : ''}. Found ${version ?? 'an unreadable Core version'}. Upgrade Core before OpenMax`);
    }
    if (sandboxed) {
      log('[openmax market] each sandboxed OpenMax upgrade containing script hooks needs owner approval.');
      log('[openmax market] Core 1.1.1 and later automatically remove matching legacy declarations during upgrade. Only on Core 1.1.0, run the following on the host before approving the template shards. Core resolves the same shard names on the next SessionStart.');
      log(hostCleanupCommand());
      printApprovals(log, 'approve each template shard from the host.');
    } else {
      const owned = [...ownedDeclarations(zylosDir)];
      for (const file of owned) fs.rmSync(file, { force: true });
      if (owned.length) log(`[openmax market] removed ${owned.length} legacy template shard declaration(s)`);
    }
    return true;
  } catch (err) {
    error(`[openmax market] template shards not set up (${err.message}); expert templates will not be written`);
    return false;
  }
}
