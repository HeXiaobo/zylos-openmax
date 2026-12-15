#!/usr/bin/env node

/**
 * Skills CLI — the 「不适用」 marker (OPENM-1396, PRD v0.3.43 §6.5, d518).
 *
 * Usage:
 *   node src/cli/skills.js decline <skill_id | skill dir>
 *   node src/cli/skills.js decline local:weekly-report
 *   node src/cli/skills.js decline market--price-grab
 *
 * When a skill the user picked (<skill-preference>) turns out not to apply
 * after the Agent read it, the Agent says so in the reply and runs this. It
 * does nothing but answer {"ok":true,"declined":"<skill>"}: the
 * "skills used this turn" scan (src/lib/activity/skills-used.js) reads the
 * command line from the session log and leaves the skill out of the turn's
 * list, so the page shows it as not used instead of used. The skill is one
 * shell-safe word (unlike the other CLIs' JSON parameter) so the scan can
 * read it back from the command line as written.
 *
 * Output: JSON on stdout, exit 0; a usage error is JSON on stderr, exit 1.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SKILL_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

export function main(argv = process.argv.slice(2), { print = console.log, printErr = console.error } = {}) {
  const [cmd, skill] = argv;
  if (cmd !== 'decline' || argv.length !== 2 || !SKILL_RE.test(skill || '')) {
    printErr(JSON.stringify({ ok: false, error: 'usage', message: 'usage: node src/cli/skills.js decline <skill_id | skill dir>' }));
    return 1;
  }
  print(JSON.stringify({ ok: true, declined: skill }));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
