import fs from 'node:fs';
import { isSandboxed } from '../../../lib/sandbox.js';
import { MIN_SHARD_CORE_VERSION, SLOT_COUNT, declarationsReady, defaultZylosDir, manifestCoreVersion, ownedDeclarations, shardName } from '../../shards.js';

// Core registers the manifest and synchronizes the runtime hooks.
export function installShards({
  env = process.env, zylosDir = defaultZylosDir(env), sandboxed = isSandboxed(),
  log = console.log, error = console.error,
} = {}) {
  try {
    const version = manifestCoreVersion(zylosDir, env);
    if (!declarationsReady(zylosDir, { env, sandboxed, version })) {
      throw new Error(`requires Core ${MIN_SHARD_CORE_VERSION} or later. Found ${version ?? 'an unreadable Core version'}. Upgrade Core before OpenMax`);
    }
    if (sandboxed) {
      log('[openmax market] each sandboxed OpenMax upgrade containing script hooks needs owner approval.');
      log('[openmax market] approve each template shard from the host. Use all to cover every session group.');
      for (let n = 1; n <= SLOT_COUNT; n++) {
        const hook = `session_start:${shardName(n)}`;
        log(`[openmax market] zylos sandbox hooks inspect openmax ${hook}`);
        log(`[openmax market] zylos sandbox hooks approve openmax ${hook} <digest> all`);
      }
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
