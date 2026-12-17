import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { autoMentions, resolveAtMentions, maskCode, ROSTER_TIMEOUT_MS } from './auto-mention.js';
import { sendStructuredMessage, parseStructuredMessage, STRUCTURED_PREFIX } from './send-body.js';
import { createRunStore } from './activity/run-store.js';

const JOURNEYS = '019f0000-aaaa-7bbb-8ccc-000000000001';
const NOAH = '019f0000-aaaa-7bbb-8ccc-000000000002';
const NOAH_YANG = '019f0000-aaaa-7bbb-8ccc-000000000003';
const VEGA = '019f0000-aaaa-7bbb-8ccc-000000000004';
const XIAO_B = '019f0000-aaaa-7bbb-8ccc-000000000005';
const SAM_1 = '019f0000-aaaa-7bbb-8ccc-000000000006';
const SAM_2 = '019f0000-aaaa-7bbb-8ccc-000000000007';

const roster = [
  { member_id: JOURNEYS, display_name: 'zylos-Journeys' },
  { member_id: NOAH, display_name: 'noah' },
  { member_id: NOAH_YANG, display_name: 'noah.yang' },
  { member_id: VEGA, display_name: 'vega-noah' },
  { member_id: XIAO_B, display_name: '小B' },
  { member_id: SAM_1, display_name: 'Sam' },
  { member_id: SAM_2, display_name: 'sam' },
];
const rosterMap = new Map(roster.map((m) => [m.member_id, m.display_name]));

function deps(res = { data: roster }) {
  const gets = [];
  const opts = [];
  return {
    gets,
    opts,
    apiPath: (p) => `/api/v1${p}`,
    get: async (p, _query, o) => {
      gets.push(p);
      opts.push(o);
      if (res instanceof Error) throw res;
      return res;
    },
  };
}

const member = (member_id) => ({ type: 'member', member_id });

test('resolveAtMentions: names with dots, hyphens and CJK resolve; the longest name wins', () => {
  const r = resolveAtMentions('@zylos-Journeys @noah.yang @vega-noah @小B请看 @noah', rosterMap);
  assert.deepEqual(r.memberIds, [JOURNEYS, NOAH_YANG, VEGA, XIAO_B, NOAH]);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(r.ambiguous, []);
});

test('🔴 resolveAtMentions: the longest name wins when a shorter member name is its prefix (CJK, and a name with a space)', () => {
  // The shorter name comes first in the roster: without the longest-first
  // order "@小B同学" would resolve to 小B and "@vega noah" to vega.
  const cjk = resolveAtMentions('@小B同学 好', new Map([[XIAO_B, '小B'], [NOAH, '小B同学']]));
  assert.deepEqual(cjk.memberIds, [NOAH]);
  const spaced = resolveAtMentions('@vega noah ok', new Map([[VEGA, 'vega'], [NOAH_YANG, 'vega noah']]));
  assert.deepEqual(spaced.memberIds, [NOAH_YANG]);
});

test('🔴 resolveAtMentions: "@" after "/" or ":" in a link and "@scope/name" (an npm package) are not mentions', () => {
  const r = resolveAtMentions('see https://medium.com/@nova/post and ftp://files/@noah, then npm i @zylos/cli', new Map([[NOAH, 'nova'], [JOURNEYS, 'zylos'], [NOAH_YANG, 'noah']]));
  assert.deepEqual(r, { memberIds: [], unresolved: [], ambiguous: [] });
  const lidarNova = new Map([[NOAH, 'nova'], [VEGA, 'Lidar']]);
  for (const text of ['medium.com/@nova/post', 'github.com/@nova', 'npm i @zylos/cli', 'https://medium.com/@Lidar', 'x.com:@nova', '@nova/lidar']) {
    assert.deepEqual(resolveAtMentions(text, new Map([...lidarNova, [JOURNEYS, 'zylos']])), { memberIds: [], unresolved: [], ambiguous: [] }, text);
  }
  assert.deepEqual(resolveAtMentions('http://x.com/@nova 和 @Lidar', lidarNova).memberIds, [VEGA], 'only the @ outside the link');
});

test('🔴 resolveAtMentions: "@" next to "/" or ":" outside a link or package scope is still a mention', () => {
  const xiao = new Map([[XIAO_B, '小B'], [SAM_1, '小C']]);
  const lidarNova = new Map([[NOAH, 'nova'], [VEGA, 'Lidar']]);
  assert.deepEqual(resolveAtMentions('@小B/@小C 看下', xiao).memberIds, [XIAO_B, SAM_1]);
  assert.deepEqual(resolveAtMentions('@nova/@Lidar 请看', lidarNova).memberIds, [NOAH, VEGA]);
  assert.deepEqual(resolveAtMentions('@小B/小C', xiao).memberIds, [XIAO_B]);
  for (const text of ['cc:@nova', '回复:@nova', 'a/b/@nova', '回复：@nova', '@nova: 好']) {
    assert.deepEqual(resolveAtMentions(text, lidarNova).memberIds, [NOAH], text);
  }
  assert.deepEqual(resolveAtMentions('@Lidar:看', lidarNova).memberIds, [VEGA]);
});

test('🔴 resolveAtMentions: a dotted member name before "/" is not a link, so the next mention is kept', () => {
  const r = resolveAtMentions('@noah.yang/@nova 看下', new Map([...rosterMap, [VEGA, 'nova']]));
  assert.deepEqual(r.memberIds, [NOAH_YANG, VEGA]);
  assert.deepEqual(r.unresolved, []);
});

test('🔴 resolveAtMentions: each part of the link / scope rule is pinned (only "/" or ":" before "@", lower-case scope, last run only)', () => {
  const lidarNova = new Map([[NOAH, 'nova'], [VEGA, 'Lidar']]);
  // a host.tld-looking run counts only when "/" or ":" sits right before the "@"
  assert.deepEqual(resolveAtMentions('已更新docs.md，@nova 请看', lidarNova).memberIds, [NOAH]);
  // an npm scope is lower-case; "@nova/Lidar" is not a package
  assert.deepEqual(resolveAtMentions('@nova/Lidar 看下', lidarNova).memberIds, [NOAH]);
  // only the run right before the "@" is checked, not an earlier link
  assert.deepEqual(resolveAtMentions('见 https://x.com 后 a/b/@nova', lidarNova).memberIds, [NOAH]);
});

test('🔴 autoMentions: an unknown "@name" next to "/" or ":" is a candidate, so it warns (not dropped silently)', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const d = deps();
  const [m] = await autoMentions('conv-a', ['cc:@nobody / @ghost/@noah'], undefined, '[send]', d);
  assert.deepEqual(m, [{ type: 'member', member_id: NOAH }]);
  assert.equal(d.gets.length, 1);
  const msgs = warn.mock.calls.map((c) => c.arguments[0]).join('\n');
  assert.match(msgs, /@nobody matches no member/);
  assert.match(msgs, /@ghost\/ matches no member/);
});

test('🔴 maskCode: a ~~~ fence and an unclosed ``` fence hide their "@" (not only the inline-code rule)', () => {
  assert.deepEqual(resolveAtMentions('~~~\n@noah\n~~~\n', rosterMap).memberIds, []);
  assert.deepEqual(resolveAtMentions('look:\n```js\n@noah\nmore', rosterMap).memberIds, []);
  assert.deepEqual(resolveAtMentions('~~~\nx\n~~~\n@noah', rosterMap).memberIds, [NOAH], 'text after the closing fence is read');
});

test('resolveAtMentions: a name with a space resolves', () => {
  const r = resolveAtMentions('hi @Vega Noah ok', new Map([[VEGA, 'vega noah']]));
  assert.deepEqual(r.memberIds, [VEGA]);
});

test('resolveAtMentions: a Latin name must end at a word edge ("@noah.coco" is not noah)', () => {
  const r = resolveAtMentions('@noah.coco @noahx', rosterMap);
  assert.deepEqual(r.memberIds, []);
  assert.deepEqual(r.unresolved, ['@noah.coco', '@noahx']);
});

test('resolveAtMentions: two members with the same name are ambiguous, nobody is mentioned', () => {
  const r = resolveAtMentions('@sam 请看', rosterMap);
  assert.deepEqual(r.memberIds, []);
  assert.deepEqual(r.ambiguous, ['@Sam']);
});

test('resolveAtMentions: @ in inline code, fenced code and e-mail addresses is ignored; broadcasts are never resolved', () => {
  const text = 'mail noah@x.com, run `@noah` or\n```\n@noah.yang\n```\n@所有人 @all @所有Agent';
  const r = resolveAtMentions(text, rosterMap);
  assert.deepEqual(r, { memberIds: [], unresolved: [], ambiguous: [] });
  assert.equal(maskCode('a `@b` c').length, 'a `@b` c'.length);
});

test('🔴 autoMentions: plain-text "@name" gets its member mention attached', async () => {
  const d = deps();
  const [m] = await autoMentions('conv-a', ['@noah.yang 请看'], undefined, '[send]', d);
  assert.deepEqual(m, [member(NOAH_YANG)]);
  assert.deepEqual(d.gets, ['/api/v1/conversations/conv-a/members']);
});

test('autoMentions: an explicit mention is kept and not duplicated; a new one is appended', async () => {
  const [same] = await autoMentions('conv-a', ['@noah 请看'], [NOAH], '[STRUCTURED]', deps());
  assert.deepEqual(same, [NOAH], 'nothing added → the explicit list is returned as given');
  const [more] = await autoMentions('conv-a', ['@noah 和 @小B'], [member(NOAH), { type: 'all' }], '[STRUCTURED]', deps());
  assert.deepEqual(more, [member(NOAH), { type: 'all' }, member(XIAO_B)]);
});

test('autoMentions: unknown / ambiguous names send unchanged with a warning naming the token', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [m] = await autoMentions('conv-a', ['@nobody 和 @sam 请看'], undefined, '[send]', deps());
  assert.equal(m, undefined);
  const lines = warn.mock.calls.map((c) => c.arguments[0]);
  assert.ok(lines.some((l) => /@nobody matches no member of conversation conv-a/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /@Sam matches more than one member/.test(l)), lines.join('\n'));
});

test('autoMentions: no candidate "@" (none, code span, e-mail, broadcast) → no roster read', async () => {
  const d = deps();
  const out = await autoMentions('conv-a', ['hello', '`@noah`', 'a@b.com', '@所有人'], undefined, '[send]', d);
  assert.deepEqual(out, [undefined, undefined, undefined, undefined]);
  assert.deepEqual(d.gets, []);
});

test('autoMentions: a failed roster read is fail-open — explicit mentions only, a warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [m] = await autoMentions('conv-a', ['@noah'], undefined, '[send]', deps(new Error('boom')));
  assert.equal(m, undefined);
  assert.match(warn.mock.calls[0].arguments[0], /could not read the members of conversation conv-a \(boom\)/);
  const [unreadable] = await autoMentions('conv-a', ['@noah'], undefined, '[send]', deps({ weird: true }));
  assert.equal(unreadable, undefined);
});

test('autoMentions: one roster read for several chunks, each chunk gets only its own mentions', async () => {
  const d = deps();
  const out = await autoMentions('conv-a', ['@noah part 1', 'part 2', '@小B part 3'], undefined, '[send]', d);
  assert.deepEqual(out, [[member(NOAH)], undefined, [member(XIAO_B)]]);
  assert.equal(d.gets.length, 1);
});

test('🔴 sendStructuredMessage: "@name" without its mention → the mention is attached on the POST', async () => {
  const posts = [];
  const d = { ...deps(), post: async (p, body) => { posts.push({ p, body }); return { id: 'm1' }; } };
  const parsed = parseStructuredMessage(`${STRUCTURED_PREFIX}${JSON.stringify({ content: '@小B 和 @noah.yang 请看', mentions: [NOAH_YANG] })}`);
  const runStore = createRunStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'om-auto-mention-runs-')) });
  await sendStructuredMessage('conv-a', parsed, { ...d, runStore, planFirstReply: () => null });
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.mentions, [member(NOAH_YANG), member(XIAO_B)]);
  assert.deepEqual(d.gets, ['/api/v1/conversations/conv-a/members'], 'one roster read, shared with the mention_not_in_text check');
});

test('🔴 autoMentions: the roster read is bounded (timeoutMs), so a hanging member list cannot hold the send', async () => {
  const d = deps();
  await autoMentions('conv-a', ['@noah'], undefined, '[send]', d);
  assert.deepEqual(d.opts, [{ timeoutMs: ROSTER_TIMEOUT_MS }]);
  assert.ok(ROSTER_TIMEOUT_MS > 0 && ROSTER_TIMEOUT_MS <= 5000);
});

test('🔴 sendStructuredMessage: a retry whose roster read fails keeps the first attempt\'s client_msg_id (no duplicate)', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-auto-mention-retry-'));
  fs.writeFileSync(path.join(dir, 'r_0000eeee.json'), JSON.stringify({
    v: 1, run_id: 'r_0000eeee', org_id: 'org-test', conversation_id: 'conv-a', reply_conversation_id: 'conv-a',
    created_at: Date.now() - 5000, state: 'active', next_event: 1, dropped: 0, events: [],
  }));
  fs.writeFileSync(path.join(dir, 'active.json'), JSON.stringify({ v: 1, by_conversation: { 'conv-a': ['r_0000eeee'] }, gate: { 'org-test': 'open' } }));
  const runStore = createRunStore({ dir });
  const posts = [];
  const send = async (rosterAnswer, fail) => sendStructuredMessage('conv-a', parseStructuredMessage(`${STRUCTURED_PREFIX}${JSON.stringify({ content: '@noah 请看' })}`), {
    ...deps(rosterAnswer),
    post: async (p, body) => {
      posts.push(body);
      if (fail) throw Object.assign(new Error('upstream 502'), { status: 502 });
      return { id: `m${posts.length}` };
    },
    runStore,
    planFirstReply: () => null,
  });
  // First attempt: the roster answers, the POST's outcome is uncertain (it may have been stored).
  await assert.rejects(send({ data: roster }, true), /upstream 502/);
  // The retry: the roster read fails, so no mention is added this time.
  await send(new Error('roster down'), false);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0].mentions, [member(NOAH)]);
  assert.equal('mentions' in posts[1], false);
  assert.ok(posts[0].agent_run, 'a run is attached, so the claim decides the key');
  assert.equal(posts[1].client_msg_id, posts[0].client_msg_id, 'same message → same key → the server stores one');
});
