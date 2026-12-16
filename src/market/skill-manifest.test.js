import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpHome } from './test-support/helpers.js';
import {
  PACKAGE_ROOT, addShardManifest, alignSkillManifest, hasShardManifest, shardManifestLines, stripShardManifest,
} from './skill-manifest.js';

const shipped = fs.readFileSync(path.join(PACKAGE_ROOT, 'SKILL.md'), 'utf8');

function skillDir(text = shipped) {
  const dir = path.join(tmpHome(), 'openmax');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  return dir;
}
const read = (dir) => fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');

test('the shipped SKILL.md declares exactly the generated shard lines under c4, after delivery: stdin', () => {
  const lines = shipped.split('\n');
  const at = lines.indexOf('  session_start_shards:');
  assert.equal(lines[at - 1], '  delivery: stdin');
  assert.equal(lines[at - 2], 'c4:');
  assert.deepEqual(lines.slice(at, at + 5), shardManifestLines());
  assert.equal(hasShardManifest(shipped), true);
});

test('strip removes only the session_start_shards lines; add puts them back byte for byte', () => {
  const stripped = stripShardManifest(shipped);
  assert.equal(hasShardManifest(stripped), false);
  assert.equal(shipped.split('\n').length - stripped.split('\n').length, 5);
  assert.match(stripped, /\nc4:\n {2}delivery: stdin\nc4_capabilities:\n/);
  assert.equal(stripped.slice(stripped.indexOf('\n---\n', 4)), shipped.slice(shipped.indexOf('\n---\n', 4)), 'the body is untouched');
  assert.equal(addShardManifest(stripped), shipped);
  assert.equal(stripShardManifest(stripped), stripped);
  assert.equal(addShardManifest(shipped), shipped);
  // Not in the frontmatter, or no frontmatter: left alone.
  const body = `---\nname: x\n---\nc4:\n  session_start_shards:\n    - { name: a }\n`;
  assert.equal(stripShardManifest(body), body);
  assert.equal(addShardManifest('no frontmatter\n'), 'no frontmatter\n');
});

test('Core 1.0.x and 1.1.0 betas: the installed SKILL.md loses c4.session_start_shards; 0.9.x too; 1.1.0+ keeps or gets it back (#433)', () => {
  for (const version of ['0.9.5', '0.9.6', '1.0.0', '1.0.5', '1.1.0-beta.1', '1.1.0-beta.6']) {
    const dir = skillDir();
    const logs = [];
    assert.equal(alignSkillManifest({ skillDir: dir, version, log: (l) => logs.push(l), error: (l) => assert.fail(l) }), 'stripped', version);
    assert.equal(hasShardManifest(read(dir)), false);
    assert.match(logs.join('\n'), new RegExp(`Core ${version.replaceAll('.', '\\.')} ${version.startsWith('0.') ? 'does not read it' : 'rejects it'}`));
    assert.equal(alignSkillManifest({ skillDir: dir, version, log: () => assert.fail('no change'), error: (l) => assert.fail(l) }), 'unchanged');
  }
  for (const version of ['1.1.0', '1.1.2', '1.2.0-beta.1']) {
    const kept = skillDir();
    assert.equal(alignSkillManifest({ skillDir: kept, version, log: () => assert.fail('no change'), error: (l) => assert.fail(l) }), 'unchanged', version);
    assert.equal(read(kept), shipped);
    const back = skillDir(stripShardManifest(shipped));
    assert.equal(alignSkillManifest({ skillDir: back, version, log: () => {}, error: (l) => assert.fail(l) }), 'restored', version);
    assert.equal(read(back), shipped);
  }
});

test('an unreadable Core version: not sandboxed, the block is removed and logged (sends over injection); sandboxed, left and logged; put back once 1.1.0+ is readable', () => {
  const dir = skillDir();
  const logs = [];
  assert.equal(alignSkillManifest({ skillDir: dir, version: null, sandboxed: false, log: (l) => logs.push(l), error: (l) => assert.fail(l) }), 'stripped');
  assert.equal(hasShardManifest(read(dir)), false);
  assert.match(logs.join('\n'), /Core version cannot be read .*C4 sends work on Core 1\.0\.x/);
  const again = [];
  assert.equal(alignSkillManifest({ skillDir: dir, version: null, sandboxed: false, log: (l) => again.push(l), error: (l) => assert.fail(l) }), 'unchanged');
  assert.equal(again.length, 1, 'still logged when nothing changes');
  assert.equal(alignSkillManifest({ skillDir: dir, version: '1.1.2', sandboxed: false, log: () => {}, error: (l) => assert.fail(l) }), 'restored');
  assert.equal(read(dir), shipped);

  const boxed = skillDir();
  const boxedLogs = [];
  assert.equal(alignSkillManifest({ skillDir: boxed, version: null, sandboxed: true, log: (l) => boxedLogs.push(l), error: (l) => assert.fail(l) }), 'unknown');
  assert.equal(read(boxed), shipped);
  assert.match(boxedLogs.join('\n'), /left as it is: the Core version cannot be read in this sandbox/);

  const errors = [];
  assert.equal(alignSkillManifest({ skillDir: path.join(tmpHome(), 'none'), version: '1.0.5', log: () => {}, error: (l) => errors.push(l) }), 'failed');
  assert.match(errors.join('\n'), /SKILL\.md not aligned with Core 1\.0\.5/);
});

// The alignment must run before anything else at top level: post-install and post-upgrade can exit early (missing
// config, failed registration), and the service start is the only later chance after an upgrade that was killed.
for (const rel of ['hooks/post-install.js', 'hooks/post-upgrade.js', 'src/comm-bridge.js']) {
  test(`${rel} calls alignSkillManifest() as its first top-level statement (#433)`, () => {
    const lines = fs.readFileSync(path.join(PACKAGE_ROOT, rel), 'utf8').split('\n');
    const end = lines.findIndex((l, i) => i > 0 && /^\*\/|^ \*\//.test(l));
    const statements = lines.filter((l, i) => i > end && /^\S/.test(l)
      && !/^(import\b|\/\/|\/\*|\*|}|\))/.test(l)
      && !/^const \w+ = '[^']*';$/.test(l));
    assert.match(statements[0] ?? '', /^alignSkillManifest\(/, `first top-level statement of ${rel}: ${statements[0]}`);
    assert.ok(lines.some((l) => /^import \{ alignSkillManifest \} from '.*market\/skill-manifest\.js';$/.test(l)));
  });
}

test('without skillDir only the openmax skill Core reads is aligned, never another checkout of this package', () => {
  const z = path.join(tmpHome(), 'zylos');
  fs.mkdirSync(path.join(z, '.claude', 'skills', 'openmax'), { recursive: true });
  assert.equal(alignSkillManifest({ zylosDir: z, version: '1.0.5', log: () => assert.fail('no change'), error: (l) => assert.fail(l) }), 'not_installed');
  assert.equal(alignSkillManifest({ zylosDir: path.join(tmpHome(), 'none'), version: '1.0.5', log: () => assert.fail('no change') }), 'not_installed');
  assert.equal(fs.readFileSync(path.join(PACKAGE_ROOT, 'SKILL.md'), 'utf8'), shipped);
});

test('the file keeps its mode when rewritten', () => {
  const dir = skillDir();
  fs.chmodSync(path.join(dir, 'SKILL.md'), 0o640);
  alignSkillManifest({ skillDir: dir, version: '1.0.5', log: () => {} });
  assert.equal(fs.statSync(path.join(dir, 'SKILL.md')).mode & 0o777, 0o640);
});
