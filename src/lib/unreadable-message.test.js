import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMM_ERROR_CODE,
  MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP,
  isCommError,
  isUnreadableFetchError,
  decideUnreadableAction,
  unreadableReasonOf,
  routeContentFetchFailure,
} from './unreadable-message.js';

// Error shapes as client.js throws them: err.status + err.body (parsed JSON, or
// the raw text when the body is not JSON).
const httpErr = (status, body = null) => Object.assign(new Error(`HTTP ${status}`), { status, body });
const commErr = (status) => httpErr(status, { error: { status, title: 'Forbidden', detail: 'x', code: COMM_ERROR_CODE } });
const gatewayHtml403 = () => httpErr(403, '<html><body>Forbidden</body></html>');
const coreErr = (status, code) => httpErr(status, { error: { status, code } });
const networkErr = () => new Error('fetch failed');
const timeoutErr = () => Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' });

// ---------------------------------------------------------------------------
// isCommError / isUnreadableFetchError
// ---------------------------------------------------------------------------

test('isCommError: only the D8 envelope with code COMM_ERROR', () => {
  assert.equal(isCommError(commErr(403)), true);
  for (const e of [gatewayHtml403(), coreErr(403, 'AUTH_FORBIDDEN'), coreErr(403, 'SYS_FORBIDDEN'),
    httpErr(403, { code: COMM_ERROR_CODE }), httpErr(403, { error: COMM_ERROR_CODE }), httpErr(403), null, undefined]) {
    assert.equal(isCommError(e), false, JSON.stringify(e?.body ?? null));
  }
});

test('isUnreadableFetchError: COMM_ERROR 403 → forbidden, 404/410 → not-found', () => {
  assert.equal(isUnreadableFetchError(commErr(403)), 'forbidden');
  assert.equal(isUnreadableFetchError(commErr(404)), 'not-found');
  assert.equal(isUnreadableFetchError(commErr(410)), 'not-found');
});

test('isUnreadableFetchError: non-comm 403/404, COMM_ERROR 5xx, 429, 401, network, timeout → null', () => {
  for (const err of [gatewayHtml403(), coreErr(403, 'AUTH_FORBIDDEN'), coreErr(403, 'SYS_FORBIDDEN'), httpErr(403),
    httpErr(404, 'not found'), commErr(500), commErr(502), httpErr(503), httpErr(429), commErr(401),
    networkErr(), timeoutErr(), null, undefined]) {
    assert.equal(isUnreadableFetchError(err), null, String(err?.status ?? err?.code ?? err));
  }
});

// ---------------------------------------------------------------------------
// decideUnreadableAction — the decision matrix
// ---------------------------------------------------------------------------

test('message 403 + conversation COMM_ERROR 403/404/410 → skip', () => {
  for (const s of [403, 404, 410]) {
    assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: false, probeError: commErr(s) }), 'skip', `probe ${s}`);
  }
});

test('message 403 + conversation still readable → count', () => {
  assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: true }), 'count');
});

test('message 403 + conversation non-comm 403/404, 5xx, 429, network, timeout → transient', () => {
  for (const e of [gatewayHtml403(), coreErr(403, 'AUTH_FORBIDDEN'), httpErr(404, 'x'), httpErr(500), httpErr(503), httpErr(429), networkErr(), timeoutErr()]) {
    assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: false, probeError: e }), 'transient');
  }
});

test('message 404 + conversation COMM_ERROR 403/404/410 → skip; readable or inconclusive → transient', () => {
  for (const s of [403, 404, 410]) {
    assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: commErr(s) }), 'skip');
  }
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: true }), 'transient');
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: httpErr(500) }), 'transient');
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: gatewayHtml403() }), 'transient');
});

test('unknown reason or missing args → transient (fail safe)', () => {
  assert.equal(decideUnreadableAction({ reason: null, probeOk: false, probeError: commErr(403) }), 'transient');
  assert.equal(decideUnreadableAction({ reason: 'other', probeOk: true }), 'transient');
  assert.equal(decideUnreadableAction(), 'transient');
});

// ---------------------------------------------------------------------------
// unreadableReasonOf
// ---------------------------------------------------------------------------

test('unreadableReasonOf: only unreadable/forbidden and error/not-found carry a reason', () => {
  assert.equal(unreadableReasonOf({ status: 'unreadable', reason: 'forbidden' }), 'forbidden');
  assert.equal(unreadableReasonOf({ status: 'error', httpStatus: 404, unreadableReason: 'not-found' }), 'not-found');
  assert.equal(unreadableReasonOf({ status: 'error', httpStatus: 404 }), null, 'non-comm 404: no re-check');
  assert.equal(unreadableReasonOf({ status: 'error', httpStatus: 403 }), null, 'non-comm 403: no re-check');
  assert.equal(unreadableReasonOf({ status: 'error', httpStatus: 500 }), null);
  assert.equal(unreadableReasonOf({ status: 'skip-empty' }), null);
  assert.equal(unreadableReasonOf(undefined), null);
});

// ---------------------------------------------------------------------------
// routeContentFetchFailure — what the comm-bridge handler does
// ---------------------------------------------------------------------------

const SEQ = 5524;
const CONV = 'conv-a';
const sync = (extra) => ({ isSync: true, syncSeq: SEQ, conversationId: CONV, sweepSkips: new Set(), ...extra });
const realtime = (extra) => ({ isSync: false, syncSeq: null, conversationId: CONV, sweepSkips: null, ...extra });
const unreadable403 = { status: 'unreadable', reason: 'forbidden', httpStatus: 403 };
const error404Comm = { status: 'error', httpStatus: 404, unreadableReason: 'not-found' };
const probeOk = { ok: true, error: null };
const probeFail = (err) => ({ ok: false, error: err });

test('route: 5xx / 429 / network / timeout / non-comm 403 errors never count and never skip', () => {
  const results = [
    { status: 'error', httpStatus: 500 },
    { status: 'error', httpStatus: 503 },
    { status: 'error', httpStatus: 429 },
    { status: 'error' }, // network / timeout: no httpStatus
    { status: 'error', httpStatus: 403 }, // gateway / non-comm 403
    { status: 'error', httpStatus: 404 }, // non-comm 404
  ];
  for (const contentResult of results) {
    for (const ctx of [sync(), realtime()]) {
      // Even a probe that would confirm is ignored: no unreadable reason, no re-check.
      const r = routeContentFetchFailure({ contentResult, probe: probeFail(commErr(403)), ...ctx });
      assert.equal(r.action, 'transient', JSON.stringify(contentResult));
      assert.equal(r.countsTowardGiveUp, false, JSON.stringify(contentResult));
      assert.equal(r.forceReconnect, !ctx.isSync);
    }
  }
});

test('route: comm 403 + conversation comm 403/404/410 → skip (sync and realtime, no reconnect, not counted)', () => {
  for (const s of [403, 404, 410]) {
    for (const contentResult of [unreadable403, error404Comm]) {
      for (const ctx of [sync(), realtime()]) {
        const r = routeContentFetchFailure({ contentResult, probe: probeFail(commErr(s)), ...ctx });
        assert.deepEqual(r, { action: 'skip', countsTowardGiveUp: false, forceReconnect: false }, `probe ${s}`);
      }
    }
  }
});

test('route: comm 403 + inconclusive probe (5xx, 429, network, timeout, non-comm 403/404) → transient, not counted', () => {
  for (const e of [httpErr(500), httpErr(429), networkErr(), timeoutErr(), gatewayHtml403(), coreErr(403, 'SYS_FORBIDDEN'), httpErr(404, 'x')]) {
    for (const contentResult of [unreadable403, error404Comm]) {
      const r = routeContentFetchFailure({ contentResult, probe: probeFail(e), ...sync() });
      assert.equal(r.action, 'transient');
      assert.equal(r.countsTowardGiveUp, false);
    }
  }
});

test('route: comm 403 + readable conversation → count (sync counts, realtime reconnects without counting)', () => {
  assert.deepEqual(routeContentFetchFailure({ contentResult: unreadable403, probe: probeOk, ...sync() }),
    { action: 'count', countsTowardGiveUp: true, forceReconnect: false });
  assert.deepEqual(routeContentFetchFailure({ contentResult: unreadable403, probe: probeOk, ...realtime() }),
    { action: 'count', countsTowardGiveUp: false, forceReconnect: true });
});

test('route: comm 404 + readable conversation → transient (replication lag), not counted', () => {
  const r = routeContentFetchFailure({ contentResult: error404Comm, probe: probeOk, ...sync() });
  assert.equal(r.action, 'transient');
  assert.equal(r.countsTowardGiveUp, false);
});

test('route: empty body → poison, counted on sync only', () => {
  assert.deepEqual(routeContentFetchFailure({ contentResult: { status: 'skip-empty' }, ...sync() }),
    { action: 'poison', countsTowardGiveUp: true, forceReconnect: false });
  assert.deepEqual(routeContentFetchFailure({ contentResult: { status: 'skip-empty' }, ...realtime() }),
    { action: 'poison', countsTowardGiveUp: false, forceReconnect: true });
});

test('route: the skip cap counts distinct conversations per sweep', () => {
  assert.equal(MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP, 3);
  const probe = probeFail(commErr(403));
  const sweepSkips = new Set();
  // Three different conversations are skipped (the caller adds each after a skip).
  for (const conv of ['c1', 'c2', 'c3']) {
    const r = routeContentFetchFailure({ contentResult: unreadable403, probe, ...sync({ conversationId: conv, sweepSkips }) });
    assert.equal(r.action, 'skip', conv);
    sweepSkips.add(conv);
  }
  // More messages from an already-skipped conversation still skip (a busy group the Agent left).
  for (let i = 0; i < 50; i++) {
    assert.equal(routeContentFetchFailure({ contentResult: unreadable403, probe, ...sync({ conversationId: 'c2', sweepSkips }) }).action, 'skip');
  }
  // A fourth conversation → cap exceeded: halt, not skipped, not counted.
  assert.deepEqual(routeContentFetchFailure({ contentResult: error404Comm, probe, ...sync({ conversationId: 'c4', sweepSkips }) }),
    { action: 'skip-cap-exceeded', countsTowardGiveUp: false, forceReconnect: false });
  // The pure router never mutates the caller's set.
  assert.equal(sweepSkips.size, 3);
  // A new sweep starts a new budget.
  assert.equal(routeContentFetchFailure({ contentResult: unreadable403, probe, ...sync({ conversationId: 'c4', sweepSkips: new Set() }) }).action, 'skip');
});

test('route: the cap is configurable and applies only on the sync path', () => {
  const probe = probeFail(commErr(404));
  assert.equal(routeContentFetchFailure({ contentResult: unreadable403, probe, maxSkipConversations: 0, ...sync() }).action, 'skip-cap-exceeded');
  assert.equal(routeContentFetchFailure({ contentResult: unreadable403, probe, maxSkipConversations: 0, ...realtime() }).action, 'skip',
    'realtime has no seq: not forwarded, not skipped in the ledger');
});

test('route: a global comm refusal across conversations halts after the cap', () => {
  // Reviewer scenario: every message and every conversation re-check is a comm
  // 403. A page spanning many conversations skips at most the cap's worth of
  // conversations, then halts.
  const sweepSkips = new Set();
  let skipped = 0;
  let halted = null;
  for (let i = 0; i < 100; i++) {
    const conv = `c${i % 10}`;
    const r = routeContentFetchFailure({ contentResult: unreadable403, probe: probeFail(commErr(403)), ...sync({ conversationId: conv, sweepSkips }) });
    if (r.action === 'skip-cap-exceeded') { halted = i; break; }
    assert.equal(r.action, 'skip');
    sweepSkips.add(conv);
    skipped += 1;
  }
  assert.equal(halted, MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP);
  assert.equal(skipped, MAX_UNREADABLE_SKIP_CONVERSATIONS_PER_SWEEP);
});

test('route: a sync frame without a numeric seq is never counted', () => {
  for (const contentResult of [unreadable403, { status: 'skip-empty' }]) {
    const r = routeContentFetchFailure({ contentResult, probe: probeOk, ...sync({ syncSeq: undefined }) });
    assert.equal(r.countsTowardGiveUp, false, contentResult.status);
  }
});

test('route: unknown or missing args fail safe to transient', () => {
  assert.equal(routeContentFetchFailure().action, 'transient');
  assert.equal(routeContentFetchFailure({ contentResult: { status: 'weird' }, ...sync() }).action, 'transient');
});
