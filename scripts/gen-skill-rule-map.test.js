import assert from 'node:assert/strict';
import test from 'node:test';

import { buildMap, checkMap, lineHash, normLine, renderMap } from './gen-skill-rule-map.mjs';

// The deliberate-rewording workflow of the #868 rule map, on a small synthetic
// SKILL.md: a reworded rule passes only when declared, and an undeclared
// change or removal still fails, both in the generator and in the check.

const OLD = [
  '---', 'name: x', '---',
  '## Section',
  'Rule A: always ask the requester before sending anything out.',
  'Rule B: never retry a failed write with changed inputs on your own.',
].join('\n');
const A = 'Rule A: always ask the requester before sending anything out.';
const B = 'Rule B: never retry a failed write with changed inputs on your own.';
const B2 = 'Rule B: never retry a failed write or send with other inputs on your own.';
const hashOf = line => lineHash(normLine(line));

const generate = (files, reworded = []) => {
  const built = buildMap(OLD, files, reworded);
  return { ...built, map: renderMap('base', built) };
};
const check = (map, files, reworded = []) => checkMap(map, f => files[f], reworded).lost;

test('baseline: kept and moved rules map and check clean', () => {
  const files = { 'SKILL.md': A, 'references/r.md': B };
  const g = generate(files);
  assert.deepEqual([g.missing, g.errors], [[], []]);
  assert.match(g.map, /\| SKILL\.md \| kept \|/);
  assert.match(g.map, /\| references\/r\.md \| moved \|/);
  assert.deepEqual(check(g.map, files), []);
});

test('an undeclared rewording fails the check and the generator writes no map', () => {
  const before = generate({ 'SKILL.md': A, 'references/r.md': B }).map;
  const files = { 'SKILL.md': A, 'references/r.md': B2 };
  assert.equal(check(before, files).length, 1);
  const g = generate(files);
  assert.equal(g.missing.length, 1);
  assert.match(g.missing[0], new RegExp(`hash ${hashOf(B)}`));
});

test('a declared rewording regenerates as "reworded" and checks clean', () => {
  const files = { 'SKILL.md': A, 'references/r.md': B2 };
  const reworded = [{ rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'test' }];
  const g = generate(files, reworded);
  assert.deepEqual([g.missing, g.errors], [[], []]);
  assert.match(g.map, new RegExp(`\\| references/r\\.md \\| reworded \\| ${hashOf(B)}>${hashOf(B2)} \\|`));
  assert.deepEqual(check(g.map, files, reworded), []);
});

test('deleting a migrated rule without a declaration still fails', () => {
  const before = generate({ 'SKILL.md': A, 'references/r.md': B }).map;
  const files = { 'SKILL.md': A, 'references/r.md': '' };
  assert.equal(check(before, files).length, 1);
  assert.equal(generate(files).missing.length, 1);
});

test('a declaration does not cover a later removal or another edit of the new wording', () => {
  const reworded = [{ rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'test' }];
  const map = generate({ 'SKILL.md': A, 'references/r.md': B2 }, reworded).map;
  for (const text of ['', 'Rule B: something else entirely, written later on.']) {
    const files = { 'SKILL.md': A, 'references/r.md': text };
    assert.equal(check(map, files, reworded).length, 1);
    assert.equal(generate(files, reworded).errors.length, 1);
  }
});

test('a row cannot be marked "reworded" by hand, and stale or bogus entries are refused', () => {
  const files = { 'SKILL.md': A, 'references/r.md': B2 };
  const decl = { rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'test' };
  const map = generate(files, [decl]).map;
  assert.equal(check(map, files, []).length, 1, 'reworded row without its entry');
  // Text in no file and not what the row was generated from: both are reported.
  const lostText = check(map, files, [{ ...decl, text: 'Rule B: a different wording that no row was generated from.' }]);
  assert.equal(lostText.length, 2);
  assert.ok(lostText.some((m) => /disagree/.test(m)), 'the row and the entry disagree');
  // Old line still verbatim somewhere: the entry is stale.
  assert.equal(generate({ 'SKILL.md': A, 'references/r.md': B }, [{ ...decl, text: B }]).errors.length, 1);
  // Hash of no old line, missing why, wrong file.
  assert.ok(generate(files, [decl, { ...decl, old: 'ffffffffffff' }]).errors.length >= 1);
  assert.equal(generate(files, [{ ...decl, why: '' }]).errors.length >= 1, true);
  assert.ok(generate(files, [{ ...decl, file: 'SKILL.md' }]).errors.length >= 1);
});

// Deliberate removal (#868 R8): a declared {removed: true} entry, and the
// workarounds it replaces (hand-deleting a map row, aliasing to another rule).
const C = 'Rule C: confirm in the IM channel before preparing any connector write.';
const OLD3 = `${OLD}\n${C}`;
const gen3 = (files, reworded = []) => {
  const built = buildMap(OLD3, files, reworded);
  return { ...built, map: renderMap('base', built) };
};
const BASE3 = { 'SKILL.md': A, 'references/r.md': `${B}\n${C}` };
const NO_C = { 'SKILL.md': A, 'references/r.md': B };
const removeC = { rule: 'R-003', old: hashOf(C), removed: true, why: 'rule retired in #999' };

test('a declared removal regenerates as "removed" and checks clean', () => {
  const g = gen3(NO_C, [removeC]);
  assert.deepEqual([g.missing, g.errors], [[], []]);
  assert.equal(g.rows.length, 3, 'the row stays, numbered as before');
  assert.match(g.map, new RegExp(`\\| R-003 \\| \\d+ \\| Section \\| — \\| removed \\| ${hashOf(C)} \\|`));
  assert.deepEqual(check(g.map, NO_C, [removeC]), []);
  assert.deepEqual(checkMap(g.map, f => NO_C[f], [removeC], { expectRows: 3 }).lost, []);
});

test('an undeclared deletion fails, and a "removed" row needs its declaration', () => {
  const before = gen3(BASE3).map;
  assert.equal(check(before, NO_C).length, 1);
  assert.equal(gen3(NO_C).missing.length, 1);
  const removedMap = gen3(NO_C, [removeC]).map;
  assert.equal(check(removedMap, NO_C, []).length, 1, 'removed row without its entry');
  assert.equal(check(removedMap, NO_C, [{ ...removeC, removed: undefined, file: 'references/r.md', text: B }]).length >= 1, true);
  // Declared removed while the line is still there: stale.
  assert.equal(gen3(BASE3, [removeC]).errors.length, 1);
  assert.equal(check(before, BASE3, [removeC]).length, 1, 'entry with no removed row is stale in the check too');
});

test('a hand-deleted or renumbered map row fails the check', () => {
  const map = gen3(BASE3).map;
  const dropRow = id => map.split('\n').filter(l => !l.startsWith(`| ${id} |`)).join('\n');
  // Middle row: R-001, R-003 is not contiguous.
  const lostMid = checkMap(dropRow('R-002'), f => BASE3[f], [], { expectRows: 3 }).lost;
  assert.ok(lostMid.some(l => /expected R-002/.test(l)), lostMid.join('\n'));
  // Last row: contiguous, but the pinned count catches it.
  const lostLast = checkMap(dropRow('R-003'), f => BASE3[f], [], { expectRows: 3 }).lost;
  assert.ok(lostLast.some(l => /2 rows, expected 3/.test(l)), lostLast.join('\n'));
});

test('a rewording onto another rule\'s wording (alias) is rejected', () => {
  // Delete C and "reword" it to A, which is still in SKILL.md as R-001.
  const alias = { rule: 'R-003', old: hashOf(C), file: 'SKILL.md', text: A, why: 'alias' };
  const g = gen3(NO_C, [alias]);
  assert.ok(g.errors.some(e => /wording of another rule/.test(e)), g.errors.join('\n'));
  // Same in the check, against a map built without the guard.
  const forged = gen3(BASE3).map.replace(
    new RegExp(`\\| references/r\\.md \\| moved \\| ${hashOf(C)} \\|`),
    `| SKILL.md | reworded | ${hashOf(C)}>${hashOf(A)} |`);
  assert.ok(check(forged, NO_C, [alias]).some(e => /wording of another rule/.test(e)));
  // Two rewordings onto the same new line are rejected as well.
  const both = [
    { rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'x' },
    { rule: 'R-003', old: hashOf(C), file: 'references/r.md', text: B2, why: 'y' },
  ];
  assert.ok(gen3({ 'SKILL.md': A, 'references/r.md': B2 }, both).errors.some(e => /also the new wording of R-002/.test(e)));
});

test('a malformed entry gives a readable error naming it, never a TypeError', () => {
  const files = { 'SKILL.md': A, 'references/r.md': B2 };
  const good = { rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'test' };
  const bad = [
    { ...good, text: null },
    { rule: 'R-002', old: hashOf(B), file: 'references/r.md', why: 'test' },
    { rule: 'R-002', old: hashOf(B), removed: 'yes', why: 'test' },
    { rule: 'R-002', old: hashOf(B), removed: true, why: 'test', text: B2 },
    null,
    'R-002',
  ];
  const map = generate(files, [good]).map;
  for (const entry of bad) {
    let g;
    assert.doesNotThrow(() => { g = generate(files, [entry]); }, `generate threw on ${JSON.stringify(entry)}`);
    assert.ok(g.errors.some(e => /entry 1\b/.test(e)), `${JSON.stringify(entry)}: ${g.errors.join('\n')}`);
    let lost;
    assert.doesNotThrow(() => { lost = check(map, files, [entry]); }, `checkMap threw on ${JSON.stringify(entry)}`);
    assert.ok(lost.some(e => /entry 1\b/.test(e)), `${JSON.stringify(entry)}: ${lost.join('\n')}`);
  }
  assert.ok(check(map, files, {}).some(e => /must be a JSON array/.test(e)));
});

test('the check shares the generator\'s validator: empty why, duplicates and stale entries fail', () => {
  const files = { 'SKILL.md': A, 'references/r.md': B2 };
  const decl = { rule: 'R-002', old: hashOf(B), file: 'references/r.md', text: B2, why: 'test' };
  const map = generate(files, [decl]).map;
  assert.deepEqual(check(map, files, [decl]), []);
  for (const why of ['', '   ', undefined]) {
    assert.ok(check(map, files, [{ ...decl, why }]).some(e => /non-empty why/.test(e)), `why=${JSON.stringify(why)}`);
  }
  assert.ok(check(map, files, [decl, decl]).some(e => /declared twice/.test(e)));
  assert.ok(check(map, files, [decl, { ...removeC, rule: 'R-009', old: 'ffffffffffff' }]).some(e => /no map row is removed/.test(e)));
});
