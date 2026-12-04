import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VALID_ENV, tmpHome } from './test-support/helpers.js';
import { ConfigError, configFromOpenmax, defaultDataDir, loadRuntimeConfig, writeConfig } from './config.js';

const ORG_B = '0b6f4f3e-1111-4c2a-9d1e-dddddddddddd';
const MEMBER_B = '7d3e2c1b-2222-4b3a-8c2d-eeeeeeeeeeee';

function openmaxData(extra = {}) {
  return {
    server: { bff_url: 'https://bff.example.test' },
    agent: { api_key: VALID_ENV.COCO_API_KEY, identity_id: VALID_ENV.COCO_IDENTITY_ID },
    orgs: { [VALID_ENV.COCO_ORG_ID]: { org_id: VALID_ENV.COCO_ORG_ID, self: { member_id: VALID_ENV.COCO_MEMBER_ID } } },
    ...extra,
  };
}

function fakeZylos(data) {
  const zylosDir = path.join(tmpHome(), 'zylos');
  const dir = path.join(zylosDir, 'components', 'openmax');
  fs.mkdirSync(dir, { recursive: true });
  if (data !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(data), { mode: 0o600 });
  return zylosDir;
}

test('default data dir lives under the openmax component', () => {
  assert.equal(defaultDataDir({ HOME: '/home/u' }), '/home/u/zylos/components/openmax/market');
  assert.equal(defaultDataDir({ HOME: '/home/u', ZYLOS_DIR: '/srv/z' }), '/srv/z/components/openmax/market');
});

test('configFromOpenmax maps openmax fields and defaults mode to auto', () => {
  const cfg = configFromOpenmax(openmaxData());
  assert.equal(cfg.bff_url, 'https://bff.example.test');
  assert.equal(cfg.api_key, VALID_ENV.COCO_API_KEY);
  assert.equal(cfg.org_id, VALID_ENV.COCO_ORG_ID);
  assert.equal(cfg.member_id, VALID_ENV.COCO_MEMBER_ID);
  assert.equal(cfg.identity_id, VALID_ENV.COCO_IDENTITY_ID);
  assert.equal(cfg.mode, 'auto');
});

test('configFromOpenmax normalizes a trailing slash in server.bff_url', () => {
  const cfg = configFromOpenmax(openmaxData({ server: { bff_url: 'https://bff.example.test/' } }));
  assert.equal(cfg.bff_url, 'https://bff.example.test');
});

test('configFromOpenmax reads the market section', () => {
  const cfg = configFromOpenmax(openmaxData({ market: { mode: 'off', log_level: 'debug' } }));
  assert.equal(cfg.mode, 'off');
  assert.equal(cfg.log_level, 'debug');
});

test('configFromOpenmax rejects an invalid market section', () => {
  assert.throws(() => configFromOpenmax(openmaxData({ market: { mode: 'on' } })), /market\.mode/);
  assert.throws(() => configFromOpenmax(openmaxData({ market: { api_key: 'x' } })), /unknown fields: api_key/);
  assert.throws(() => configFromOpenmax(openmaxData({ market: [] })), /market must be an object/);
  assert.throws(() => configFromOpenmax(openmaxData({ market: { log_level: 'loud' } })), /openmax config: log_level/);
});

test('configFromOpenmax names the missing openmax fields', () => {
  const data = openmaxData();
  delete data.agent.api_key;
  delete data.server;
  assert.throws(() => configFromOpenmax(data), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /server\.bff_url/);
    assert.match(err.message, /agent\.api_key/);
    assert.doesNotMatch(err.message, /COCO_/);
    return true;
  });
  assert.throws(() => configFromOpenmax(openmaxData({ orgs: {} })), /orgs\.<org_id> \(an enabled org\)/);
});

test('configFromOpenmax rejects a non-https server.bff_url without the env name', () => {
  assert.throws(() => configFromOpenmax(openmaxData({ server: { bff_url: 'http://bff.example.test' } })), (err) => {
    assert.match(err.message, /^openmax config server\.bff_url/);
    assert.doesNotMatch(err.message, /COCO_BFF_URL/);
    return true;
  });
});

test('configFromOpenmax skips disabled orgs and keeps other enabled orgs', () => {
  const data = openmaxData();
  data.orgs[ORG_B] = { org_id: ORG_B, self: { member_id: MEMBER_B } };
  const cfg = configFromOpenmax(data);
  assert.equal(cfg.org_id, VALID_ENV.COCO_ORG_ID);
  assert.deepEqual(Object.keys(cfg.orgs), [VALID_ENV.COCO_ORG_ID, ORG_B]);
  assert.equal(cfg.orgs[ORG_B].member_id, MEMBER_B);
  data.orgs[ORG_B].enabled = false;
  assert.deepEqual(Object.keys(configFromOpenmax(data).orgs), [VALID_ENV.COCO_ORG_ID]);
});

test('loadRuntimeConfig reads the openmax component config when no override exists', () => {
  const zylosDir = fakeZylos(openmaxData({ market: { mode: 'off' } }));
  const cfg = loadRuntimeConfig({ dataDir: path.join(tmpHome(), 'd'), zylosDir, env: {} });
  assert.equal(cfg.source, 'openmax');
  assert.equal(cfg.mode, 'off');
  assert.equal(cfg.org_id, VALID_ENV.COCO_ORG_ID);
});

test('loadRuntimeConfig prefers a data-dir config.json override', () => {
  const zylosDir = fakeZylos(openmaxData({ market: { mode: 'off' } }));
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_ORG_ID: ORG_B, COCO_MEMBER_ID: MEMBER_B }, dataDir);
  const cfg = loadRuntimeConfig({ dataDir, zylosDir, env: {} });
  assert.equal(cfg.source, 'override');
  assert.equal(cfg.mode, 'auto');
  assert.equal(cfg.org_id, ORG_B);
});

test('loadRuntimeConfig reports a missing or unreadable openmax config without values', () => {
  const dataDir = path.join(tmpHome(), 'd');
  assert.throws(() => loadRuntimeConfig({ dataDir, zylosDir: fakeZylos(), env: {} }), /openmax config not found/);
  const zylosDir = fakeZylos(openmaxData());
  fs.writeFileSync(path.join(zylosDir, 'components', 'openmax', 'config.json'), '{not json');
  assert.throws(() => loadRuntimeConfig({ dataDir, zylosDir, env: {} }), /openmax config not valid JSON/);
});

test('loadRuntimeConfig refuses an openmax config owned by another user', () => {
  const zylosDir = fakeZylos(openmaxData());
  const uid = (process.getuid?.() ?? 0) + 1;
  assert.throws(() => loadRuntimeConfig({ dataDir: path.join(tmpHome(), 'd'), zylosDir, env: {}, uid }), /not owned by the current user/);
});
