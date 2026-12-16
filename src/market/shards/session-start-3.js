import { isMain, legacyEmit, sessionStart } from './session-start.js';

export const emit = legacyEmit(3);

if (isMain(import.meta.url)) sessionStart(3);
