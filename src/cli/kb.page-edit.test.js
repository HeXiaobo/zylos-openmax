import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Page edits (wsb#1050): kb.page_content_write always sends a base revision;
// kb.page_html_blocks lists an HTML page's blocks; kb.page_html_edit saves
// edits of single blocks through POST /pages/{page_id}/html-edits.

const cliPath = fileURLToPath(new URL('./kb.js', import.meta.url));
const KB = '55555555-5555-5555-5555-555555555555';
const PAGE = '66666666-6666-6666-6666-666666666666';
const OTHER_PAGE = '88888888-8888-8888-8888-888888888888';
const READ_URL = `https://cws-int.coco.xyz/workspace/knowledge/read/${PAGE}`;

const HTML = '<!doctype html><html><head><title>Q3</title><style>p{}</style></head><body>'
  + '<h1>Q3 report</h1>\n<p class="lead">Revenue <b>up</b> 12%</p>\n<table><tr><td>Yes</td><td>No</td><td>Yes</td></tr></table>\n'
  + '<script>document.write("<p>not a block</p>")</script><p>a &amp; b</p></body></html>';

const envelope = data => ({ data, request_id: 'r1', server_time: '2026-12-17T00:00:00Z' });
const problem = (status, code, detail, meta) => ({ error: { title: 'x', status, code, detail, ...(meta ? { meta } : {}) }, request_id: 'r1' });

function pageItem(extra = {}) {
  return { id: PAGE, kb_id: KB, title: 'Q3 report', path: '/Q3 report', format: 'html', status: 'active', current_revision_id: 9, ...extra };
}

// A cws-core stand-in; `respond(req, body)` returns [status, payload].
async function withServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      const [status, payload] = respond(req, body);
      res.writeHead(status, { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-page-edit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (command, params, { rpcLog = false } = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [cliPath, command, JSON.stringify(params)], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: rpcLog ? '1' : '0', COCO_RPC_LOG_FILE: '' },
      timeout: 20000, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    child.stdin.end();
  });
  return { requests, run, home };
}

const result = stdout => JSON.parse(stdout.slice(stdout.search(/^\{/m)));

function errorPayload(stderr) {
  const lines = stderr.trim().split('\n').filter(line => line.startsWith('{'));
  return JSON.parse(lines[lines.length - 1]);
}

// A page store: GET /pages/{id} (metadata), GET /content (body), PUT
// /content (a write: revision + 1), POST /html-edits (revision + 1).
function pageStore({ revision = 9, body = HTML, format = 'html', onWrite } = {}) {
  const state = { revision, body };
  const respond = (req, sent) => {
    const url = req.url;
    if (req.method === 'GET' && url === `/api/v1/pages/${PAGE}`) return [200, envelope(pageItem({ format, current_revision_id: state.revision }))];
    if (req.method === 'GET' && url === `/api/v1/pages/${PAGE}/content`) return [200, envelope({ page_id: PAGE, revision_id: state.revision, body: state.body })];
    if ((req.method === 'PUT' && url === `/api/v1/pages/${PAGE}/content`) || (req.method === 'POST' && url === `/api/v1/pages/${PAGE}/html-edits`)) {
      const refused = onWrite?.(sent, state);
      if (refused) return refused;
      state.revision += 1;
      if (typeof sent.body === 'string') state.body = sent.body;
      return [200, envelope({ page_id: PAGE, revision_id: state.revision, body: state.body, author_id: 'a1', author_type: 'agent', read_url: READ_URL })];
    }
    if (req.method === 'POST' && url === `/api/v1/kbs/${KB}/pages`) {
      return [200, envelope({ ...pageItem({ id: OTHER_PAGE, current_revision_id: 1 }), node_id: 'n1', read_url: READ_URL })];
    }
    return [404, problem(404, 'KB_ERROR', `unexpected ${req.method} ${url}`)];
  };
  return { state, respond };
}

const writes = requests => requests.filter(r => r.method !== 'GET');

// ---------------------------------------------------------------------------
// kb.page_content_write: the base revision
// ---------------------------------------------------------------------------

test('an explicit baseRevisionId is sent as it is, with no extra read', async t => {
  const store = pageStore();
  const { run, requests } = await withServer(t, store.respond);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: '<p>new</p>', baseRevisionId: 7, message: 'm' });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests, [{ method: 'PUT', url: `/api/v1/pages/${PAGE}/content`,
    body: { body: '<p>new</p>', message: 'm', base_revision_id: 7, auto_save: false } }]);
  const printed = result(out.stdout);
  assert.equal(printed.revision_id, 10);
  assert.equal(printed.base_revision_id, 7);
  assert.equal(printed.base_source, 'given');
  assert.equal('note' in printed, false);
  assert.equal('body' in printed, false);
});

test('baseRevisionId may be given as digits; anything else is refused before sending', async t => {
  const store = pageStore();
  const { run, requests } = await withServer(t, store.respond);
  const ok = await run('kb.page_content_write', { pageId: PAGE, body: 'x', baseRevisionId: '7' });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(requests[0].body.base_revision_id, 7);
  for (const bad of [0, -1, 1.5, 'seven', true]) {
    const out = await run('kb.page_content_write', { pageId: PAGE, body: 'x', baseRevisionId: bad });
    assert.equal(out.code, 1, String(bad));
    assert.match(errorPayload(out.stderr).error, /baseRevisionId must be a revision number/);
  }
  assert.equal(requests.length, 1, 'nothing else sent');
});

test('without baseRevisionId the write is based on the revision of the last body read, not on the current one', async t => {
  const store = pageStore({ revision: 5 });
  const { run, requests, home } = await withServer(t, store.respond);
  const file = path.join(home, 'page.html');
  const read = await run('kb.page_get', { pageId: PAGE, saveTo: file });
  assert.equal(read.code, 0, read.stderr);
  assert.equal(result(read.stdout).revision_id, 5);
  store.state.revision = 6;  // a person saves after the Agent's read
  requests.length = 0;
  const out = await run('kb.page_content_write', { pageId: PAGE, bodyFile: file });
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), [`PUT /api/v1/pages/${PAGE}/content`], 'no read before the write');
  assert.equal(requests[0].body.base_revision_id, 5);
  assert.equal(out.code, 0, out.stderr);
  const printed = result(out.stdout);
  assert.equal(printed.base_source, 'last_read');
  assert.equal(printed.base_revision_id, 5);
});

test('kb.page_content and kb.page_html_blocks record their revision too; a metadata-only kb.page_get does not', async t => {
  const store = pageStore({ revision: 3 });
  const { run, requests } = await withServer(t, store.respond);
  assert.equal((await run('kb.page_content', { pageId: PAGE })).code, 0);
  store.state.revision = 4;
  assert.equal((await run('kb.page_get', { pageId: PAGE })).code, 0);  // metadata only: sees 4, records nothing
  requests.length = 0;
  await run('kb.page_content_write', { pageId: PAGE, body: 'x' });
  assert.equal(writes(requests)[0].body.base_revision_id, 3);

  store.state.revision = 11;
  assert.equal((await run('kb.page_html_blocks', { pageId: PAGE })).code, 0);
  requests.length = 0;
  await run('kb.page_content_write', { pageId: PAGE, body: 'y' });
  assert.equal(writes(requests)[0].body.base_revision_id, 11);
});

test('with no baseRevisionId and no recorded read the write is refused before anything is sent', async t => {
  const store = pageStore({ revision: 9 });
  const { run, requests } = await withServer(t, store.respond);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'x' });
  assert.notEqual(out.code, 0);
  const payload = errorPayload(out.stderr);
  assert.equal(payload.status, 400);
  assert.match(payload.error, /no base revision/);
  assert.match(payload.error, /Nothing was written/);
  assert.match(payload.error, /pass the revision_id you read as baseRevisionId/);
  assert.equal(requests.length, 0, 'not even a read of the current revision');
});

test('each write is recorded: the next write without baseRevisionId is based on it', async t => {
  const store = pageStore({ revision: 2 });
  const { run, requests } = await withServer(t, store.respond);
  assert.equal((await run('kb.page_content_write', { pageId: PAGE, body: 'a', baseRevisionId: 2 })).code, 0);
  requests.length = 0;
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'b' });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => r.method), ['PUT']);
  assert.equal(requests[0].body.base_revision_id, 3);
  assert.equal(result(out.stdout).base_source, 'last_read');
});

test('kb.page_create records the new page\'s first revision', async t => {
  const { run, requests } = await withServer(t, (req, body) => {
    if (req.method === 'POST') return [200, envelope({ ...pageItem({ id: OTHER_PAGE, current_revision_id: 1 }), node_id: 'n1', read_url: READ_URL })];
    return [200, envelope({ page_id: OTHER_PAGE, revision_id: 2, body: body?.body, read_url: READ_URL })];
  });
  assert.equal((await run('kb.page_create', { kbId: KB, title: 'T', body: '# a' })).code, 0);
  requests.length = 0;
  const out = await run('kb.page_content_write', { pageId: OTHER_PAGE, body: '# b' });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => r.method), ['PUT']);
  assert.equal(requests[0].body.base_revision_id, 1);
});

test('records are per page: another page\'s read is not used', async t => {
  const store = pageStore({ revision: 4 });
  const { run, requests } = await withServer(t, (req, body) => {
    if (req.url === `/api/v1/pages/${OTHER_PAGE}`) return [200, envelope(pageItem({ id: OTHER_PAGE, current_revision_id: 20 }))];
    if (req.url === `/api/v1/pages/${OTHER_PAGE}/content`) return [200, envelope({ page_id: OTHER_PAGE, revision_id: 21, read_url: READ_URL })];
    return store.respond(req, body);
  });
  assert.equal((await run('kb.page_content', { pageId: PAGE })).code, 0);
  requests.length = 0;
  const out = await run('kb.page_content_write', { pageId: OTHER_PAGE, body: 'x' });
  assert.notEqual(out.code, 0);
  assert.match(errorPayload(out.stderr).error, /no base revision/);
  assert.equal(requests.length, 0, 'the other page\'s read is not used as a base');
});

test('overwrite: true skips the recorded read and writes over the page as it is now', async t => {
  const store = pageStore({ revision: 5 });
  const { run, requests } = await withServer(t, store.respond);
  assert.equal((await run('kb.page_content', { pageId: PAGE })).code, 0);
  store.state.revision = 8;
  requests.length = 0;
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'x', overwrite: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => r.method), ['GET', 'PUT']);
  assert.equal(requests[1].body.base_revision_id, 8);
  const printed = result(out.stdout);
  assert.equal(printed.base_source, 'overwrite');
  assert.match(printed.note, /overwrite: true replaced the page as it was at the time of writing/);
});

test('overwrite together with baseRevisionId, or not a boolean, is refused before sending', async t => {
  const { run, requests } = await withServer(t, pageStore().respond);
  const both = errorPayload((await run('kb.page_content_write', { pageId: PAGE, body: 'x', baseRevisionId: 3, overwrite: true })).stderr);
  assert.equal(both.status, 400);
  assert.match(both.error, /either baseRevisionId or overwrite: true, not both/);
  const notBool = errorPayload((await run('kb.page_content_write', { pageId: PAGE, body: 'x', overwrite: 'yes' })).stderr);
  assert.match(notBool.error, /overwrite must be true or false/);
  assert.equal(requests.length, 0);
});

test('a page without a readable current revision is not written blind', async t => {
  const { run, requests } = await withServer(t, () => [200, envelope({ id: PAGE, format: 'markdown' })]);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'x', overwrite: true });
  assert.equal(out.code, 1);
  assert.match(errorPayload(out.stderr).error, /cannot tell the page's current revision/);
  assert.deepEqual(requests.map(r => r.method), ['GET']);
});

test('409 KB_REVISION_CONFLICT prints the newer revision, who saved it, the base sent and to re-read', async t => {
  const meta = { current_revision_id: '6', current_revision_author_id: 'u-42', current_revision_author_type: 'user', current_revision_created_at: '2026-12-17T01:02:03Z' };
  const store = pageStore({ revision: 5, onWrite: () => [409, problem(409, 'KB_REVISION_CONFLICT', 'The page was changed by someone else.', meta)] });
  const { run } = await withServer(t, store.respond);
  assert.equal((await run('kb.page_content', { pageId: PAGE })).code, 0);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'stale draft' });
  assert.equal(out.code, 1);
  assert.equal(out.stdout, '');
  const payload = errorPayload(out.stderr);
  assert.equal(payload.status, 409);
  assert.equal(payload.code, 'KB_REVISION_CONFLICT');
  assert.equal(payload.currentRevisionId, 6);
  assert.equal(payload.currentRevisionAuthorId, 'u-42');
  assert.equal(payload.currentRevisionAuthorType, 'user');
  assert.equal(payload.currentRevisionCreatedAt, '2026-12-17T01:02:03Z');
  assert.equal(payload.baseRevisionId, 5);
  assert.equal(payload.baseSource, 'last_read');
  assert.match(payload.hint, /revision 6 was saved by a person at 2026-12-17T01:02:03Z/);
  assert.match(payload.hint, /based on \(5, taken from your last read of the page here\)/);
  assert.match(payload.hint, /Nothing was written\. Do not send the same body again and do not force it with overwrite/);
  assert.match(payload.hint, /Read the page again \(kb\.page_get with saveTo or includeBody\)/);
  assert.match(payload.hint, /ask the person which to keep/);
});

// ---------------------------------------------------------------------------
// kb.page_html_blocks
// ---------------------------------------------------------------------------

test('kb.page_html_blocks lists the blocks of the current revision with cws-core numbers and hashes', async t => {
  const { run, requests } = await withServer(t, pageStore({ revision: 4 }).respond);
  const out = await run('kb.page_html_blocks', { pageId: PAGE });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`).sort(), [`GET /api/v1/pages/${PAGE}`, `GET /api/v1/pages/${PAGE}/content`]);
  const printed = result(out.stdout);
  assert.equal(printed.revision_id, 4);
  assert.equal(printed.format, 'html');
  assert.equal(printed.block_count, 6);
  assert.equal(printed.matched, 6);
  assert.equal(printed.truncated, false);
  assert.equal('body' in printed, false);
  assert.deepEqual(printed.blocks, [
    { block: 1, tag: 'h1', hash: 'f80a8679', text: 'Q3 report' },
    { block: 2, tag: 'p', hash: 'ded2a91e', text: 'Revenue up 12%', html: 'Revenue <b>up</b> 12%' },
    { block: 3, tag: 'td', hash: 'b3a43630', text: 'Yes' },
    { block: 4, tag: 'td', hash: '61e6be1a', text: 'No' },
    { block: 5, tag: 'td', hash: 'b3a43630', text: 'Yes' },
    { block: 6, tag: 'p', hash: 'f405bff0', text: 'a & b' },
  ]);
});

test('kb.page_html_blocks narrows with query, blocks and limit; saveTo writes the body', async t => {
  const { run, home } = await withServer(t, pageStore().respond);
  const q = result((await run('kb.page_html_blocks', { pageId: PAGE, query: 'yes' })).stdout);
  assert.deepEqual(q.blocks.map(b => b.block), [3, 5]);
  assert.equal(q.matched, 2);
  const picked = result((await run('kb.page_html_blocks', { pageId: PAGE, blocks: [2, 6] })).stdout);
  assert.deepEqual(picked.blocks.map(b => b.block), [2, 6]);
  const cut = result((await run('kb.page_html_blocks', { pageId: PAGE, limit: 2 })).stdout);
  assert.deepEqual(cut.blocks.map(b => b.block), [1, 2]);
  assert.equal(cut.truncated, true);
  assert.match(cut.note, /Only the first 2 of 6 blocks are listed/);
  const file = path.join(home, 'body.html');
  const saved = result((await run('kb.page_html_blocks', { pageId: PAGE, saveTo: file, blocks: [1] })).stdout);
  assert.equal(fs.readFileSync(file, 'utf8'), HTML);
  assert.equal(saved.body_file, file);
  assert.equal(saved.body_bytes, Buffer.byteLength(HTML));
  for (const bad of [{ query: '' }, { blocks: [0] }, { blocks: 'x' }, { limit: 0 }]) {
    assert.equal((await run('kb.page_html_blocks', { pageId: PAGE, ...bad })).code, 1, JSON.stringify(bad));
  }
});

test('kb.page_html_blocks on a Markdown page answers KB_PAGE_NOT_HTML; a page without blocks says how to change it', async t => {
  const md = await withServer(t, pageStore({ format: 'markdown', body: '# hi' }).respond);
  const out = await md.run('kb.page_html_blocks', { pageId: PAGE });
  assert.equal(out.code, 1);
  const payload = errorPayload(out.stderr);
  assert.equal(payload.status, 409);
  assert.equal(payload.code, 'KB_PAGE_NOT_HTML');
  assert.match(payload.hint, /kb\.page_content_write and baseRevisionId/);

  const spa = await withServer(t, pageStore({ body: '<div id="app"></div><script>render()</script>' }).respond);
  const empty = result((await spa.run('kb.page_html_blocks', { pageId: PAGE })).stdout);
  assert.equal(empty.block_count, 0);
  assert.match(empty.note, /no blocks that can be edited one by one/);
});

// ---------------------------------------------------------------------------
// kb.page_html_edit
// ---------------------------------------------------------------------------

test('kb.page_html_edit sends the edits as cws-core expects them and prints the new revision', async t => {
  const store = pageStore({ revision: 4 });
  const { run, requests } = await withServer(t, store.respond);
  const out = await run('kb.page_html_edit', {
    pageId: PAGE, baseRevisionId: 4, message: 'Agent: fix Q3 text',
    edits: [
      { block: 2, hash: 'DED2A91E', html: 'Revenue <b>up</b> 15%' },
      { block: '4', hash: '61e6be1a', text: 'No <never> & always' },
      { block: 5, hash: 'b3a43630', delete: true },
      { block: 1, hash: 'f80a8679', style: { fontSize: '20px', textAlign: 'center', color: '' } },
      { block: 6, hash: 'f405bff0', text: 'a and b', style: { font_size: '1.5em', text_align: 'left' } },
    ],
  }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests, [{ method: 'POST', url: `/api/v1/pages/${PAGE}/html-edits`, body: {
    base_revision_id: 4,
    message: 'Agent: fix Q3 text',
    edits: [
      { block: 2, hash: 'ded2a91e', html: 'Revenue <b>up</b> 15%' },
      { block: 4, hash: '61e6be1a', html: 'No &lt;never&gt; &amp; always' },
      { block: 5, hash: 'b3a43630', delete: true },
      { block: 1, hash: 'f80a8679', style: { font_size: '20px', text_align: 'center', color: '' } },
      { block: 6, hash: 'f405bff0', html: 'a and b', style: { font_size: '1.5em', text_align: 'left' } },
    ],
  } }]);
  const rpc = out.stderr.split('\n').filter(line => line.startsWith('[rpc]'));
  assert.equal(rpc.length, 2);
  assert.match(rpc[0], /"edits":"\[REDACTED\]"/);
  assert.doesNotMatch(rpc.join('\n'), /Revenue/);
  const printed = result(out.stdout);
  assert.equal(printed.revision_id, 5);
  assert.equal(printed.base_revision_id, 4);
  assert.equal(printed.edits, 5);
  assert.equal(printed.read_url, READ_URL);
  assert.equal('body' in printed, false);

  // The saved revision is recorded as read.
  requests.length = 0;
  await run('kb.page_content_write', { pageId: PAGE, body: 'x' });
  assert.equal(requests[0].body.base_revision_id, 5);
});

test('kb.page_html_edit passes overwriteRevisionId through when it is above the base', async t => {
  const { run, requests } = await withServer(t, pageStore().respond);
  const out = await run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, overwriteRevisionId: 6, edits: [{ block: 1, hash: 'f80a8679', text: 'T' }] });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests[0].body.overwrite_revision_id, 6);
});

const codePointLength = s => [...s].length;

test('kb.page_html_edit checks the edits before sending', async t => {
  const { run, requests, home } = await withServer(t, pageStore().respond);
  const edit = { block: 1, hash: 'f80a8679', text: 'T' };
  const cases = [
    [{ edits: [edit] }, 400, /baseRevisionId is required: the revision_id printed by kb\.page_html_blocks/],
    [{ baseRevisionId: 0, edits: [edit] }, 400, /baseRevisionId must be a revision number/],
    [{ baseRevisionId: 4 }, 400, /edits is required: a list of 1 to 500 edits/],
    [{ baseRevisionId: 4, edits: [] }, 400, /edits is required/],
    [{ baseRevisionId: 4, edits: Array.from({ length: 501 }, (_, i) => ({ block: i + 1, hash: 'f80a8679', delete: true })) }, 400, /edits holds 501 edits; at most 500/],
    [{ baseRevisionId: 4, edits: [{ ...edit, block: 0 }] }, 400, /edits\[0\]: block must be a block number \(from 1\)/],
    [{ baseRevisionId: 4, edits: [{ ...edit, block: 1.5 }] }, 400, /block must be a block number/],
    [{ baseRevisionId: 4, edits: [{ ...edit, hash: '76a6a0f' }] }, 400, /hash must be the block's 8-character hash/],
    [{ baseRevisionId: 4, edits: [{ ...edit, hash: 'zzzzzzzz' }] }, 400, /hash must be the block's 8-character hash/],
    [{ baseRevisionId: 4, edits: [{ block: 1, hash: 'f80a8679', html: 'x'.repeat(65537) }] }, 400, /65537 characters; one block takes at most 65536/],
    [{ baseRevisionId: 4, edits: [{ ...edit, html: '<b>x</b>' }] }, 400, /either html or text, not both/],
    [{ baseRevisionId: 4, edits: [{ ...edit, style: { fontWeight: 'bold' } }] }, 400, /style\.fontWeight is not supported; only fontSize, color and textAlign/],
    [{ baseRevisionId: 4, edits: [{ ...edit, style: { color: 'x'.repeat(65) } }] }, 400, /style\.color is longer than 64 characters/],
    [{ baseRevisionId: 4, edits: [{ ...edit, style: { textAlign: 3 } }] }, 400, /style\.textAlign must be a string/],
    [{ baseRevisionId: 4, edits: [{ ...edit, delete: 'yes' }] }, 400, /delete must be true or false/],
    [{ baseRevisionId: 4, overwriteRevisionId: 4, edits: [edit] }, 400, /overwriteRevisionId must be above baseRevisionId/],
  ];
  for (const [params, status, pattern] of cases) {
    const out = await run('kb.page_html_edit', { pageId: PAGE, ...params });
    assert.equal(out.code, 1, JSON.stringify(params).slice(0, 80));
    const payload = errorPayload(out.stderr);
    assert.equal(payload.status, status);
    assert.match(payload.error, pattern);
  }
  // The same refusals cws-core gives, with its codes and reasons.
  for (const [edits, reason] of [
    [[{ block: 2, hash: 'ded2a91e', delete: true, text: 'x' }], 'delete_and_edit'],
    [[{ block: 2, hash: 'ded2a91e', style: {} }], 'empty'],
    [[{ block: 2, hash: 'ded2a91e', delete: false }], 'empty'],
    [[{ block: 2, hash: 'ded2a91e', text: 'a' }, { block: 2, hash: 'ded2a91e', style: { color: 'red' } }], 'duplicate'],
  ]) {
    const payload = errorPayload((await run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, edits })).stderr);
    assert.equal(payload.code, 'KB_PAGE_EDIT_INVALID', reason);
    assert.equal(payload.reason, reason);
    assert.equal(payload.block, 2);
    assert.match(payload.error, /Nothing was sent\.$/);
    assert.match(payload.hint, /Nothing was saved: fix the edits and send them again/);
  }
  const editsFile = path.join(home, 'edits.json');
  fs.writeFileSync(editsFile, 'not json');
  assert.match(errorPayload((await run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, editsFile })).stderr).error, /editsFile .* is not JSON/);
  assert.match(errorPayload((await run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, editsFile, edits: [edit] })).stderr).error, /either edits or editsFile, not both/);
  assert.equal(requests.length, 0, 'nothing sent');
  // 65536 characters (an emoji is one) is accepted; long edits come from editsFile.
  fs.writeFileSync(editsFile, JSON.stringify([{ block: 1, hash: 'f80a8679', html: '😀'.repeat(65536) }]));
  const max = await run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, editsFile });
  assert.equal(max.code, 0, max.stderr.slice(0, 300));
  assert.equal(requests.length, 1, 'only the valid call was sent');
  assert.equal(codePointLength(requests[0].body.edits[0].html), 65536);
});

test('kb.page_html_edit maps cws-core refusals to codes and hints', async t => {
  let answer;
  const { run } = await withServer(t, () => answer);
  const call = () => run('kb.page_html_edit', { pageId: PAGE, baseRevisionId: 4, edits: [{ block: 3, hash: 'b3a43630', text: 'Y' }] });
  const cases = [
    [409, 'KB_PAGE_EDIT_BLOCK_MISMATCH', { block: '3', reason: 'block_changed' }, { block: 3, reason: 'block_changed' },
      [/Block 3 of the base revision you sent has other text than the hash says/, /Run kb\.page_html_blocks again/]],
    [409, 'KB_PAGE_EDIT_BLOCK_MISMATCH', { block: '3', reason: 'unknown_block' }, { block: 3, reason: 'unknown_block' },
      [/Block 3 does not exist in the base revision you sent/, /never guess a number or a hash/]],
    [409, 'KB_PAGE_EDIT_BLOCK_MISMATCH', { block: '3', reason: 'block_locked' }, { block: 3, reason: 'block_locked' },
      [/cannot be replaced with html or text/, /removed \(delete: true\) or restyled \(style\)/, /kb\.page_content_write with baseRevisionId/]],
    [400, 'KB_PAGE_EDIT_INVALID', { block: '3', reason: 'invalid_style' }, { block: 3, reason: 'invalid_style' },
      [/A style value for block 3 is not allowed/, /textAlign: left, right, center, justify, start or end/]],
    [400, 'KB_PAGE_EDIT_INVALID', { reason: 'overwrite_not_newer' }, { reason: 'overwrite_not_newer' },
      [/overwriteRevisionId must be the newer revision/]],
    [403, 'KB_PAGE_EDIT_FORBIDDEN', undefined, {}, [/may read this page but not change its content/, /kb\.page_content_write is refused the same way/]],
    [409, 'KB_PAGE_NOT_HTML', undefined, {}, [/not an HTML page, so it has no blocks to edit one by one/]],
    [409, 'KB_REVISION_CONFLICT', { current_revision_id: '7', current_revision_author_type: 'agent' }, { currentRevisionId: 7, currentRevisionAuthorType: 'agent', baseRevisionId: 4, baseSource: 'given' },
      [/revision 7 was saved by an Agent/, /Run kb\.page_html_blocks again/, /overwriteRevisionId only when the person has told you to discard that newer change/]],
    [412, 'KB_PAGE_FROZEN', undefined, {}, [/frozen \(read-only\), so nothing was written/]],
  ];
  for (const [status, code, meta, fields, hints] of cases) {
    answer = [status, problem(status, code, `refused: ${code}`, meta)];
    const out = await call();
    assert.equal(out.code, 1, code);
    const payload = errorPayload(out.stderr);
    assert.equal(payload.status, status, code);
    assert.equal(payload.code, code);
    assert.equal(payload.error, `refused: ${code}`);
    for (const [key, value] of Object.entries(fields)) assert.equal(payload[key], value, `${code} ${key}`);
    for (const hint of hints) assert.match(payload.hint, hint, code);
  }
});
