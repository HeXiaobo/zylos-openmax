import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

// Point RUNTIME_DIR at a throwaway HOME so the ledger file never touches a real
// component data dir. Must be set before importing the ledger.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zom-unreadable-'));
process.env.HOME = tmpHome;
const { isUnreadableFetchError, decideUnreadableAction } = await import('./unreadable-message.js');
const { createInboxLedger } = await import('./inbox-ledger.js');
const { MAX_CONTENT_FETCH_ATTEMPTS } = await import('./content-fetch-giveup.js');

const noop = () => {};
const httpErr = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const networkErr = () => new Error('fetch failed');
const timeoutErr = () => Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' });

// ---------------------------------------------------------------------------
// isUnreadableFetchError
// ---------------------------------------------------------------------------

test('isUnreadableFetchError: 403 → forbidden, 404/410 → not-found', () => {
  assert.equal(isUnreadableFetchError(httpErr(403)), 'forbidden');
  assert.equal(isUnreadableFetchError(httpErr(404)), 'not-found');
  assert.equal(isUnreadableFetchError(httpErr(410)), 'not-found');
});

test('isUnreadableFetchError: 5xx / 429 / 401 / network / timeout / nullish → null', () => {
  for (const err of [httpErr(500), httpErr(502), httpErr(503), httpErr(429), httpErr(401), networkErr(), timeoutErr(), null, undefined]) {
    assert.equal(isUnreadableFetchError(err), null, String(err?.status ?? err?.code ?? err));
  }
});

// ---------------------------------------------------------------------------
// decideUnreadableAction — the decision matrix
// ---------------------------------------------------------------------------

test('message 403 + conversation 403/404/410 → skip (confirmed)', () => {
  for (const s of [403, 404, 410]) {
    assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: false, probeError: httpErr(s) }), 'skip', `probe ${s}`);
  }
});

test('message 403 + conversation still readable → count (bounded give-up)', () => {
  assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: true }), 'count');
});

test('message 403 + conversation probe 5xx / 429 / network / timeout → transient', () => {
  for (const e of [httpErr(500), httpErr(503), httpErr(429), networkErr(), timeoutErr()]) {
    assert.equal(decideUnreadableAction({ reason: 'forbidden', probeOk: false, probeError: e }), 'transient');
  }
});

test('message 404 + conversation 403/404 → skip (conversation gone)', () => {
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: httpErr(403) }), 'skip');
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: httpErr(404) }), 'skip');
});

test('message 404 + conversation readable → transient (replication lag, unchanged)', () => {
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: true }), 'transient');
});

test('message 404 + conversation probe 5xx / network → transient', () => {
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: httpErr(500) }), 'transient');
  assert.equal(decideUnreadableAction({ reason: 'not-found', probeOk: false, probeError: networkErr() }), 'transient');
});

test('unknown reason or missing args → transient (fail safe)', () => {
  assert.equal(decideUnreadableAction({ reason: null, probeOk: false, probeError: httpErr(403) }), 'transient');
  assert.equal(decideUnreadableAction({ reason: 'other', probeOk: true }), 'transient');
  assert.equal(decideUnreadableAction(), 'transient');
});

// ---------------------------------------------------------------------------
// Ledger integration: the paths comm-bridge takes on each decision.
// ---------------------------------------------------------------------------

test('skip: a stuck agent at acked 5523 skips 5524 and delivers 5525/5526; survives a ledger reload', () => {
  const slug = 'unreadable-skip';
  const ledger = createInboxLedger(slug, { log: noop, warn: noop });
  ledger.setAckedSeq(5523);
  // 5524 is unreadable (403, conversation probe 403): the handler skips it.
  ledger.skip(5524);
  assert.equal(ledger.getAckedSeq(), 5524);
  // The backlog behind it is delivered in order.
  assert.equal(ledger.record(5525), true);
  assert.equal(ledger.record(5526), true);
  assert.equal(ledger.getAckedSeq(), 5526);
  ledger.stop();
  const reloaded = createInboxLedger(slug, { log: noop, warn: noop });
  assert.equal(reloaded.getAckedSeq(), 5526, 'watermark persisted across restart');
  assert.equal(reloaded.record(5524), false, 'the skipped seq is not re-dispatched');
  reloaded.stop();
});

test('count: an unconfirmed 403 gives up on the MAX-th consecutive failure', () => {
  const ledger = createInboxLedger('unreadable-count', { log: noop, warn: noop });
  ledger.setAckedSeq(5523);
  for (let i = 1; i < MAX_CONTENT_FETCH_ATTEMPTS; i++) {
    assert.equal(ledger.recordContentFetchFailure(5524).giveUp, false, `failure ${i}`);
  }
  const last = ledger.recordContentFetchFailure(5524);
  assert.equal(last.giveUp, true);
  assert.equal(last.failures, MAX_CONTENT_FETCH_ATTEMPTS);
  ledger.skip(5524);
  assert.equal(ledger.getAckedSeq(), 5524);
  ledger.stop();
});

test('count: a successful fetch in between resets the counter', () => {
  const ledger = createInboxLedger('unreadable-reset', { log: noop, warn: noop });
  ledger.setAckedSeq(5523);
  for (let i = 1; i < MAX_CONTENT_FETCH_ATTEMPTS; i++) ledger.recordContentFetchFailure(5524);
  ledger.clearContentFetchFailure(5524);
  assert.equal(ledger.getContentFetchFailureCount(5524), 0);
  assert.equal(ledger.recordContentFetchFailure(5524).giveUp, false);
  ledger.stop();
});
