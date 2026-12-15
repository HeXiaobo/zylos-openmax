import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from './skills.js';

const CLI = fileURLToPath(new URL('./skills.js', import.meta.url));

test('decline <skill>: no-op, answers ok with the skill, exit 0 (the scan reads the command line)', () => {
  const r = spawnSync(process.execPath, [CLI, 'decline', 'local:weekly-report'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, declined: 'local:weekly-report' });
  assert.equal(r.stderr, '');
});

test('decline: anything but one shell-safe skill word is a usage error, exit 1', () => {
  for (const argv of [[], ['decline'], ['decline', 'a', 'b'], ['decline', '{"skill":"x"}'], ['decline', '天气查询'], ['use', 'x']]) {
    const err = [];
    assert.equal(main(argv, { print: () => assert.fail('no output'), printErr: (l) => err.push(l) }), 1, JSON.stringify(argv));
    assert.equal(JSON.parse(err[0]).error, 'usage');
  }
});
