import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');

test('fork: real comm-bridge entry loads with each skillUsage setting', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-bridge-startup-order-'));
  try {
    const cases = [
      ['missing', { enabled: false }],
      ['false', { enabled: false, skillUsage: { enabled: false } }],
      ['true', { enabled: false, skillUsage: { enabled: true } }],
    ];

    for (const [name, config] of cases) {
      const home = path.join(scratch, name);
      const data = path.join(home, 'zylos/components/openmax');
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(config));

      const env = {
        ...process.env,
        HOME: home,
        ZYLOS_DIR: path.join(home, 'zylos'),
        ZYLOS_DATA_DIR: data,
        COCO_RPC_LOG: '0',
      };
      for (const key of Object.keys(env)) {
        if (/TOKEN|API_KEY|SECRET|PASSWORD/.test(key)) delete env[key];
      }
      delete env.COCO_WS_URL;
      delete env.COCO_ORG_ID;

      const child = spawnSync(process.execPath, ['src/comm-bridge.js'], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      });

      assert.equal(child.error, undefined, `${name}: ${child.stderr}`);
      assert.equal(child.status, 0, `${name}: ${child.stderr}`);
      assert.doesNotMatch(child.stderr, /ReferenceError/);
      assert.match(child.stdout, /disabled in config, exiting/);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
