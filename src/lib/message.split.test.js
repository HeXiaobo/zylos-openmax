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
