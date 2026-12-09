import fs from 'node:fs';
import path from 'node:path';

import { isSandboxed, zylosDir as resolveZylosDir } from './sandbox.js';

export const SANDBOX_DASHBOARD_PORT = 18765;

/** The existing Dashboard component config is the shared local address source. */
export function getDashboardPort({ home, zylosDir = home === undefined ? resolveZylosDir() : path.join(home, 'zylos'), sandboxed = isSandboxed() } = {}) {
  if (sandboxed) return SANDBOX_DASHBOARD_PORT;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(zylosDir, 'components/dashboard/config.json'), 'utf8'));
    return config.port || 3470;
  } catch {
    return 3470;
  }
}
