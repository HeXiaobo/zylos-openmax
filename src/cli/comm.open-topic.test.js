import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cliPath = fileURLToPath(new URL('./comm.js', import.meta.url));

const PARENT = '019f0000-aaaa-7bbb-8ccc-0000000000a1';
const TOPIC = '019f0000-aaaa-7bbb-8ccc-0000000000e1';

/**
 * Run `comm.open_topic` against a local stub. `parentType` is what
 * GET /conversations/{id} answers (or `getFail`, an error); the create call
 * answers with `created` and `titleSetBy` on the topic, or `fail`.
 * `env` adds environment variables; `sessionMode` writes the Core's
 * .zylos/config.json session_mode. Each run gets an empty HOME, so the host's
 * org config and tokens stay out and the conversation map starts empty.
 */
async function run(params, { parentType = 'GROUP', created = true, titleSetBy, fail, getFail, env = {}, sessionMode } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'om-open-topic-home-'));
  if (sessionMode) {
    fs.mkdirSync(path.join(home, 'zylos/.zylos'), { recursive: true });
    fs.writeFileSync(path.join(home, 'zylos/.zylos/config.json'), JSON.stringify({ session_mode: sessionMode }));
  }
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      let status = 200;
      let body = { data: {}, request_id: 't' };
      if (req.method === 'GET' && req.url === `/api/v1/conversations/${PARENT}`) {
        if (getFail) ({ status, body } = getFail);
        else body = { data: { id: PARENT, type: parentType } };
      } else if (req.method === 'POST' && req.url === `/api/v1/conversations/${PARENT}/subconversations`) {
        if (fail) {
          ({ status, body } = fail);
        } else {
          body = {
            data: {
              conversation: {
                id: TOPIC, type: parentType, parent_conversation_id: PARENT, context_owner_kind: 'platform',
                ...(titleSetBy ? { title_set_by: titleSetBy } : {}),
              },
              created,
            },
          };
        }
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const result = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliPath, 'comm.open_topic', JSON.stringify(params)],
        {
          env: {
            ...process.env,
            HOME: home,
            ZYLOS_SESSION_GROUP: '',
            COCO_API_URL: `http://127.0.0.1:${port}`,
            COCO_API_PREFIX: '/api/v1',
            COCO_AUTH_TOKEN: 'cli-contract-token',
            COCO_USER_TOKEN: '',
            COCO_ORG_ID: 'org-test',
            COCO_RPC_LOG: '0',
            ...env,
          },
        },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      );
    });
    return { ...result, requests, home };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const lastJson = (text) => JSON.parse(text.trim().split('\n').pop());
const creates = (requests) => requests.filter((r) => r.method === 'POST');
const patches = (requests) => requests.filter((r) => r.method === 'PATCH');

test('opens a topic on a message without posting anything, sets the title and names the topic\'s thread', async () => {
  const r = await run(
    { conversationId: PARENT, rootMessageId: '1024', title: '报价跟进' },
    { env: { ZYLOS_SESSION_GROUP: 'openmax:group-x' }, sessionMode: 'multi' },
  );
  assert.equal(r.code, 0, r.stderr);
  const [create] = creates(r.requests);
  assert.deepEqual(create.body, { context_key: 'message:1024' });
  const [patch] = patches(r.requests);
  assert.equal(patch.url, `/api/v1/subconversations/${TOPIC}`);
  assert.deepEqual(patch.body, { title: '报价跟进' });
  const out = JSON.parse(r.stdout);
  assert.equal(out.topic_conversation_id, TOPIC);
  assert.equal(out.created, true);
  assert.equal(out.endpoint, `${TOPIC}|type:group-topic|of:${PARENT}`);
  assert.equal(out.session_group, `openmax:group-${PARENT}:topic-${TOPIC}`);
  assert.deepEqual(out.title, { set: true });
});

test('on a single-session or older Core no thread is named: the endpoint is sent to directly', async () => {
  // Single mode: the one thread (Origin) also has a session group name, but
  // the Core refuses internal hand-offs there.
  const single = await run({ conversationId: PARENT, rootMessageId: '1024' }, { env: { ZYLOS_SESSION_GROUP: 'origin' }, sessionMode: 'single' });
  assert.equal(single.code, 0, single.stderr);
  assert.equal(JSON.parse(single.stdout).session_group, null);
  assert.equal(JSON.parse(single.stdout).endpoint, `${TOPIC}|type:group-topic|of:${PARENT}`);
  // An older Core: no session_mode.
  const legacy = await run({ conversationId: PARENT, rootMessageId: '1024' });
  assert.equal(legacy.code, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).session_group, null);
});

test('a first message is never sent by this command: text or mentions are refused before any request', async () => {
  for (const extra of [{ text: 'hi' }, { content: 'hi' }, { mentions: ['m'] }]) {
    const r = await run({ conversationId: PARENT, rootMessageId: '1024', ...extra });
    assert.equal(r.code, 1, JSON.stringify(extra));
    assert.match(lastJson(r.stderr).error, /does not send the first message/);
    assert.equal(r.requests.length, 0);
  }
});

test('the title is set while the topic has none, also on a retry after a lost reply, and never over an existing one', async () => {
  const retry = await run({ conversationId: PARENT, rootMessageId: '1024', title: '报价跟进' }, { created: false });
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).created, false);
  assert.equal(patches(retry.requests).length, 1);

  const titled = await run({ conversationId: PARENT, rootMessageId: '1024', title: '报价跟进' }, { created: false, titleSetBy: 'user' });
  assert.equal(titled.code, 0, titled.stderr);
  assert.equal(patches(titled.requests).length, 0);
  assert.equal(JSON.parse(titled.stdout).title, undefined);
});

test('a topic without a root message: refused in a group before the create, opened in a DM with its own endpoint', async () => {
  const group = await run({ conversationId: PARENT }, { parentType: 'GROUP' });
  assert.equal(group.code, 1);
  assert.equal(lastJson(group.stderr).code, 'root_message_required');
  assert.equal(creates(group.requests).length, 0);

  const dm = await run({ conversationId: PARENT }, { parentType: 'DM' });
  assert.equal(dm.code, 0, dm.stderr);
  assert.match(creates(dm.requests)[0].body.context_key, /^topic:[0-9a-f-]{36}$/);
  assert.equal(JSON.parse(dm.stdout).endpoint, `${TOPIC}|type:dm-topic|of:${PARENT}`);

  const unread = await run({ conversationId: PARENT }, { getFail: { status: 404, body: { error: { status: 404, detail: 'not found', code: 'COMM_CONVERSATION_NOT_FOUND' } } } });
  assert.equal(unread.code, 1);
  assert.equal(lastJson(unread.stderr).code, 'COMM_CONVERSATION_NOT_FOUND');
  assert.equal(creates(unread.requests).length, 0);
});

test('the title is counted in code points: 30 emoji pass, 31 are refused before any request', async () => {
  assert.equal((await run({ conversationId: PARENT, rootMessageId: '1024', title: '😀'.repeat(30) })).code, 0);
  const r = await run({ conversationId: PARENT, rootMessageId: '1024', title: '😀'.repeat(31) });
  assert.equal(r.code, 1);
  assert.match(lastJson(r.stderr).error, /too long \(max 30/);
  assert.equal(r.requests.length, 0);
});

test('rootMessageId must be a message id; a number that lost digits is refused before any request', async () => {
  for (const root of ['abc', '1024/../x', -1, 2 ** 53 + 2]) {
    const r = await run({ conversationId: PARENT, rootMessageId: root });
    assert.equal(r.code, 1, String(root));
    assert.match(lastJson(r.stderr).error, /rootMessageId must be a message id/);
    assert.equal(r.requests.length, 0);
  }
  const ok = await run({ conversationId: PARENT, rootMessageId: 1024 });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(creates(ok.requests)[0].body.context_key, 'message:1024');
});

test('the opened topic is remembered with its parent, so the first send into it needs no lookup', async () => {
  const r = await run({ conversationId: PARENT, rootMessageId: '1024' });
  assert.equal(r.code, 0, r.stderr);
  const map = JSON.parse(fs.readFileSync(path.join(r.home, 'zylos/components/openmax/runtime/conv-org-map.json'), 'utf8'));
  const entry = map[TOPIC];
  assert.ok(entry, JSON.stringify(map));
  assert.equal(entry.parentId, PARENT);
});

test('a refusal keeps the HTTP status and passes the server error code through as `code`', async () => {
  const r = await run(
    { conversationId: PARENT, rootMessageId: '1024' },
    { fail: { status: 409, body: { error: { status: 409, title: 'Conflict', detail: 'too many topics', code: 'COMM_SUBCONVERSATION_LIMIT_REACHED' } } } },
  );
  assert.equal(r.code, 1);
  const out = lastJson(r.stderr);
  assert.equal(out.status, 409);
  assert.equal(out.code, 'COMM_SUBCONVERSATION_LIMIT_REACHED');
  assert.equal(out.error, 'too many topics');
});
