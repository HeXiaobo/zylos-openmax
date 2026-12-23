import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, EXIT_INTERRUPTED, EXIT_TERMINATED } from '../market/commands.js';
import { writeConfig } from '../market/config.js';
import { VALID_ENV, baseEnv, tmpHome } from '../market/test-support/helpers.js';
import { USAGE, UsageError, agentInterruptHandler, errorObject, interruptedError, main, toArgv } from './market.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'market.js');

function capture() {
  const lines = [];
  return { lines, print: (l) => lines.push(l), text: () => lines.join('\n') };
}

function spawnCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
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
  assert.deepEqual(toArgv('submit-skill', { dir: 'd', skillId: 's', baseVersionId: 'v' }), ['submit-skill', 'd', '--skill-id', 's', '--base-version', 'v']);
  assert.deepEqual(toArgv('submit-template', { file: 'm', templateId: 't', baseVersionId: 'v' }), ['submit-template', 'm', '--template-id', 't', '--base-version', 'v']);
  assert.deepEqual(toArgv('my-created', { kind: 'skill' }), ['my-created', '--kind', 'skill']);
  assert.deepEqual(toArgv('fetch-version', { skillVersion: 'v', out: 'd' }), ['fetch-version', '--skill-version', 'v', '--out', 'd']);
  assert.deepEqual(toArgv('fetch-version', { templateVersion: 'v', out: 'm' }), ['fetch-version', '--template-version', 'v', '--out', 'm']);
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

test('main passes the translated argv to the module with --json and prints its output on success', async () => {
  const calls = [];
  const out = capture();
  const err = capture();
  const env = { X: '1' };
  const run = async (argv, opts) => { calls.push({ argv, opts }); opts.print('{"ok":true}'); opts.note('progress'); return EXIT.OK; };
  const code = await main(['request-install', '{"skills":["a"],"reason":"r"}'], { env, print: out.print, printErr: err.print, run });
  assert.equal(code, EXIT.OK);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['request-install', 'a', '--reason', 'r', '--json']);
  assert.equal(calls[0].opts.env, env);
  assert.equal(out.text(), '{"ok":true}');
  assert.equal(err.text(), 'progress');
  // The JSON argument defaults to {}; "json":true is still accepted and not passed twice.
  await main(['status'], { env, print: out.print, printErr: err.print, run });
  assert.deepEqual(calls[1].argv, ['status', '--json']);
  await main(['status', '{"json":true}'], { env, print: out.print, printErr: err.print, run });
  assert.deepEqual(calls[2].argv, ['status', '--json']);
});

test('main turns a module failure into one stderr JSON error and exit 1', async () => {
  const cases = [
    [EXIT.REFUSED, '{"ok":false,"error":"mode_off","message":"sync refused: off"}', { ok: false, error: 'mode_off', message: 'sync refused: off' }],
    [EXIT.BUSY, 'plain text', { ok: false, error: 'busy', message: 'plain text' }],
    [EXIT.CONFIG, '', { ok: false, error: 'config', message: 'exit code 78' }],
    [9, 'odd', { ok: false, error: 'failed', message: 'odd' }],
  ];
  for (const [rc, printed, want] of cases) {
    const out = capture();
    const err = capture();
    const run = async (argv, opts) => { if (printed) opts.print(printed); return rc; };
    assert.equal(await main(['sync', '{}'], { env: {}, print: out.print, printErr: err.print, run }), EXIT.FAILED);
    assert.deepEqual(out.lines, []);
    assert.equal(err.lines.length, 1);
    assert.doesNotMatch(err.lines[0], /\n/, 'the error JSON is one line');
    assert.deepEqual(JSON.parse(err.text()), want);
  }
  const err = capture();
  const code = await main(['sync', '{}'], { env: {}, print: () => assert.fail('no stdout'), printErr: err.print, run: async () => { throw new Error('boom'); } });
  assert.equal(code, EXIT.FAILED);
  assert.deepEqual(JSON.parse(err.text()), { ok: false, error: 'failed', message: 'sync failed: boom' });
  // An error object from the market keeps its extra fields; a missing message falls back to the code.
  assert.deepEqual(errorObject(1, '{"ok":false,"error":"slug_taken","existing":"x"}'), { ok: false, error: 'slug_taken', existing: 'x', message: 'slug_taken' });
});

test('main passes an interrupted command through as one stderr JSON error and exit 130', async () => {
  for (const printed of ['{"ok":false,"error":"interrupted","message":"interrupted; nothing was done"}', '']) {
    const out = capture();
    const err = capture();
    const run = async (argv, opts) => { if (printed) opts.print(printed); return EXIT_INTERRUPTED; };
    assert.equal(await main(['sync', '{}'], { env: {}, print: out.print, printErr: err.print, run }), EXIT_INTERRUPTED);
    assert.deepEqual(out.lines, []);
    assert.equal(err.lines.length, 1);
    assert.doesNotMatch(err.lines[0], /\n/);
    const doc = JSON.parse(err.lines[0]);
    assert.deepEqual([doc.ok, doc.error], [false, 'interrupted']);
  }
  // SIGTERM: the module's 143 passes through with the same interrupted JSON.
  const err = capture();
  const run = async () => EXIT_TERMINATED;
  assert.equal(await main(['sync', '{}'], { env: {}, print: () => {}, printErr: err.print, run }), EXIT_TERMINATED);
  assert.deepEqual([err.lines.length, JSON.parse(err.lines[0]).error], [1, 'interrupted']);
  assert.match(USAGE, /codes: .*\binterrupted\b/);
  assert.match(USAGE, /exit 130/);
  assert.match(USAGE, /exit 143 on SIGTERM/);
});

test('Ctrl-C on an Agent Market read gives one interrupted line on stderr and exit 130', () => {
  const lines = [];
  const codes = [];
  const handler = agentInterruptHandler('search', { printErr: (l) => lines.push(l), exit: (c) => codes.push(c) });
  handler('SIGINT');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /\n/);
  assert.deepEqual(JSON.parse(lines[0]), { ok: false, error: 'interrupted', message: 'interrupted' });
  assert.deepEqual(codes, [EXIT_INTERRUPTED]);
  // SIGTERM: the same JSON, exit 143.
  handler('SIGTERM');
  assert.equal(lines[1], lines[0]);
  assert.deepEqual(codes, [EXIT_INTERRUPTED, EXIT_TERMINATED]);
});

test('Ctrl-C on an Agent Market write says the outcome is unknown and names the read command', () => {
  const lines = [];
  const codes = [];
  agentInterruptHandler('submit-skill', { printErr: (l) => lines.push(l), exit: (c) => codes.push(c) })('SIGINT');
  assert.equal(lines.length, 1);
  const doc = JSON.parse(lines[0]);
  assert.deepEqual([doc.ok, doc.error], [false, 'interrupted']);
  assert.match(doc.message, /outcome is unknown/);
  assert.match(doc.message, /\bsubmissions\b/);
  assert.deepEqual(codes, [EXIT_INTERRUPTED]);
  assert.match(interruptedError('request-install').message, /\binstall-requests\b/);
});

test('main installs the interrupt handler only around an Agent Market command and removes it after', async () => {
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const seen = [];
  const run = async () => { seen.push([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]); return EXIT.OK; };
  await main(['search', '{}'], { env: {}, print: () => {}, printErr: () => {}, run });
  await main(['sync', '{}'], { env: {}, print: () => {}, printErr: () => {}, run });
  assert.deepEqual(seen, [[before[0] + 1, before[1] + 1], before]);
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before);
});

test('main reports bad input as a usage error on stderr, exit 1, without calling the module', async () => {
  const run = async () => assert.fail('module must not run');
  for (const argv of [[], ['nosuch', '{}'], ['status', 'not json'], ['status', '{}', 'extra'], ['disable', '{}'], ['start', '{}']]) {
    const out = capture();
    const err = capture();
    assert.equal(await main(argv, { env: {}, print: out.print, printErr: err.print, run }), EXIT.FAILED, argv.join(' '));
    assert.deepEqual(out.lines, []);
    const doc = JSON.parse(err.text());
    assert.deepEqual([doc.ok, doc.error], [false, 'usage'], argv.join(' '));
    assert.match(doc.usage, /usage: node src\/cli\/market\.js/);
  }
  const out = capture();
  assert.equal(await main(['--help'], { env: {}, print: out.print, run }), EXIT.OK);
  assert.equal(out.text(), USAGE);
});

test('end to end: status prints JSON; configuration and usage errors exit 1 with a stderr JSON error', async () => {
  const none = await spawnCli(['status', '{}'], baseEnv(path.join(tmpHome(), 'd')));
  assert.equal(none.code, EXIT.FAILED);
  assert.equal(none.stdout, '');
  const cfg = JSON.parse(none.stderr);
  assert.deepEqual([cfg.ok, cfg.error], [false, 'config']);
  assert.match(cfg.message, /configuration error/);

  const dataDir = path.join(tmpHome(), 'd');
  writeConfig(VALID_ENV, dataDir);
  const ok = await spawnCli(['status', '{}'], baseEnv(dataDir));
  assert.equal(ok.code, EXIT.OK, ok.stderr);
  const st = JSON.parse(ok.stdout);
  assert.equal(st.mode, 'auto');
  assert.ok('service' in st);

  const usage = await spawnCli(['status', '{"bogus":1}'], baseEnv(dataDir));
  assert.equal(usage.code, EXIT.FAILED);
  assert.equal(usage.stdout, '');
  assert.match(JSON.parse(usage.stderr).message, /unknown field for status: bogus/);
});
