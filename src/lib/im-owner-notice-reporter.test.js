import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDedup, handleImOwnerNotice } from './im-owner-notice.js';
import { createImOwnerNoticeReporter, prepareImOwnerNoticeReport } from './im-owner-notice-reporter.js';

const notice = { event_id: 'event', org_id: 'org', kind: 'agent_cap_90', text: 'reminder' };
const orgs = [{ org_id: 'org', self: { member_id: 'self' } }];

test('credit cap reports map only supported final outcomes', () => {
  const mappings = [
    ['sent', undefined, 'sent', ''],
    ['unknown', undefined, 'unknown', ''],
    ['forbidden', undefined, 'failed', 'forbidden'],
    ['invalid', undefined, 'failed', 'invalid'],
    ['unsupported', undefined, 'failed', 'unsupported'],
    ['gave_up', undefined, 'failed', 'gave_up'],
    ['gave_up', 'failed', 'failed', 'gave_up:failed'],
    ['gave_up', 'no_address', 'failed', 'gave_up:no_address'],
  ];
  for (const [outcome, lastFailure, status, reason] of mappings) {
    const report = prepareImOwnerNoticeReport(notice, 'self', outcome, lastFailure);
    assert.equal(report.status, status);
    assert.equal(report.reason, reason);
  }
  for (const outcome of ['duplicate', 'in_flight', 'failed', 'no_address', 'exception']) {
    assert.equal(prepareImOwnerNoticeReport(notice, 'self', outcome), null);
  }
  for (const changes of [{ event_id: '' }, { kind: 'org_credits_exhausted' }, { kind: 'disk_warning' }]) {
    assert.equal(prepareImOwnerNoticeReport({ ...notice, ...changes }, 'self', 'sent'), null);
  }
  assert.equal(prepareImOwnerNoticeReport({ ...notice, kind: 'agent_cap_100' }, 'self', 'sent').status, 'sent');
});

function queueFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-notice-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'seen.json');
  const timers = [];
  const calls = [];
  const warnings = [];
  let clock = 1_000;
  const open = (response = () => ({ accepted: false })) => {
    const dedup = createDedup({ file });
    const reporter = createImOwnerNoticeReporter({
      dedup, apiPath: p => '/api/v1' + p, now: () => clock,
      warn: message => warnings.push(message),
      setTimer: (run, delay) => timers.push({ run, delay }),
      postForOrg: (...args) => {
        calls.push(args);
        return response();
      },
    });
    return { dedup, reporter };
  };
  return {
    open, timers, calls, warnings,
    async runTimer(delay) {
      const timer = timers.shift();
      assert.equal(timer?.delay, delay);
      clock += delay;
      await timer.run();
    },
  };
}

test('retry is persisted and resumed once when the reporter restarts', async t => {
  const queue = queueFixture(t);
  const first = queue.open(() => { throw Object.assign(new Error('busy'), { status: 503 }); });
  const report = first.reporter.prepare(notice, 'self', 'sent');
  first.dedup.add(notice.event_id, report);
  first.reporter.schedule(report);
  await queue.runTimer(0);
  assert.equal(queue.timers.shift().delay, 30_000);
  const restarted = queue.open();
  restarted.reporter.resume(orgs);
  restarted.reporter.resume(orgs);
  await queue.runTimer(30_000);
  assert.equal(queue.calls.length, 2);
  assert.deepEqual(queue.calls[1].slice(0, 3), [
    'org', '/api/v1/agents/self/agent-notice-results', { event_id: 'event', status: 'sent', reason: '' },
  ]);
  assert.equal(queue.calls[1][3].timeoutMs, 20_000);
  assert.deepEqual(queue.open().dedup.pendingReports(), []);
  assert.equal(queue.open().dedup.has('event'), true);
});

test('permanent HTTP failures stop reporting after one request', async t => {
  for (const status of [400, 403, 404]) {
    const queue = queueFixture(t);
    const { dedup, reporter } = queue.open(() => { throw Object.assign(new Error('rejected'), { status }); });
    const report = reporter.prepare(notice, 'self', 'unknown');
    dedup.add(notice.event_id, report);
    reporter.schedule(report);
    await queue.runTimer(0);
    assert.equal(queue.calls.length, 1);
    assert.equal(queue.warnings.length, 1);
    assert.equal(queue.timers.length, 0);
    assert.deepEqual(dedup.pendingReports(), []);
  }
});

test('local send failures only report after the last attempt and duplicates skip', async t => {
  const queue = queueFixture(t);
  const { dedup, reporter } = queue.open();
  const localRetries = [];
  const deps = {
    dedup, resultReporter: reporter, selfMemberId: 'self', sandboxed: true,
    postHost: async () => ({ status: 500 }),
    setTimer: run => localRetries.push(run),
  };
  assert.equal(await handleImOwnerNotice(notice, deps), 'failed');
  assert.equal(await handleImOwnerNotice(notice, deps), 'in_flight');
  await localRetries.shift()();
  assert.deepEqual(dedup.pendingReports(), []);
  await localRetries.shift()();
  assert.equal(await handleImOwnerNotice(notice, deps), 'duplicate');
  await queue.runTimer(0);
  assert.deepEqual(queue.calls.map(call => call[2]), [
    { event_id: 'event', status: 'failed', reason: 'gave_up:failed' },
  ]);
});

test('a passing report error has three attempts, spaced at 30 seconds and two minutes', async t => {
  const queue = queueFixture(t);
  const { dedup, reporter } = queue.open(() => { throw new Error('network'); });
  const report = reporter.prepare(notice, 'self', 'sent');
  dedup.add(notice.event_id, report);
  reporter.schedule(report);
  await queue.runTimer(0);
  await queue.runTimer(30_000);
  await queue.runTimer(120_000);
  assert.equal(queue.calls.length, 3);
  assert.equal(queue.timers.length, 0);
  assert.deepEqual(dedup.pendingReports(), []);
});

test('a previously exhausted attempt count reports give-up without sending again', async t => {
  const queue = queueFixture(t);
  const { dedup: previous } = queue.open();
  for (let i = 0; i < 3; i++) previous.attempt(notice.event_id);
  const { dedup, reporter } = queue.open();
  const outcome = await handleImOwnerNotice(notice, {
    dedup, resultReporter: reporter, selfMemberId: 'self', sandboxed: true,
    postHost: () => assert.fail('exhausted notices must not be sent again'),
  });
  assert.equal(outcome, 'gave_up');
  await queue.runTimer(0);
  assert.deepEqual(queue.calls[0][2], { event_id: 'event', status: 'failed', reason: 'gave_up' });
});

test('resume only schedules reports belonging to the current organization member', async t => {
  const queue = queueFixture(t);
  const first = queue.open();
  const matching = first.reporter.prepare(notice, 'self', 'sent');
  const mismatched = first.reporter.prepare({ ...notice, event_id: 'other-event' }, 'other-member', 'sent');
  first.dedup.add(matching.eventId, matching);
  first.dedup.add(mismatched.eventId, mismatched);
  const restarted = queue.open();
  restarted.reporter.resume(orgs);
  assert.equal(queue.timers.length, 1);
  await queue.runTimer(0);
  assert.equal(queue.calls.length, 1);
  assert.equal(queue.calls[0][1], '/api/v1/agents/self/agent-notice-results');
  assert.deepEqual(restarted.dedup.pendingReports(), [mismatched]);
});

test('a report persisted with the completed event survives restart before its first POST', t => {
  const queue = queueFixture(t);
  const first = queue.open();
  const report = first.reporter.prepare(notice, 'self', 'sent');
  first.dedup.add(report.eventId, report);
  const restarted = queue.open();
  assert.equal(restarted.dedup.has(report.eventId), true);
  assert.deepEqual(restarted.dedup.pendingReports(), [report]);
  assert.equal(queue.calls.length, 0);
});
