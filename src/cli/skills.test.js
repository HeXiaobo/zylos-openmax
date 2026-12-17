import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from './skills.js';
import { buildSkillIdMap } from '../lib/activity/skills-used.js';

const CLI = fileURLToPath(new URL('./skills.js', import.meta.url));

// Every temp dir this file makes (its own mkdtemp dirs only), removed when it ends.
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WEATHER_ID = '01a26489-7f3c-4c1e-9d2a-5b6c7d8e9f00';
const PAUSED_ID = '0b7e1f2a-3c4d-4e5f-8a9b-0c1d2e3f4a5b';

/**
 * A home with this host's skills dir (as the scan finds it: $HOME/zylos/.claude/skills) and the
 * market data dir (OM_MARKETPLACE_CLIENT_HOME) whose disabled/ area holds a disabled market skill.
 */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-cli-'));
  tmpDirs.push(home);
  const skillsDir = path.join(home, 'zylos', '.claude', 'skills');
  const dataDir = path.join(home, 'market-data');
  const disabledDir = path.join(dataDir, 'disabled');
  const mk = (root, dir, name, extra = {}) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'SKILL.md'), `---\nname: ${name}\n---\n# ${name}\n`);
    for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(root, dir, f), c);
  };
  mk(skillsDir, 'market--weather-query', 'weather-forecast', { '.market-managed': JSON.stringify({ skill_id: WEATHER_ID, version_no: 2 }) });
  mk(skillsDir, 'weekly-digest', 'weekly-digest');
  mk(skillsDir, 'openmax', 'openmax'); // a system skill
  mk(skillsDir, 'twin-a', 'twin'); // two skills claim the name "twin" with different ids
  mk(skillsDir, 'twin-b', 'twin');
  mk(skillsDir, 'twin-a-copy', 'twin-a'); // its name is the dir twin-a: "twin-a" maps by directory only (resolveDir)
  mk(skillsDir, 'market--no-id', 'no-id'); // a market dir without a .market-managed: no skill_id
  mk(disabledDir, 'market--paused', 'paused', { '.market-managed': JSON.stringify({ skill_id: PAUSED_ID, version_no: 1 }) });
  const env = { ...process.env, HOME: home, OM_MARKETPLACE_CLIENT_HOME: dataDir };
  return { home, skillsDir, disabledDir, env };
}

function run(h, argv) {
  const out = [];
  const err = [];
  const code = main(argv, { print: (l) => out.push(l), printErr: (l) => err.push(l), skillsDir: h.skillsDir, disabledDir: h.disabledDir });
  return { code, out, err };
}

test('decline <skill>: a skill of this host answers ok with the skill, exit 0 (spawned, skills dir from $HOME)', () => {
  const h = makeHome();
  const r = spawnSync(process.execPath, [CLI, 'decline', 'local:weekly-digest'], { encoding: 'utf8', env: h.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, declined: 'local:weekly-digest' });
  assert.equal(r.stderr, '');
});

test('decline a b c: several skills in one call answer ok with the list, exit 0 (OPENM-1903)', () => {
  const h = makeHome();
  const r = spawnSync(process.execPath, [CLI, 'decline', 'local:weekly-digest', 'market--weather-query', WEATHER_ID], { encoding: 'utf8', env: h.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, declined: ['local:weekly-digest', 'market--weather-query', WEATHER_ID] });
  assert.equal(r.stderr, '');
});

test('decline: no skill, or any operand that is not a shell-safe skill word, is a usage error, exit 1 (nothing declined)', () => {
  const h = makeHome();
  for (const argv of [[], ['decline'], ['decline', '{"skill":"x"}'], ['decline', '天气查询'], ['use', 'x'],
    ['decline', 'a', '天气查询'], ['decline', 'a', '$s'], ['decline', 'a', ''], ['decline', 'a', 'skills/b'], ['use', 'a', 'b'],
    // usage is checked before the names: an unknown name next to a bad word is still a usage error
    ['decline', 'skil-builder', '$s'], ['use', 'weekly-digest']]) {
    const err = [];
    assert.equal(main(argv, { print: () => assert.fail('no output'), printErr: (l) => err.push(l), skillsDir: h.skillsDir, disabledDir: h.disabledDir }), 1, JSON.stringify(argv));
    assert.equal(JSON.parse(err[0]).error, 'usage');
  }
});

test('decline <misspelled>: unknown_skill on stderr listing it, exit 1, nothing on stdout (OPENM-1933 / wsb#1062)', () => {
  const h = makeHome();
  const r = spawnSync(process.execPath, [CLI, 'decline', 'skil-builder'], { encoding: 'utf8', env: h.env });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  const e = JSON.parse(r.stderr);
  assert.equal(e.ok, false);
  assert.equal(e.error, 'unknown_skill');
  assert.deepEqual(e.unknown, ['skil-builder']);
  assert.match(e.message, /nothing was declined/i);
  assert.match(e.message, /run/i);
});

test('decline: every misspelled operand is listed, each once, in the order given (QA: skil-builder expert-buildr)', () => {
  const h = makeHome();
  const r = run(h, ['decline', 'skil-builder', 'expert-buildr', 'skil-builder']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, []);
  assert.deepEqual(JSON.parse(r.err[0]).unknown, ['skil-builder', 'expert-buildr']);
});

test('decline valid + misspelled: the whole call fails, the valid one is not declined, unknown lists only the bad ones', () => {
  const h = makeHome();
  for (const [argv, bad] of [
    [['decline', 'market--weather-query', 'weekly-digst'], ['weekly-digst']],
    [['decline', 'weekly-digst', 'market--weather-query'], ['weekly-digst']],
    [['decline', WEATHER_ID, 'local:weekly-digst', 'openmax', 'xx'], ['local:weekly-digst', 'xx']],
  ]) {
    const r = run(h, argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.deepEqual(r.out, [], JSON.stringify(argv));
    const e = JSON.parse(r.err[0]);
    assert.equal(e.error, 'unknown_skill');
    assert.deepEqual(e.unknown, bad, JSON.stringify(argv));
  }
});

test('decline accepts each form the scan maps to a skill_id: dir, local:<dir>, market skill_id, skill name', () => {
  const h = makeHome();
  const map = buildSkillIdMap({ skillsDir: h.skillsDir });
  for (const [name, id] of [
    ['market--weather-query', WEATHER_ID], [WEATHER_ID, WEATHER_ID], ['weather-forecast', WEATHER_ID],
    ['weekly-digest', 'local:weekly-digest'], ['local:weekly-digest', 'local:weekly-digest'],
    ['openmax', 'local:openmax'], ['local:openmax', 'local:openmax'], // a system skill
    ['twin-a', 'local:twin-a'], ['local:twin-b', 'local:twin-b'], // the dirs behind an ambiguous name
  ]) {
    const r = run(h, ['decline', name]);
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    assert.deepEqual(JSON.parse(r.out[0]), { ok: true, declined: name });
    // The scan (skills-used.js applyWorkEvent) maps the declined word the same way.
    assert.equal(map.resolveDir(name) || map.resolve(name) || name, id, name);
  }
});

test('decline: a local:<name> other than a dir, a market dir with no skill_id, an ambiguous name are unknown', () => {
  const h = makeHome();
  // local:<frontmatter name of a market skill>, local:<market dir>: not ids any skill has.
  for (const name of ['local:Weather', 'local:market--weather-query', 'market--no-id', 'no-id', 'twin', 'local:twin']) {
    const r = run(h, ['decline', name]);
    assert.equal(r.code, 1, name);
    assert.deepEqual(r.out, [], name);
    assert.deepEqual(JSON.parse(r.err[0]).unknown, [name], name);
  }
});

test('decline: a disabled market skill (market data dir disabled/) is accepted by its skill_id only (spawned, dir from OM_MARKETPLACE_CLIENT_HOME)', () => {
  const h = makeHome();
  const r = spawnSync(process.execPath, [CLI, 'decline', PAUSED_ID, 'openmax'], { encoding: 'utf8', env: h.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, declined: [PAUSED_ID, 'openmax'] });
  // Its dir name is not in the skills dir: the scan keeps it as written, an id no pick has.
  const bad = run(h, ['decline', 'market--paused']);
  assert.equal(bad.code, 1);
  assert.deepEqual(JSON.parse(bad.err[0]).unknown, ['market--paused']);
});

test('decline: no disabled area (a host that never disabled a skill) is fine', () => {
  const h = makeHome();
  fs.rmSync(h.disabledDir, { recursive: true, force: true });
  assert.equal(run(h, ['decline', 'weekly-digest']).code, 0);
  assert.equal(run(h, ['decline', PAUSED_ID]).code, 1);
});

test('decline: a skills dir that cannot be read fails with skills_dir_unreadable, exit 1, nothing on stdout', () => {
  const h = makeHome();
  fs.rmSync(h.skillsDir, { recursive: true, force: true });
  const r = run(h, ['decline', 'weekly-digest']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, []);
  const e = JSON.parse(r.err[0]);
  assert.equal(e.ok, false);
  assert.equal(e.error, 'skills_dir_unreadable');
  // even a name the disabled area knows: no skills dir, no answer
  assert.equal(run(h, ['decline', PAUSED_ID]).code, 1);
});
