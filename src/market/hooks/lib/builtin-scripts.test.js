// The Python helper scripts shipped in the built-in skills (src/market/builtin-skills/*/scripts), run with python3.
// Kept outside the payload so the tests are never copied into an Agent's skills directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PAYLOAD_DIR } from './builtin-skills.js';

const python = spawnSync('python3', ['--version']).status === 0;
const skip = !python && 'python3 missing';
const SB = path.join(PAYLOAD_DIR, 'skill-builder', 'scripts');
const EB = path.join(PAYLOAD_DIR, 'expert-builder', 'scripts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-scripts-'));
const py = (script, args, cwd) => spawnSync('python3', ['-I', script, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });

const SKILL_MD = (name) => `---\nname: ${name}\ndescription: 汇总一周工作写成周报。适用于：帮我写周报\nversion: 1.0.0\n---\n\n# 周报\n\n按步骤写周报。\n`;
const META = { slug: 'weekly-report', name: '周报汇总', description: '汇总一周工作写成周报', examples: [{ title: '写本周周报', prompt: '帮我把这周的工作写成周报' }] };

// A skill directory <root>/<name> with SKILL.md plus extra files, and its meta file.
function skill(root, name = 'weekly-report', extra = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD(name));
  for (const [rel, body] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const meta = path.join(root, `${name}.meta.json`);
  fs.writeFileSync(meta, JSON.stringify({ ...META, slug: name }));
  return { dir, meta };
}

const VALIDATE = path.join(SB, 'validate_skill.py');

test('validate_skill.py: a clean skill passes and --write-examples exports the examples', { skip }, () => {
  const root = tmp();
  const { dir, meta } = skill(root, 'weekly-report', { 'scripts/run.py': 'print("hi")\n', 'references/a.md': '规则\n' });
  const out = path.join(root, 'ex.json');
  const r = py(VALIDATE, [dir, '--meta', meta, '--write-examples', out], root);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /✅ 校验通过：weekly-report 1\.0\.0/);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), META.examples);
});

test('validate_skill.py: the built-in skills\' own names are refused', { skip }, () => {
  for (const name of ['expert-builder', 'skill-builder', 'skill-creator']) {
    const root = tmp();
    const r = py(VALIDATE, [skill(root, name).dir], root);
    assert.equal(r.status, 1, name);
    assert.match(r.stdout, new RegExp(`name '${name}' 与平台内置技能冲突`), name);
  }
});

test('validate_skill.py: credentials are found in every text file, not only Markdown', { skip }, () => {
  const root = tmp();
  const key = `sk-${'a1B2'.repeat(6)}`;
  const { dir } = skill(root, 'weekly-report', {
    'scripts/run.py': `API_KEY = "${key}"\n`, 'config/app.yaml': 'token: AKIAABCDEFGHIJKLMNOP\n', 'notes.txt': 'clean\n', 'img.bin': Buffer.from([0xff, 0xfe, 0, 1]),
  });
  const r = py(VALIDATE, [dir], root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /scripts\/run\.py:1: 疑似密钥/);
  assert.match(r.stdout, /config\/app\.yaml:1: 疑似密钥/);
  assert.doesNotMatch(r.stdout, /notes\.txt|img\.bin/);
});

test('validate_skill.py: files submit-skill refuses as credential files are refused here too', { skip }, () => {
  const root = tmp();
  const sa = JSON.stringify({ type: 'service_account', private_key: 'x' });
  const { dir } = skill(root, 'weekly-report', {
    '.env': 'A=1', 'conf/.env.local': 'B=2', 'certs/server.pem': 'x', 'tls.KEY': 'x', 'ssh/id_ed25519': 'x', '.netrc': 'x',
    credentials: 'x', 'aws/credentials.json': '{}', 'gcp/key-file.json': sa, 'data.json': '{"type":"other"}',
  });
  const r = py(VALIDATE, [dir], root);
  assert.equal(r.status, 1);
  for (const f of ['.env', 'conf/.env.local', 'certs/server.pem', 'tls.KEY', 'ssh/id_ed25519', '.netrc', 'credentials', 'aws/credentials.json', 'gcp/key-file.json']) {
    assert.ok(r.stdout.includes(`❌ ${f}: 可能存有凭据的文件`), `${f}\n${r.stdout}`);
  }
  assert.doesNotMatch(r.stdout, /data\.json/);
});

test('validate_skill.py: a personal home path is a warning, not an error', { skip }, () => {
  const root = tmp();
  const { dir } = skill(root, 'weekly-report', { 'references/paths.md': '数据在 /home/alice/report.csv\n', 'scripts/a.sh': 'cat ~/.ssh/config\n', 'references/ok.md': '写到 ~/zylos/workspace 下\n' });
  const r = py(VALIDATE, [dir], root);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /⚠️ {2}references\/paths\.md:1: 写了个人主目录路径/);
  assert.match(r.stdout, /⚠️ {2}scripts\/a\.sh:1: 写了个人主目录路径/);
  assert.doesNotMatch(r.stdout, /ok\.md/);
});

test('validate_skill.py: unfinished placeholders, a bad name and a version that is not higher are errors', { skip }, () => {
  const root = tmp();
  const { dir } = skill(root, 'weekly-report', { 'references/a.md': '[待填：规则]\n' });
  const r = py(VALIDATE, [dir, '--base', '1.0.0'], root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /references\/a\.md: 还有 \[待填\] 占位没写完/);
  assert.match(r.stdout, /新版本 1\.0\.0 必须高于 1\.0\.0/);
  const bad = py(VALIDATE, [skill(root, 'market-x').dir], root);
  assert.match(bad.stdout, /name 'market-x' 是保留名/);
});

test('init_skill.py: writes the skeleton and meta, refuses reserved names and existing directories', { skip }, () => {
  const root = tmp();
  const init = path.join(SB, 'init_skill.py');
  const r = py(init, ['weekly-report', '--path', 'drafts', '--refs', '--scripts'], root);
  assert.equal(r.status, 0, r.stdout);
  const dir = path.join(root, 'drafts', 'weekly-report');
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /^---\nname: weekly-report\n/);
  assert.ok(fs.statSync(path.join(dir, 'references')).isDirectory());
  assert.ok(fs.statSync(path.join(dir, 'scripts')).isDirectory());
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'drafts', 'weekly-report.meta.json'), 'utf8')).slug, 'weekly-report');
  // The skeleton is not submittable until the placeholders are filled.
  assert.equal(py(VALIDATE, [dir], root).status, 1);
  const again = py(init, ['weekly-report', '--path', 'drafts'], root);
  assert.equal(again.status, 1);
  assert.match(again.stdout, /已存在，不覆盖/);
  for (const [slug, msg] of [['market-x', /不能以 zylos- 或 market- 开头/], ['skill-builder', /与平台内置技能重名/], ['Bad_Name', /slug 只能用/]]) {
    const x = py(init, [slug, '--path', 'drafts'], root);
    assert.equal(x.status, 1, slug);
    assert.match(x.stdout, msg, slug);
    assert.equal(fs.existsSync(path.join(root, 'drafts', slug)), false, slug);
  }
});

test('package_skill.py: zips a valid skill with SKILL.md at the top, skips caches; refuses an invalid one', { skip }, () => {
  const root = tmp();
  const { dir, meta } = skill(root, 'weekly-report', { 'scripts/run.py': 'print(1)\n', 'scripts/__pycache__/run.cpython-312.pyc': 'x', '.DS_Store': 'x' });
  const pack = path.join(SB, 'package_skill.py');
  const r = py(pack, [dir, path.join(root, 'dist'), '--meta', meta], root);
  assert.equal(r.status, 0, r.stdout);
  const zip = path.join(root, 'dist', 'weekly-report-1.0.0.zip');
  assert.match(r.stdout, /✅ 已打包：.*weekly-report-1\.0\.0\.zip（2 个文件，\d+ 字节，sha256 [0-9a-f]{64}）/);
  const names = spawnSync('python3', ['-I', '-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', zip], { encoding: 'utf8' });
  assert.deepEqual(names.stdout.trim().split('\n').sort(), ['SKILL.md', 'scripts/run.py']);

  fs.writeFileSync(path.join(dir, '.env'), 'A=1');
  const bad = py(pack, [dir, path.join(root, 'dist2')], root);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /校验未通过，没有打包/);
  assert.equal(fs.existsSync(path.join(root, 'dist2')), false);
});

const CHECK = path.join(EB, 'check_template.py');
const EXAMPLE = path.join(PAYLOAD_DIR, 'expert-builder', 'references', 'example-draft.json');

test('check_template.py: the example draft passes and --write-manifest writes its manifest', { skip }, () => {
  const root = tmp();
  const out = path.join(root, 'm.json');
  const r = py(CHECK, [EXAMPLE, '--write-manifest', out], root);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /✅ 自检通过/);
  const draft = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  const m = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(m.id, draft.manifest.id);
  assert.equal(m.kind, 'expert_template');
  assert.equal(m.publish_extras, undefined);
  const lang = py(CHECK, [EXAMPLE, '--detect-lang'], root);
  assert.equal(lang.status, 0);
  assert.match(lang.stdout, /展示内容语言：zh/);
});

test('check_template.py: rule breaks are errors, nothing is written; --base needs the same id and a higher version', { skip }, () => {
  const root = tmp();
  const draft = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  const broken = structuredClone(draft);
  broken.manifest.card.tags = [...draft.manifest.card.tags, '第四个'];
  broken.publish_extras.avatar = 'no-such-icon';
  broken.extra = 1;
  const bf = path.join(root, 'broken.json');
  fs.writeFileSync(bf, JSON.stringify(broken));
  const out = path.join(root, 'm.json');
  const r = py(CHECK, [bf, '--write-manifest', out], root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /card\/tags/);
  assert.match(r.stdout, /publish_extras\/avatar/);
  assert.match(r.stdout, /extra.*草稿里多了未知字段/);
  assert.equal(fs.existsSync(out), false);

  const same = py(CHECK, [EXAMPLE, '--base', EXAMPLE], root);
  assert.equal(same.status, 1);
  assert.match(same.stdout, /\/version.*须高于原版本/);
  const next = structuredClone(draft);
  next.manifest.version = '9.9.9';
  next.manifest.card.tags = [...draft.manifest.card.tags.slice(0, 2), '新标签'];
  const nf = path.join(root, 'next.json');
  fs.writeFileSync(nf, JSON.stringify(next));
  const ok = py(CHECK, [nf, '--base', EXAMPLE], root);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /改动的字段：.*card/);
});
