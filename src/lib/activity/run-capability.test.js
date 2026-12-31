import { setImmediate as settle } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunCapability } from './run-capability.js';

test('declares on connect, retries errors, renews from request time, and cancels on close', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let calls = 0;
  let answer;
  const expiries = [];
  const disabled = [];
  const capability = createRunCapability({
    api: { declare: async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('temporary error'), { status: 500 });
      if (calls === 2) await new Promise((resolve) => { answer = resolve; });
      if (calls === 3) throw Object.assign(new Error('unsupported'), { status: 404 });
    } },
    onExpiry: (orgId, expiry) => expiries.push([orgId, expiry]),
    onUnsupported: (orgId) => disabled.push(orgId),
    now: Date.now,
    warn() {},
  });
  t.after(() => capability.stop());
  capability.open('org');
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(expiries, []);
  t.mock.timers.tick(999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  t.mock.timers.tick(400);
  answer();
  await settle();
  assert.deepEqual(expiries, [['org', 1000 + 24 * 60 * 60 * 1000]]);
  t.mock.timers.tick(12 * 60 * 60 * 1000);
  await settle();
  assert.deepEqual(expiries.at(-1), ['org', 0]);
  assert.deepEqual(disabled, ['org']);
  capability.close('org');
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(calls, 3);
});
