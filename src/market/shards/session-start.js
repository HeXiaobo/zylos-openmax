import { readFileSync } from 'node:fs';
import { defaultDataDir } from '../config.js';
import { displayDataDir, emitSlot } from '../shard-emitter.js';

// Two entries per slot, one per Core contract:
// - shards/session-start-N.js, the SKILL.md entry (c4.session_start_shards, Core 1.1.0+): run as a script, one JSON
//   packet on stdin, exactly {"version":1,"text":"..."} on stdout (sessionStart).
// - shards/market-template-N.js, the shards.d emitter (Core < 1.1.0): emit-only. Core 0.9.x/1.0.x import it inside
//   their session-start orchestrator and call emit(payload) with the runtime's SessionStart payload; Core 1.1's legacy
//   runner (cli/lib/sandbox/hook-entry.mjs) sets process.argv to the emitter, imports it, reads the packet itself and
//   calls emit(packet.context). Either way the emitter must neither read stdin nor write stdout.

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

// The shards.d emitter of slot n: the shard text for the runtime payload (Core 0.9.x/1.0.x) or the packet context
// (Core 1.1's legacy runner, whose context names the session group); never throws.
export const legacyEmit = (slot) => (payload) => {
  try {
    // Core 1.1's legacy runner passes the packet context, which names the session group (as for the SKILL.md entry);
    // Core 0.9.x/1.0.x pass the runtime payload, which does not.
    const group = typeof payload?.session_group === 'string' && payload.session_group.length > 0;
    return emitSlot(slot, { payload, manifest: group });
  } catch {
    return '';
  }
};
