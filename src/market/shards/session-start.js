import { readFileSync } from 'node:fs';
import { defaultDataDir } from '../config.js';
import { emitSlot } from '../shard-emitter.js';

export function sessionStart(slot) {
  let text = '';
  try {
    const packet = JSON.parse(readFileSync(0, 'utf8'));
    if (packet?.version === 1 && packet.hook_event_name === 'SessionStart' && packet.context?.component === 'openmax'
        && typeof packet.context.session_group === 'string' && packet.context.session_group.length > 0) {
      const dataDir = defaultDataDir();
      // The receiving session runs outside the component's mount namespace.
      const displayDataDir = process.env.ZYLOS_DIR === '/zylos' ? '~/zylos/components/openmax/market' : dataDir;
      text = emitSlot(slot, { dataDir, displayDataDir, payload: packet.context, manifest: true });
    }
  } catch { /* Unusable input produces an empty shard. */ }
  process.stdout.write(JSON.stringify({ version: 1, text }));
}
