import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('./kb.js', import.meta.url));
const KB = '55555555-5555-5555-5555-555555555555';
const PAGE = '66666666-6666-6666-6666-666666666666';
const NODE = '77777777-7777-7777-7777-777777777777';
const READ_URL = `https://cws-int.coco.xyz/workspace/knowledge/read/${PAGE}`;
const LIMIT = 10 * 1024 * 1024;

// Markup, quotes, a closing script tag, non-ASCII text and an emoji: the body
// must reach cws-core and come back byte for byte.
const HTML = '<!doctype html>\n<html><head><style>body{font:14px "PingFang SC"}</style></head>'
  + '<body><h1>季度报告 📊</h1><script>const d = {"a":"</sc" + "ript>"}; document.title = \'x & y\';</script>'
  + '<img src="data:image/png;base64,iVBORw0KGgo="></body></html>\n';

const envelope = data => ({ data, request_id: 'r1', server_time: '2026-11-29T00:00:00Z' });

// A cws-core stand-in: `respond(req, body)` returns [status, payload, contentType?].
async function withServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      const [status, payload, type] = respond(req, body);
      res.writeHead(status, { 'content-type': type || (status < 400 ? 'application/json' : 'application/problem+json') });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-html-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (command, params, { stdin, rpcLog = false } = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [cliPath, command, JSON.stringify(params)], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: rpcLog ? '1' : '0', COCO_RPC_LOG_FILE: '' },
      timeout: 20000, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
  return { requests, run, home };
}

// The CLI prints pretty JSON on stdout; [rpc] lines (when on) go to stderr.
function result(stdout) {
  return JSON.parse(stdout.slice(stdout.search(/^\{/m)));
}

function errorPayload(stderr) {
  const lines = stderr.trim().split('\n').filter(line => line.startsWith('{'));
  return JSON.parse(lines[lines.length - 1]);
}

function pageItem(extra = {}) {
  return { id: PAGE, kb_id: KB, title: 'Q3 dashboard', path: '/Q3 dashboard', format: 'html', status: 'active', current_revision_id: 3, ...extra };
}

test('kb.page_create sends format html with the body from bodyFile byte for byte and prints read_url', async t => {
  const { run, requests, home } = await withServer(t, () => [200, envelope({ ...pageItem({ current_revision_id: 1 }), node_id: NODE, read_url: READ_URL })]);
  const file = path.join(home, 'report.html');
  fs.writeFileSync(file, HTML);
  const out = await run('kb.page_create', { kbId: KB, title: 'Q3 dashboard', format: 'html', bodyFile: file, parentId: NODE, message: 'publish' });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests, [{ method: 'POST', url: `/api/v1/kbs/${KB}/pages`,
    body: { title: 'Q3 dashboard', format: 'html', body: HTML, parent_id: NODE, message: 'publish' } }]);
  const printed = result(out.stdout);
  assert.equal(printed.read_url, READ_URL);
  assert.equal(printed.node_id, NODE);
  assert.equal(printed.format, 'html');
});

test('a UTF-8 BOM at the start of bodyFile is dropped, the rest is sent unchanged', async t => {
  const { run, requests, home } = await withServer(t, () => [200, envelope({ ...pageItem(), node_id: NODE, read_url: READ_URL })]);
  const file = path.join(home, 'bom.html');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(HTML)]));
  const out = await run('kb.page_create', { kbId: KB, title: 'T', format: 'html', bodyFile: file });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests[0].body.body, HTML);
});

test('the page body stays out of the [rpc] log lines on stderr', async t => {
  const { run, home } = await withServer(t, () => [200, envelope({ ...pageItem(), node_id: NODE, read_url: READ_URL })]);
  const file = path.join(home, 'report.html');
  fs.writeFileSync(file, HTML);
  const out = await run('kb.page_create', { kbId: KB, title: 'Q3 dashboard', format: 'html', bodyFile: file }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  const rpc = out.stderr.split('\n').filter(line => line.startsWith('[rpc]'));
  assert.equal(rpc.length, 2);
  assert.match(rpc[0], /"body":"\[REDACTED\]"/);
  assert.match(rpc[0], /"format":"html"/);
  for (const line of rpc) assert.doesNotMatch(line, /季度报告/);
  assert.equal(result(out.stdout).read_url, READ_URL);
});

test('kb.page_content_write reads the body from stdin, prints read_url and body_bytes, not the body', async t => {
  const { run, requests } = await withServer(t, (req, body) => [200, envelope({
    page_id: PAGE, revision_id: 4, body: body.body, author_id: 'a1', author_type: 'agent', read_url: READ_URL })]);
  const out = await run('kb.page_content_write', { pageId: PAGE, bodyFile: '-', baseRevisionId: 3, message: 'refresh' }, { stdin: HTML, rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests, [{ method: 'PUT', url: `/api/v1/pages/${PAGE}/content`,
    body: { body: HTML, message: 'refresh', base_revision_id: 3, auto_save: false } }]);
  assert.doesNotMatch(out.stdout + out.stderr, /季度报告/, 'neither the [rpc] lines nor the result carry the body');
  assert.equal(out.stderr.split('\n').filter(line => line.startsWith('[rpc]')).length, 2);
  const printed = result(out.stdout);
  assert.equal(printed.read_url, READ_URL);
  assert.equal(printed.revision_id, 4);
  assert.equal(printed.body_bytes, Buffer.byteLength(HTML));
  assert.equal('body' in printed, false);
});

test('kb.page_content_write with an inline body still works', async t => {
  const { run, requests } = await withServer(t, (req, body) => [200, envelope({ page_id: PAGE, revision_id: 2, body: body.body, read_url: READ_URL })]);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: '# Notes', baseRevisionId: 1 });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests[0].body.body, '# Notes');
  assert.deepEqual(result(out.stdout), { page_id: PAGE, revision_id: 2, read_url: READ_URL, body_bytes: 7, base_revision_id: 1, base_source: 'given' });
});

test('a body of exactly 10 MiB is sent; one byte more is refused before sending', async t => {
  const { run, requests, home } = await withServer(t, () => [200, envelope({ ...pageItem(), node_id: NODE, read_url: READ_URL })]);
  const atLimit = path.join(home, 'at-limit.html');
  const prefix = '<!doctype html><p>';
  fs.writeFileSync(atLimit, prefix + 'x'.repeat(LIMIT - prefix.length));
  const ok = await run('kb.page_create', { kbId: KB, title: 'Big', format: 'html', bodyFile: atLimit });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(requests.length, 1);
  assert.equal(Buffer.byteLength(requests[0].body.body), LIMIT);

  const over = path.join(home, 'over.html');
  fs.writeFileSync(over, prefix + 'x'.repeat(LIMIT - prefix.length + 1));
  const refused = await run('kb.page_create', { kbId: KB, title: 'Big', format: 'html', bodyFile: over });
  assert.equal(refused.code, 1);
  assert.equal(requests.length, 1, 'nothing sent');
  const payload = errorPayload(refused.stderr);
  assert.equal(payload.status, 413);
  assert.equal(payload.code, 'KB_PAGE_CONTENT_TOO_LARGE');
  assert.equal(payload.limitBytes, LIMIT);
  assert.equal(payload.actualBytes, LIMIT + 1);
  assert.equal(payload.error, `Page body is ${LIMIT + 1} bytes (UTF-8); the limit is ${LIMIT} bytes (10 MiB) per page. Nothing was sent.`);
  assert.match(payload.hint, new RegExp(`The page body is ${LIMIT + 1} bytes \\(UTF-8\\) and a knowledge base page holds at most ${LIMIT} bytes \\(10 MiB\\), so nothing was written`));
  assert.match(payload.hint, /split it into several pages/);
});

test('the limit counts UTF-8 bytes, not characters', async t => {
  const { run, requests } = await withServer(t, () => [200, envelope({})]);
  const chars = Math.floor(LIMIT / 3) + 1; // under the limit in characters, over it in bytes
  const out = await run('kb.page_content_write', { pageId: PAGE, bodyFile: '-' }, { stdin: '中'.repeat(chars) });
  assert.equal(out.code, 1);
  assert.equal(requests.length, 0);
  assert.equal(errorPayload(out.stderr).actualBytes, chars * 3);
});

test('cws-core 413 KB_PAGE_CONTENT_TOO_LARGE prints its message, the two sizes and the hint', async t => {
  const detail = 'Page content is 10485800 bytes; the limit is 10485760 bytes.';
  const { run } = await withServer(t, () => [413, { error: { title: 'Request Entity Too Large', status: 413, code: 'KB_PAGE_CONTENT_TOO_LARGE',
    detail, meta: { limit_bytes: '10485760', actual_bytes: '10485800' } }, request_id: 'r1' }]);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: 'x', baseRevisionId: 3 });
  assert.equal(out.code, 1);
  const payload = errorPayload(out.stderr);
  assert.equal(payload.error, detail);
  assert.equal(payload.status, 413);
  assert.equal(payload.code, 'KB_PAGE_CONTENT_TOO_LARGE');
  assert.equal(payload.limitBytes, 10485760);
  assert.equal(payload.actualBytes, 10485800);
  assert.match(payload.hint, /The page body is 10485800 bytes \(UTF-8\) and a knowledge base page holds at most 10485760 bytes \(10 MiB\)/);
});

test('the sizes are also read from numeric details', async t => {
  const { run } = await withServer(t, () => [413, { error: { status: 413, code: 'KB_PAGE_CONTENT_TOO_LARGE', detail: 'too large',
    details: { limit_bytes: 10485760, actual_bytes: 12000000 } } }]);
  const payload = errorPayload((await run('kb.page_create', { kbId: KB, title: 'T', format: 'html', body: '<p>x</p>' })).stderr);
  assert.equal(payload.limitBytes, 10485760);
  assert.equal(payload.actualBytes, 12000000);
});

test('cws-core 403 KB_HTML_DISABLED says HTML pages are off and not to retry as HTML', async t => {
  const { run } = await withServer(t, () => [403, { error: { title: 'Forbidden', status: 403, code: 'KB_HTML_DISABLED',
    detail: 'HTML pages are not enabled.' }, request_id: 'r1' }]);
  const out = await run('kb.page_create', { kbId: KB, title: 'T', format: 'html', body: '<p>x</p>' });
  assert.equal(out.code, 1);
  const payload = errorPayload(out.stderr);
  assert.equal(payload.status, 403);
  assert.equal(payload.code, 'KB_HTML_DISABLED');
  assert.equal(payload.error, 'HTML pages are not enabled.');
  assert.match(payload.hint, /HTML pages are not switched on in this workspace, so nothing was written/);
  assert.match(payload.hint, /Do not retry as HTML/);
  assert.equal('kbId' in payload, false);
});

test('a 413 without the KB code (a lower request size cap or a proxy) gets its own hint on page writes', async t => {
  const { run } = await withServer(t, () => [413, '<html><body>413 Request Entity Too Large</body></html>', 'text/html']);
  const payload = errorPayload((await run('kb.page_create', { kbId: KB, title: 'T', format: 'html', body: '<p>x</p>' })).stderr);
  assert.equal(payload.status, 413);
  assert.match(payload.hint, /refused the request as too large before it checked the page size/);
  assert.equal('limitBytes' in payload, false);
});

test('kb.page_get without includeBody is one metadata read, as before', async t => {
  const { run, requests } = await withServer(t, () => [200, envelope(pageItem())]);
  const out = await run('kb.page_get', { pageId: PAGE });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), [`GET /api/v1/pages/${PAGE}`]);
  assert.equal(result(out.stdout).format, 'html');
});

function pageAndContent(req) {
  if (req.url === `/api/v1/pages/${PAGE}`) return [200, envelope(pageItem())];
  if (req.url === `/api/v1/pages/${PAGE}/content`) return [200, envelope({ page_id: PAGE, revision_id: 3, body: HTML, author_id: 'a1' })];
  if (req.url === `/api/v1/pages/${PAGE}/revisions/2`) return [200, envelope({ page_id: PAGE, revision_id: 2, body: HTML })];
  return [404, { error: { status: 404, code: 'KB_ERROR', detail: 'not found' } }];
}

test('kb.page_get includeBody returns the format and the raw body unchanged', async t => {
  const { run, requests } = await withServer(t, pageAndContent);
  const out = await run('kb.page_get', { pageId: PAGE, includeBody: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`).sort(), [`GET /api/v1/pages/${PAGE}`, `GET /api/v1/pages/${PAGE}/content`]);
  const printed = result(out.stdout);
  assert.equal(printed.format, 'html');
  assert.equal(printed.current_revision_id, 3);
  assert.equal(printed.revision_id, 3);
  assert.equal(printed.body, HTML);
});

test('kb.page_get saveTo writes the raw body to the file and prints body_file / body_bytes', async t => {
  const { run, home } = await withServer(t, pageAndContent);
  const file = path.join(home, 'back.html');
  const out = await run('kb.page_get', { pageId: PAGE, saveTo: file }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), HTML);
  const printed = result(out.stdout);
  assert.equal(printed.format, 'html');
  assert.equal(printed.body_file, file);
  assert.equal(printed.body_bytes, Buffer.byteLength(HTML));
  assert.equal('body' in printed, false);
  assert.doesNotMatch(out.stdout, /季度报告/);
});

test('kb.page_content and kb.page_revision take saveTo too', async t => {
  const { run, home } = await withServer(t, pageAndContent);
  const current = path.join(home, 'current.html');
  const content = result((await run('kb.page_content', { pageId: PAGE, saveTo: current })).stdout);
  assert.equal(fs.readFileSync(current, 'utf8'), HTML);
  assert.equal(content.revision_id, 3);
  assert.equal(content.body_file, current);

  const old = path.join(home, 'rev2.html');
  const revision = result((await run('kb.page_revision', { pageId: PAGE, revisionId: 2, saveTo: old })).stdout);
  assert.equal(fs.readFileSync(old, 'utf8'), HTML);
  assert.equal(revision.revision_id, 2);

  const inline = result((await run('kb.page_content', { pageId: PAGE })).stdout);
  assert.equal(inline.body, HTML);

  const noDir = path.join(home, 'missing-dir', 'page.html');
  const unwritable = errorPayload((await run('kb.page_content', { pageId: PAGE, saveTo: noDir })).stderr);
  assert.match(unwritable.error, new RegExp(`^read the page but cannot write saveTo ${noDir}: ENOENT`));
});

test('bad bodyFile input fails before sending', async t => {
  const { run, requests, home } = await withServer(t, () => [200, envelope({})]);
  const file = path.join(home, 'page.html');
  fs.writeFileSync(file, HTML);

  const both = errorPayload((await run('kb.page_create', { kbId: KB, title: 'T', body: '<p>x</p>', bodyFile: file })).stderr);
  assert.deepEqual(both, { error: 'pass either body or bodyFile, not both', status: 400 });

  const missing = path.join(home, 'missing.html');
  const notThere = errorPayload((await run('kb.page_content_write', { pageId: PAGE, bodyFile: missing })).stderr);
  assert.equal(notThere.status, 400);
  assert.match(notThere.error, new RegExp(`^cannot read bodyFile ${missing}: ENOENT`));

  const latin1 = path.join(home, 'latin1.html');
  fs.writeFileSync(latin1, Buffer.from([0x3c, 0x70, 0x3e, 0xe9, 0x3c, 0x2f, 0x70, 0x3e])); // <p>é</p> in Latin-1
  const notUtf8 = errorPayload((await run('kb.page_create', { kbId: KB, title: 'T', format: 'html', bodyFile: latin1 })).stderr);
  assert.deepEqual(notUtf8, { error: `bodyFile ${latin1} is not UTF-8 text: save it as UTF-8 and try again`, status: 400 });

  const empty = path.join(home, 'empty.html');
  fs.writeFileSync(empty, '');
  const emptyFile = errorPayload((await run('kb.page_content_write', { pageId: PAGE, bodyFile: empty })).stderr);
  assert.equal(emptyFile.status, 400);
  assert.match(emptyFile.error, new RegExp(`^bodyFile ${empty} is empty, so nothing was sent`));
  assert.match(emptyFile.error, /pass body: "" instead$/);

  const bomOnly = path.join(home, 'bom-only.md');
  fs.writeFileSync(bomOnly, Buffer.from([0xef, 0xbb, 0xbf]));
  assert.equal(errorPayload((await run('kb.page_create', { kbId: KB, title: 'T', bodyFile: bomOnly })).stderr).status, 400);

  const emptyStdin = errorPayload((await run('kb.page_content_write', { pageId: PAGE, bodyFile: '-' }, { stdin: '' })).stderr);
  assert.equal(emptyStdin.status, 400);
  assert.match(emptyStdin.error, /^bodyFile - is empty, so nothing was sent/);

  assert.equal(requests.length, 0);
});

test('an explicit empty inline body is still sent (clearing a page on purpose)', async t => {
  const { run, requests } = await withServer(t, (req, body) => [200, envelope({ page_id: PAGE, revision_id: 5, body: body.body, read_url: READ_URL })]);
  const out = await run('kb.page_content_write', { pageId: PAGE, body: '', baseRevisionId: 4 });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests[0].body.body, '');
  assert.equal(result(out.stdout).body_bytes, 0);
});

test('kb.page_restore and kb.page_freeze hide the body in the [rpc] log and print body_bytes', async t => {
  const { run, requests } = await withServer(t, () => [200, envelope({
    page_id: PAGE, revision_id: 6, body: HTML, author_id: 'a1', author_type: 'agent' })]);
  for (const [command, params, url] of [
    ['kb.page_restore', { pageId: PAGE, revisionId: 2 }, `/api/v1/pages/${PAGE}/revisions/2/restore`],
    ['kb.page_freeze', { pageId: PAGE }, `/api/v1/pages/${PAGE}/freeze`],
  ]) {
    const out = await run(command, params, { rpcLog: true });
    assert.equal(out.code, 0, out.stderr);
    assert.equal(requests[requests.length - 1].method, 'POST');
    assert.equal(requests[requests.length - 1].url, url);
    assert.doesNotMatch(out.stdout, /季度报告/, `${command}: neither the [rpc] lines nor the result carry the body`);
    assert.equal(out.stderr.split('\n').filter(line => line.startsWith('[rpc]')).length, 2);
    const printed = result(out.stdout);
    assert.equal(printed.revision_id, 6);
    assert.equal(printed.body_bytes, Buffer.byteLength(HTML));
    assert.equal('body' in printed, false);
  }
});
