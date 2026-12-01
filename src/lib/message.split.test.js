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

// A fence longer than maxLen has to be cut. Its blocks used to be found again
// on the unsent rest, where the fence's closing line read as an opener, so the
// prose after the log was sent inside a fence and rendered as code.
test('splitMessage closes and reopens a fence it has to cut, and keeps the prose after it out of code', () => {
  const log = `\`\`\`log\n${Array.from({ length: 95 }, (_, i) => `10:${String(i % 60).padStart(2, '0')}:00 worker-${i % 7} processed batch ${i} ok`).join('\n')}\n\`\`\``;
  const prose = Array.from({ length: 8 }, (_, i) => `Finding ${i + 1}: ${'what the log shows and what to do next. '.repeat(7)}`);
  const chunks = splitMessage(`Here is the log:\n\n${log}\n\n${prose.join('\n\n')}`, 3000);

  assert.ok(log.length > 3000);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3000);
    let inFence = false;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('```')) inFence = !inFence;
      else if (inFence) assert.ok(!line.startsWith('Finding'), `prose inside a fence: ${line.slice(0, 40)}`);
    }
    assert.equal(inFence, false, 'every chunk closes the fences it opens');
  }
  assert.ok(chunks[0].startsWith('Here is the log:\n\n```log\n'), 'no near-empty first chunk');
  assert.ok(chunks[1].startsWith('```log\n'), 'the cut fence is reopened with its info string');
});

test('splitMessage still ends when a fence opening line is longer than maxLen', () => {
  const text = `\`\`\`${'x'.repeat(700)}\n${Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')}\n\`\`\`\n\nafter`;
  const chunks = splitMessage(text, 300);
  assert.ok(chunks.every((c) => c.length <= 300));
  assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});
