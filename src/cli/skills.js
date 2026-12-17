#!/usr/bin/env node

/**
 * Skills CLI — the 「不适用」 marker (OPENM-1396, PRD v0.3.43 §6.5, d518).
 *
 * Usage:
 *   node src/cli/skills.js decline <skill_id | skill dir> [<skill_id | skill dir> ...]
 *   node src/cli/skills.js decline local:weekly-report
 *   node src/cli/skills.js decline market--price-grab local:weekly-report sk_mkt_1
 *
 * When a skill the user picked (<skill-preference>) turns out not to apply
 * after the Agent read it, the Agent says so in the reply and runs this, once
 * for all such skills (OPENM-1903). It does nothing but answer
 * {"ok":true,"declined":"<skill>"} — for several skills
 * {"ok":true,"declined":["<skill>", ...]}, in the order given: the
 * "skills used this turn" scan (src/lib/activity/skills-used.js) reads the
 * command line from the session log and leaves the skills out of the turn's
 * list, so the page shows them as not used instead of used. Each skill is one
 * shell-safe word (unlike the other CLIs' JSON parameter) so the scan can
 * read it back from the command line as written. The scan skips an operand
 * the shell expands (`$s` of a loop: which skill is unknown) and, like this
 * CLI, declines nothing for a call with an operand written out that is not
 * such a word.
 *
 * Output: JSON on stdout, exit 0; a usage error (no skill, or any operand
 * that is not a shell-safe word: nothing is declined) is JSON on stderr, exit 1.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SKILL_RE } from '../lib/activity/constants.js';

export function main(argv = process.argv.slice(2), { print = console.log, printErr = console.error } = {}) {
  const [cmd, ...skills] = argv;
  if (cmd !== 'decline' || skills.length === 0 || !skills.every((s) => SKILL_RE.test(s))) {
    printErr(JSON.stringify({ ok: false, error: 'usage', message: 'usage: node src/cli/skills.js decline <skill_id | skill dir> [<skill_id | skill dir> ...]' }));
    return 1;
  }
  // One skill: the shape the single-skill marker always answered.
  print(JSON.stringify({ ok: true, declined: skills.length === 1 ? skills[0] : skills }));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
