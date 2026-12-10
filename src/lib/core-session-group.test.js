import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCoreSessionGroups } from './core-session-group.js';

const DB = '/zylos/.claude/skills/comm-bridge/scripts/c4-db.js';

// A c4-db.js stand-in that answers like Core's CLI with --json.
function fakeCore(namespace, calls) {
  return (nodeBin, args, options, callback) => {
    calls.push(args.slice(1));
    assert.equal(args[0], DB);
    assert.equal(args.at(-1), '--json');
    const [command, , component, flag, local] = args.slice(1);
    if (command === 'namespace') {
      return callback(null, JSON.stringify({ ok: true, data: { componentName: component, namespace } }), '');
    }
    if (command === 'session-group' && flag === '--session-group') {
      return callback(null, JSON.stringify({ ok: true, data: `${namespace}:${local}` }), '');
    }
    callback(Object.assign(new Error('exit 1'), { code: 1 }), JSON.stringify({ ok: false, error: { code: 'INVALID_ARGS' } }), '');
  };
}

test('full group names come from Core, after namespace ensure, with the namespace kept', async () => {
  const calls = [];
  const groups = createCoreSessionGroups({ execFile: fakeCore('openmax-2', calls), dbPath: DB, exists: () => true });
  assert.equal(await groups.fullGroup('dm-a'), 'openmax-2:dm-a');
  assert.equal(await groups.fullGroup('dm-b'), 'openmax-2:dm-b');
  assert.equal(await groups.namespace(), 'openmax-2');
  assert.deepEqual(calls, [
    ['namespace', 'ensure', 'openmax', '--json'],
    ['session-group', 'openmax', '--session-group', 'dm-a', '--json'],
    ['session-group', 'openmax', '--session-group', 'dm-b', '--json'],
  ]);
});

test('when Core cannot answer, the openmax prefix is used and Core is asked again next time', async () => {
  const calls = [];
  const warnings = [];
  let present = false;
  const groups = createCoreSessionGroups({
    execFile: fakeCore('openmax-2', calls), dbPath: DB, exists: () => present, warn: (m) => warnings.push(m),
  });
  assert.equal(await groups.fullGroup('dm-a'), 'openmax:dm-a');
  assert.equal(await groups.namespace(), 'openmax');
  assert.equal(calls.length, 0);
  assert.equal(warnings.length, 2);
  present = true;
  assert.equal(await groups.fullGroup('dm-a'), 'openmax-2:dm-a');
});
