import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const flat = path => read(path).replace(/\s+/g, ' ');

// These check the written guidance for finding KB files by name
// (kb.search_files, OPENM-1414) and the kb.search parameters the CLI really
// sends, not whether a model follows it.
test('kb-operations.md documents kb.search_files and where its hits go next', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /Finding a file \(image, video, document…\) in the KB by its name \(`kb\.search_files`\)/,
    /\| ✅ \| `kb\.search_files` \| Find \*\*files\*\* \(images, videos, documents…\) by name: case-insensitive part of the file name/,
    /Pages are not returned \(use `kb\.search`\)/,
    /pass `kb_id` as `kbId` and `node_id` as `nodeId` to `kb\.file_download` \/ `kb\.file_preview` \/ `kb\.node_get`/,
    /\| `\{query, kbId\?, limit\?, offset\?\}` \| `GET \/api\/v1\/search\/files` \|/,
    /There is no total: `pagination\.has_more: true` means another page follows \(next `offset` = `offset \+ limit`\); `truncated: true` means the search stopped early/,
    /Output `\{data, pagination: \{limit, offset, has_more\}, truncated\}`/,
  ]) assert.match(text, pattern);
  assert.doesNotMatch(text, /kb\.search_files[^|]*total_count/);
});

test('kb-operations.md lists only the kb.search parameters the CLI sends', () => {
  const text = flat('references/kb-operations.md');
  assert.match(text, /\| ✅ \| `kb\.search` \| [^|]+ \| `\{query, kbId\?, limit\?, offset\?, sort\?\}` \| `GET \/api\/v1\/search\/pages` \|/);
  // No example or parameter list still passes what kb.js drops.
  const searchCalls = read('references/kb-operations.md').match(/kb\.search '\{[^']*\}'/g) ?? [];
  assert.ok(searchCalls.length >= 2);
  for (const call of searchCalls) assert.doesNotMatch(call, /"(sync|folderId|format|authorId|pageSize|pageToken)"/, call);
  assert.doesNotMatch(text, /folderId\?, authorId\?|`sync=true`/);
});

test('as-operations.md points to kb.search_files for files in the KB tree', () => {
  const text = flat('references/as-operations.md');
  assert.doesNotMatch(text, /neither KB retrieval nor `kb\.search` can find it/);
  assert.match(text, /\*\*not in the KB tree\*\*, so no KB command finds it\. \(A file that is in the KB tree is found by name with `kb\.search_files`; `kb\.search` finds pages only\.\)/);
});

test('the kb.search_files usage line matches the documented input', () => {
  const cli = read('src/cli/kb.js');
  assert.match(cli, /kb\.search_files {10}\{query, kbId\?, limit\?, offset\?\} +# GET \/search\/files/);
  assert.match(cli, /kb\.search {16}\{query, kbId\?, limit\?, offset\?, sort\?\}/);
});
