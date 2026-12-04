import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE_NAME, createPm2 } from './service.js';

test('pm2 status reads jlist, also after leading noise, and finds the app by name', async () => {
  const out = `noise\n${JSON.stringify([{ name: 'other', pm2_env: { status: 'online' } }, { name: SERVICE_NAME, pm2_env: { status: 'stopped' } }])}`;
  const args = [];
  const pm2 = createPm2({ run: (bin, a, opts, cb) => { args.push([bin, ...a]); cb(null, out, ''); } });
  assert.equal(await pm2.status(SERVICE_NAME), 'stopped');
  assert.equal(await pm2.status('missing'), null);
  assert.deepEqual(args[0], ['pm2', 'jlist']);
  const broken = createPm2({ run: (bin, a, opts, cb) => cb(null, 'not json', '') });
  await assert.rejects(broken.status(SERVICE_NAME), /unreadable/);
  const failing = createPm2({ run: (bin, a, opts, cb) => cb(Object.assign(new Error('x'), { code: 1 }), '', 'boom\n') });
  await assert.rejects(failing.status(SERVICE_NAME), /pm2 jlist failed: boom/);
});
