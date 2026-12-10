import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The market teardown (stop, revoke the key, quarantine skills and templates) must run only on `zylos uninstall
// openmax`. zylos core runs lifecycle.hooks['pre-uninstall'] only in its remove flow (cli/commands/component.js
// handleRemoveFlow, reached from `zylos uninstall` / `zylos remove`); its upgrade flow (cli/lib/upgrade.js, including
// `--branch`) runs only the post-upgrade hook. These checks keep our side of that contract: the teardown is reachable
// only from the pre-uninstall entry, never from the install, upgrade or configure hooks.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function lifecycleHooks() {
  const fm = read('SKILL.md').split(/^---$/m)[1];
  const block = fm.slice(fm.indexOf('\n  hooks:\n') + 1).split('\n').slice(1);
  const hooks = {};
  for (const line of block) {
    const m = /^ {4}([a-z-]+):\s*(\S+)\s*$/.exec(line);
    if (!m) break;
    hooks[m[1]] = m[2];
  }
  return hooks;
}

const TEARDOWN = /\b(teardownMarket|preUninstall|stopOpenmax)\b|pre-uninstall\.js|hooks\/lib\/uninstall\.js/;

test('SKILL.md wires the market teardown to pre-uninstall only', () => {
  const hooks = lifecycleHooks();
  assert.deepEqual(Object.keys(hooks).sort(), ['configure', 'post-install', 'post-upgrade', 'pre-uninstall']);
  assert.equal(hooks['pre-uninstall'], 'hooks/pre-uninstall.js');
  assert.match(read(hooks['pre-uninstall']), /await teardownMarket\(\);/);
});

test('the install, upgrade and configure hooks never reach the market teardown', () => {
  const hooks = lifecycleHooks();
  for (const name of ['post-install', 'post-upgrade', 'configure']) {
    const src = read(hooks[name]);
    assert.doesNotMatch(src, TEARDOWN, `${name} must not call the teardown`);
  }
  // post-install and post-upgrade import market-setup.js only for setupMarket.
  for (const name of ['post-install', 'post-upgrade']) {
    const imports = [...read(hooks[name]).matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/lib\/market-setup\.js'/g)];
    assert.deepEqual(imports.map((m) => m[1].trim()), ['setupMarket'], `${name} imports only setupMarket`);
  }
});

test('running market-setup.js directly sets up and never tears down', () => {
  const src = read('hooks/lib/market-setup.js');
  const main = src.slice(src.indexOf('if (process.argv[1]'));
  assert.match(main, /await setupMarket\(\)/);
  assert.doesNotMatch(main, TEARDOWN);
});
