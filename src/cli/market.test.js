import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../market/commands.js';
import { writeConfig } from '../market/config.js';
import { VALID_ENV, baseEnv, tmpHome } from '../market/test-support/helpers.js';
import { USAGE, UsageError, main, toArgv } from './market.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'market.js');

function capture() {
  const lines = [];
  return { lines, print: (l) => lines.push(l), text: () => lines.join('\n') };
}

function spawnCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', () => {});
    child.on('exit', (code) => resolve({ code, stdout }));
  });
}

test('toArgv maps positional fields', () => {
  assert.deepEqual(toArgv('status', {}), ['status']);
  assert.deepEqual(toArgv('disable', { slug: 'demo' }), ['disable', 'demo']);
  assert.deepEqual(toArgv('submit-skill', { dir: '/tmp/s' }), ['submit-skill', '/tmp/s']);
  assert.deepEqual(toArgv('submit-template', { file: 'm.json' }), ['submit-template', 'm.json']);
  assert.deepEqual(toArgv('search', { words: 'pdf export' }), ['search', 'pdf export']);
  assert.deepEqual(toArgv('search', {}), ['search']);
  assert.deepEqual(toArgv('search', { words: '  ' }), ['search']);
  assert.deepEqual(toArgv('request-install', { skills: 'a' }), ['request-install', 'a']);
  assert.deepEqual(toArgv('request-install', { skills: ['a', 'b'] }), ['request-install', 'a', 'b']);
  assert.deepEqual(toArgv('confirm-install', { proposalId: 'p1', choices: ['1', '3'] }), ['confirm-install', 'p1', '1', '3']);
  assert.deepEqual(toArgv('confirm-install', { proposalId: 'p1', choices: 'all' }), ['confirm-install', 'p1', 'all']);
  assert.deepEqual(toArgv('decline-install', { proposalId: 'p1' }), ['decline-install', 'p1']);
});

test('toArgv maps flags, value fields and reasons', () => {
  assert.deepEqual(toArgv('status', { json: true }), ['status', '--json']);
  assert.deepEqual(toArgv('status', { json: false }), ['status']);
  assert.deepEqual(toArgv('sync', { wait: 5 }), ['sync', '--wait', '5']);
  assert.deepEqual(
    toArgv('submit-skill', { dir: 'd', dryRun: true, personal: true, changelog: 'c', categoryId: 'x', name: 'n', description: 'd', i18n: 'i.json', org: 'o' }),
    ['submit-skill', 'd', '--dry-run', '--personal', '--changelog', 'c', '--category-id', 'x', '--name', 'n', '--description', 'd', '--i18n', 'i.json', '--org', 'o'],
  );
  assert.deepEqual(toArgv('submit-template', { file: 'm', iconPreset: 'p', examples: 'e' }), ['submit-template', 'm', '--icon-preset', 'p', '--examples', 'e']);
  assert.deepEqual(toArgv('search', { words: 'x', categoryId: 'c', limit: 10 }), ['search', 'x', '--category-id', 'c', '--limit', '10']);
  assert.deepEqual(toArgv('install-requests', { state: 'pending' }), ['install-requests', '--state', 'pending']);
  assert.deepEqual(toArgv('request-install', { skills: ['a'], reason: 'why' }), ['request-install', 'a', '--reason', 'why']);
  assert.deepEqual(toArgv('request-install', { skills: ['a', 'b'], reason: ['r1', 'r2'] }), ['request-install', 'a', 'b', '--reason', 'r1', '--reason', 'r2']);
  assert.deepEqual(
    toArgv('confirm-install', { proposalId: 'p', choices: 'all', channel: 'lark', channelDetail: 'dm', ownerMessageId: 'm1', ownerMessageText: 'ok' }),
    ['confirm-install', 'p', 'all', '--channel', 'lark', '--channel-detail', 'dm', '--owner-message-id', 'm1', '--owner-message-text', 'ok'],
  );
  assert.deepEqual(toArgv('decline-install', { proposalId: 'p', ownerMessageTextStdin: true }), ['decline-install', 'p', '--owner-message-text-stdin']);
  assert.deepEqual(toArgv('decline-install', { proposalId: 'p', ownerMessageFile: 'f.txt' }), ['decline-install', 'p', '--owner-message-file', 'f.txt']);
});

test('toArgv refuses unknown commands, unknown fields and wrong types', () => {
  const bad = [
    ['start', {}], ['nosuch', {}], [undefined, {}],
    ['status', null], ['status', []], ['status', 'x'],
    ['status', { bogus: 1 }], ['disable', {}], ['disable', { slug: '' }], ['disable', { slug: 3 }],
    ['disable', { slug: ['a'] }], ['request-install', { skills: [] }], ['request-install', { skills: ['a', ''] }],
    ['search', { words: 3 }], ['status', { json: 'yes' }], ['sync', { wait: {} }],
    ['request-install', { skills: ['a'], reason: [] }], ['confirm-install', { proposalId: 'p' }],
  ];
  for (const [cmd, params] of bad) {
    assert.throws(() => toArgv(cmd, params), UsageError, `${cmd} ${JSON.stringify(params)}`);
  }
});

test('main passes the translated argv to the module', async () => {
  const calls = [];
  const out = capture();
  const env = { X: '1' };
  const run = async (argv, opts) => { calls.push({ argv, opts }); return 7; };
  const code = await main(['request-install', '{"skills":["a"],"reason":"r"}'], { env, print: out.print, run });
  assert.equal(code, 7);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['request-install', 'a', '--reason', 'r']);
  assert.equal(calls[0].opts.env, env);
  assert.equal(calls[0].opts.print, out.print);
  // The JSON argument defaults to {}.
  await main(['status'], { env, print: out.print, run });
  assert.deepEqual(calls[1].argv, ['status']);
});

test('main prints usage and exits 2 on bad input without calling the module', async () => {
  const run = async () => assert.fail('module must not run');
  for (const argv of [[], ['nosuch', '{}'], ['status', 'not json'], ['status', '{}', 'extra'], ['disable', '{}'], ['start', '{}']]) {
    const out = capture();
    assert.equal(await main(argv, { env: {}, print: out.print, run }), EXIT.USAGE, argv.join(' '));
    assert.match(out.text(), /usage: node src\/cli\/market\.js/);
  }
  const out = capture();
  assert.equal(await main(['--help'], { env: {}, print: out.print, run }), EXIT.OK);
  assert.equal(out.text(), USAGE);
});

test('end to end: status runs the module and configuration errors exit 78', async () => {
  const none = await spawnCli(['status', '{}'], baseEnv(path.join(tmpHome(), 'd')));
  assert.equal(none.code, EXIT.CONFIG);
  assert.match(none.stdout, /configuration error/);

  const dataDir = path.join(tmpHome(), 'd');
  writeConfig(VALID_ENV, dataDir);
  const ok = await spawnCli(['status', '{}'], baseEnv(dataDir));
  assert.equal(ok.code, EXIT.OK, ok.stdout);
  assert.match(ok.stdout, /^mode: auto/m);
  assert.match(ok.stdout, /^service: /m);

  const usage = await spawnCli(['status', '{"bogus":1}'], baseEnv(dataDir));
  assert.equal(usage.code, EXIT.USAGE);
  assert.match(usage.stdout, /unknown field for status: bogus/);
});
