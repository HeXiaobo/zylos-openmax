import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildSendBody, readSendExtras, parseStructuredMessage, sendStructuredMessage, StructuredMessageError, STRUCTURED_PREFIX,
  assertMentionsInText, textHasAtName, mentionVisibleText, mentionsNotVisibleError,
} from './send-body.js';
import { createRunStore } from './activity/run-store.js';

// `[STRUCTURED]` is comm.send's body builder behind the c4-send entry: the same
// input builds the same body, the endpoint supplies conversation / reply / run.

const strip = ({ client_msg_id: _id, ...rest }) => rest;
const structured = (payload) => `${STRUCTURED_PREFIX}${JSON.stringify(payload)}`;

test('T9: the same input builds the same body through [STRUCTURED] as through comm.send', () => {
  const inputs = [
    { content: 'plain' },
    { content: '# heading\n- item' },
    { content: { text: 'see', attachments: [{ artifact_id: 'a', file_name: 'r.pdf', content_type: 'application/pdf', size_bytes: 3 }] } },
    { type: 'AGENT_STRUCTURED', content: { content_type: 'x.card', body: { k: 1 } }, metadata: { a: 1 }, fallback_text: 'fb' },
    { content: 'hi', mentions: ['m-1', { type: 'all_agents' }] },
  ];
  for (const input of inputs) {
    const viaComm = buildSendBody({ ...input, conversationId: 'c1' }, readSendExtras(input, 'comm.send'));
    const parsed = parseStructuredMessage(structured(input));
    const viaStructured = buildSendBody({ ...parsed.params, conversationId: 'c1' }, parsed.extras, '[STRUCTURED]');
    assert.deepEqual(strip(viaStructured), strip(viaComm), JSON.stringify(input));
  }
});

test('T9: `@name` in text gives no mentions; mentions are explicit only', () => {
  const body = buildSendBody({ conversationId: 'c1', content: '@luna.coco @所有人 看下' });
  assert.equal('mentions' in body, false);
});

test('T9: errors name the entry used, and a non-[STRUCTURED] message is not parsed', () => {
  assert.equal(parseStructuredMessage('hello'), null);
  assert.equal(parseStructuredMessage('[CARD]{}'), null);
  assert.throws(() => parseStructuredMessage(structured({ content: [] })), /^Error: \[STRUCTURED\]: content cannot be an array/);
  assert.throws(() => parseStructuredMessage(structured({ content: 'x', org: 'a' })), StructuredMessageError);
  assert.throws(() => buildSendBody({ content: [] }), /^Error: comm\.send: content cannot be an array/);
});

test('T9: sendStructuredMessage posts once to the endpoint conversation, quote from |reply:, run from |msg:', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-structured-runs-'));
  const store = createRunStore({ dir });
  const posts = [];
  const out = await sendStructuredMessage('conv-s', parseStructuredMessage(structured({ content: 'x', clientMsgId: 'cmsg-keep' })), {
    post: async (p, body) => { posts.push({ p, body }); return { id: '7300000000000000201' }; },
    apiPath: (p) => `/api/v1${p}`,
    replyTo: '7300000000000000200',
    sourceMessageId: '7300000000000000199',
    runStore: store,
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].p, '/api/v1/conversations/conv-s/messages');
  assert.equal(posts[0].body.parent_id, '7300000000000000200');
  assert.equal(posts[0].body.client_msg_id, 'cmsg-keep');
  assert.equal('agent_run' in posts[0].body, false, 'no run registered → no agent_run');
  assert.deepEqual(out, { ok: true, structured: true, message_id: '7300000000000000201' });
});

// ---- Every mention must be visible in the text as "@name" -----------------

const LUNA = '019f0000-aaaa-7bbb-8ccc-0000000005a1';
const XIAO_B = '019f0000-aaaa-7bbb-8ccc-0000000005a2';
const roster = [
  { member_id: LUNA, display_name: 'luna', kind: 'agent' },
  { member_id: XIAO_B, display_name: '小B', kind: 'agent' },
];
function mentionDeps(answer = roster) {
  const gets = [];
  return {
    gets,
    apiPath: (p) => `/api/v1${p}`,
    get: async (p) => {
      gets.push(p);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}
const member = (id) => ({ type: 'member', member_id: id });
async function refusal(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected the send to be refused');
}

test('textHasAtName: case-insensitive, a whole name only ("@luna.coco" is not "@luna"), CJK text may follow', () => {
  assert.equal(textHasAtName('@luna 请看', 'luna'), true);
  assert.equal(textHasAtName('hi @LUNA.', 'luna'), true);
  assert.equal(textHasAtName('@Luna, @x', 'LUNA'), true);
  assert.equal(textHasAtName('@luna.coco 请看', 'luna'), false);
  assert.equal(textHasAtName('@lunatic', 'luna'), false);
  assert.equal(textHasAtName('@luna_2 / @luna-x', 'luna'), false);
  assert.equal(textHasAtName('luna 请看', 'luna'), false);
  assert.equal(textHasAtName('@小B请看', '小B'), true);
  assert.equal(textHasAtName('@a+b(c) hi', 'a+b(c)'), true, 'regex characters in a name are literal');
});

test('textHasAtName: a name ending in a CJK character may be followed by Latin letters / digits (review R1 P2)', () => {
  assert.equal(textHasAtName('@张三3点开会', '张三'), true);
  assert.equal(textHasAtName('@小明PR已合并', '小明'), true);
  assert.equal(textHasAtName('@小明Q4目标', '小明'), true);
  assert.equal(textHasAtName('@小明.md 看下', '小明'), true);
  assert.equal(textHasAtName('@小明 PR已合并', '小明'), true);
  assert.equal(textHasAtName('@小明，PR已合并', '小明'), true);
  // A name ending in an ASCII word character keeps the boundary.
  assert.equal(textHasAtName('@小B2026年报', '小B'), false);
  assert.equal(textHasAtName('@小B 2026年报', '小B'), true);
});

test('assertMentionsInText: "@所有人" followed by Latin letters / digits still counts for {type:"all"}', async () => {
  const deps = { get: async () => { throw new Error('no lookup expected'); }, apiPath: (p) => p };
  await assertMentionsInText('c1', [{ type: 'all' }], '@所有人Q4目标已更新', '[STRUCTURED]', deps);
  await assertMentionsInText('c1', [{ type: 'all' }], '@所有人3点开会', '[STRUCTURED]', deps);
  await assert.rejects(
    assertMentionsInText('c1', [{ type: 'all' }], '@allhands 3点开会', '[STRUCTURED]', deps),
    (e) => e.code === 'mention_not_in_text',
  );
});

test('mentionsNotVisibleError: explains the display-name rule and says not to drop the mention', () => {
  const e = mentionsNotVisibleError('[STRUCTURED]', ['"@luna"']);
  assert.equal(e.code, 'mention_not_in_text');
  assert.match(e.message, /display name/);
  assert.match(e.message, /do not drop the mention/);
});

test('mentionVisibleText: content.body.text plus fallback_text', () => {
  assert.equal(mentionVisibleText({ content: { body: { text: 'a' } }, fallback_text: 'b' }), 'a\nb');
  assert.equal(mentionVisibleText({ content: { body: { title: 'x' } }, fallback_text: '@luna' }), '@luna');
  assert.equal(mentionVisibleText({ content: { body: {} } }), '');
});

test('assertMentionsInText: no mentions → no lookup, no check', async () => {
  const deps = mentionDeps();
  await assertMentionsInText('conv-m', undefined, '', 'comm.send', deps);
  await assertMentionsInText('conv-m', [], '', 'comm.send', deps);
  assert.deepEqual(deps.gets, []);
});

test('assertMentionsInText: a member with "@<display name>" passes, the roster is read once', async () => {
  const deps = mentionDeps();
  await assertMentionsInText('conv-m', [member(LUNA), member(XIAO_B)], '@Luna 和 @小B请看', 'comm.send', deps);
  assert.deepEqual(deps.gets, ['/api/v1/conversations/conv-m/members']);
  // The {data} envelope is read too, and a member_id string is a member.
  await assertMentionsInText('conv-m', [LUNA], '@luna', 'comm.send', mentionDeps({ data: roster }));
});

test('🔴 assertMentionsInText: a missing "@name" is refused with code mention_not_in_text, naming every missing one', async () => {
  const e = await refusal(assertMentionsInText('conv-m', [member(LUNA), member(XIAO_B)], '请看 luna', '[STRUCTURED]', mentionDeps()));
  assert.equal(e.code, 'mention_not_in_text');
  assert.equal(e.status, 400);
  assert.match(e.message, /^\[STRUCTURED\]: every mention must be visible/);
  assert.match(e.message, /"@luna"/);
  assert.match(e.message, /"@小B"/);
  assert.match(e.message, /Nothing was sent/);
  const dotted = await refusal(assertMentionsInText('conv-m', [member(LUNA)], '@luna.coco 请看', 'comm.send', mentionDeps()));
  assert.equal(dotted.code, 'mention_not_in_text');
});

test('assertMentionsInText: {type:"all"} needs @所有人 / @everyone / @all; "@all agents" is not it', async () => {
  for (const t of ['@所有人 请看', '@everyone hi', '@All, hi', 'x @all']) {
    // eslint-disable-next-line no-await-in-loop
    await assertMentionsInText('conv-m', [{ type: 'all' }], t, 'comm.send', mentionDeps());
  }
  for (const t of ['@all agents hi', '@all_agents', '@所有Agent', '所有人', '@allhands']) {
    // eslint-disable-next-line no-await-in-loop
    const e = await refusal(assertMentionsInText('conv-m', [{ type: 'all' }], t, 'comm.send', mentionDeps()));
    assert.equal(e.code, 'mention_not_in_text', t);
    assert.match(e.message, /@所有人/, t);
  }
});

test('assertMentionsInText: {type:"all_agents"} needs @所有Agent / @all agents / @all_agents / @allagents', async () => {
  for (const t of ['@所有Agent请看', '@所有agents', '@all agents hi', '@All_Agents', '@allagents']) {
    // eslint-disable-next-line no-await-in-loop
    await assertMentionsInText('conv-m', [{ type: 'all_agents' }], t, 'comm.send', mentionDeps());
  }
  for (const t of ['@所有人', '@all', 'all agents']) {
    // eslint-disable-next-line no-await-in-loop
    const e = await refusal(assertMentionsInText('conv-m', [{ type: 'all_agents' }], t, 'comm.send', mentionDeps()));
    assert.equal(e.code, 'mention_not_in_text', t);
    assert.match(e.message, /@所有Agent/, t);
  }
});

test('assertMentionsInText: a failed roster lookup warns and then needs at least one "@"', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const failing = () => mentionDeps(Object.assign(new Error('boom'), { status: 500 }));
  await assertMentionsInText('conv-m', [member(LUNA)], '@someone 请看', 'comm.send', failing());
  assert.match(warn.mock.calls[0].arguments[0], /could not read the members of conversation conv-m \(boom\)/);
  const e = await refusal(assertMentionsInText('conv-m', [member(LUNA)], '请看', 'comm.send', failing()));
  assert.equal(e.code, 'mention_not_in_text');
  assert.match(e.message, new RegExp(`member ${LUNA}`));
});

test('assertMentionsInText: a member not in the roster needs at least one "@"', async () => {
  const stranger = '019f0000-aaaa-7bbb-8ccc-0000000005ff';
  await assertMentionsInText('conv-m', [member(stranger)], '@x 请看', 'comm.send', mentionDeps());
  const e = await refusal(assertMentionsInText('conv-m', [member(stranger)], '请看', 'comm.send', mentionDeps()));
  assert.match(e.message, /name not found/);
});

test('🔴 sendStructuredMessage: a missing "@name" posts nothing; fallback_text counts as visible text', async () => {
  const posts = [];
  const deps = {
    ...mentionDeps(),
    post: async (p, body) => { posts.push({ p, body }); return { id: '7300000000000000301' }; },
    runStore: createRunStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'om-mention-runs-')) }),
  };
  const e = await refusal(sendStructuredMessage('conv-m', parseStructuredMessage(structured({ content: '请看', mentions: [LUNA] })), deps));
  assert.equal(e.code, 'mention_not_in_text');
  assert.equal(posts.length, 0, 'nothing posted');
  await sendStructuredMessage('conv-m', parseStructuredMessage(structured({
    content: { content_type: 'report', body: { title: '周报' } }, type: 'AGENT_STRUCTURED',
    fallback_text: '@luna 周报', mentions: [LUNA],
  })), deps);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.mentions, [member(LUNA)]);
});

test('OPENM-1396: [STRUCTURED] carries the skills-used item of the turn\'s first reply next to the caller metadata', async () => {
  const item = { type: 'skills-used', audience: 'ui', attrs: { 'reply-to': '7300000000000000199', complete: true }, data: { skill_ids: ['local:weekly-report'] } };
  const settled = [];
  const asked = [];
  const planSkillsUsed = (args) => { asked.push({ ...args, hash: args.bodyHash() }); return { item, settle: (o) => settled.push(o) }; };
  const posts = [];
  const deps = {
    apiPath: (p) => `/api/v1${p}`,
    sourceMessageId: '7300000000000000199',
    runStore: createRunStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'om-structured-runs-')) }),
    planSkillsUsed,
  };
  await sendStructuredMessage('conv-s', parseStructuredMessage(structured({ content: 'x', metadata: { mine: 1 } })), {
    ...deps, post: async (p, body) => { posts.push(body); return { id: '1' }; },
  });
  assert.deepEqual(posts[0].metadata, { mine: 1, context: { items: [item] } });
  assert.equal(asked[0].sourceMessageId, '7300000000000000199');
  assert.equal(asked[0].convId, 'conv-s');
  assert.deepEqual(settled, ['ok']);

  // A certain rejection releases it for the next reply.
  const err = Object.assign(new Error('bad'), { status: 400 });
  await assert.rejects(sendStructuredMessage('conv-s', parseStructuredMessage(structured({ content: 'x' })), {
    ...deps, post: async () => { throw err; },
  }), /bad/);
  assert.deepEqual(settled, ['ok', 'rejected']);

  // No plan → body exactly as before (no metadata key).
  const bare = [];
  await sendStructuredMessage('conv-s', parseStructuredMessage(structured({ content: 'x' })), {
    ...deps, planSkillsUsed: () => null, post: async (p, body) => { bare.push(body); return { id: '2' }; },
  });
  assert.equal('metadata' in bare[0], false);
});
