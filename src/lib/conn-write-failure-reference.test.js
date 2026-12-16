import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

const HEADING = '**A failed write: report it as-is, never retry with changed inputs.**';

function paragraph(text) {
  const start = text.indexOf(HEADING);
  assert.ok(start >= 0, 'failed-write paragraph present');
  const end = text.indexOf('**Large catalogs', start);
  return text.slice(start, end);
}

// Checks the written guardrail for failed connector writes (OPENM-1364 S12:
// an Agent re-cancelled an order with another reason after the first cancel
// failed), not whether a model follows it.
test('conn-operations.md: a failed write is reported as-is, never retried with changed inputs', () => {
  const text = flat('references/conn-operations.md');
  const p = paragraph(text);
  for (const pattern of [
    /tell the user what the provider said, in plain words without changing its meaning, and ask how to proceed/,
    /a gate refusal follows "Gate errors" below: plain words, no codes/,
    /Do \*\*not\*\* retry it on your own with a different business choice the user did not make: no other reason code, amount, recipient, target record, option or action/,
    /A changed retry is a new operation the user never asked for/,
    /The specific fixes this file already prescribes for a named error still apply/,
    /`CONNECT_SHOP_NOT_AUTHORIZED` → a `cipher` from `conn\.shops` \(TikTok Shop; `get_authorized_shops` only when `conn\.shops` is not available\)/,
    /picking a `connectionId` after `needs_selection`/,
    /Retry the \*\*identical\*\* call only when the write certainly did not run: `sent: false`, a 429, or an error whose row in this file says to retry/,
    /After a timeout, a 5xx or no response, the write may already have taken effect: check its result first \(read it back\) or ask the user, and retry only once you know it did not run/,
    /`confirmation_required` is not a failure to retry: run the write confirmation flow/,
    /a confirmed write that then fails stops its card \(`card_stopped`\), so anything further needs a new card/,
    /A failure that names a parameter or business rule is never a reason to retry the same call unchanged\./,
  ]) {
    assert.match(p, pattern);
  }
  // The old exception (identical retry after a timeout / 5xx, or of
  // confirmation_required) must not come back.
  assert.doesNotMatch(p, /transient failure \(timeout, 429 \/ 5xx/);
  assert.doesNotMatch(p, /exactly as returned/);
  // It sits in the universal flow, right after the conn.invoke step.
  assert.ok(text.indexOf(HEADING) > text.indexOf('3. **`conn.invoke {app, action, params}`**'));
  assert.ok(text.indexOf(HEADING) < text.indexOf('**Large catalogs'));
});

test('SKILL.md: connector reflex points to the failed-write rule', () => {
  const text = flat('SKILL.md');
  const at = text.indexOf('**A failed write or send:**');
  assert.ok(at >= 0, 'pointer present');
  assert.ok(at < text.indexOf('**Write confirmation (`connector_confirm`'), 'before the write confirmation section');
  assert.match(text, /never retry it on your own with another reason code, amount, recipient, target record, option or action/);
  assert.match(text, /After a timeout, 5xx or no response, check whether it already took effect before any identical retry/);
  assert.match(text, /`references\/conn-operations\.md` → "A failed write: report it as-is, never retry with changed inputs"/);
});

test('CHANGELOG.md: the entry sits under 2.40.0, the release that shipped it', () => {
  const text = readFileSync(new URL('CHANGELOG.md', root), 'utf8');
  const entry = text.indexOf('**A failed connector write is reported as-is');
  assert.ok(entry >= 0, 'entry present');
  const release = text.indexOf('## [2.40.0]');
  const nextRelease = text.indexOf('\n## [', release + 1);
  assert.ok(release >= 0 && entry > release && entry < nextRelease, 'entry under [2.40.0]');
});
