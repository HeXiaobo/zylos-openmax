#!/usr/bin/env node

/**
 * Market CLI — the embedded market module's commands for the Agent
 * (design v1.3 §3.1-1). Replaces the standalone `market-client <cmd> …`.
 *
 * Usage:
 *   node src/cli/market.js <command> '<json-params>'
 *   node src/cli/market.js status '{}'
 *   node src/cli/market.js disable '{"slug":"demo"}'
 *   node src/cli/market.js request-install '{"skills":["demo"],"reason":"needs PDF export"}'
 *
 * The JSON fields map one to one onto the module's options; the module
 * (src/market/cli.js) validates them and runs the command. `start` is not
 * offered: comm-bridge runs the module (src/lib/market-supervisor.js).
 *
 * Output contract (design v1.3 §2.1/§3.1), the same as the other openmax CLIs:
 * success: JSON on stdout, exit 0. Error: one JSON object
 * {ok:false, error:<code>, message, ...} on ONE line on stderr, exit 1; an
 * interrupt gives error "interrupted" and exit 130 (Ctrl-C) or 143 (SIGTERM) (for an
 * Agent Market write the message says the outcome is unknown).
 * Progress lines go to stderr. The module always runs with --json.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { main as marketMain } from '../market/cli.js';
import { ERROR_CODES, EXIT, interruptCode, isInterruptCode } from '../market/commands.js';
import { AGENT_COMMANDS } from '../market/agent/commands.js';

// Positional fields per command: [field, kind]. kind 'one' = a single string,
// 'list' = an array of strings (or one string), 'words' = optional free text.
export const POSITIONAL = {
  status: [], sync: [], submissions: [], 'install-requests': [], 'install-permission': [],
  rollback: [['slug', 'one']], enable: [['slug', 'one']], disable: [['slug', 'one']], uninstall: [['slug', 'one']],
  'submit-skill': [['dir', 'one']],
  'submit-template': [['file', 'one']],
  'my-created': [], 'fetch-version': [],
  search: [['words', 'words']],
  'request-install': [['skills', 'list']],
  'confirm-install': [['proposalId', 'one'], ['choices', 'list']],
  'decline-install': [['proposalId', 'one']],
};

const VALUE_FIELDS = {
  changelog: '--changelog', categoryId: '--category-id', iconPreset: '--icon-preset', examples: '--examples', name: '--name',
  description: '--description', i18n: '--i18n', org: '--org', limit: '--limit', state: '--state', channel: '--channel',
  channelDetail: '--channel-detail', ownerMessageId: '--owner-message-id', ownerMessageText: '--owner-message-text',
  ownerMessageFile: '--owner-message-file', wait: '--wait',
  skillId: '--skill-id', templateId: '--template-id', baseVersionId: '--base-version',
  kind: '--kind', skillVersion: '--skill-version', templateVersion: '--template-version', out: '--out',
};
const FLAG_FIELDS = { json: '--json', dryRun: '--dry-run', personal: '--personal', ownerMessageTextStdin: '--owner-message-text-stdin' };

export const USAGE = `usage: node src/cli/market.js <command> '<json>'
  status '{}'                                   module state (incl. guard), orgs, last pulls, installed content, queue, alerts
  sync '{}'                                     run one poll round now
  rollback|enable|disable|uninstall '{"slug":"<slug>"}'
  submit-skill '{"dir":"<dir>"}'                package a directory with SKILL.md and submit it as a new skill
  submit-template '{"file":"<manifest.json>"}'  submit an expert template manifest
  my-created '{"kind":"skill|template"}'       list the owner's created skills and/or expert templates
  fetch-version '{"skillVersion":"<uuid>","out":"<dir>"}' or '{"templateVersion":"<uuid>","out":"<file>"}'
  submissions '{}'                              submissions made from this Agent
  search '{"words":"<text>","categoryId":"<id>","limit":10}'
  install-permission '{}'                       who may confirm installs on this Agent
  request-install '{"skills":["<slug|id>",...],"reason":"<text>" | ["<per skill>",...]}'   1-3 skills
  install-requests '{"state":"<state>"}'
  confirm-install '{"proposalId":"<id>","choices":"all" | ["<n|skill_id>",...], <owner evidence>}'
  decline-install '{"proposalId":"<id>", <owner evidence>}'
    owner evidence: "channel":"workspace|lark|telegram|other", "channelDetail", "ownerMessageId",
    and/or the owner's reply verbatim: "ownerMessageText", "ownerMessageFile" or "ownerMessageTextStdin":true
submit fields: dryRun, personal, changelog, categoryId, iconPreset (template), examples, name, description, i18n (skill)
new versions: skillId or templateId together with baseVersionId
agent market commands: "org":"<org_id>" (default: the primary org)
sync, rollback, enable, disable and uninstall: "wait":<seconds> (default 900) for the running module to answer
output: JSON on stdout and exit 0 on success; on error one JSON object {"ok":false,"error":"<code>","message":...} on one line on stderr and exit 1
  (error "interrupted" with exit 130 on Ctrl-C, exit 143 on SIGTERM)
  codes: usage, config, refused, busy, failed, market_check_unavailable, mode_off, guard_tripped, interrupted, or a more specific code from the market`;

export class UsageError extends Error {}

function strings(field, v, kind) {
  if (kind === 'words') {
    if (v == null) return [];
    if (typeof v !== 'string') throw new UsageError(`${field} must be a string`);
    return v.trim() ? [v] : [];
  }
  const list = kind === 'list' && Array.isArray(v) ? v : [v];
  if (v == null || list.length === 0 || list.some((x) => typeof x !== 'string' || x === '')) {
    throw new UsageError(`${field} must be ${kind === 'list' ? 'a non-empty string or array of strings' : 'a non-empty string'}`);
  }
  return list;
}

// Translates (command, params) into the module's argv. Throws UsageError.
export function toArgv(cmd, params) {
  const positional = POSITIONAL[cmd];
  if (!positional) throw new UsageError(`unknown command: ${cmd ?? '(none)'}`);
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new UsageError('params must be a JSON object');
  const argv = [cmd];
  const known = new Set(positional.map(([f]) => f));
  for (const [field, kind] of positional) argv.push(...strings(field, params[field], kind));
  for (const [k, v] of Object.entries(params)) {
    if (known.has(k)) continue;
    if (FLAG_FIELDS[k]) {
      if (typeof v !== 'boolean') throw new UsageError(`${k} must be true or false`);
      if (v) argv.push(FLAG_FIELDS[k]);
    } else if (k === 'reason') {
      for (const r of strings('reason', v, 'list')) argv.push('--reason', r);
    } else if (VALUE_FIELDS[k]) {
      if (typeof v !== 'string' && typeof v !== 'number') throw new UsageError(`${k} must be a string or number`);
      argv.push(VALUE_FIELDS[k], String(v));
    } else {
      throw new UsageError(`unknown field for ${cmd}: ${k}`);
    }
  }
  return argv;
}

// The error object for what the module printed when it did not succeed: its own JSON error when it printed one,
// otherwise its text under the code named by its exit code.
export function errorObject(code, text) {
  try {
    const doc = JSON.parse(text);
    if (doc && typeof doc === 'object' && !Array.isArray(doc) && doc.ok === false && typeof doc.error === 'string') {
      return { ...doc, message: doc.message ?? doc.error };
    }
  } catch { /* not JSON */ }
  return { ok: false, error: ERROR_CODES[code] ?? 'failed', message: text.trim() || `exit code ${code}` };
}

// The Agent Market commands only call the market API and handle no signal themselves (sync, rollback, enable, disable
// and uninstall do, in the module). For them one top-level handler turns Ctrl-C / SIGTERM into the interrupted error.
// A write may already have reached the market, so its message says the outcome is unknown and names the read command
// that shows it.
const WRITE_RESULT = {
  'submit-skill': 'submissions', 'submit-template': 'submissions',
  'request-install': 'install-requests', 'confirm-install': 'install-requests', 'decline-install': 'install-requests',
};
export function interruptedError(cmd) {
  const read = WRITE_RESULT[cmd];
  return {
    ok: false, error: 'interrupted',
    message: read
      ? `interrupted; the outcome is unknown: the request may already have reached the market. Check with \`node src/cli/market.js ${read} '{}'\``
      : 'interrupted',
  };
}
export function agentInterruptHandler(cmd, { printErr, exit = (code) => process.exit(code) }) {
  return (sig) => { printErr(JSON.stringify(interruptedError(cmd))); exit(interruptCode(sig)); };
}

// print: stdout (success JSON); printErr: stderr (the error object, one line, and progress lines). Returns 0, 1, or 130 / 143
// when the command was interrupted (SIGINT / SIGTERM).
export async function main(argv = process.argv.slice(2), {
  env = process.env, print = (l) => process.stdout.write(`${l}\n`), printErr = (l) => process.stderr.write(`${l}\n`), run = marketMain,
} = {}) {
  const [cmd, raw = '{}'] = argv;
  if (cmd === 'help' || cmd === '--help') { print(USAGE); return EXIT.OK; }
  const failWith = (obj, code = EXIT.FAILED) => {
    printErr(JSON.stringify(obj));
    if (obj.error !== 'interrupted') return EXIT.FAILED;
    return isInterruptCode(code) ? code : interruptCode('SIGINT');
  };
  let moduleArgv;
  try {
    if (argv.length > 2) throw new UsageError('pass the parameters as one JSON argument');
    let params;
    try { params = JSON.parse(raw); } catch { throw new UsageError('params are not valid JSON'); }
    moduleArgv = toArgv(cmd, params);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return failWith({ ok: false, error: 'usage', message: err.message, usage: USAGE });
  }
  if (!moduleArgv.includes('--json')) moduleArgv.push('--json');
  const out = [];
  let code;
  const onSignal = AGENT_COMMANDS.has(cmd) ? agentInterruptHandler(cmd, { printErr }) : null;
  if (onSignal) { process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); }
  try {
    code = await run(moduleArgv, { env, print: (l) => out.push(l), note: printErr });
  } catch (err) {
    return failWith({ ok: false, error: 'failed', message: `${cmd} failed: ${err?.message || err}` });
  } finally {
    if (onSignal) { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); }
  }
  const text = out.join('\n');
  if (code === EXIT.OK) {
    if (text) print(text);
    return EXIT.OK;
  }
  return failWith(errorObject(code, text), code);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  // An interrupted command may leave a step or a wait behind; exit now instead of waiting for it.
  if (isInterruptCode(code)) process.exit(code);
  process.exitCode = code;
}
