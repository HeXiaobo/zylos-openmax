import { isMain, legacyEmit, sessionStart } from './session-start.js';

export const emit = legacyEmit(2);

if (isMain(import.meta.url)) sessionStart(2);
