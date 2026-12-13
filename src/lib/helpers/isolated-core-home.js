import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

// Import first in each node:test worker. Core paths are resolved both at
// module load and at delivery time, so keep them isolated for the whole file.
export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openmax-core-'));
process.env.HOME = home;
process.env.ZYLOS_DIR = path.join(home, 'zylos');
process.env.ZYLOS_DATA_DIR = path.join(process.env.ZYLOS_DIR, 'components/openmax');
// Release discovery fixtures own their upstream configuration.
delete process.env.OPENMAX_RELEASES_URL;
delete process.env.GITHUB_API_BASE;
delete process.env.ZYLOS_UPSTREAM_CONFIG;
delete process.env.ZYLOS_UPSTREAM_TRUST_HOSTS;
after(() => fs.rmSync(home, { recursive: true, force: true }));
