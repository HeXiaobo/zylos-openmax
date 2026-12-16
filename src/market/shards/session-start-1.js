import { isMain, legacyEmit, sessionStart } from './session-start.js';

export const emit = legacyEmit(1);

if (isMain(import.meta.url)) sessionStart(1);
