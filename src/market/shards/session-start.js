import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from '../config.js';
import { displayDataDir, emitSlot } from '../shard-emitter.js';

// Each shards/session-start-N.js serves two Core contracts:
// - Core 1.1.0+ (SKILL.md c4.session_start_shards) runs it as a script: one JSON packet on stdin, exactly
//   {"version":1,"text":"..."} on stdout (sessionStart).
// - Core 0.9.x/1.0.x (a shards.d declaration) imports it inside its session-start orchestrator and calls the exported
//   emit(payload) with the runtime's SessionStart payload; the returned text is the shard. Importing must therefore not
//   read stdin or write stdout: the orchestrator owns both (isMain).

export function sessionStart(slot, { dataDir = defaultDataDir() } = {}) {
  let text = '';
  try {
    const packet = JSON.parse(readFileSync(0, 'utf8'));
    if (packet?.version === 1 && packet.hook_event_name === 'SessionStart' && packet.context?.component === 'openmax'
        && typeof packet.context.session_group === 'string' && packet.context.session_group.length > 0) {
      // The receiving session runs outside the component's mount namespace.
      // Core exposes the sandbox mount, so leave the host shell to expand the instance root.
      text = emitSlot(slot, { dataDir, displayDataDir: displayDataDir(dataDir), payload: packet.context, manifest: true });
    }
  } catch { /* Unusable input produces an empty shard. */ }
  process.stdout.write(JSON.stringify({ version: 1, text }));
}

// The shards.d emitter of slot n (Core < 1.1.0): the shard text for the orchestrator's payload; never throws.
export const legacyEmit = (slot) => (payload) => {
  try {
    return emitSlot(slot, { payload });
  } catch {
    return '';
  }
};

// True when the module at url is the script node was started with (not imported by Core's orchestrator).
export function isMain(url, argv = process.argv) {
  if (!argv[1]) return false;
  try {
    return realpathSync(argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
