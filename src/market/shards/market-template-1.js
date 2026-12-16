import { legacyEmit } from './session-start.js';

// shards.d emitter of slot 1 (Core < 1.1.0): emit-only, no top-level side effects (see session-start.js).
export const emit = legacyEmit(1);
