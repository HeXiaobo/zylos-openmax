import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lastPageRead, pageReadsDir, PAGE_READS_MAX, recordPageRead } from './kb-page-reads.js';

function withHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-page-reads-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('a recorded read is returned for its org and page only', t => {
  const home = withHome(t);
  assert.equal(lastPageRead('org-a', 'p1'), null);
  assert.equal(recordPageRead({ orgId: 'org-a', pageId: 'p1', revisionId: 5, via: 'kb.page_content' }), true);
  assert.ok(pageReadsDir().startsWith(home));
  const read = lastPageRead('org-a', 'p1');
  assert.equal(read.revision_id, 5);
  assert.equal(read.via, 'kb.page_content');
  assert.match(read.at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(lastPageRead('org-b', 'p1'), null);
  assert.equal(lastPageRead('org-a', 'p2'), null);
  recordPageRead({ orgId: 'org-a', pageId: 'p1', revisionId: 7, via: 'kb.page_content_write' });
  assert.equal(lastPageRead('org-a', 'p1').revision_id, 7);
  assert.deepEqual(fs.readdirSync(pageReadsDir()).filter(n => n.endsWith('.tmp')), [], 'no temporary file left');
});

test('nothing is recorded without a usable org, page or revision; a broken file reads as none', t => {
  withHome(t);
  for (const bad of [{ orgId: '', pageId: 'p', revisionId: 1 }, { orgId: 'o', pageId: '', revisionId: 1 },
    { orgId: 'o', pageId: 'p', revisionId: 0 }, { orgId: 'o', pageId: 'p', revisionId: '3' }, { orgId: 'o', pageId: 'p' }]) {
    assert.equal(recordPageRead(bad), false, JSON.stringify(bad));
  }
  recordPageRead({ orgId: 'o', pageId: 'p', revisionId: 2 });
  const [file] = fs.readdirSync(pageReadsDir());
  fs.writeFileSync(path.join(pageReadsDir(), file), '{broken');
  assert.equal(lastPageRead('o', 'p'), null);
});

test('only the newest records are kept', t => {
  withHome(t);
  for (let i = 1; i <= PAGE_READS_MAX + 3; i++) recordPageRead({ orgId: 'o', pageId: `p${i}`, revisionId: i });
  assert.equal(fs.readdirSync(pageReadsDir()).length, PAGE_READS_MAX);
  assert.equal(lastPageRead('o', `p${PAGE_READS_MAX + 3}`).revision_id, PAGE_READS_MAX + 3);
});
