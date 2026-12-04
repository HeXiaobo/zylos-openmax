import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

test('C4 reply documentation requires stdin message delivery', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
  const replyCards = fs.readFileSync(path.join(ROOT, 'references', 'reply-cards.md'), 'utf8');
  const assetOps = fs.readFileSync(path.join(ROOT, 'references', 'as-operations.md'), 'utf8');

  // Since upstream #868/#358, SKILL.md stays within its 26,000-char body budget
  // and C4 reply invocation details live in references/reply-cards.md.
  assert.match(skill, /\]\(references\/reply-cards\.md\)/);
  assert.match(replyCards, /pipe the complete reply body via stdin/i);
  assert.match(replyCards, /never append it as another CLI argument/i);
  assert.doesNotMatch(assetOps, /c4-send\.js openmax "<conv>" "\[MEDIA:image\]\/path"/);
  assert.match(assetOps, /printf '%s\\n'.*\| node .*c4-send\.js/s);
});
