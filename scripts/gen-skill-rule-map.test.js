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
  assert.equal(check(map, files, [{ ...decl, text: 'Rule B: a different wording that no row was generated from.' }]).length, 1);
  // Old line still verbatim somewhere: the entry is stale.
  assert.equal(generate({ 'SKILL.md': A, 'references/r.md': B }, [{ ...decl, text: B }]).errors.length, 1);
  // Hash of no old line, missing why, wrong file.
  assert.ok(generate(files, [decl, { ...decl, old: 'ffffffffffff' }]).errors.length >= 1);
  assert.equal(generate(files, [{ ...decl, why: '' }]).errors.length >= 1, true);
  assert.ok(generate(files, [{ ...decl, file: 'SKILL.md' }]).errors.length >= 1);
});
