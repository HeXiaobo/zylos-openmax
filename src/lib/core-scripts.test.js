import { home } from './helpers/isolated-core-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const scripts = path.join(process.env.ZYLOS_DIR, '.claude/skills/comm-bridge/scripts');
const runtime = path.join(process.env.ZYLOS_DATA_DIR, 'runtime');
fs.mkdirSync(scripts, { recursive: true });
fs.mkdirSync(runtime, { recursive: true });
const { createDedup, handleImOwnerNotice, refreshOwnerEndpoint } = await import('./im-owner-notice.js');
const { checkForUpdates, notifyUpgradeComplete } = await import('./auto-upgrade.js');
const { coreScript, sendCoreNotice } = await import('./core-scripts.js');
const notice = path.join(scripts, 'c4-owner-notice.js');
const upgrade = path.join(scripts, 'upgrade-request.js');

test('absent scripts retain host DM delivery and sandbox rejection', async () => {
  assert.equal(coreScript('upgrade-request.js'), null);
  let sent = 0;
  const options = {
    sandboxed: false, resolveEndpoint: () => ({ channel: 'telegram', endpoint: '123' }),
    send: () => ++sent, maxAttempts: 1,
  };
  const event = { event_id: 'legacy', text: 'hello' };
  assert.equal(await handleImOwnerNotice(event, options), 'sent');
  assert.equal(await handleImOwnerNotice(event, {
    ...options, sandboxed: true, postHost: async () => ({ status: 403 }),
  }), 'forbidden');
  assert.equal(sent, 1);
});

test('an inaccessible Core script directory never triggers the legacy host upgrader', {
  skip: process.getuid?.() === 0 && 'root can traverse a mode-000 directory',
}, async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const pm2 = path.join(home, 'pm2');
  const pm2Calls = pm2 + '.calls';
  fs.writeFileSync(pm2, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\nprintf "[]\\n"\n', { mode: 0o700 });
  const originalPath = process.env.PATH;
  const originalMode = fs.statSync(scripts).mode & 0o777;
  t.after(() => {
    fs.chmodSync(scripts, originalMode);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  fs.writeFileSync(upgrade, '');
  fs.chmodSync(scripts, 0o000);
  process.env.PATH = home;
  assert.throws(() => fs.lstatSync(upgrade), { code: 'EACCES' });

  const discovered = coreScript('upgrade-request.js');
  await checkForUpdates([], null, null, {
    sandboxed: false, runtimeDir: runtime,
    fetchFn: async () => ({ ok: true, json: async () => ({ tag_name: 'v999.0.0' }) }),
  });
  assert.equal(fs.existsSync(pm2Calls), false, 'legacy PM2 was invoked');
  assert.equal(discovered, upgrade);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[auto-upgrade]', 'v999.0.0: Core upgrade request failed'],
  ]);
});

test('Core owns notices including refresh, identity rejection and delivery failures', async () => {
  let legacy = 0;
  const count = () => { legacy++; return []; };
  const input = 'é'.repeat(32768);
  for (const sandboxed of [false, true]) {
    const options = { sandboxed, resolveEndpoint: count, postHost: count, send: count, maxAttempts: 1 };
    const send = text => handleImOwnerNotice({ event_id: 'current', text }, options);
    fs.writeFileSync(notice, `
      if (process.argv.length !== 2 || require('fs').readFileSync(0, 'utf8') !== 'é'.repeat(32768)) process.exit(1);
    `);
    assert.equal(await refreshOwnerEndpoint({ sandboxed, readRows: count }), null);
    assert.equal(await send(input), 'sent');
    assert.equal(await send(input + 'x'), 'invalid');
    assert.equal(await send('x\0y'), 'invalid');
    for (const [code, expected] of Object.entries({
      COMPONENT_IDENTITY_REQUIRED: 'forbidden', COMPONENT_IDENTITY_INVALID: 'forbidden',
      INVALID_ARGS: 'invalid', OWNER_NOTICE_SEND_FAILED: 'failed',
    })) {
      fs.writeFileSync(notice, `console.error('${code}'); process.exitCode = 1;`);
      assert.equal(await send('hello'), expected);
    }
  }
  assert.equal(legacy, 0);
});

test('Core maps the unconfirmed delivery code to unknown', async () => {
  fs.writeFileSync(notice, "console.error('OWNER_NOTICE_SEND_UNKNOWN'); process.exitCode = 1;");
  assert.equal(await sendCoreNotice(notice, 'hello'), 'unknown');
});

test('Core unconfirmed delivery is recorded without retry or replay', async () => {
  const sends = path.join(home, 'unconfirmed-sends');
  fs.writeFileSync(notice, `
    require('node:fs').appendFileSync(${JSON.stringify(sends)}, 'x');
    console.error('OWNER_NOTICE_SEND_UNKNOWN');
    process.exitCode = 1;
  `);
  const dedupFile = path.join(runtime, 'unconfirmed-notices.json');
  const dedup = createDedup({ file: dedupFile });
  const retries = [];
  const warnings = [];
  const event = { event_id: 'core-unconfirmed', text: 'hello' };
  const options = {
    dedup, maxAttempts: 3,
    setTimer: retry => retries.push(retry),
    warn: warning => warnings.push(warning),
  };

  assert.equal(await handleImOwnerNotice(event, options), 'unknown');
  assert.equal(retries.length, 0);
  assert.equal(dedup.has(event.event_id), true);
  assert.equal(await handleImOwnerNotice(event, {
    ...options, dedup: createDedup({ file: dedupFile }),
  }), 'duplicate');
  assert.equal(fs.readFileSync(sends, 'utf8'), 'x');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /event_id=core-unconfirmed status=unknown/);
});

test('a Core notice delivered before timeout is sent only once, including after dedup reload', async t => {
  const timeout = AbortSignal.timeout;
  const deadline = t.mock.method(AbortSignal, 'timeout', () => timeout(1000));
  const deliveries = path.join(home, 'notice-deliveries');
  const dedupFile = path.join(runtime, 'timeout-notices.json');
  const event = { event_id: 'core-timeout', text: 'hello' };
  const retries = [];
  const warnings = [];
  fs.writeFileSync(notice, `
    const fs = require('node:fs');
    const file = ${JSON.stringify(deliveries)};
    const first = !fs.existsSync(file);
    fs.appendFileSync(file, fs.readFileSync(0, 'utf8') + '\\n');
    if (first) setInterval(() => {}, 1000);
  `);
  const options = {
    dedup: createDedup({ file: dedupFile }),
    setTimer: retry => retries.push(retry),
    warn: warning => warnings.push(warning),
  };

  const status = await handleImOwnerNotice(event, options);
  const retryCount = retries.length;
  for (const retry of retries.splice(0)) await retry();
  const replay = await handleImOwnerNotice(event, {
    ...options, dedup: createDedup({ file: dedupFile }),
  });

  assert.equal(fs.readFileSync(deliveries, 'utf8'), 'hello\n');
  assert.equal(status, 'unknown');
  assert.equal(retryCount, 0);
  assert.equal(replay, 'duplicate');
  assert.match(warnings.join('\n'), /event_id=core-timeout status=unknown/);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments), [[90000]]);
});

test('an explicit Core notice delivery failure still retries', async () => {
  const attempts = path.join(home, 'notice-attempts');
  const retries = [];
  fs.writeFileSync(notice, `
    const fs = require('node:fs');
    const file = ${JSON.stringify(attempts)};
    const first = !fs.existsSync(file);
    fs.appendFileSync(file, 'x');
    if (first) {
      console.error('OWNER_NOTICE_SEND_FAILED');
      process.exitCode = 1;
    }
  `);
  const status = await handleImOwnerNotice({ event_id: 'core-failed', text: 'hello' }, {
    dedup: createDedup({ file: path.join(runtime, 'failed-notices.json') }),
    setTimer: retry => retries.push(retry),
  });

  assert.equal(status, 'failed');
  assert.equal(retries.length, 1);
  assert.equal(await retries[0](), 'sent');
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'xx');
});

test('Core upgrade bypasses legacy marker DMs and records only accepted requests', async () => {
  const marker = path.join(runtime, 'upgrade-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ completed: true, from: '1', to: '2' }));
  let legacy = 0;
  const count = () => { legacy++; };
  for (const sandboxed of [false, true]) {
    const runtimeDir = path.join(runtime, String(sandboxed));
    const accepted = path.join(runtimeDir, 'upgrade-notified-version');
    const check = () => checkForUpdates([], count, count, {
      sandboxed, runtimeDir, postHost: count,
      fetchFn: async () => ({ ok: true, json: async () => ({ tag_name: 'v999.0.0' }) }),
    });
    for (const output of ['bad json', '{"ok":false,"code":"AUTO_UPGRADE_DISABLED"}', '{"ok":true}']) {
      fs.writeFileSync(upgrade, `console.log('${output}'); process.exitCode = ${output === 'bad json' ? 0 : 1};`);
      await notifyUpgradeComplete([], count, count);
      await check();
      assert.equal(fs.existsSync(accepted), false);
      assert.ok(fs.existsSync(marker));
    }
    const calls = path.join(home, 'calls-' + sandboxed);
    fs.writeFileSync(upgrade, `
      if (process.argv.length !== 2) process.exit(1);
      require('fs').appendFileSync(${JSON.stringify(calls)}, 'x');
      console.log(JSON.stringify({ ok: true, name: 'openmax', phase: 'preparing', opId: 'upgrade-test' }));
    `);
    await check();
    await check();
    assert.equal(fs.readFileSync(accepted, 'utf8'), '999.0.0');
    assert.equal(fs.readFileSync(calls, 'utf8'), 'x');
  }
  assert.equal(legacy, 0);
});

test('accepted Core upgrade logs only a valid operation ID', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  for (const [index, opId] of ['upgrade-test-123', 'bad-id\n', 'x'.repeat(129), 123, undefined].entries()) {
    const runtimeDir = path.join(runtime, `diagnostics-accepted-${index}`);
    const output = { ok: true, opId, name: 'private-name', phase: 'private-phase' };
    fs.writeFileSync(upgrade, `
      console.log(${JSON.stringify(JSON.stringify(output))});
      console.error('private-stderr');
    `);
    log.mock.resetCalls();
    await checkForUpdates([], null, null, {
      sandboxed: true, runtimeDir,
      fetchFn: async () => ({ ok: true, json: async () => ({ tag_name: 'v999.0.0' }) }),
    });
    assert.equal(fs.readFileSync(path.join(runtimeDir, 'upgrade-notified-version'), 'utf8'), '999.0.0');
    const suffix = index === 0 ? ' (opId: upgrade-test-123)' : '';
    assert.deepEqual(log.mock.calls.at(-1)?.arguments, [
      '[auto-upgrade]', `v999.0.0: Core upgrade request accepted${suffix}`,
    ]);
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private-|bad-id/);
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('Core upgrade rejection logs valid codes and treats an active upgrade as informational', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const runtimeDir = path.join(runtime, 'diagnostics-rejected');
  const cases = [
    ['UPGRADE_IN_PROGRESS', 'log', 'failed (UPGRADE_IN_PROGRESS)'],
    ['AUTO_UPGRADE_DISABLED', 'log', 'disabled (AUTO_UPGRADE_DISABLED)'],
    ['COMPONENT_IDENTITY_INVALID', 'warn', 'failed (COMPONENT_IDENTITY_INVALID)'],
    ['FUTURE_ERROR_2', 'warn', 'failed (FUTURE_ERROR_2)'],
    ['BAD_CODE\n', 'warn', 'failed'],
    ['X'.repeat(65), 'warn', 'failed'],
    [123, 'warn', 'failed'],
    [undefined, 'warn', 'failed'],
  ];
  for (const [code, level, message] of cases) {
    const output = { ok: false, code, detail: 'private-detail' };
    fs.writeFileSync(upgrade, `
      console.log(${JSON.stringify(JSON.stringify(output))});
      console.error('private-stderr');
      process.exitCode = 1;
    `);
    log.mock.resetCalls();
    warn.mock.resetCalls();
    await checkForUpdates([], null, null, {
      sandboxed: true, runtimeDir,
      fetchFn: async () => ({ ok: true, json: async () => ({ tag_name: 'v999.0.0' }) }),
    });
    const requestLogs = [log, warn].flatMap(mock => mock.mock.calls
      .map(call => call.arguments[1])
      .filter(line => line.includes('Core upgrade request'))
      .map(line => [mock === log ? 'log' : 'warn', line]));
    assert.deepEqual(requestLogs, [[level, `v999.0.0: Core upgrade request ${message}`]]);
    assert.equal(fs.existsSync(path.join(runtimeDir, 'upgrade-notified-version')), false);
  }
});
