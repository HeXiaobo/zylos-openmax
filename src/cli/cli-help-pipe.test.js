// #475: the service CLIs printed their help (or an error) and then called
// process.exit(). When stdout is a pipe whose writes complete asynchronously
// (macOS, or a non-blocking pipe on Linux), process.exit() ended the process
// before the buffer was flushed, so `node src/cli/comm.js help | …` was cut at
// 8192 bytes. They now wait until stdout and stderr are flushed and then exit
// (src/lib/cli-exit.js), so the output is whole and the exit still immediate.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliDir = path.dirname(fileURLToPath(import.meta.url));
const CLIS = ['as', 'comm', 'conn', 'core', 'kb', 'tm'];

// Preloaded into the CLI: every stdout / stderr write completes later, as on
// an asynchronous pipe. A process.exit() right after printing then loses the
// output, whatever the platform's pipe buffer. One stream (`slow`) completes
// 20 ms after the other, so waiting for only one of the two is caught too.
const asyncStdio = (slow) => `data:text/javascript,${encodeURIComponent(`
for (const [stream, name] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']]) {
  const write = stream.write.bind(stream);
  const later = name === ${JSON.stringify(slow)} ? (fn) => setTimeout(fn, 20) : setImmediate;
  stream.write = (chunk, encoding, cb) => { later(() => write(chunk, encoding, cb)); return true; };
}`)}`;
const SLOW = ['stdout', 'stderr'];

function run(t, cli, args, { slow = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-help-pipe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const nodeArgs = slow ? ['--import', asyncStdio(slow)] : [];
  return new Promise((resolve) => {
    execFile(process.execPath, [...nodeArgs, path.join(cliDir, `${cli}.js`), ...args], {
      // An empty HOME: no agent config, no token, nothing reaches the network.
      env: { ...process.env, HOME: home, COCO_API_URL: 'http://127.0.0.1:9', COCO_RPC_LOG: '0', COCO_RPC_LOG_FILE: '' },
      timeout: 20000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer',
    }, (error, stdout, stderr) => resolve({
      code: error ? (error.code ?? 1) : 0, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), bytes: stdout.length,
    }));
  });
}

test('comm.js help arrives whole through a pipe (more than 8192 bytes, up to the last section)', async (t) => {
  const out = await run(t, 'comm', ['help']);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(out.bytes > 8192, `help is ${out.bytes} bytes`);
  assert.match(out.stdout, /comm\.get_messages/);
  assert.match(out.stdout, /COCO_API_PREFIX/, 'the Environment section at the very end is there');
});

for (const cli of CLIS) for (const slow of SLOW) {
  test(`${cli}.js: help and an unknown command are flushed before exit on an asynchronous pipe (slower ${slow})`, async (t) => {
    const plain = await run(t, cli, ['help']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /COCO_API_PREFIX/);

    const help = await run(t, cli, ['help'], { slow });
    assert.equal(help.code, 0, help.stderr);
    assert.equal(help.stdout, plain.stdout, 'the whole help, not a cut one');

    const unknown = await run(t, cli, ['no_such.command'], { slow });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /Unknown command: no_such\.command/);
    assert.equal(unknown.stdout, plain.stdout, 'the usage follows the unknown-command line');
  });
}

for (const slow of SLOW) test(`an error JSON on stderr is flushed before exit 1 on an asynchronous pipe (slower ${slow})`, async (t) => {
  // No conversationId: the handler throws before any request.
  const out = await run(t, 'comm', ['comm.get_messages', '{}'], { slow });
  assert.equal(out.code, 1);
  // [rpc] lines go to stdout until #474; nothing else may.
  assert.deepEqual(out.stdout.split('\n').filter((line) => line && !line.startsWith('[rpc]')), []);
  const payload = JSON.parse(out.stderr.trim().split('\n').at(-1));
  assert.equal(typeof payload.error, 'string');
  assert.ok(payload.error.length > 0);
});

test('a failed request exits at once with the error JSON last, even while another request is in flight', async (t) => {
  // kb.page_get with includeBody sends the metadata and content requests
  // together: the metadata answers 404 at once, the content answers after 5s.
  const server = createServer((req, res) => {
    req.resume();
    const reply = () => {
      res.writeHead(req.url.endsWith('/content') ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.endsWith('/content') ? { body: 'late', revision_id: 'r1' } : { error: { status: 404, detail: 'page gone' } }));
    };
    if (req.url.endsWith('/content')) setTimeout(reply, 5000); else reply();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-help-pipe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const started = Date.now();
  const out = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', asyncStdio('stderr'), path.join(cliDir, 'kb.js'), 'kb.page_get', JSON.stringify({ pageId: 'p1', includeBody: true })], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: '1', COCO_RPC_LOG_FILE: '' },
      timeout: 20000,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
  const elapsed = Date.now() - started;
  assert.equal(out.code, 1);
  // [rpc] lines go to stdout until #474; nothing else may.
  assert.deepEqual(out.stdout.split('\n').filter((line) => line && !line.startsWith('[rpc]')), []);
  const payload = JSON.parse(out.stderr.trim().split('\n').at(-1));
  assert.equal(payload.status, 404);
  assert.ok(elapsed < 4000, `exited after ${elapsed} ms, not after the slow request`);
});
