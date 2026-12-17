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

test('decline a b c: several skills in one call answer ok with the list, exit 0 (OPENM-1903)', () => {
  const r = spawnSync(process.execPath, [CLI, 'decline', 'local:weekly-report', 'market--price-grab', 'sk_mkt_1'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, declined: ['local:weekly-report', 'market--price-grab', 'sk_mkt_1'] });
  assert.equal(r.stderr, '');
});

test('decline: no skill, or any operand that is not a shell-safe skill word, is a usage error, exit 1 (nothing declined)', () => {
  for (const argv of [[], ['decline'], ['decline', '{"skill":"x"}'], ['decline', '天气查询'], ['use', 'x'],
    ['decline', 'a', '天气查询'], ['decline', 'a', '$s'], ['decline', 'a', ''], ['decline', 'a', 'skills/b'], ['use', 'a', 'b']]) {
    const err = [];
    assert.equal(main(argv, { print: () => assert.fail('no output'), printErr: (l) => err.push(l) }), 1, JSON.stringify(argv));
    assert.equal(JSON.parse(err[0]).error, 'usage');
  }
});
