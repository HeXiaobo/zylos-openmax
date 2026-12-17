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
 * for all such skills (OPENM-1933 / wsb#1062, follow-up of OPENM-1903). It
 * changes nothing: it checks the names (below) and answers
 * {"ok":true,"declined":"<skill>"} — for several skills
 * {"ok":true,"declined":["<skill>", ...]}, in the order given, on one line.
 * The "skills used this turn" scan (src/lib/activity/skills-used.js) reads
 * that line from the call's result in the session log and leaves those
 * skills out of the turn's list, so the page shows them as not used instead
 * of used; a refused call prints no such line and declines nothing. Each
 * skill is one shell-safe word (unlike the other CLIs' JSON parameter).
 *
 * Only skills of this host are accepted (OPENM-1933 / wsb#1062): a misspelled
 * name used to answer ok and decline nothing, while the Agent (asked to say so
 * in its reply) would tell the user the skill was not used. Each operand must
 * be a word the scan maps to a skill_id, read with the scan's own map
 * (buildSkillIdMap) of the same skills dir ($HOME/zylos/.claude/skills,
 * advanceScan's default): a skill directory name (market--weather-query,
 * weekly-report), `local:<dir>` of a non-market directory, a market skill_id
 * from a market directory's `.market-managed`, or a SKILL.md `name`. Every
 * skill in that dir counts, system skills (openmax, comm-bridge …) included;
 * declining one the turn did not use is harmless. Not accepted, as the scan
 * maps them to no skill_id: a `name` two skills claim with different ids
 * (decline it by its directory name), a market directory without a readable
 * `.market-managed`, a directory with no SKILL.md. A market skill that is
 * installed but disabled (moved to the market data dir's disabled/ area,
 * src/market/skills.js) is accepted by its skill_id only: the scan takes an
 * unmapped word as the id itself, so the id still matches the pick while its
 * directory name would match nothing.
 *
 * Output: JSON on stdout, exit 0. Errors are JSON on stderr, exit 1, nothing
 * on stdout, nothing declined — checked in this order:
 *   - usage: no skill, or any operand that is not a shell-safe word;
 *   - skills_dir_unreadable: the skills dir cannot be listed, so no name can
 *     be checked (refused rather than accepted unchecked);
 *   - unknown_skill: one or more operands are not skills of this host
 *     ({"ok":false,"error":"unknown_skill","unknown":[...],"message":...},
 *     each unknown operand once, in the order given). The whole call fails,
 *     the valid operands are not declined either: fix the names (the skill_id
 *     or directory of each pick, from <skill-preference>) and run it again.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_RE } from '../lib/activity/constants.js';
import { buildSkillIdMap } from '../lib/activity/skills-used.js';
import { resolveDataDir } from '../market/config.js';

// The skills dir the "skills used" scan reads: advanceScan / advanceFollow's default (the reporter passes none).
const defaultSkillsDir = () => path.join(process.env.HOME || '/tmp', 'zylos', '.claude/skills');
// Where the market module keeps a disabled skill (src/market/skills.js `areas.disabled`).
const defaultDisabledDir = () => path.join(resolveDataDir(process.env), 'disabled');

export function main(argv = process.argv.slice(2), {
  print = console.log, printErr = console.error, skillsDir = defaultSkillsDir(), disabledDir = defaultDisabledDir(),
} = {}) {
  const [cmd, ...skills] = argv;
  if (cmd !== 'decline' || skills.length === 0 || !skills.every((s) => SKILL_RE.test(s))) {
    printErr(JSON.stringify({ ok: false, error: 'usage', message: 'usage: node src/cli/skills.js decline <skill_id | skill dir> [<skill_id | skill dir> ...]' }));
    return 1;
  }
  const map = buildSkillIdMap({ skillsDir });
  if (!map.readable) {
    printErr(JSON.stringify({ ok: false, error: 'skills_dir_unreadable', message: `cannot read the skills directory ${skillsDir}; nothing was declined` }));
    return 1;
  }
  const disabled = buildSkillIdMap({ skillsDir: disabledDir });
  // What the scan maps to a skill_id (skills-used.js: resolveDir(arg) || resolve(arg) || arg, the last only when
  // it is an id some skill has).
  const recognized = (s) => !!(map.resolveDir(s) || map.resolve(s)) || map.isId(s) || disabled.isId(s);
  const unknown = [...new Set(skills.filter((s) => !recognized(s)))];
  if (unknown.length > 0) {
    printErr(JSON.stringify({
      ok: false, error: 'unknown_skill', unknown,
      message: `not a skill on this machine: ${unknown.join(', ')}; nothing was declined. Fix the names (use the skill_id or skill dir of each picked skill) and run the command again with all of them.`,
    }));
    return 1;
  }
  // One skill: the shape the single-skill marker always answered.
  print(JSON.stringify({ ok: true, declined: skills.length === 1 ? skills[0] : skills }));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
