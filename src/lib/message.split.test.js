import assert from 'node:assert/strict';
import test from 'node:test';

import { splitMessage } from './message.js';

// Each chunk is its own message: a table cut between rows sends rows without
// their header (plain text), a fence cut at a blank line inside it is left
// unclosed. Both used to happen when the last break that fit was inside one.
test('splitMessage breaks before a table or a fenced block rather than inside it', () => {
  const table = ['| 名称 | 花费（¥） |', '| --- | ---: |',
    ...Array.from({ length: 20 }, (_, i) => `| row${i} | ${i},000.00 |`)].join('\n');
  const tableChunks = splitMessage(`${'x'.repeat(500)}\n\n${table}`, 600);
  assert.deepEqual(tableChunks, ['x'.repeat(500), table]);

  const fence = `\`\`\`js\n${Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('\n')}\`\`\``;
  const fenceChunks = splitMessage(`${'y'.repeat(400)}\n\n${fence}`, 600);
  assert.deepEqual(fenceChunks, ['y'.repeat(400), fence]);
});

// Each chunk renders on its own: its fences must close (CommonMark: same
// marker character, at least as long, nothing after it) and no line starting
// with `prose` may sit inside one.
function assertProseOutOfCode(chunks, prose, maxLen) {
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLen);
    let mark = null;
    for (const line of chunk.split('\n')) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (!mark) {
        if (m) mark = m[1];
      } else if (m && m[1][0] === mark[0] && m[1].length >= mark.length && !line.slice(m[0].length).trim()) {
        mark = null;
      } else {
        assert.ok(!line.startsWith(prose), `prose inside a fence: ${line.slice(0, 40)}`);
      }
    }
    assert.equal(mark, null, 'every chunk closes the fences it opens');
  }
}

// A fence longer than maxLen has to be cut. Its blocks used to be found again
// on the unsent rest, where the fence's closing line read as an opener, so the
// prose after the log was sent inside a fence and rendered as code.
test('splitMessage closes and reopens a fence it has to cut, and keeps the prose after it out of code', () => {
  const log = `\`\`\`log\n${Array.from({ length: 95 }, (_, i) => `10:${String(i % 60).padStart(2, '0')}:00 worker-${i % 7} processed batch ${i} ok`).join('\n')}\n\`\`\``;
  const prose = Array.from({ length: 8 }, (_, i) => `Finding ${i + 1}: ${'what the log shows and what to do next. '.repeat(7)}`);
  const chunks = splitMessage(`Here is the log:\n\n${log}\n\n${prose.join('\n\n')}`, 3000);

  assert.ok(log.length > 3000);
  assertProseOutOfCode(chunks, 'Finding', 3000);
  assert.ok(chunks[0].startsWith('Here is the log:\n\n```log\n'), 'no near-empty first chunk');
  assert.ok(chunks[1].startsWith('```log\n'), 'the cut fence is reopened with its info string');
});

test('splitMessage still ends when a fence opening line is longer than maxLen', () => {
  const text = `\`\`\`${'x'.repeat(700)}\n${Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')}\n\`\`\`\n\nafter`;
  const chunks = splitMessage(text, 300);
  assert.ok(chunks.every((c) => c.length <= 300));
  assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});

// A code line longer than maxLen right before the closing line can put the
// hard cut inside that line; split there, the rest of the marker reopened a
// fence in the next chunk and the prose after it rendered as code.
test('splitMessage does not split a fence closing line on a hard cut', () => {
  const prose = Array.from({ length: 6 }, (_, i) => `Finding ${i}: ${'what the long line means. '.repeat(8)}`);
  const text = `Intro:\n\n\`\`\`\`json\n${'x'.repeat(5966)}\n\`\`\`\`\n\n${prose.join('\n\n')}`;
  assertProseOutOfCode(splitMessage(text, 3000), 'Finding', 3000);
});

// Three backticks used as inline code at the start of a line are not a fence
// (CommonMark: a backtick fence's info string has no backtick), so the text
// splits exactly as it would with any other characters there.
test('splitMessage does not treat ```inline code``` at the start of a line as a fence', () => {
  const paras = Array.from({ length: 12 }, (_, i) => `Note ${i}: ${'what the test run showed on the branch. '.repeat(7)}`);
  paras[1] = '```npm test``` passed on the branch.';
  const text = paras.join('\n\n');
  const neutral = text.replace('```npm test```', "'''npm test'''");
  assert.deepEqual(splitMessage(text, 3000).map((c) => c.length), splitMessage(neutral, 3000).map((c) => c.length));
});

