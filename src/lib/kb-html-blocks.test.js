import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { findBlocks, normalizeText, textHash, tokenize, unescapeText, TOKEN } from './kb-html-blocks.js';

// test/fixtures/kb-html-blocks.golden.json holds cws-core's own answers: each
// source was run through internal/domain/kbhtmledit FindBlocks (the code
// save-page-html-edits checks edits with) and its blocks stored as
// [block, tag, hash, text, inner]. The cases are cws-core's FindBlocks test
// cases plus tokenizer edge cases; `fuzz` holds generated documents (tags in
// any case, attributes, comments, entities, raw text, cut-off endings).
// The JS port must give the same numbers, hashes, texts and byte ranges.
const golden = JSON.parse(readFileSync(new URL('../../test/fixtures/kb-html-blocks.golden.json', import.meta.url), 'utf8'));
const rows = src => findBlocks(src).map(b => [b.block, b.tag, b.hash, b.text, b.inner]);

test('the pinned text hash vectors (FNV-1a 32 of the UTF-8 text)', () => {
  assert.deepEqual(golden.hashVectors, {
    '': '811c9dc5', 'Hi there': 'dc75ca60', '中文': 'c488f045', 'a&b c d': '1b7dc339', '\u{1F600} emoji': 'de688546',
  });
  for (const [text, hash] of Object.entries(golden.hashVectors)) assert.equal(textHash(text), hash, JSON.stringify(text));
});

test('text is normalised like cws-core: ASCII whitespace runs to one space, trimmed, NBSP kept', () => {
  assert.equal(normalizeText(' \t a \n\r\f  b  '), 'a b');
  assert.equal(normalizeText(' x '), ' x ');
  assert.equal(normalizeText('a\u000bb'), 'a\u000bb', 'vertical tab is not html whitespace');
  assert.equal(normalizeText('   '), '');
});

test('character references decode like the Go tokenizer', () => {
  assert.equal(unescapeText('&amp; &amp &lt;b&gt &copy 2026 &notit; &nLt; &bogus; & &#; &#x;'), '& & <b> © 2026 ¬it; ≪⃒ &bogus; & &#; &#x;');
  assert.equal(unescapeText('&#65;&#x42;&#0;&#128;&#x110000;&#55296;&#12345678901;&#X1F600'), 'AB�€���😀');
  assert.equal(unescapeText('&Tab;&NewLine;'), '\t\n');
});

test('cws-core FindBlocks cases and tokenizer edges give the same blocks as cws-core', () => {
  assert.ok(golden.cases.length >= 40);
  for (const c of golden.cases) assert.deepEqual(rows(c.src), c.blocks, c.name);
});

test('generated documents give the same blocks as cws-core', () => {
  assert.ok(golden.fuzz.length >= 150);
  assert.ok(golden.fuzz.filter(c => c.blocks.length > 0).length >= 100);
  for (const [i, c] of golden.fuzz.entries()) assert.deepEqual(rows(c.src), c.blocks, `fuzz case ${i}: ${JSON.stringify(c.src).slice(0, 200)}`);
});

test('same text in two blocks: numbered apart, same hash', () => {
  const blocks = findBlocks('<table><tr><td>Yes</td><td>No</td><td>Yes</td></tr></table>');
  assert.deepEqual(blocks.map(b => [b.block, b.text, b.hash]), [[1, 'Yes', 'b3a43630'], [2, 'No', '61e6be1a'], [3, 'Yes', 'b3a43630']]);
});

test('tokens cover the whole source with no gap or overlap', () => {
  for (const c of [...golden.cases, ...golden.fuzz]) {
    const tokens = tokenize(c.src);
    let at = 0;
    for (const t of tokens) {
      assert.equal(t.start, at, c.src);
      assert.ok(t.end > t.start, c.src);
      at = t.end;
    }
    // A source cut off inside a tag stops early; it then has no blocks.
    if (at !== c.src.length) assert.deepEqual(c.blocks, [], c.src);
  }
  assert.deepEqual(tokenize('<p a=/>x</P>').map(t => [t.type, t.name ?? t.text]), [[TOKEN.START, 'p'], [TOKEN.TEXT, 'x'], [TOKEN.END, 'p']]);
  assert.deepEqual(tokenize('<br/>').map(t => t.type), [TOKEN.SELF_CLOSING]);
});
