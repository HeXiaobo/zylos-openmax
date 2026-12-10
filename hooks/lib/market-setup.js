/**
 * market-setup.js — set up and tear down the embedded Agent Market module
 * (src/market) from openmax's lifecycle hooks.
 *
 * setupMarket() runs at the end of post-install and post-upgrade:
 *   market.mode "off" in the openmax config  → skip (logged; the built-in
 *       skills are recorded as skipped-module-off for `status`)
 *   standalone om-marketplace-client present → skip (logged; built-in skills
 *       recorded as skipped-standalone-client): it owns the
 *       market-template-N shard declarations while it is installed, and the
 *       module stays off under the guard anyway. Once it is removed, run
 *       `node hooks/lib/market-setup.js` (or the next openmax upgrade does it).
 *   otherwise → copy the built-in creation skills (expert-builder,
 *       skill-builder) into the skills directory, keeping user-modified files
 *       and skipping a skill the marketplace installed (see
 *       src/market/hooks/lib/builtin-skills.js), declare the four template
 *       shards (hook sync when the session-start hooks are missing) and, on
 *       zylos-core 1.x, issue the module's Dashboard API key.
 *
 * teardownMarket() runs from pre-uninstall: stops zylos-openmax (the module
 * holds its state lock inside it), revokes the key, removes the shard
 * declarations that point at this component, quarantines market-managed
 * skills and templates and reports client_uninstalled. While the standalone
 * client is present only the key and our own declarations are removed. In
 * every case the built-in skills' files that still have their installed
 * sha256 are removed; user-modified ones are kept and listed in the output.
 *
 * Never throws: a market hiccup must not fail the openmax install, upgrade or
 * uninstall.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installShards } from '../../src/market/hooks/lib/shards.js';
import { provisionDashboardKey } from '../../src/market/hooks/lib/dashboard-key.js';
import { installBuiltinSkills, recordBuiltinSkip, removeBuiltinSkills } from '../../src/market/hooks/lib/builtin-skills.js';
import { preUninstall } from '../../src/market/hooks/lib/uninstall.js';
import { resolveDataDir, zylosDirOf } from '../../src/market/config.js';
import { checkStandaloneGuard, describeGuard } from '../../src/market/guard.js';

export const PREFIX = '[openmax market]';
export const OPENMAX_SERVICE = 'zylos-openmax';

// market.mode from the openmax component config; 'auto' when unset or unreadable (the module itself reports a bad
// config at start).
export function marketMode(zylosDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(zylosDir, 'components', 'openmax', 'config.json'), 'utf8'));
    return data?.market?.mode === 'off' ? 'off' : 'auto';
  } catch {
    return 'auto';
  }
}

async function standalone(zylosDir, guard) {
  try {
    return await guard({ zylosDir });
  } catch (err) {
    return { blocked: false, reasons: [], skipped: [{ check: 'guard', error: err.message }] };
  }
}

export async function setupMarket({
  env = process.env,
  zylosDir = zylosDirOf(env),
  dataDir = resolveDataDir(env),
  skillsDir = path.join(zylosDir, '.claude', 'skills'),
  guard = checkStandaloneGuard,
  builtins = installBuiltinSkills,
  builtinSkip = recordBuiltinSkip,
  shards = installShards,
  dashboardKey = provisionDashboardKey,
  log = console.log,
  error = console.error,
} = {}) {
  try {
    if (marketMode(zylosDir) === 'off') {
      log(`${PREFIX} market.mode is off; builtin skills, template shards and Dashboard key not set up`);
      builtinSkip({ dataDir, state: 'skipped-module-off', log, error });
      return 'off';
    }
    const g = await standalone(zylosDir, guard);
    if (g.blocked) {
      log(`${PREFIX} standalone om-marketplace-client present (${describeGuard(g)}); setup skipped. After removing it, run: node hooks/lib/market-setup.js`);
      builtinSkip({ dataDir, state: 'skipped-standalone-client', log, error });
      return 'guarded';
    }
    builtins({ skillsDir, dataDir, log, error });
    shards({ env, zylosDir, log, error });
    await dashboardKey({ env, zylosDir, dataDir, log, error });
    return 'done';
  } catch (err) {
    error(`${PREFIX} setup failed (${err.message}); run node hooks/lib/market-setup.js to retry`);
    return 'failed';
  }
}

export function stopOpenmax() {
  spawnSync('pm2', ['stop', OPENMAX_SERVICE], { stdio: 'ignore', timeout: 30_000 });
}

export async function teardownMarket({
  env = process.env,
  zylosDir = zylosDirOf(env),
  dataDir = resolveDataDir(env),
  guard = checkStandaloneGuard,
  skillsDir = path.join(zylosDir, '.claude', 'skills'),
  uninstall = preUninstall,
  builtinRemove = removeBuiltinSkills,
  stop = stopOpenmax,
  log = console.log,
} = {}) {
  const say = (l) => log(`${PREFIX} ${l}`);
  let result = 'done';
  try {
    const g = await standalone(zylosDir, guard);
    await uninstall({ env, zylosDir, dataDir, stop, log: say, keepContent: g.blocked });
  } catch (err) {
    say(`pre-uninstall: ${err.message}`);
    result = 'failed';
  }
  // The built-in skills are openmax's own, whoever owns the market content: their unmodified files are removed in every
  // case; user-modified ones are kept and listed.
  try {
    builtinRemove({ skillsDir, dataDir, log, error: log });
  } catch (err) {
    say(`pre-uninstall: builtin skills: ${err.message}`);
    result = 'failed';
  }
  return result;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await setupMarket();
  process.exit(r === 'failed' ? 1 : 0);
}
