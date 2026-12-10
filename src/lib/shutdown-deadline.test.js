import assert from 'node:assert/strict';
import { test } from 'node:test';

import { settleWithin, SHUTDOWN_DEADLINE_MS } from './shutdown-deadline.js';

test('settleWithin: resolves once all settle, rejections included', async () => {
  const r = await settleWithin([Promise.resolve(1), Promise.reject(new Error('x'))], 1000);
  assert.deepEqual(r, { timedOut: false });
});

test('settleWithin: a promise that never settles stops at the deadline', async () => {
  const t0 = Date.now();
  const r = await settleWithin([new Promise(() => {}), Promise.resolve()], 50);
  assert.deepEqual(r, { timedOut: true });
  assert.ok(Date.now() - t0 < 1000);
});

test('default deadline stays under the pm2 kill_timeout of 5 s', () => {
  assert.ok(SHUTDOWN_DEADLINE_MS < 5000);
});
