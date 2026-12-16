/**
 * market-setup.js — set up and tear down the embedded Agent Market module
 * (src/market) from openmax's lifecycle hooks.
 *
 * setupMarket() runs at the end of post-install and post-upgrade:
 *   market.mode "off" in the openmax config  → skip (logged; the built-in
 *       skills are recorded as skipped-module-off for `status`)
 *   standalone om-marketplace-client present → the built-in skills are
 *       still installed (they are openmax's own; cws-marketplace #158), but the
 *       shard declarations and the Dashboard key are deferred: the standalone
 *       client owns the market-template-N declarations while it is installed
 *       (and its pre-uninstall removes them), and the module stays off under
 *       the guard anyway. The deferral is recorded in <dataDir>/setup-pending.json;
 *       once the standalone client is removed, the module's next guard re-check
 *       (at most 10 min) starts it and it finishes the setup itself
 *       (runPendingSetup), no restart or manual run needed. The file is
 *       removed only when the shards and the key were both set up; otherwise
 *       setupMarket returns 'incomplete' and the next module start retries.
 *   otherwise → copy the built-in creation skills (expert-builder,
 *       skill-builder) into the skills directory, keeping user-modified files
 *       and skipping a skill the marketplace installed (see
 *       src/market/hooks/lib/builtin-skills.js), migrate legacy template shard
 *       declarations and issue the module's Dashboard API key.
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
import { SETUP_PENDING_FILE, defaultDataDir, resolveDataDir, zylosDirOf } from '../../src/market/config.js';
import { checkStandaloneGuard, describeGuard } from '../../src/market/guard.js';
import { writeJsonAtomic } from '../../src/market/state.js';
import { SERVICE_NAME as STANDALONE_SERVICE } from '../../src/market/service.js';

export const PREFIX = '[openmax market]';
export const OPENMAX_SERVICE = 'zylos-openmax';
export function setupPendingPath(dataDir) {
  return path.join(dataDir, SETUP_PENDING_FILE);
}

export function readSetupPending(dataDir) {
  try { return JSON.parse(fs.readFileSync(setupPendingPath(dataDir), 'utf8')); } catch { return null; }
}

function markSetupPending(dataDir, reasons, now = () => new Date()) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(setupPendingPath(dataDir), { reason: 'standalone-client', guard: reasons.map((r) => r.code ?? r), at: now().toISOString() });
}

// What the owner has to do, per guard reason: the component may be gone already and only its pm2 process left over.
function removalSteps(g) {
  const steps = [];
  for (const r of g.reasons) {
    const code = r.code ?? r;
    if (code === 'standalone_installed') steps.push('`zylos remove om-marketplace-client` (needs the owner\'s OK)');
    else if (code === 'standalone_pm2_process') steps.push(`delete its leftover pm2 process with \`pm2 delete ${STANDALONE_SERVICE}\``);
    else if (code === 'standalone_lock_held') steps.push(`stop the process holding its state lock${r.detail ? ` (${r.detail})` : ''}`);
  }
  if (!steps.length) steps.push('`zylos remove om-marketplace-client` (needs the owner\'s OK)', `\`pm2 delete ${STANDALONE_SERVICE}\` if its pm2 process is left over`);
  return steps.join('; then ');
}

function clearSetupPending(dataDir) {
  try { fs.unlinkSync(setupPendingPath(dataDir)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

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
  upgrade = false,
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
    if (upgrade && env.OM_MARKETPLACE_CLIENT_HOME) {
      error(`${PREFIX} OM_MARKETPLACE_CLIENT_HOME is set. Marketplace session-start hooks read only the default data directory (${defaultDataDir(env)}). Move Marketplace state there and unset the override.`);
    }
    if (marketMode(zylosDir) === 'off') {
      log(`${PREFIX} market.mode is off; builtin skills, template shards and Dashboard key not set up`);
      builtinSkip({ dataDir, state: 'skipped-module-off', log, error });
      return 'off';
    }
    const g = await standalone(zylosDir, guard);
    // The built-in creation skills are openmax's own and do not depend on which market client runs: install them
    // either way (cws-marketplace #158).
    builtins({ skillsDir, dataDir, log, error });
    if (g.blocked) {
      markSetupPending(dataDir, g.reasons);
      log(`${PREFIX} the standalone om-marketplace-client is present (${describeGuard(g)}); it is superseded by the market module built into openmax, which stays off while it is there. To remove it: ${removalSteps(g)}. Within 10 minutes after that the built-in module starts and finishes the setup (template shards, Dashboard key) by itself; \`pm2 restart zylos-openmax\` starts it at once.`);
      return 'guarded';
    }
    // installShards and provisionDashboardKey report a failure by their result, not by throwing. A deferred setup is
    // cleared only when both worked, so the module tries it again at its next start. 'core_too_old' counts as not
    // worked: it is also the result when `zylos --version` cannot be read (cws-marketplace #174).
    const shardsOk = shards({ env, zylosDir, log, error }) !== false;
    const key = await dashboardKey({ env, zylosDir, dataDir, log, error });
    const keyOk = key !== 'failed' && key !== 'core_too_old';
    if (!shardsOk || !keyOk) return 'incomplete';
    clearSetupPending(dataDir);
    return 'done';
  } catch (err) {
    error(`${PREFIX} setup failed (${err.message}); run node hooks/lib/market-setup.js to retry`);
    return 'failed';
  }
}

// Called by the market module once it passes the guard: when a setup is pending, finish it now. It was deferred by an
// install or upgrade hook because the standalone client was present (cws-marketplace #158), so removing the standalone
// client needs no manual `node hooks/lib/market-setup.js` and no restart; or the module recorded it because
// zylos-core 1.x has no usable Dashboard key (reason dashboard_key_missing, cws-marketplace #174). The pending file
// stays when the setup fails or a step of it does not work ('incomplete'), so the module tries again on its retry
// backoff. Never throws; resolves to setupMarket's result, or null
// when nothing was pending.
export async function runPendingSetup({ env = process.env, dataDir = resolveDataDir(env), setup = setupMarket, log = console.log, error = console.error } = {}) {
  try {
    const pending = readSetupPending(dataDir);
    if (!pending) return null;
    log(pending.reason === 'dashboard_key_missing'
      ? `${PREFIX} no Dashboard API key on zylos-core 1.x; finishing the market setup to issue it`
      : `${PREFIX} the standalone om-marketplace-client is gone; finishing the market setup deferred while it was present`);
    const r = await setup({ env, dataDir, log, error });
    if (r !== 'done' && readSetupPending(dataDir)) error(`${PREFIX} deferred setup not finished (${r}); it is tried again at the next start`);
    return r;
  } catch (err) {
    error(`${PREFIX} deferred setup failed (${err.message}); it is tried again at the next start`);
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
  // Run by hand (e.g. after a Core upgrade): also align SKILL.md with the installed Core first.
  const { alignSkillManifest } = await import('../../src/market/skill-manifest.js');
  alignSkillManifest();
  const r = await setupMarket();
  process.exit(r === 'failed' || r === 'incomplete' ? 1 : 0);
}
