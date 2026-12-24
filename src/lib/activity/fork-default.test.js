import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveActivityEnabled } from './index.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('fork: agent activity is off without explicit opt-in', () => {
  const activity = read('src/lib/activity/index.js');
  const docs = read('README.md');

  assert.match(activity, /Off by default in this fork/);
  assert.match(activity, /resolveActivitySetting\(options\) === 'explicit'/);
  assert.match(docs, /Agent activity reporting is off by default in this fork/);
  assert.equal(resolveActivityEnabled({ env: {}, config: {} }), false);
  assert.equal(resolveActivityEnabled({ env: { OPENMAX_ACTIVITY: 'unknown' }, config: { activity: { enabled: 'unknown' } } }), false);
  assert.equal(resolveActivityEnabled({ env: {}, config: { activity: { enabled: true } } }), true);
  assert.equal(resolveActivityEnabled({ env: { OPENMAX_ACTIVITY: 'yes' }, config: { activity: { enabled: false } } }), true);
  assert.equal(resolveActivityEnabled({ env: { OPENMAX_ACTIVITY: 'no' }, config: { activity: { enabled: true } } }), false);
});
