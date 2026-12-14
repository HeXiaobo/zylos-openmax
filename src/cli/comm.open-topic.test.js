import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cliPath = fileURLToPath(new URL('./comm.js', import.meta.url));

// Hermetic: an empty HOME keeps the host's org config and tokens out of the
// spawned CLI; every request goes to the local stub below.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'om-open-topic-home-'));
const PARENT = '019f0000-aaaa-7bbb-8ccc-0000000000a1';
const TOPIC = '019f0000-aaaa-7bbb-8ccc-0000000000e1';

/**
 * Run `comm.open_topic` calls against one stub. `parentType` is what
 * GET /conversations/{id} answers; `created` is the created flag of each
 * create call in turn; `fail` makes the create call answer with that error.
 * Resolves with the requests the stub saw and each call's exit code and output.
 */
async function run(calls, { parentType = 'GROUP', created = [true], fail } = {}) {
  const requests = [];
  let creates = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      let status = 200;
      let body = { data: {}, request_id: 't' };
      if (req.method === 'GET' && req.url === `/api/v1/conversations/${PARENT}`) {
        body = { data: { id: PARENT, type: parentType } };
      } else if (req.method === 'POST' && req.url === `/api/v1/conversations/${PARENT}/subconversations`) {
        if (fail) {
          ({ status, body } = fail);
        } else {
          const isNew = created[Math.min(creates, created.length - 1)];
          creates += 1;
          body = {
            data: {
              conversation: { id: TOPIC, type: parentType, parent_conversation_id: PARENT, context_owner_kind: 'platform' },
              created: isNew,
              first_message: { id: '7001', seq: 1, conversation_id: TOPIC },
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
  const results = [];
  try {
    for (const params of calls) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await new Promise((resolve) => {
        execFile(
          process.execPath,
          [cliPath, 'comm.open_topic', JSON.stringify(params)],
          {
            env: {
              ...process.env,
              HOME,
              COCO_API_URL: `http://127.0.0.1:${port}`,
              COCO_API_PREFIX: '/api/v1',
              COCO_AUTH_TOKEN: 'cli-contract-token',
              COCO_USER_TOKEN: '',
              COCO_ORG_ID: 'org-test',
              COCO_RPC_LOG: '0',
            },
          },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
        );
      }));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return { results, requests };
}

const lastJson = (text) => JSON.parse(text.trim().split('\n').pop());
const creates = (requests) => requests.filter((r) => r.method === 'POST');

test('opens a topic on a message: one create with message:<id> and the first message, then the title', async () => {
  const { results, requests } = await run([{ conversationId: PARENT, rootMessageId: '1024', text: '跟进报价', title: '报价跟进' }]);
  assert.equal(results[0].code, 0, results[0].stderr);
  const [create] = creates(requests);
  assert.equal(create.body.context_key, 'message:1024');
  assert.equal(create.body.first_message.content.body.text, '跟进报价');
  assert.match(create.body.first_message.client_msg_id, /^otp_[0-9a-f]{40}$/);
  const patch = requests.find((r) => r.method === 'PATCH');
  assert.equal(patch.url, `/api/v1/subconversations/${TOPIC}`);
  assert.deepEqual(patch.body, { title: '报价跟进' });
  const out = JSON.parse(results[0].stdout);
  assert.equal(out.topic_conversation_id, TOPIC);
  assert.equal(out.endpoint, `${TOPIC}|type:group-topic|of:${PARENT}`);
  assert.equal(out.created, true);
});

test('opening the same message again, even with other text, carries the same first-message key and sets no title', async () => {
  const { results, requests } = await run([
    { conversationId: PARENT, rootMessageId: '1024', text: '跟进报价' },
    { conversationId: PARENT, rootMessageId: '1024', text: '换一种说法', title: '不会设置' },
  ], { created: [true, false] });
  assert.equal(results[1].code, 0, results[1].stderr);
  const [first, second] = creates(requests);
  // The platform replays a stored message for a repeated key: no second post.
  assert.equal(second.body.first_message.client_msg_id, first.body.first_message.client_msg_id);
  assert.equal(requests.filter((r) => r.method === 'PATCH').length, 0);
  assert.equal(JSON.parse(results[1].stdout).created, false);
});

test('a topic without a root message is opened only in a DM; in a group it is refused before any create', async () => {
  const group = await run([{ conversationId: PARENT, text: '新话题' }], { parentType: 'GROUP' });
  assert.equal(group.results[0].code, 1);
  assert.equal(lastJson(group.results[0].stderr).code, 'root_message_required');
  assert.equal(creates(group.requests).length, 0);

  const dm = await run([{ conversationId: PARENT, text: '新话题' }], { parentType: 'DM' });
  assert.equal(dm.results[0].code, 0, dm.results[0].stderr);
  assert.match(creates(dm.requests)[0].body.context_key, /^topic:[0-9a-f-]{36}$/);
});

test('a title over 30 characters is refused before any request', async () => {
  const { results, requests } = await run([{ conversationId: PARENT, rootMessageId: '1024', text: 'x', title: '话'.repeat(31) }]);
  assert.equal(results[0].code, 1);
  assert.match(lastJson(results[0].stderr).error, /too long \(max 30/);
  assert.equal(requests.length, 0);
});

test('a refusal keeps the HTTP status and passes the server error code through as `code`', async () => {
  const { results } = await run(
    [{ conversationId: PARENT, rootMessageId: '1024', text: 'x' }],
    { fail: { status: 409, body: { error: { status: 409, title: 'Conflict', detail: 'too many topics', code: 'COMM_SUBCONVERSATION_LIMIT_REACHED' } } } },
  );
  assert.equal(results[0].code, 1);
  const out = lastJson(results[0].stderr);
  assert.equal(out.status, 409);
  assert.equal(out.code, 'COMM_SUBCONVERSATION_LIMIT_REACHED');
  assert.equal(out.error, 'too many topics');
});
