/**
 * comm.ask (Q27: one entry, interactionType picks the card) and the form side
 * of comm.answered, run as the CLI runs. HOME is a temp dir holding a one-org
 * config, so neither the org lookup nor the pending-question file touches the
 * real install.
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

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-ask-'));
  const dir = path.join(home, 'zylos/components/openmax');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ orgs: { acme: { org_id: 'org-1', enabled: true } } }));
  return home;
}

const pendingFile = (home) => path.join(home, 'zylos/components/openmax/runtime/pending-questions.json');

/**
 * Run the CLI against a stub that answers with `response` — an object for
 * every route, or a function of the request; return its output and the requests.
 */
async function run(home, command, params, response = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      const body = typeof response === 'function' ? response(req) : response;
      res.writeHead(body?.__status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.startsWith('/api/v1/onboarding/') ? { data: {} } : body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [cliPath, command, JSON.stringify(params)], {
        env: {
          ...process.env,
          HOME: home,
          COCO_API_URL: `http://127.0.0.1:${port}`,
          COCO_API_PREFIX: '/api/v1',
          COCO_AUTH_TOKEN: 'cli-contract-token',
          COCO_USER_TOKEN: '',
          COCO_RPC_LOG: '0',
        },
      }, (error, stdout, stderr) => {
        // The result is the JSON block at the end of stdout; a log line may precede it.
        const start = stdout.search(/^[[{]/m);
        resolve({ code: error ? error.code : 0, out: start >= 0 ? JSON.parse(stdout.slice(start)) : null, err: stderr, requests });
      });
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const FORM = {
  conversationId: '019f0000-aaaa-7bbb-8ccc-000000000301',
  kind: 'sdlc.requirement_intake',
  title: '需求打磨（1/2）',
  summary: '「客户看板」· 答完点一次提交',
  fields: [
    { key: 'audience', label: '谁来用？', options: [{ key: 'internal', label: '内部员工' }, { label: '外部客户' }] },
    { key: 'cc', label: '抄送谁？', required: false, options: ['产品', '设计'] },
  ],
};
const FORM_RES = { data: { message_id: 'f1', action_ids: [], form_option_ids: { audience: ['opt_1', 'opt_2'], cc: ['opt_3', 'opt_4'] } } };

test('comm.ask with interactionType "form" posts the form body and records the question', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask', { ...FORM, interactionType: 'form', answerers: ['m-kevin'] }, FORM_RES);
  assert.equal(r.code, 0, r.err);
  // With answerers, the conversation type is read first (answerers are dropped in a DM).
  const posts = r.requests.filter((q) => q.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/v1/conversations/019f0000-aaaa-7bbb-8ccc-000000000301/interaction-requests');
  assert.equal(posts[0].body.interaction_type, 'form');
  assert.deepEqual(posts[0].body.form.answerers, ['m-kevin']);
  assert.equal(r.out.recorded, true);
  const [rec] = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
  assert.equal(rec.interactionType, 'form');
  assert.deepEqual(rec.askedOf, ['m-kevin']);
});

test('comm.ask with interactionType "choice" sends exactly what comm.ask_card sends', async () => {
  const choice = { conversationId: '019f0000-aaaa-7bbb-8ccc-000000000302', kind: 'upgrade', askedOf: 'm-owner', title: '要升级吗', text: 'x', options: ['升级', '先不升'], clientMsgId: 'cmsg_same' };
  const res = { data: { message_id: 'c1', action_ids: ['opt_1', 'opt_2'] } };
  const a = await run(tmpHome(), 'comm.ask', { ...choice, interactionType: 'choice' }, res);
  const b = await run(tmpHome(), 'comm.ask_card', choice, res);
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  assert.deepEqual(a.requests.at(-1).body, b.requests.at(-1).body);
  assert.deepEqual(a.out, b.out);
});

test('comm.ask without kind, or without askedOf and answerers, is refused before sending', async () => {
  const noKind = await run(tmpHome(), 'comm.ask', { ...FORM, kind: undefined, askedOf: 'm-1' });
  const noOne = await run(tmpHome(), 'comm.ask', FORM);
  for (const r of [noKind, noOne]) {
    assert.notEqual(r.code, 0);
    assert.match(r.err, /kind and askedOf/);
    assert.equal(r.requests.length, 0);
  }
});

// ------------------------------------------------------------ comm.answered

function seed(home, records) {
  fs.mkdirSync(path.dirname(pendingFile(home)), { recursive: true });
  fs.writeFileSync(pendingFile(home), JSON.stringify(records));
}

const formRec = (over = {}) => ({
  kind: 'sdlc.requirement_intake', interactionType: 'form', cardMessageId: 'f1', conversationId: '019f0000-aaaa-7bbb-8ccc-000000000301',
  askedOf: ['m-kevin', 'm-jessie'], askedAt: new Date().toISOString(),
  fields: { audience: ['opt_1', 'opt_2'], cc: ['opt_3', 'opt_4'] },
  questions: {
    audience: { label: '谁来用？', required: true, optionKeys: ['internal', ''], optionLabels: ['内部员工', '外部客户'] },
    cc: { label: '抄送谁？', required: false, optionKeys: ['', ''], optionLabels: ['产品', '设计'] },
  },
  ...over,
});

test('comm.answered on a form: per-question answers, any listed answerer is authorized', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-jessie' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.actionable, true);
  assert.equal(r.out.answered, '1/2');
  assert.deepEqual(r.out.answers.audience, { type: 'choice', status: 'answered', optionIndexes: [0], optionKeys: ['internal'], labels: ['内部员工'], otherSelected: false, otherText: null });
  assert.equal(r.out.answers.cc.status, 'unanswered');
  assert.equal('group' in r.out, false);
});

test('comm.answered on a form: someone not asked is not actionable', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: ['opt_1'], otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-ann' });
  assert.equal(r.out.authorized, false);
  assert.equal(r.out.actionable, false);
});

test('comm.answered still reads a choice record written before forms (askedOf a string)', async () => {
  const home = tmpHome();
  seed(home, [{ kind: 'upgrade', cardMessageId: 'c1', conversationId: '019f0000-aaaa-7bbb-8ccc-000000000302', askedOf: 'm-owner', actionIds: ['opt_1', 'opt_2'], askedAt: new Date().toISOString() }]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'c1', actionId: 'opt_2', actorMemberId: 'm-owner' });
  assert.equal(r.out.actionable, true);
  assert.equal(r.out.optionIndex, 1);
});

// OPENM-1667: the connector write-confirmation card is a form only the
// requester can answer; a quick-reply one is refused before sending.
const CONFIRM_ACTION = { app: 'shopify-app', action: 'p/update', connectionId: 'c1', summary: 's', digest: `sha256:${'a'.repeat(64)}` };
const CONFIRM_FORM = {
  conversationId: '019f0000-aaaa-7bbb-8ccc-000000000303', kind: 'connector.write_confirm', askedOf: 'm-req', answerers: ['m-req'], title: '请确认', summary: '操作人：林店主',
  fields: [{ key: 'confirm', label: '是否执行以上操作？', required: true, allow_other: false, options: [{ label: '确认执行' }, { label: '取消' }] }],
  meta: { actions: [CONFIRM_ACTION] },
};

test('comm.ask: a connector confirmation form goes out with answerers = the requester; comm.answered adds the gate note', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask', CONFIRM_FORM, (req) => (req.method === 'POST'
    ? { data: { message_id: 'cf1', form_option_ids: { confirm: ['opt_1', 'opt_2'] } } }
    : { data: { type: 'group' } }));
  assert.equal(r.code, 0, r.err);
  const post = r.requests.find((q) => q.method === 'POST');
  assert.deepEqual(post.body.form.answerers, ['m-req']);
  assert.equal(post.body.expires_in_minutes, 30, 'OPENM-1905: the card expires 30 minutes after sending');
  const a = await run(home, 'comm.answered', { cardMessageId: 'cf1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-req' });
  assert.equal(a.code, 0, a.err);
  assert.equal(a.out.receiptOutcome, null);
  assert.match(a.out.note, /gate trusts only the receipt-recorded outcome/);
});

test('comm.ask / comm.ask_card: a quick-reply connector confirmation card is refused before sending', async () => {
  const { fields: _f, answerers: _a, ...rest } = CONFIRM_FORM;
  for (const verb of ['comm.ask', 'comm.ask_card']) {
    const r = await run(tmpHome(), verb, { ...rest, options: ['确认执行', '取消'] });
    assert.notEqual(r.code, 0, verb);
    assert.match(r.err, /not a quick-reply card/, verb);
    assert.equal(r.requests.filter((q) => q.method === 'POST').length, 0, verb);
  }
});

test('comm.ask_card (choice path): a connector confirmation card is refused with no POST, so it never carries expires_in_minutes (OPENM-1905)', async () => {
  const { fields: _f, answerers: _a, ...rest } = CONFIRM_FORM;
  const r = await run(tmpHome(), 'comm.ask_card', { ...rest, options: ['确认执行', '取消'] });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not a quick-reply card/);
  assert.deepEqual(r.requests.filter((q) => q.method === 'POST'), []);
});

test('comm.ask_card (choice path): a caller expiresIn the server refuses (422) is not dropped and retried: one POST, nothing recorded', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask_card', {
    conversationId: '019f0000-aaaa-7bbb-8ccc-000000000304', kind: 'x.other', askedOf: 'm-req', title: '选一个', text: '正文', options: ['甲', '乙'], expiresIn: '2h',
  }, (req) => (req.method === 'POST'
    ? { __status: 422, errors: [{ location: 'body.expires_in_minutes', message: 'unexpected property' }] }
    : { data: { type: 'group' } }));
  assert.notEqual(r.code, 0);
  const posts = r.requests.filter((q) => q.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.expires_in_minutes, 120);
  assert.equal(fs.existsSync(pendingFile(home)), false);
});

test('comm.send_card refuses expiresIn: it records no pending question, so the expiry would go unseen; nothing is posted', async () => {
  const r = await run(tmpHome(), 'comm.send_card', {
    conversationId: '019f0000-aaaa-7bbb-8ccc-000000000305', title: '选一个', text: '正文', options: ['甲', '乙'], expiresIn: '2h',
  });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /expiresIn/);
  assert.deepEqual(r.requests.filter((q) => q.method === 'POST'), []);
});

test('comm.ask_card (choice path): any other kind is posted without expires_in_minutes', async () => {
  const r = await run(tmpHome(), 'comm.ask_card', {
    conversationId: '019f0000-aaaa-7bbb-8ccc-000000000303', kind: 'x.other', askedOf: 'm-req', title: '选一个', text: '正文', options: ['甲', '乙'],
  }, (req) => (req.method === 'POST'
    ? { data: { message_id: 'q1', action_ids: ['a1', 'a2'] } }
    : { data: { type: 'group' } }));
  assert.equal(r.code, 0, r.err);
  const post = r.requests.find((q) => q.method === 'POST');
  assert.equal(post.body.expires_in_minutes, undefined);
});

test('split cards: wait for the group, remind at most once, then one complete answer', async () => {
  const home = tmpHome();
  const g = (i) => ({ group: { id: 'sdlc-1024', index: i, total: 2 } });
  seed(home, [formRec({ cardMessageId: 'f1', ...g(1) }), formRec({ cardMessageId: 'f2', ...g(2) })]);

  const first = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(first.out.actionable, true);
  assert.equal(first.out.group.complete, false);
  assert.deepEqual(first.out.group.waiting, [2]);
  assert.equal(first.out.group.mayRemind, true);

  // The same receipt delivered again: still waiting, and the reminder is spent.
  const again = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(again.out.group.complete, false);
  assert.equal(again.out.group.mayRemind, false);

  const second = await run(home, 'comm.answered', { cardMessageId: 'f2', selectedActionIds: 'opt_2,opt_4', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(second.out.group.complete, true);
  assert.equal(second.out.group.mayRemind, false);
  assert.deepEqual(second.out.group.answers.map((a) => a.index), [1, 2]);
  assert.deepEqual(second.out.group.answers[1].answers.cc.labels, ['设计']);

  const cleared = await run(home, 'comm.pending_clear', { conversationId: '019f0000-aaaa-7bbb-8ccc-000000000301', groupId: 'sdlc-1024' });
  assert.equal(cleared.out.cleared, 2);
});

test('split cards: a card that expired unanswered is reported for a re-ask, with no reminder', async () => {
  const home = tmpHome();
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
  seed(home, [
    formRec({ cardMessageId: 'f1', group: { id: 'g', index: 1, total: 2 } }),
    formRec({ cardMessageId: 'f2', askedAt: old, group: { id: 'g', index: 2, total: 2 } }),
  ]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.group.complete, false);
  assert.deepEqual(r.out.group.needsReask, [2]);
  assert.equal(r.out.group.mayRemind, false);

  const pending = await run(home, 'comm.pending', {});
  assert.deepEqual(pending.out.find((p) => p.cardMessageId === 'f2').groupStatus.needsReask, [2]);
});

test('split cards: an accepted answer read again past the window stays accepted, so a re-asked card completes the group', async () => {
  const home = tmpHome();
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
  seed(home, [
    formRec({ cardMessageId: 'f1', group: { id: 'g', index: 1, total: 2 } }),
    formRec({ cardMessageId: 'f2', askedAt: old, group: { id: 'g', index: 2, total: 2 } }),
  ]);
  const first = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(first.out.actionable, true);

  // Card 1's window passes, and card 2 is re-asked under the same index.
  const records = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
  records.find((r) => r.cardMessageId === 'f1').askedAt = old;
  records.push(formRec({ cardMessageId: 'f2b', group: { id: 'g', index: 2, total: 2 } }));
  fs.writeFileSync(pendingFile(home), JSON.stringify(records));

  const again = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(again.out.actionable, true, again.out.reason);
  assert.deepEqual(again.out.group.answered, [1]);
  assert.deepEqual(again.out.group.needsReask, []);

  const second = await run(home, 'comm.answered', { cardMessageId: 'f2b', selectedActionIds: 'opt_2', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(second.out.group.complete, true);
  assert.deepEqual(second.out.group.needsReask, []);
});

// ------------------------------------------------- review follow-ups (07)

test('comm.answered on a form: an answer past the window is not actionable', async () => {
  const home = tmpHome();
  seed(home, [formRec({ askedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString() })]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.expired, true);
  assert.equal(r.out.actionable, false);
  assert.match(r.out.reason, /expired/);
});

test('comm.answered on a form: no selected id answers nothing, and is not actionable', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: [], otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.answered, '0/2');
  assert.equal(r.out.actionable, false);
  assert.match(r.out.reason, /no question/);
});

test('comm.answered on a form: a question answered only by "other" with text counts, and the card is actionable (v1.6)', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', {
    cardMessageId: 'f1', selectedActionIds: '', otherSelected: 'audience', otherTextKeys: 'audience', textKeys: '', otherText: { audience: '合作方' }, actorMemberId: 'm-kevin',
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.actionable, true, r.out.reason);
  assert.equal(r.out.answered, '1/2');
  assert.deepEqual(r.out.answers.audience, {
    type: 'choice', status: 'answered', optionIndexes: [], optionKeys: [], labels: [], otherSelected: true, otherText: '合作方',
  });
});

test('comm.answered on a form: "other" ticked with nothing typed is not an answer on its own', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const blank = await run(home, 'comm.answered', { cardMessageId: 'f1', otherSelected: 'audience,cc', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(blank.out.actionable, false);
  assert.equal(blank.out.answered, '0/2');
  assert.deepEqual([blank.out.answers.cc.otherSelected, blank.out.answers.cc.otherText], [true, null]);

  const withPick = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_4', otherSelected: ['audience'], otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(withPick.out.actionable, true, withPick.out.reason);
  assert.equal(withPick.out.answers.audience.status, 'unanswered');
  assert.equal(withPick.out.answers.audience.otherSelected, true);
});

test('comm.answered on a form: leaving out otherSelected is refused, not read as "none ticked" (int eval I1/I3)', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', actorMemberId: 'm-kevin' });
  assert.notEqual(r.code, 0);
  assert.equal(r.out, null);
  assert.match(r.err, /needs otherSelected — pass the <interaction-receipt\/> element's other-selected value/);
  assert.equal(fs.readFileSync(pendingFile(home), 'utf8').includes('outcome'), false, 'nothing is recorded for a refused call');
});

test('comm.answered on a form: leaving out otherTextKeys is refused like otherSelected', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', actorMemberId: 'm-kevin' });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /needs otherTextKeys — pass the <interaction-receipt\/> element's other-text value/);
});

test('comm.answered on a form: a key on other-text without its text is refused, so a typed answer cannot be lost', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  for (const otherText of [undefined, {}, { audience: '   ' }, { cc: '运营' }]) {
    const r = await run(home, 'comm.answered', {
      cardMessageId: 'f1', otherSelected: 'audience', otherTextKeys: 'audience', textKeys: '', ...(otherText ? { otherText } : {}), actorMemberId: 'm-kevin',
    });
    assert.notEqual(r.code, 0, JSON.stringify(otherText));
    assert.match(r.err, /other-text lists audience but otherText has no text for it — copy the member's quoted \\?"other\\?" text/);
  }
  assert.equal(fs.readFileSync(pendingFile(home), 'utf8').includes('outcome'), false, 'nothing is recorded for a refused call');
});

test('comm.answered on a form: text for a key other-text does not list is refused, so an invented answer cannot count', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  for (const [otherTextKeys, otherText] of [['', { cc: '运营' }], ['audience', { audience: '合作方', cc: '运营' }]]) {
    const r = await run(home, 'comm.answered', {
      cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: 'audience,cc', otherTextKeys, textKeys: '', otherText, actorMemberId: 'm-kevin',
    });
    assert.notEqual(r.code, 0, otherTextKeys);
    assert.match(r.err, /other-text does not list cc; pass only text the receipt quotes/);
  }
  assert.equal(fs.readFileSync(pendingFile(home), 'utf8').includes('outcome'), false, 'nothing is recorded for a refused call');

  // A blank entry for an unlisted key says nothing, and is let through.
  const blank = await run(home, 'comm.answered', {
    cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: 'cc', otherTextKeys: '', textKeys: '', otherText: { cc: '' }, actorMemberId: 'm-kevin',
  });
  assert.equal(blank.code, 0, blank.err);
  assert.deepEqual([blank.out.answers.cc.status, blank.out.answers.cc.otherSelected, blank.out.answers.cc.otherText], ['unanswered', true, null]);
});

test('comm.answered on a form: an empty otherSelected (the header\'s other-selected="") means none ticked', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  for (const otherSelected of ['', []]) {
    const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected, otherTextKeys: otherSelected, textKeys: '', actorMemberId: 'm-kevin' });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.actionable, true, r.out.reason);
    assert.deepEqual(Object.values(r.out.answers).map((a) => a.otherSelected), [false, false]);
  }
});

test('comm.answered on a choice card still needs no otherSelected', async () => {
  const home = tmpHome();
  seed(home, [{ kind: 'upgrade', cardMessageId: 'c1', conversationId: '019f0000-aaaa-7bbb-8ccc-000000000302', askedOf: 'm-owner', actionIds: ['opt_1', 'opt_2'], askedAt: new Date().toISOString() }]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'c1', actionId: 'opt_1', actorMemberId: 'm-owner' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.actionable, true);
});

test('comm.answered on a form: an "other" key not on the card is not actionable; a non-object otherText is refused', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: 'scope', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.actionable, false);
  assert.match(r.out.reason, /question keys not on this card: scope/);

  const bad = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherText: '合作方', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /otherText must be an object/);
});

// Fill-in (09-fillin-contract §5, F14).
const textRec = (over = {}) => formRec({
  fields: { scope: ['opt_1', 'opt_2'] },
  questions: {
    name: { label: '你的名字', type: 'text', required: false, multiline: false },
    scope: { label: '做多大？', required: false, optionKeys: ['', ''], optionLabels: ['MVP', '完整一期'] },
    notes: { label: '补充', type: 'text', required: false, multiline: true },
  },
  ...over,
});
const ans = (extra) => ({ cardMessageId: 'f1', selectedActionIds: '', otherSelected: '', otherTextKeys: '', actorMemberId: 'm-kevin', ...extra });

test('comm.answered on a form: a card answered only through text is actionable; each question says its type (F14)', async () => {
  const home = tmpHome();
  seed(home, [textRec()]);
  const r = await run(home, 'comm.answered', ans({ textKeys: 'name,notes', text: { name: '王小明', notes: '只要订单。\n回款按客户分组。' } }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.actionable, true, r.out.reason);
  assert.equal(r.out.answered, '2/3');
  assert.deepEqual(r.out.answers.name, { type: 'text', status: 'answered', text: '王小明' });
  assert.deepEqual(r.out.answers.notes, { type: 'text', status: 'answered', text: '只要订单。\n回款按客户分组。' });
  assert.equal(r.out.answers.scope.type, 'choice');
  assert.equal(r.out.answers.scope.status, 'unanswered');
});

test('comm.answered on a form: an unanswered text question is reported as such, with text null', async () => {
  const home = tmpHome();
  seed(home, [textRec()]);
  const r = await run(home, 'comm.answered', ans({ selectedActionIds: 'opt_1', textKeys: '' }));
  assert.equal(r.out.actionable, true, r.out.reason);
  assert.deepEqual(r.out.answers.name, { type: 'text', status: 'unanswered', text: null });
});

test('comm.answered on a form: textKeys is required, every listed key needs its text, and unlisted text is refused (F14)', async () => {
  const home = tmpHome();
  seed(home, [textRec()]);
  const missing = await run(home, 'comm.answered', ans({ text: { name: '王小明' } }));
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /needs textKeys — pass the <interaction-receipt\/> element's text-keys value as it is/);

  for (const text of [undefined, {}, { name: '   ' }]) {
    const r = await run(home, 'comm.answered', ans({ textKeys: 'name', ...(text ? { text } : {}) }));
    assert.notEqual(r.code, 0, JSON.stringify(text));
    assert.match(r.err, /text-keys lists name but text has no text for it — copy the member's quoted text/);
  }

  const unlisted = await run(home, 'comm.answered', ans({ textKeys: 'name', text: { name: '王小明', notes: '编的' } }));
  assert.notEqual(unlisted.code, 0);
  assert.match(unlisted.err, /text-keys does not list notes; pass only text the receipt quotes/);

  const notObject = await run(home, 'comm.answered', ans({ textKeys: '', text: '王小明' }));
  assert.match(notObject.err, /text must be an object/);
  assert.equal(fs.readFileSync(pendingFile(home), 'utf8').includes('outcome'), false, 'nothing is recorded for a refused call');
});

test('comm.answered on a form: text for a choice question is a key this card cannot place, not an answer', async () => {
  const home = tmpHome();
  seed(home, [textRec()]);
  const r = await run(home, 'comm.answered', ans({ textKeys: 'scope', text: { scope: 'MVP' } }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.actionable, false);
  assert.match(r.out.reason, /question keys not on this card: scope/);
});

test('comm.answered on a form: actionId carrying the comma-joined header value is split like selectedActionIds', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', actionId: 'opt_1,opt_4', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.actionable, true, r.out.reason);
  assert.equal(r.out.answered, '2/2');
});

test('E3 via the CLI: total=3 with two cards on file — no reminder, the missing card is a re-ask', async () => {
  const home = tmpHome();
  seed(home, [
    formRec({ cardMessageId: 'f1', group: { id: 'g3', index: 1, total: 3 } }),
    formRec({ cardMessageId: 'f2', group: { id: 'g3', index: 2, total: 3 } }),
  ]);
  await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  const r = await run(home, 'comm.answered', { cardMessageId: 'f2', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.group.complete, false);
  assert.deepEqual(r.out.group.needsReask, [3]);
  assert.equal(r.out.group.mayRemind, false);
});

test('comm.pending_clear refuses one card of a group, and a groupId without its conversation', async () => {
  const home = tmpHome();
  seed(home, [formRec({ cardMessageId: 'f1', group: { id: 'g', index: 1, total: 2 } })]);
  const one = await run(home, 'comm.pending_clear', { cardMessageId: 'f1' });
  assert.notEqual(one.code, 0);
  assert.match(one.err, /groupId/);
  const noConv = await run(home, 'comm.pending_clear', { groupId: 'g' });
  assert.notEqual(noConv.code, 0);
  assert.match(noConv.err, /conversationId/);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8')).length, 1, 'nothing cleared');
});

test('comm.ask: an empty askedOf falls back to answerers, as on the [CARD] path', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask', { ...FORM, askedOf: [], answerers: ['m-kevin'] }, FORM_RES);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'))[0].askedOf, ['m-kevin']);
});

test('comm.ask: a form in a group chat without answerers is sent, with a warning; with answerers, none', async () => {
  const conv = (type) => (req) => (req.method === 'GET' ? { data: { id: '019f0000-aaaa-7bbb-8ccc-000000000301', type } } : FORM_RES);
  const bare = await run(tmpHome(), 'comm.ask', { ...FORM, askedOf: 'm-kevin' }, conv('group'));
  assert.equal(bare.code, 0, bare.err);
  assert.equal(bare.out.recorded, true);
  assert.match(bare.out.warning, /without answerers/);
  assert.equal('answerers' in bare.requests[0].body.form, false, 'warned, not defaulted');

  const restricted = await run(tmpHome(), 'comm.ask', { ...FORM, answerers: ['m-kevin'] }, conv('group'));
  assert.equal(restricted.out.warning, undefined);
  const dm = await run(tmpHome(), 'comm.ask', { ...FORM, askedOf: 'm-kevin' }, conv('dm'));
  assert.equal(dm.out.warning, undefined);
});

// ------------------------------------------------- PR #205 review follow-ups

// What the version before v1.6 stored for an accepted form answer: no
// otherSelected, otherText always null.
const olderOutcome = (answers) => ({
  actionable: true, reason: 'ok', actorMemberId: 'm-kevin', at: new Date().toISOString(),
  answers: Object.fromEntries(Object.entries(answers).map(([k, q]) => {
    const { otherSelected, ...rest } = q;
    return [k, rest];
  })),
});

test('upgrade: an answer the older version accepted, read again past the window, stays accepted and is not overwritten', async () => {
  const home = tmpHome();
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
  const answers = {
    audience: { status: 'answered', optionIndexes: [0], optionKeys: ['internal'], labels: ['内部员工'], otherSelected: false, otherText: null },
    cc: { status: 'unanswered', optionIndexes: [], optionKeys: [], labels: [], otherSelected: false, otherText: null },
  };
  const outcome = olderOutcome(answers);
  seed(home, [formRec({ askedAt: old, group: { id: 'g', index: 1, total: 1 }, outcome })]);

  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.expired, false);
  assert.equal(r.out.actionable, true, r.out.reason);
  assert.equal(r.out.group.complete, true);
  const stored = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8')).find((x) => x.cardMessageId === 'f1');
  assert.deepEqual(stored.outcome, outcome, 'the older outcome is left as it was');
});

test('upgrade control: a different answer to an older accepted card past the window is still expired', async () => {
  const home = tmpHome();
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
  const answers = {
    audience: { status: 'answered', optionIndexes: [0], optionKeys: ['internal'], labels: ['内部员工'], otherSelected: false, otherText: null },
    cc: { status: 'unanswered', optionIndexes: [], optionKeys: [], labels: [], otherSelected: false, otherText: null },
  };
  seed(home, [formRec({ askedAt: old, group: { id: 'g', index: 1, total: 1 }, outcome: olderOutcome(answers) })]);
  const r = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_2', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(r.out.expired, true);
  assert.equal(r.out.actionable, false);
});

test('comm.answered on a form: a prototype key (constructor) is not a question, through otherSelected or otherText', async () => {
  const home = tmpHome();
  seed(home, [formRec()]);
  const ticked = await run(home, 'comm.answered', { cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: 'constructor', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(ticked.out.actionable, false);
  assert.match(ticked.out.reason, /question keys not on this card: constructor/);

  const typed = await run(home, 'comm.answered', {
    cardMessageId: 'f1', selectedActionIds: 'opt_1', otherSelected: 'constructor', otherTextKeys: 'constructor', textKeys: '', otherText: { constructor: 'x' }, actorMemberId: 'm-kevin',
  });
  assert.equal(typed.code, 0, typed.err);
  assert.equal(typed.out.actionable, false);
  assert.match(typed.out.reason, /question keys not on this card: constructor/);
});

test('card expiry: expiresIn is sent, the server\'s expires_at is recorded, comm.pending marks a card past it expired', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask', { ...FORM, interactionType: 'form', askedOf: 'm-kevin', expiresIn: '90m' },
    { data: { ...FORM_RES.data, expires_at: '2026-12-20T10:00:00Z' } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.requests.find((q) => q.method === 'POST').body.expires_in_minutes, 90);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'))[0].expiresAt, '2026-12-20T10:00:00.000Z');

  const now = Date.now();
  seed(home, [
    formRec({ cardMessageId: 'past', expiresAt: new Date(now - 60_000).toISOString() }),
    formRec({ cardMessageId: 'live', expiresAt: new Date(now + 3600_000).toISOString() }),
    formRec({ cardMessageId: 'old', askedAt: new Date(now - 31 * 24 * 3600 * 1000).toISOString() }),
    // Answered in time, read after its expiry: not reported expired (formGroupStatus reads the outcome first too).
    formRec({ cardMessageId: 'done', expiresAt: new Date(now - 60_000).toISOString(), outcome: { actionable: true, answers: {} } }),
  ]);
  const pending = await run(home, 'comm.pending', {});
  const expired = Object.fromEntries(pending.out.map((p) => [p.cardMessageId, p.expired]));
  assert.deepEqual(expired, { past: true, live: false, old: true, done: false });
  assert.equal(typeof pending.out.find((p) => p.cardMessageId === 'live').expiresAtLocal, 'string');

  // A receipt read after the declared expiry was accepted by the server in time: not refused.
  const answered = await run(home, 'comm.answered', { cardMessageId: 'past', selectedActionIds: 'opt_1', otherSelected: '', otherTextKeys: '', textKeys: '', actorMemberId: 'm-kevin' });
  assert.equal(answered.out.expired, false);
  assert.equal(answered.out.actionable, true);
});

test('card expiry: comm.ask_card records the server\'s expires_at too', async () => {
  const home = tmpHome();
  const r = await run(home, 'comm.ask_card', {
    conversationId: '019f0000-aaaa-7bbb-8ccc-000000000302', kind: 'upgrade', askedOf: 'm-owner', title: '要升级吗', text: 'x', options: ['升级', '先不升'], expiresIn: '1d',
  }, { data: { message_id: 'c1', action_ids: ['opt_1', 'opt_2'], expires_at: '2026-12-21T00:00:00Z' } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.requests.at(-1).body.expires_in_minutes, 1440);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'))[0].expiresAt, '2026-12-21T00:00:00.000Z');
});
