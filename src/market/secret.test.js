import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FAKE_KEY, ROOT, VALID_ENV, baseEnv, tmpHome } from './test-support/helpers.js';
import { EXIT_CONFIG, writeConfig } from './config.js';
import fs from 'node:fs';

function assertNoKey(r, label) {
  assert.ok(!r.stdout.includes(FAKE_KEY), `${label}: key in stdout`);
  assert.ok(!r.stderr.includes(FAKE_KEY), `${label}: key in stderr`);
}

test('runtime never prints the API key on start, shutdown, or config rejection', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV }, dataDir);
  fs.writeFileSync(path.join(dataDir, 'config.json'),
    JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')), log_level: 'debug' }), { mode: 0o600 });

  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(ROOT, 'main.js')], { env: baseEnv(dataDir) });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => {
    const check = setInterval(() => { if (stdout.includes('reconcile')) { clearInterval(check); resolve(); } }, 20);
  });
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.match(stdout, /SIGTERM received/);
  assertNoKey({ stdout, stderr }, 'runtime');

  fs.chmodSync(path.join(dataDir, 'config.json'), 0o644);
  const rejected = spawnSync(process.execPath, [path.join(ROOT, 'main.js')], { env: baseEnv(dataDir), encoding: 'utf8' });
  assert.equal(rejected.status, EXIT_CONFIG);
  assertNoKey(rejected, 'runtime rejected');
});

test('runtime warns about inherited COCO_* variables by name only and removes them', async () => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV }, dataDir);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    env: { ...baseEnv(dataDir), ...VALID_ENV },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => {
    const check = setInterval(() => { if (stdout.includes('starting')) { clearInterval(check); resolve(); } }, 20);
  });
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.match(stderr, /\[warn\].*COCO_API_KEY/);
  for (const name of Object.keys(VALID_ENV)) assert.ok(stderr.includes(name), name);
  for (const value of Object.values(VALID_ENV)) assert.ok(!stderr.includes(value), 'value in warning');
  assertNoKey({ stdout, stderr }, 'runtime env scrub');
});

test('scrubInstallEnv deletes COCO_* names and returns only names', async () => {
  const { scrubInstallEnv } = await import('./app.js');
  const warns = [];
  const env = { COCO_API_KEY: FAKE_KEY, COCO_ORG_ID: 'o', PATH: '/bin' };
  const names = scrubInstallEnv(env, { warn: (m) => warns.push(m) });
  assert.deepEqual(names, ['COCO_API_KEY', 'COCO_ORG_ID']);
  assert.deepEqual(env, { PATH: '/bin' });
  assert.ok(!warns.join('').includes(FAKE_KEY));
});

test('runtime exits with EX_CONFIG when config.json is missing', () => {
  const dataDir = path.join(tmpHome(), 'missing');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'main.js')], { env: baseEnv(dataDir), encoding: 'utf8' });
  assert.equal(r.status, EXIT_CONFIG);
  assert.match(r.stderr, /config not found/);
});
