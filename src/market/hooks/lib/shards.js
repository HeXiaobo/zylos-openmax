import fs from 'node:fs';
import { isSandboxed } from '../../../lib/sandbox.js';
import { SLOT_COUNT, defaultZylosDir, ensureDeclarations, hooksPresent, ownedDeclarations, runtimeOf, shardName, syncHooks, usesManifestShards } from '../../shards.js';
import { sessionMode, usesSessionGroups } from '../../zylos-mode.js';

// Declares the four template slot shards. zylos turns declarations into session-start hooks only during its hook sync,
// which also applies any other pending zylos settings change, so it runs only while one of the four hooks is missing.
// On Claude the sync restarts the agent once when idle. On Codex the sync rewrites .codex/hooks.json only when the Codex
// config changed and schedules no restart; the hooks are added when the Codex session next starts, so missing hooks
// after the sync are not a failure there. On zylos-core 1.x the sync writes every hook file, so missing hooks after it
// are a failure whatever the runtime. Failure is reported but does not fail the hook.
export function installShards({
  env = process.env, zylosDir = defaultZylosDir(env), sandboxed = isSandboxed(), sync = syncHooks,
  log = console.log, error = console.error,
} = {}) {
  try {
    if (usesManifestShards(zylosDir, { env, sandboxed })) {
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
    }
    const written = ensureDeclarations(zylosDir);
    log(`[openmax market] template shards ${written.length ? `declared: ${written.join(', ')}` : 'already declared'}`);
    if (hooksPresent(zylosDir)) {
      log('[openmax market] template session-start hooks already in place');
      return true;
    }
    const codex = !usesSessionGroups(sessionMode(zylosDir)) && runtimeOf(zylosDir) === 'codex';
    log(codex
      ? '[openmax market] running the zylos hook sync: expert templates take effect when the Codex session next starts'
      : '[openmax market] running the zylos hook sync: the agent restarts once when idle; memory and context are kept');
    sync(zylosDir, { env });
    if (hooksPresent(zylosDir)) return true;
    if (codex) {
      log('[openmax market] template session-start hooks are added when the Codex session next starts; expert templates are written after that');
      return true;
    }
    throw new Error('the hook sync did not add the session-start hooks');
  } catch (err) {
    error(`[openmax market] template shards not set up (${err.message}); expert templates will not be written`);
    return false;
  }
}
