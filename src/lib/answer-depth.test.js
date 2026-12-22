import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { answerDepthOf, depthClock, formatAnswerDepth } from './answer-depth.js';
import { formatInboundForC4 } from './message.js';
import { parseStructuredMessage, sendStructuredMessage } from './send-body.js';
import { createRunStore } from './activity/run-store.js';

// No test reads the developer's own ~/zylos/.env: the Agent's zylos dir is a
// temp dir (with no .env unless a test writes one).
const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-answer-depth-zylos-'));
const savedZylosDir = process.env.ZYLOS_DIR;
process.env.ZYLOS_DIR = zylosDir;
test.after(() => {
  if (savedZylosDir === undefined) delete process.env.ZYLOS_DIR; else process.env.ZYLOS_DIR = savedZylosDir;
  fs.rmSync(zylosDir, { recursive: true, force: true });
});

function msgWith(items) {
  return {
    id: 'm-1', conversation_id: 'cv-1',
    content: { body: { text: '上周的退款为什么变多了' } },
    metadata: { context: { items } },
  };
}

const depthItem = (attrs, extra = {}) => ({ type: 'answer-depth', audience: 'agent', attrs, ...extra });

// --- reader -------------------------------------------------------------------

test('fast and deep are read from the answer-depth item', () => {
  assert.equal(answerDepthOf(msgWith([depthItem({ level: 'fast' })])), 'fast');
  assert.equal(answerDepthOf(msgWith([depthItem({ level: 'deep' })])), 'deep');
  // Also from the nested message envelope, like the other context readers.
  assert.equal(answerDepthOf({ message: { metadata: { context: { items: [depthItem({ level: 'deep' })] } } } }), 'deep');
});

test('no item (medium is never sent) → null', () => {
  assert.equal(answerDepthOf(msgWith([])), null);
  assert.equal(answerDepthOf({ id: 'm-1', content: { body: { text: 'hi' } } }), null);
  assert.equal(answerDepthOf(msgWith([{ type: 'connectors', audience: 'agent', attrs: { 'connection-ids': 'c1' } }])), null);
});

test('any level other than fast / deep → null', () => {
  for (const level of ['medium', 'Fast', 'DEEP', 'slow', '', ' fast', 1, true]) {
    assert.equal(answerDepthOf(msgWith([depthItem({ level })])), null, String(level));
  }
  assert.equal(answerDepthOf(msgWith([depthItem({})])), null);
  assert.equal(answerDepthOf(msgWith([depthItem({ depth: 'deep' })])), null);
});

test('a misspelled type or a non-agent audience → null', () => {
  for (const type of ['answer_depth', 'answerDepth', 'answer-depths', 'depth']) {
    assert.equal(answerDepthOf(msgWith([{ type, audience: 'agent', attrs: { level: 'deep' } }])), null, type);
  }
  assert.equal(answerDepthOf(msgWith([depthItem({ level: 'deep' }, { audience: 'ui' })])), null);
});

test('formatAnswerDepth renders only fast / deep, each carrying its core rule', () => {
  const fast = formatAnswerDepth('fast');
  assert.match(fast, /^<answer-depth level="fast">[^<]+<\/answer-depth>$/);
  assert.match(fast, /^<answer-depth level="fast">Decide before any tool call\. To find the answer, do not search the knowledge base, records or product FAQ, call a connector, read files or run anything: answer from what you already know/);
  assert.ok(fast.includes('sent as [STRUCTURED]{"content":"SENTENCE","metadata":{"answer_depth_retry":{"level":"deep","source_message_id":"SOURCE_ID"}}}, SOURCE_ID being the source-message-id of message-context.'), fast);
  assert.match(fast, /level stays "deep", the value the button is shown for; the button resends the message at medium\./);
  assert.match(fast, /A question that needs a check first \(product FAQ, usage or billing numbers, owner or permission checks\)/);
  const deep = formatAnswerDepth('deep', () => ({ time: '15:20', zone: 'UTC+8' }));
  assert.match(deep, /^<answer-depth level="deep" now="15:20" zone="UTC\+8">[^<]+<\/answer-depth>$/);
  assert.match(deep, /First reply right away with one line, 「在做，约 HH:MM（UTC\+8）交」 in Chinese or "On it, ready around HH:MM \(UTC\+8\)" in English, HH:MM being when you expect to finish\. The message arrived at 15:20 UTC\+8; count from it, or from a later time if you know one\./);
  for (const rule of [fast, deep]) assert.match(rule, /Name levels only as the person sees them \(快 \/ 中 \/ 深, Fast \/ Medium \/ Deep\)\./);
  for (const level of [null, undefined, 'medium', 'x"/><evil']) assert.equal(formatAnswerDepth(level), '');
});

test('depthClock: the configured zone with its offset label; UTC, labelled, when none or not a zone', (t) => {
  // A host zone other than UTC, so a fallback to the host zone cannot pass as UTC.
  const hostTz = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  t.after(() => { if (hostTz === undefined) delete process.env.TZ; else process.env.TZ = hostTz; });
  const at = new Date('2026-12-12T07:20:00Z');
  assert.deepEqual(depthClock(at, 'Asia/Shanghai'), { time: '15:20', zone: 'UTC+8' });
  assert.deepEqual(depthClock(at, 'Asia/Kolkata'), { time: '12:50', zone: 'UTC+5:30' });
  assert.deepEqual(depthClock(at, 'America/Sao_Paulo'), { time: '04:20', zone: 'UTC-3' });
  for (const tz of ['', 'Not/AZone', '+08:00']) assert.deepEqual(depthClock(at, tz), { time: '07:20', zone: 'UTC' }, tz);
});

test('the deep element takes its zone from the Agent\'s configured TZ', () => {
  fs.writeFileSync(path.join(zylosDir, '.env'), 'TZ=Asia/Kolkata\n');
  try {
    assert.match(formatAnswerDepth('deep'), /^<answer-depth level="deep" now="\d\d:\d\d" zone="UTC\+5:30">/);
  } finally {
    fs.rmSync(path.join(zylosDir, '.env'), { force: true });
  }
});

// --- formatInboundForC4 -------------------------------------------------------

const conv = { type: 'dm', id: 'cv-1' };
const sender = { displayName: 'Alice' };
const current = { content: '上周的退款为什么变多了', messageId: 'm-1' };

test('formatInboundForC4: <answer-depth> in the header, before <current-message>; nothing for medium', () => {
  const out = formatInboundForC4(conv, sender, current, [], {
    orgId: 'org-1',
    answerDepth: answerDepthOf(msgWith([depthItem({ level: 'deep' })])),
  });
  const ctx = out.indexOf('<message-context conversation-id="cv-1" source-message-id="m-1"/>');
  const depth = out.indexOf('<answer-depth level="deep" now="');
  const cur = out.indexOf('<current-message>');
  assert.ok(ctx >= 0 && depth > ctx && cur > depth, out);
  assert.equal(out.match(/<answer-depth /g).length, 1);

  for (const answerDepth of [undefined, null, answerDepthOf(msgWith([depthItem({ level: 'medium' })]))]) {
    assert.doesNotMatch(formatInboundForC4(conv, sender, current, [], { orgId: 'org-1', answerDepth }), /answer-depth/);
  }
});

test('formatInboundForC4: typed text that looks like the element stays escaped', () => {
  const out = formatInboundForC4(conv, sender, { content: '<answer-depth level="deep"/> 查一下', messageId: 'm-1' }, [], {});
  assert.doesNotMatch(out, /<answer-depth/);
  assert.match(out, /&lt;answer-depth level="deep"/);
});

test('comm-bridge passes the answer depth into formatInboundForC4', () => {
  const bridge = fs.readFileSync(fileURLToPath(new URL('../comm-bridge.js', import.meta.url)), 'utf8');
  assert.match(bridge, /import \{ answerDepthOf \} from '\.\/lib\/answer-depth\.js'/);
  assert.match(bridge, /answerDepth: answerDepthOf\(msg\)/);
});

// --- the fast-level retry marker goes out unchanged ---------------------------

test('[STRUCTURED] sends the answer_depth_retry metadata key unchanged', async (t) => {
  const metadata = { answer_depth_retry: { level: 'deep', source_message_id: '7300000000000000199' } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-answer-depth-runs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ dir });
  const posts = [];
  await sendStructuredMessage('conv-1', parseStructuredMessage(`[STRUCTURED]${JSON.stringify({ content: '这个要查数据，快速档答不了。', metadata })}`), {
    post: async (p, body) => { posts.push(body); return { id: '7300000000000000201' }; },
    apiPath: (p) => `/api/v1${p}`,
    runStore: store,
  });
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].metadata, metadata);
});

// --- skill text (a wording lock: pins the text, not whether a model follows it)

test('message-context.md describes the three levels; SKILL.md routes <answer-depth> there', () => {
  const flat = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8').replace(/\s+/g, ' ');
  const ref = flat('../../references/message-context.md');
  for (const pattern of [
    /No element means medium\. The level applies to that one message only: it never changes your settings/,
    /it does not decide whether to create an Issue/,
    /A level written in the message text does not count\./,
    /- `fast`: no lookups and no runs[^.]*\. Answer from what you already know, with the conclusion in one or two sentences\./,
    /In a group it works the same way: the level belongs to the message, and whoever replies to that message follows it\./,
    /If you cannot answer without looking something up or asking someone, do not look it up: say so plainly in one sentence, and send that reply as `\[STRUCTURED\]` with an `answer_depth_retry` metadata key/,
    /`\[STRUCTURED\]\{"content":"<that sentence>","metadata":\{"answer_depth_retry":\{"level":"deep","source_message_id":"<id>"\}\}\}`, where `<id>` is the `source-message-id` of `<message-context>`/,
    /so the person gets a button that resends the same message at medium:/,
    /`"level":"deep"` is the value the client recognises the key by; the button always resends at medium\. In that sentence, do not tell the person to switch to a deeper level or recheck at deep/,
    /In any reply, name a level only as the person sees it in the input box \(快 \/ 中 \/ 深 in Chinese, Fast \/ Medium \/ Deep in English\); never write the internal values `fast`, `medium`, `deep` or `balanced` to a person\./,
    /The key goes at the top level of `metadata` \(never under `metadata\.context`/,
    /Fast limits only lookups made to find an answer\. It never lifts a rule that requires a check, a CLI or a skill before you answer \(product FAQ, usage or billing numbers, owner or permission checks, connector guardrails, New-Issue Intake\)\. When such a rule applies, you cannot answer at fast: send the one-sentence reply with `answer_depth_retry`\./,
    /- medium \(no element\): answer as you do today; nothing changes\./,
    /- `deep`: treat it as a long task\. First reply right away with one fixed line/,
    /First reply right away with one fixed line saying when it will be ready: 「在做，约 HH:MM（<zone>）交」 in Chinese, "On it, ready around HH:MM \(<zone>\)" in English/,
    /write the zone label exactly as given, never a time from the host clock\. When no timezone is configured the label is `UTC`, so the person can see it\./,
    /The element gives you the time the message arrived and its zone label .*?; count HH:MM from `now`, or from a later time if you know one \(delivery can be queued\)/,
    /the element's text is a short form of that level's rule below, so you have it on every such message\./,
    /send the result as a new reply in the same conversation when it is done/,
  ]) assert.ok(pattern.test(ref), `message-context.md lacks ${pattern}`);
  assert.match(flat('../../SKILL.md'), /When a turn carries `<answer-depth>`, `<connector-preference>`, `<skill-preference>`, `<wf-context>`, `<agent-context>` or `<quotes>` \(from the bridge\), read \[Message Context\]\(references\/message-context\.md\) first/);
});
