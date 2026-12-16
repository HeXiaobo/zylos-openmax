/**
 * comm.ask_card sends `askedOf` as `choice.asked_of`, and drops it once on a
 * 422 that names it, run as the CLI runs against a stub server.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('./comm.js', import.meta.url));

const CONV = '019f0000-aaaa-7bbb-8ccc-000000000401';
const ASKED = '019f0000-aaaa-7bbb-8ccc-0000000000a1';
const CARD = { conversationId: CONV, kind: 'upgrade', askedOf: ASKED, title: '要升级吗', text: 'x', options: ['升级', '先不升'] };
const RES = { data: { message_id: 'c1', action_ids: ['opt_1', 'opt_2'] } };

const homes = [];
test.after(() => { for (const h of homes) fs.rmSync(h, { recursive: true, force: true }); });

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-asked-of-'));
  homes.push(home);
  const dir = path.join(home, 'zylos/components/openmax');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ orgs: { acme: { org_id: 'org-1', enabled: true } } }));
  return home;
}

/** `answer(req, postCount)` returns [status, body] for each request. */
async function run(params, answer) {
  const requests = [];
  let posts = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      if (req.method === 'POST') posts += 1;
      const [status, body] = req.url.startsWith('/api/v1/onboarding/') ? [200, { data: {} }]
        : req.method === 'GET' ? [200, { data: { type: 'group' } }]
        : answer(posts);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [cliPath, 'comm.ask_card', JSON.stringify(params)], {
        env: {
          ...process.env,
          HOME: tmpHome(),
          COCO_API_URL: `http://127.0.0.1:${port}`,
          COCO_API_PREFIX: '/api/v1',
          COCO_AUTH_TOKEN: 'cli-contract-token',
          COCO_USER_TOKEN: '',
          COCO_RPC_LOG: '0',
        },
      }, (error, _stdout, stderr) => resolve({ code: error ? error.code : 0, err: stderr, posts: requests.filter((q) => q.method === 'POST') }));
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('comm.ask_card in a group sends askedOf as choice.asked_of', async () => {
  const r = await run(CARD, () => [200, RES]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.posts[0].body.choice.asked_of, [ASKED]);
});

test('comm.ask_card: a 422 naming asked_of sends the card once more without it', async () => {
  const r = await run(CARD, (n) => (n === 1
    ? [422, { error: { status: 422, detail: 'validation failed', errors: [{ message: 'unexpected property', location: 'body.choice.asked_of' }] } }]
    : [200, RES]));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.posts.length, 2);
  assert.equal('asked_of' in r.posts[1].body.choice, false);
  assert.equal(r.posts[1].body.client_msg_id, r.posts[0].body.client_msg_id);
});
