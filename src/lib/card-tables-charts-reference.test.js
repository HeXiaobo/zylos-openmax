import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// Checks the written rules for tables and charts in cards, not whether a
// model follows them. The total-row convention is the only way the platform
// tells a total from a data row, so it must stay in both files.
test('SKILL.md and comm-operations.md teach tables (with the total row) and charts', () => {
  const skill = flat('SKILL.md');
  assert.doesNotMatch(skill, /no raw HTML, images or tables/);
  assert.match(skill, /A total row is the last row, with every non-empty cell wrapped whole in `\*\*…\*\*` and its first cell not empty/);
  assert.match(skill, /`chart_type` is `line`, `bar` or `pie`; ≤31 `labels`; `line` \/ `bar` take 1–3 series, `pie` exactly 1/);
  assert.match(skill, /one unit per chart \(two different units → two charts\)/);
  assert.match(skill, /≤2 charts, and tables \+ charts \+ images ≤3 together/);

  const ops = flat('references/comm-operations.md');
  assert.match(ops, /the \*\*last\*\* row, every non-empty cell wrapped whole in `\*\*…\*\*`, and its first cell not empty; the table needs at least 2 body rows besides it/);
  assert.match(ops, /Up to 8 columns and 20 data rows plus 1 total row per table; at most 2 tables per card/);
  assert.match(ops, /`null` is missing data and is drawn as a gap; `0` is a real zero/);
  assert.match(ops, /\*\*When it is refused\*\*/);
});
