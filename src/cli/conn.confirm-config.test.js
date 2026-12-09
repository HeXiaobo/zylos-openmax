/**
 * OPENM-1239 (wsb#753) + OPENM-1669 (owner decision 2026-12-09) —
 * conn.confirm_config set: EVERY change (tightening or loosening) needs THIS
 * Agent's owner, verified server-side from the Workspace source message
 * (billing-gate.js checkInitiator, requirement 'agent_owner'); only the
 * verified owner is recorded and named; every change returns a notice;
 * allowed and denied attempts are audited.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  runConfirmConfig, confirmConfigLoosening, CONFIRM_CONFIG_DENIED_REPLY, CONFIRM_CONFIG_EXTERNAL_REPLY,
  CONFIRM_CONFIG_UNAVAILABLE_REPLY,
} from './conn.js';
import { checkInitiator } from '../lib/billing-gate.js';

const ORG = '0193aaaa-0000-7000-8000-000000000001';
const SLUG = 'lin-shop';
const CONV = '0193aaaa-0000-7000-8000-0000000000c1';
const MSG = '7300000000000000001';
const OWNER = '0193aaaa-0000-7000-8000-0000000000a1'; // this Agent's owner
const ADMIN = '0193aaaa-0000-7000-8000-0000000000a2'; // org admin, NOT this Agent's owner
const SELF = '0193aaaa-0000-7000-8000-0000000000b9';
const NOW = Date.parse('2026-11-23T08:00:00Z');

const member = (id, kind, slug, extra = {}) => ({ member_id: id, kind, status: 'active', display_name: `n-${id.slice(-2)}`, role: { slug }, ...extra });
const MEMBERS = { [OWNER]: member(OWNER, 'human', 'org-member'), [ADMIN]: member(ADMIN, 'human', 'org-owner') };

/** Fake cws-core: one source message from `sender`; `down` → every call 503. */
function fakeCore({ sender = OWNER, selfOwner = OWNER, down = false } = {}) {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (down) throw Object.assign(new Error('unavailable'), { status: 503 });
    if (p === `/conversations/${CONV}/messages/${MSG}`) {
      return { message: { org_id: ORG, conversation_id: CONV, sender_id: sender, sender_type: 'HUMAN', timestamp: new Date(NOW - 60_000).toISOString() } };
    }
    const m = /^\/members\/([^/]+)$/.exec(p);
    if (m) {
      if (m[1] === SELF) return member(SELF, 'agent', 'org-member', { owner_member_id: selfOwner });
      if (MEMBERS[m[1]]) return MEMBERS[m[1]];
      throw Object.assign(new Error('not found'), { status: 404 });
    }
    throw new Error(`unexpected ${p}`);
  };
  return { get, calls };
}

/** In-memory org config + audit sink, wired to the real initiator gate. */
function harness(stored, core = fakeCore()) {
  const cfg = { orgs: { [SLUG]: { org_id: ORG, slug: SLUG, ...(stored !== undefined ? { connector_confirm: structuredClone(stored) } : {}) } } };
  const audits = [];
  const checks = [];
  const deps = {
    resolveOrg: () => ORG,
    orgRecord: () => ({ ...cfg.orgs[SLUG], slug: SLUG }),
    writeConfig: (fn) => fn(cfg),
    audit: (r) => audits.push(r),
    now: () => new Date(NOW),
    checkAgentOwner: (ip, orgId) => {
      checks.push(ip);
      return checkInitiator(ip, { get: core.get, orgId, selfMemberId: async () => SELF, now: NOW, requirement: 'agent_owner' });
    },
  };
  return { cfg, audits, checks, deps, stored: () => cfg.orgs[SLUG].connector_confirm };
}

const ws = { conversationId: CONV, messageId: MSG };
const LIST = { connectors: [{ app: 'shopify-app', connectionId: 'c-sh' }, { app: 'gmail' }] };

const TIGHTENINGS = [
  [undefined, { enabled: true }],
  [{ enabled: false }, { enabled: true, scope: LIST }],
  [{ enabled: true, scope: LIST }, { scope: { connectors: [...LIST.connectors, { app: 'googlesheets' }] } }],
  [{ enabled: true, scope: LIST }, { scope: { connectors: [{ app: 'shopify-app' }, { app: 'gmail' }] } }], // connection → whole app
  [{ enabled: true, scope: LIST }, { scope: 'all' }],
];

test('tighten without any initiator → refused (missing_initiator), nothing written, denial audited', async () => {
  for (const [stored, change] of TIGHTENINGS) {
    const h = harness(stored);
    const out = await runConfirmConfig({ action: 'set', ...change }, h.deps);
    assert.equal(out.allowed, false, JSON.stringify(change));
    assert.equal(out.reason, 'missing_initiator');
    assert.equal(out.loosening, false, 'still classified as tightening');
    assert.equal(out.reply, CONFIRM_CONFIG_DENIED_REPLY);
    assert.equal(out.notice, undefined);
    assert.equal(h.checks.length, 1, 'tightening is owner-checked too');
    assert.deepEqual(h.stored(), stored);
    assert.equal(h.audits.length, 1);
    assert.equal(h.audits[0].decision, 'denied');
    assert.equal(h.audits[0].reason, 'missing_initiator');
    assert.equal(h.audits[0].loosening, false);
  }
});

test('tighten by a non-owner (even an org Owner/admin) from Workspace → refused, nothing written', async () => {
  for (const [stored, change] of TIGHTENINGS) {
    const h = harness(stored, fakeCore({ sender: ADMIN }));
    const out = await runConfirmConfig({ action: 'set', ...change, ...ws }, h.deps);
    assert.equal(out.allowed, false, JSON.stringify(change));
    assert.equal(out.reason, 'initiator_not_agent_owner');
    assert.equal(out.reply, CONFIRM_CONFIG_DENIED_REPLY);
    assert.deepEqual(h.stored(), stored);
    assert.equal(h.audits[0].decision, 'denied');
    assert.equal(h.audits[0].initiator_member_id, ADMIN);
  }
});

test('turn on via an external IM initiator → refused with the external reply, no request made, nothing written', async () => {
  const core = fakeCore();
  const h = harness(undefined, core);
  const out = await runConfirmConfig({ action: 'set', enabled: true, channel: 'lark', endpoint: 'ou_owner|type:p2p|msg:om_1' }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'external_channel_refused');
  assert.equal(out.reply, CONFIRM_CONFIG_EXTERNAL_REPLY);
  assert.equal(core.calls.length, 0);
  assert.equal(h.stored(), undefined);
  assert.equal(h.audits[0].decision, 'denied');
  assert.equal(h.audits[0].loosening, false);
});

test('turn on with the check unavailable (core down, or the checker throwing) → refused with the unavailable reply', async () => {
  const cases = [
    harness(undefined, fakeCore({ down: true })),
    (() => { const h = harness(undefined); h.deps.checkAgentOwner = async () => { throw new Error('boom'); }; return h; })(),
  ];
  for (const h of cases) {
    const out = await runConfirmConfig({ action: 'set', enabled: true, ...ws }, h.deps);
    assert.equal(out.allowed, false);
    assert.equal(out.reason, 'verification_unavailable');
    assert.equal(out.reply, CONFIRM_CONFIG_UNAVAILABLE_REPLY);
    assert.equal(h.stored(), undefined);
    assert.equal(h.audits[0].decision, 'denied');
    assert.equal(h.audits[0].reason, 'verification_unavailable');
  }
});

test('turn on by the verified Agent owner → allowed; owner named in the notice and recorded in requested_by', async () => {
  const h = harness(undefined);
  const out = await runConfirmConfig({ action: 'set', enabled: true, scope: LIST, ...ws }, h.deps);
  assert.equal(out.allowed, true);
  assert.equal(out.loosening, false);
  assert.equal(out.verified_owner, true);
  assert.equal(h.checks.length, 1);
  assert.equal(out.changed_by, MEMBERS[OWNER].display_name);
  assert.equal(out.changed_by_member_id, OWNER);
  assert.equal(out.notice, `连接器写操作确认开关已由 n-a1（${OWNER}） 改为：开启，范围：shopify-app（连接 c-sh）、gmail（全部连接）\n`
    + `Connector write confirmation changed by n-a1（${OWNER}） to: on, scope: shopify-app (connection c-sh), gmail (all connections)`);
  assert.doesNotMatch(out.notice, /未注明|unspecified/);
  assert.match(out.instruction, /verbatim/);
  assert.equal(h.stored().enabled, true);
  assert.equal(h.stored().requested_by, MEMBERS[OWNER].display_name);
  assert.equal(h.stored().requested_by_member_id, OWNER);
  const line = h.audits.at(-1);
  assert.equal(line.decision, 'allowed');
  assert.equal(line.reason, 'verified_agent_owner');
  assert.equal(line.loosening, false);
  assert.equal(line.initiator_member_id, OWNER);
});

test('every tightening by the verified owner → allowed, audited verified_agent_owner', async () => {
  for (const [stored, change] of TIGHTENINGS) {
    const h = harness(stored);
    const out = await runConfirmConfig({ action: 'set', ...change, ...ws }, h.deps);
    assert.equal(out.allowed, true, JSON.stringify(change));
    assert.equal(out.loosening, false);
    assert.equal(h.audits.at(-1).reason, 'verified_agent_owner');
  }
});

test('self-declared requestedBy / requesterMemberId are ignored: owner → the verified owner is named; no initiator → still refused', async () => {
  const h = harness({ enabled: false });
  const out = await runConfirmConfig({ action: 'set', enabled: true, requestedBy: '林店主', requesterMemberId: ADMIN, ...ws }, h.deps);
  assert.equal(out.allowed, true);
  assert.equal(out.changed_by, MEMBERS[OWNER].display_name);
  assert.doesNotMatch(out.notice, /林店主/);
  assert.match(out.notice, new RegExp(`^连接器写操作确认开关已由 n-a1（${OWNER}） 改为：开启，`));
  assert.equal(h.stored().requested_by, MEMBERS[OWNER].display_name);
  assert.equal(h.stored().requested_by_member_id, OWNER);
  assert.equal(h.audits.at(-1).initiator_member_id, OWNER);
  const h2 = harness({ enabled: false });
  const out2 = await runConfirmConfig({ action: 'set', enabled: true, requestedBy: '林店主', requesterMemberId: OWNER }, h2.deps);
  assert.equal(out2.allowed, false);
  assert.equal(out2.reason, 'missing_initiator');
  assert.deepEqual(h2.stored(), { enabled: false });
  assert.equal(h2.audits[0].initiator_member_id, null);
});

test('an earlier requester\'s name is replaced by the verified owner on the next change', async () => {
  const h = harness({ enabled: true, scope: 'all', requested_by: 'old', requested_by_member_id: ADMIN, date: '2026-01-01T00:00:00Z' });
  await runConfirmConfig({ action: 'set', scope: 'all', ...ws }, h.deps);
  assert.equal(h.stored().requested_by, MEMBERS[OWNER].display_name);
  assert.equal(h.stored().requested_by_member_id, OWNER);
  assert.equal(h.stored().date, new Date(NOW).toISOString());
});

test('loosen (turn off) by the verified Agent owner → allowed; owner recorded, declared name ignored; notice says off', async () => {
  const h = harness({ enabled: true, scope: 'all' });
  const out = await runConfirmConfig({ action: 'set', enabled: false, requestedBy: 'someone else', ...ws }, h.deps);
  assert.equal(out.allowed, true);
  assert.equal(out.loosening, 'disabled');
  assert.equal(out.verified_owner, true);
  assert.equal(h.stored().enabled, false);
  assert.equal(h.stored().requested_by, MEMBERS[OWNER].display_name);
  assert.equal(h.stored().requested_by_member_id, OWNER);
  assert.equal(out.notice, `连接器写操作确认开关已由 n-a1（${OWNER}） 改为：关闭（连接器写操作不需要确认）\n`
    + `Connector write confirmation changed by n-a1（${OWNER}） to: off (connector write actions need no confirmation)`);
  const line = h.audits.at(-1);
  assert.equal(line.decision, 'allowed');
  assert.equal(line.reason, 'verified_agent_owner');
  assert.equal(line.initiator_member_id, OWNER);
  assert.deepEqual(line.initiator, { source: 'workspace', conversation_id: CONV, message_id: MSG, member_id: OWNER });
});

test('loosen by a non-owner (even an org Owner/admin) → denied, config unchanged, denial audited', async () => {
  const before = { enabled: true, scope: LIST };
  const h = harness(before, fakeCore({ sender: ADMIN }));
  const out = await runConfirmConfig({ action: 'set', enabled: false, ...ws }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'initiator_not_agent_owner');
  assert.equal(out.reply, CONFIRM_CONFIG_DENIED_REPLY);
  assert.equal(out.notice, undefined);
  assert.deepEqual(h.stored(), before);
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].event, 'confirm_config');
  assert.equal(h.audits[0].decision, 'denied');
  assert.equal(h.audits[0].reason, 'initiator_not_agent_owner');
  assert.equal(h.audits[0].initiator_member_id, ADMIN);
  assert.equal(h.audits[0].initiator.source, 'workspace');
});

test('loosen without an initiator → denied (missing_initiator), nothing changed', async () => {
  const h = harness({ enabled: true, scope: 'all' });
  const out = await runConfirmConfig({ action: 'set', enabled: false, requesterMemberId: OWNER }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'missing_initiator');
  assert.deepEqual(h.stored(), { enabled: true, scope: 'all' });
});

test('loosen via an external IM initiator → always denied, no request made (even the bound owner\'s DM)', async () => {
  const core = fakeCore();
  const h = harness({ enabled: true, scope: 'all' }, core);
  const out = await runConfirmConfig({ action: 'set', enabled: false, channel: 'lark', endpoint: 'ou_owner|type:p2p|msg:om_1' }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'external_channel_refused');
  assert.equal(out.reply, CONFIRM_CONFIG_EXTERNAL_REPLY);
  assert.equal(core.calls.length, 0);
  assert.deepEqual(h.stored(), { enabled: true, scope: 'all' });
  assert.equal(h.audits[0].decision, 'denied');
  assert.deepEqual(h.audits[0].initiator, { source: 'channel', channel: 'lark', member_id: null });
});

test('loosen with verification unavailable (core 5xx) → denied (fail closed) with the unavailable reply', async () => {
  const h = harness({ enabled: true, scope: 'all' }, fakeCore({ down: true }));
  const out = await runConfirmConfig({ action: 'set', scope: LIST, ...ws }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'verification_unavailable');
  assert.equal(out.reply, CONFIRM_CONFIG_UNAVAILABLE_REPLY);
  assert.deepEqual(h.stored(), { enabled: true, scope: 'all' });
  assert.equal(h.audits[0].reason, 'verification_unavailable');
  // the self-member lookup failing (owner unknown) is unavailable too
  const core2 = fakeCore();
  const h2 = harness({ enabled: true, scope: 'all' }, core2);
  h2.deps.checkAgentOwner = (ip, orgId) => checkInitiator(ip, {
    get: async (p) => { if (p === `/members/${SELF}`) throw Object.assign(new Error('x'), { status: 502 }); return core2.get(p); },
    orgId, selfMemberId: async () => SELF, now: NOW, requirement: 'agent_owner',
  });
  assert.equal((await runConfirmConfig({ action: 'set', enabled: false, ...ws }, h2.deps)).reason, 'verification_unavailable');
  // a checker that throws is unavailable, not allowed
  const h3 = harness({ enabled: true, scope: 'all' });
  h3.deps.checkAgentOwner = async () => { throw new Error('boom'); };
  const out3 = await runConfirmConfig({ action: 'set', enabled: false, ...ws }, h3.deps);
  assert.equal(out3.allowed, false);
  assert.equal(out3.reply, CONFIRM_CONFIG_UNAVAILABLE_REPLY);
});

test('an org-admin "allowed" verdict (no agent_owner flag) never authorizes a change', async () => {
  const h = harness({ enabled: true, scope: 'all' });
  h.deps.checkAgentOwner = async () => ({ allowed: true, source: 'workspace', role: 'org-owner', initiator_member_id: ADMIN });
  const out = await runConfirmConfig({ action: 'set', enabled: false, ...ws }, h.deps);
  assert.equal(out.allowed, false);
  assert.deepEqual(h.stored(), { enabled: true, scope: 'all' });  // nor tightening (OPENM-1669)
  const h2 = harness({ enabled: false });
  h2.deps.checkAgentOwner = h.deps.checkAgentOwner;
  assert.equal((await runConfirmConfig({ action: 'set', enabled: true, ...ws }, h2.deps)).allowed, false);
  assert.deepEqual(h2.stored(), { enabled: false });
});

test('mixed swap (remove one connector, add another) → loosening: non-owner denied, owner allowed', async () => {
  const before = { enabled: true, scope: { connectors: [{ app: 'shopify-app' }] } };
  const swap = { scope: { connectors: [{ app: 'gmail' }] } };
  assert.deepEqual(confirmConfigLoosening(before, swap), { loosening: true, reason: 'scope_narrowed', removed: [{ app: 'shopify-app' }] });
  const denied = harness(before, fakeCore({ sender: ADMIN }));
  assert.equal((await runConfirmConfig({ action: 'set', ...swap, ...ws }, denied.deps)).allowed, false);
  assert.deepEqual(denied.stored(), before);
  const ok = harness(before);
  const out = await runConfirmConfig({ action: 'set', ...swap, ...ws }, ok.deps);
  assert.equal(out.allowed, true);
  assert.equal(out.loosening, 'scope_narrowed');
  assert.deepEqual(ok.stored().scope, swap.scope);
});

test('narrowing an app to one connection, or "all" → a list, is loosening', async () => {
  assert.equal(confirmConfigLoosening({ enabled: true, scope: { connectors: [{ app: 'gmail' }] } },
    { scope: { connectors: [{ app: 'gmail', connectionId: 'c-gm' }] } }).loosening, true);
  assert.equal(confirmConfigLoosening({ enabled: true, scope: 'all' }, { scope: LIST }).reason, 'scope_all_to_list');
  const h = harness({ enabled: true, scope: 'all' }, fakeCore({ sender: ADMIN }));
  assert.equal((await runConfirmConfig({ action: 'set', scope: LIST, ...ws }, h.deps)).allowed, false);
});

test('malformed stored scope counts as "all": replacing it with a list is loosening; keeping it on is not', async () => {
  const malformed = { enabled: true, scope: { connectors: 'oops' } };
  assert.equal(confirmConfigLoosening(malformed, { scope: LIST }).reason, 'scope_all_to_list');
  assert.equal(confirmConfigLoosening(malformed, { enabled: true }).loosening, false);
  const h = harness(malformed);
  const out = await runConfirmConfig({ action: 'set', scope: LIST }, h.deps);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'missing_initiator');
  assert.deepEqual(h.stored(), malformed);
});

test('get stays unchecked', async () => {
  const h = harness({ enabled: true, scope: 'all' });
  h.deps.checkAgentOwner = async () => { throw new Error('must not be called'); };
  const out = await runConfirmConfig({ action: 'get' }, h.deps);
  assert.equal(out.effective.scope, 'all');
  assert.equal(h.audits.length, 0);
});

test('the stored block changing into a loosening between read and write (owner-verified call) → 409, nothing written', async () => {
  const h = harness({ enabled: false });
  const write = h.deps.writeConfig;
  // someone else turned it on meanwhile; this "set scope LIST" would now narrow "all"
  h.deps.writeConfig = (fn) => { h.cfg.orgs[SLUG].connector_confirm = { enabled: true, scope: 'all' }; return write(fn); };
  await assert.rejects(runConfirmConfig({ action: 'set', scope: LIST, ...ws }, h.deps), (e) => e.status === 409);
  assert.deepEqual(h.stored(), { enabled: true, scope: 'all' });
});
