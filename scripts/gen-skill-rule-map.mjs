#!/usr/bin/env node
/**
 * Regenerate the #868 rule map (docs/skill-design/skill-slim-868-rule-map.md):
 *
 *   node scripts/gen-skill-rule-map.mjs [<git ref of the pre-split SKILL.md>]
 *
 * The ref defaults to BASE_REF (origin/main the split was last merged with).
 * Every non-trivial line of that SKILL.md body becomes one rule R-nnn with the
 * file that now holds it verbatim (SKILL.md when the core kept it, otherwise
 * the reference it moved to). REWRITTEN below names the old index lines the
 * core replaced on purpose; any other line found nowhere is an error and no
 * map is written.
 *
 * src/lib/skill-slim-coverage.test.js reads the map and fails when a mapped
 * line is no longer in its target file.
 *
 * Deliberately rewording or removing a rule after the split (the old line is
 * no longer anywhere in the current text):
 *
 *   1. Make the edit in SKILL.md or the reference.
 *   2. Run the coverage test. It names the rule (R-nnn) and the old line; the
 *      map row has the old line's Hash.
 *   3. In docs/skill-design/skill-slim-868-reworded.json add (or update) one
 *      entry per old line:
 *      - reworded (also a rule moved to another file):
 *        { "rule": "R-nnn", "old": "<that Hash>", "file": "<file holding the
 *        new wording>", "text": "<the new line, verbatim>", "why": "<reason / PR>" }
 *      - removed on purpose (the rule no longer applies):
 *        { "rule": "R-nnn", "old": "<that Hash>", "removed": true,
 *        "why": "<reason / PR>" }
 *   4. Run `node scripts/gen-skill-rule-map.mjs`, then the coverage test, and
 *      commit the edit, the JSON entry and the map diff together for review.
 *
 * A reworded row says "reworded" with Hash `<old>><new>`; a removed row says
 * "removed" with Target "—" and Hash `<old>`. Rows are never deleted or
 * renumbered by hand: the test requires R-001..R-RULE_COUNT, contiguous. It
 * accepts a reworded or removed row only when the JSON declares that old hash
 * (the same validator as the generator: shape, non-empty why, no duplicates,
 * no stale entries), a reworded entry's text hashes to <new>, is still in the
 * declared file, and is not the wording of another rule (an alias would drop
 * that rule's content silently: declare the removal instead). A line removed
 * or changed without an entry still fails, and so does an entry that no longer
 * matches (stale, wrong file, text edited again: update the entry's text).
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const MAP_PATH = 'docs/skill-design/skill-slim-868-rule-map.md';
export const BASE_REF = 'bbe27fe';
export const REWORDED_PATH = 'docs/skill-design/skill-slim-868-reworded.json';
/** Rules in the map generated from BASE_REF: rows are never deleted, only declared removed. */
export const RULE_COUNT = 696;

// Lines of the pre-split body that the core replaced with a summary on purpose
// (the old Layer-3 index text, which described the old layout).
export const REWRITTEN = [
  '**This file (SKILL.md) is Layer 1+2**',
  '**Loading strategy**: this table gives only a summary',
  '| Module | Responsible for what | Typical trigger scenario | File |',
  '| **TM** |', '| **KB** |', '| **AS** |', '| **Comm** |', '| **Core** |', '| **Connect** |',
  '| **Channel** |', '| **Billing** |', '| **Onboarding** |',
  'The top of each Layer 3 doc has its own four-part summary',
];

/**
 * One comparable unit per line: no heading marks, no indentation, single
 * spaces, and a Markdown link to a `.md` file reduced to its label: where a
 * link points is navigation, checked by the link test, not a rule (a moved
 * line may drop a link to its own file, or spell it relative to references/).
 */
export function normLine(line) {
  return line.trim().replace(/^#{1,6}\s+/, '')
    .replace(/\[([^\]]+)\]\((?:\.\.\/|references\/)?[\w.-]+\.md(?:#[\w-]*)?\)/g, '$1')
    .replace(/\s+/g, ' ');
}

/** Fence markers, table rules and other near-empty lines carry no rule. */
export function isRuleLine(norm) {
  return (norm.match(/[\p{L}\p{N}]/gu) || []).length >= 12;
}

export function lineHash(norm) {
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

export function hashesOf(text) {
  return new Set(text.split('\n').map(normLine).filter(isRuleLine).map(lineHash));
}

export function skillFiles(dir = root) {
  const refs = fs.readdirSync(path.join(dir, 'references')).filter((n) => n.endsWith('.md')).sort();
  return ['SKILL.md', ...refs.map((n) => `references/${n}`)];
}

/** The declared rewordings and removals: [{rule, old, file, text, why}] / [{rule, old, removed: true, why}]. */
export function readReworded(dir = root) {
  const file = path.join(dir, REWORDED_PATH);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

/**
 * Validate the declared entries themselves; shared by buildMap and checkMap.
 * setOf(file) returns the line hashes of a current skill file, or null when
 * there is no such file. oldHashes: the hashes of the old SKILL.md's rule
 * lines (a reworded text may not be the wording of another rule).
 * Returns {errors, byOld}; byOld holds only well-formed, first-declared entries.
 */
export function rewordErrors(reworded, setOf, oldHashes = new Set()) {
  const errors = [];
  const byOld = new Map();
  const newHashes = new Map();
  if (!Array.isArray(reworded)) return { errors: [`${REWORDED_PATH}: must be a JSON array`], byOld };
  for (const [i, e] of reworded.entries()) {
    const where = `${REWORDED_PATH} entry ${i + 1}${e && typeof e.rule === 'string' ? ` (${e.rule})` : ''}`;
    const isObj = e && typeof e === 'object';
    const okOld = isObj && typeof e.old === 'string' && /^[0-9a-f]{12}$/.test(e.old);
    const okWhy = isObj && typeof e.why === 'string' && e.why.trim() !== '';
    if (isObj && 'removed' in e) {
      if (!okOld || e.removed !== true || !okWhy || 'file' in e || 'text' in e) {
        errors.push(`${where}: a removal needs old (12-hex hash), removed: true and a non-empty why, and no file or text`);
        continue;
      }
    } else if (!okOld || typeof e.file !== 'string' || typeof e.text !== 'string' || !okWhy) {
      errors.push(`${where}: a rewording needs old (12-hex hash), file, text and a non-empty why (or removed: true for a removal)`);
      continue;
    }
    if (byOld.has(e.old)) { errors.push(`${where}: old hash ${e.old} declared twice`); continue; }
    byOld.set(e.old, e);
    if (e.removed) continue;
    const norm = normLine(e.text);
    if (!isRuleLine(norm)) { errors.push(`${where}: text is not a rule line (to drop the rule, declare removed: true instead)`); continue; }
    const h = lineHash(norm);
    const set = setOf(e.file);
    if (!set) errors.push(`${where}: unknown file ${e.file}`);
    else if (!set.has(h)) errors.push(`${where}: text is not a line of ${e.file} (edited again? update the entry's text)`);
    if (h !== e.old && oldHashes.has(h)) errors.push(`${where}: text is the wording of another rule of the old SKILL.md (hash ${h}): that would drop ${e.rule || e.old} silently; declare it removed instead`);
    if (newHashes.has(h)) errors.push(`${where}: text is also the new wording of ${newHashes.get(h)}: declare one of them removed instead`);
    else newHashes.set(h, e.rule || e.old);
  }
  return { errors, byOld };
}

/**
 * Build the map from the old SKILL.md text and the current files.
 * files: {path: text}; reworded: the declared entries.
 * Returns {rows, missing, errors}; a map may be written only when both lists are empty.
 */
export function buildMap(oldText, files, reworded = []) {
  const lines = oldText.split('\n');
  const bodyStart = lines.indexOf('---', 1) + 1;
  const names = Object.keys(files);
  const sets = Object.fromEntries(names.map((f) => [f, hashesOf(files[f])]));
  const oldHashes = new Set(lines.slice(bodyStart).map(normLine).filter(isRuleLine).map(lineHash));
  const { errors, byOld } = rewordErrors(reworded, (f) => sets[f] || null, oldHashes);
  const used = new Set();
  const rows = [];
  const missing = [];
  let section = '(top)';
  for (let i = bodyStart; i < lines.length; i++) {
    const raw = lines[i];
    if (/^#{1,4} /.test(raw)) section = normLine(raw);
    const norm = normLine(raw);
    if (!isRuleLine(norm)) continue;
    const h = lineHash(norm);
    const id = `R-${String(rows.length + 1).padStart(3, '0')}`;
    const holders = names.filter((f) => sets[f].has(h));
    const inCore = holders.includes('SKILL.md');
    const ref2 = holders.find((f) => f !== 'SKILL.md');
    let target = inCore ? 'SKILL.md' : ref2;
    let treatment = inCore ? (ref2 ? 'kept (also in reference)' : 'kept') : 'moved';
    let hash = h;
    const decl = byOld.get(h);
    if (decl) used.add(h);
    if (target && decl) errors.push(`${REWORDED_PATH}: ${decl.rule || h} is declared ${decl.removed ? 'removed' : 'reworded'} but old line ${i + 1} is still verbatim in ${target}: remove the entry`);
    if (!target && decl && decl.removed) {
      target = '—';
      treatment = 'removed';
    } else if (!target && decl) {
      target = decl.file;
      treatment = 'reworded';
      hash = `${h}>${lineHash(normLine(decl.text))}`;
    } else if (!target) {
      if (!REWRITTEN.some((p) => norm.startsWith(p))) missing.push(`${id} (old line ${i + 1}, hash ${h}): ${norm.slice(0, 100)}`);
      target = '—';
      treatment = 'rewritten (index)';
    }
    const excerpt = norm.slice(0, 70).replace(/\|/g, '\\|').replace(/`/g, "'");
    rows.push(`| ${id} | ${i + 1} | ${section.slice(0, 50).replace(/\|/g, '\\|')} | ${target} | ${treatment} | ${hash} | ${excerpt} |`);
  }
  for (const e of byOld.values()) {
    if (!used.has(e.old)) errors.push(`${REWORDED_PATH}: ${e.rule || e.old} names an old hash that is no line of the old SKILL.md`);
  }
  return { rows, missing, errors, oldLineCount: lines.length };
}

/**
 * Check a map against the current files and the declared rewordings/removals.
 * readFile(path) returns the file's text. expectRows: the pinned row count
 * (RULE_COUNT for the real map). Returns {rows, lost}: the problems found.
 */
export function checkMap(mapText, readFile, reworded = [], { expectRows } = {}) {
  const rows = mapText.split('\n').filter((line) => /^\| R-\d{3} \|/.test(line))
    .map((line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim()));
  const sets = {};
  const setOf = (f) => {
    if (!(f in sets)) {
      let text;
      try { text = readFile(f); } catch { text = undefined; }
      sets[f] = typeof text === 'string' ? hashesOf(text) : null;
    }
    return sets[f];
  };
  const lost = [];
  if (expectRows !== undefined && rows.length !== expectRows) {
    lost.push(`rule map has ${rows.length} rows, expected ${expectRows}: never delete a row; declare the removal and regenerate`);
  }
  rows.forEach(([id], i) => {
    const want = `R-${String(i + 1).padStart(3, '0')}`;
    if (id !== want) lost.push(`row ${i + 1} is ${id}, expected ${want}: rows are never deleted or renumbered by hand; declare the removal and regenerate`);
  });
  const oldHashes = new Set(rows.map((r) => (r[5] || '').split('>')[0]));
  const { errors, byOld } = rewordErrors(reworded, setOf, oldHashes);
  lost.push(...errors);
  const used = new Set();
  let rewritten = 0;
  for (const [id, line, , target, treatment, hash] of rows) {
    if (treatment === 'removed') {
      const decl = byOld.get(hash);
      if (!decl || !decl.removed) { lost.push(`${id} (old line ${line}) is "removed" but ${REWORDED_PATH} declares no removal for ${hash}`); continue; }
      used.add(hash);
      if (target !== '—') lost.push(`${id} (old line ${line}): a removed row has no target: regenerate the map`);
      continue;
    }
    if (target === '—') {
      if (treatment !== 'rewritten (index)') lost.push(`${id} has no target`);
      rewritten += 1;
      continue;
    }
    if (treatment === 'reworded') {
      const [oldHash, newHash] = hash.split('>');
      const decl = byOld.get(oldHash);
      if (!decl || decl.removed) { lost.push(`${id} (old line ${line}) is "reworded" but ${REWORDED_PATH} declares no rewording for ${oldHash}`); continue; }
      used.add(oldHash);
      if (decl.file !== target || lineHash(normLine(decl.text)) !== newHash) { lost.push(`${id} (old line ${line}): map row and ${REWORDED_PATH} disagree: regenerate the map`); continue; }
      // The new wording still being in the file is checked once, by rewordErrors.
      continue;
    }
    if (!setOf(target)?.has(hash)) lost.push(`${id} (old line ${line}, hash ${hash}) → ${target}`);
  }
  for (const e of byOld.values()) {
    if (!used.has(e.old)) lost.push(`${REWORDED_PATH}: ${e.rule || e.old} is declared but no map row is ${e.removed ? 'removed' : 'reworded'} for ${e.old}: remove the entry, or regenerate the map`);
  }
  if (rewritten > REWRITTEN.length) lost.push(`${rewritten} rewritten rows; only the old index may be rewritten`);
  return { rows: rows.length, lost };
}

export function renderMap(ref, built) {
  const { rows, oldLineCount } = built;
  return `# SKILL.md slim (#868): rule map

Generated by \`node scripts/gen-skill-rule-map.mjs ${ref}\`; checked by \`src/lib/skill-slim-coverage.test.js\`.

One row per non-trivial line of the pre-split SKILL.md body (\`${ref}\`, ${oldLineCount} lines). **Line** is the line
in that file, **Target** the file that holds the line verbatim now (compared after trimming, collapsing whitespace and
dropping heading marks), **Hash** the first 12 hex digits of the sha256 of that normalized line. "kept" = still in the
always-loaded core; "moved" = only in the named reference; "rewritten (index)" = the old Layer-3 index text, replaced
by the new Operation Guide Index; "reworded" = deliberately reworded after the split, declared in
\`${REWORDED_PATH}\` (Hash = old>new; see the header of \`scripts/gen-skill-rule-map.mjs\` for the steps).

| Rule | Line | Original section | Target | Treatment | Hash | Excerpt |
|---|---|---|---|---|---|---|
${rows.join('\n')}
`;
}

function main() {
  const ref = process.argv[2] || BASE_REF;
  const old = execFileSync('git', ['show', `${ref}:SKILL.md`], { cwd: root, encoding: 'utf8' });
  const files = Object.fromEntries(skillFiles().map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
  const built = buildMap(old, files, readReworded());
  if (built.missing.length || built.errors.length) {
    if (built.missing.length) {
      console.error(`Lines of ${ref}:SKILL.md found in no file (restore them, or declare a deliberate rewording or removal in ${REWORDED_PATH}; steps in the header of this script):\n${built.missing.join('\n')}`);
    }
    if (built.errors.length) console.error(built.errors.join('\n'));
    console.error('No map written.');
    process.exit(1);
  }
  fs.writeFileSync(path.join(root, MAP_PATH), renderMap(ref, built));
  const count = (t) => built.rows.filter((r) => r.includes(`| ${t} |`)).length;
  console.log(`${built.rows.length} rules: ${count('kept') + count('kept (also in reference)')} kept, ${count('moved')} moved, ${count('reworded')} reworded, ${count('removed')} removed, ${count('rewritten (index)')} rewritten`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
