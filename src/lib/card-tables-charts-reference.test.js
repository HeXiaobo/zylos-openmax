import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// Checks the written rules for tables and charts in cards, not whether a
// model follows them. The total-row convention is the only way the platform
// tells a total from a data row, so it must stay in both files.
test('reply-cards.md and comm-operations.md teach tables (with the total row) and charts', () => {
  // Since #868 "Writing the card" lives in references/reply-cards.md, which SKILL.md
  // tells the Agent to read before sending any card.
  assert.match(flat('SKILL.md'), /\]\(references\/reply-cards\.md\)/);
  const skill = flat('references/reply-cards.md');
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

  // A wide table is split, never trimmed, and each split table carries its own total.
  for (const text of [skill, ops]) {
    assert.match(text, /Never drop a field on your own/);
    assert.match(text, /phone numbers/);
  }
  assert.match(skill, /each split table its own\. A ratio there \(conversion rate, unit price, CPC, ROAS\) is recomputed from the row's totals, never added up or averaged; `\*\*—\*\*`, bold like the rest of the row, only where nothing can be computed/);
  assert.match(ops, /each repeating the first column/);
  assert.match(ops, /those 4 tables go on 2 cards of 2 tables each/);
  assert.match(ops, /A cell holds a bold dash `\*\*—\*\*` only when nothing can be computed from the table's own totals/);
  assert.match(ops, /a plain `—` is a cell that is not bold, and the row is then not read as a total/);

  // A ratio in a total row is recomputed from the totals; shares of one whole add up to 100%.
  assert.match(ops, /A ratio in the total row is recomputed, never added up or averaged/);
  assert.match(ops, /average 3\.82%, but 52 conversions over 1,495 clicks is 3\.48%/);
  assert.match(ops, /A ratio in a subtotal row is recomputed from that part's own totals, when its numerator and denominator are both columns of the part/);

  // Split by rows, shares stay shares of the whole table; partial rows are not forced to 100%.
  assert.match(ops, /a part's subtotal share is the sum of the shares shown in that part — the parts' subtotals then add up to exactly 100\.0%\. A part's subtotal never says 100\.0%/);
  assert.match(skill, /a `\*\*小计\*\*` row's share is the sum of the part's shown shares, never 100\.0%/);
  assert.match(ops, /Two remainders that tie go to the earlier row: 1 \/ 1 \/ 1 gives 33\.4% \/ 33\.3% \/ 33\.3%/);
  assert.match(ops, /show their shares as they are, do not make them add up to 100%, and do not write 100\.0% in the total row/);
  assert.match(skill, /largest-remainder method \(ties to the earlier row\)/);
  assert.match(skill, /with only some rows shown \(top N, highlights\) they are shown as they are, not made to add up/);
  assert.match(ops, /\| \*\*合计\*\* \| \*\*4,430\.50\*\* \| \*\*1,495\*\* \| \*\*52\*\* \| \*\*2\.96\*\* \| \*\*3\.48%\*\* \| \*\*85\.20\*\* \|/);
  for (const text of [skill, ops]) assert.match(text, /largest-remainder method/);
  assert.match(skill, /add up to exactly 100% wherever they appear \(table, sentence, `fallback_text`\), and their total row says `\*\*100\.0%\*\*`/);
  assert.match(ops, /39\.7% \/ 26\.1% \/ 22\.4% \/ 11\.8% = 100\.0%, where rounding each one gives 39\.8 \+ 26\.1 \+ 22\.4 \+ 11\.8 = 100\.1%/);
  assert.match(ops, /\| \*\*合计\*\* \| \*\*2,210\.50\*\* \| \*\*39,420\*\* \| \*\*1,443\*\* \| \*\*49\*\* \| \*\*—\*\* \|/);
  // The user's own numbers, summaries and totals included, are shown as given; a mismatch is reported, not fixed.
  for (const text of [skill, ops]) assert.match(text, /Never replace the user's numbers/);
  assert.match(skill, /show the originals unchanged and state the difference in the conclusion for the user to check; use recomputed numbers only when the user asks for a recompute from the details/);
  assert.match(ops, /draw the original numbers unchanged and state the difference separately in the conclusion/);
  assert.match(ops, /「F 汇总表 1,658\.38，按明细算 6,012\.26，差 4,353\.88，请核对」/);

  // A row split's parts are subtotals; the whole-table total goes in the opening sentence.
  for (const text of [skill, ops]) assert.match(text, /`\*\*小计\*\*`/);
  assert.match(skill, /each part ends with a `\*\*小计\*\*` row for its own rows \(never `\*\*合计\*\*`\), and the opening sentence gives the full-table total/);
  assert.match(ops, /The full-table total goes in the opening conclusion sentence/);
});
