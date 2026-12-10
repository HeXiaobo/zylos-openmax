import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import {
  childEnv, createMarketSupervisor, hasSelfMemberId, EXIT_CONFIG, EXIT_GUARDED, IPC_SYNC, IPC_SYNC_DONE, MarketNotRunningError,
} from './market-supervisor.js';

let pidSeq = 1000;
function fakeChild() {
  const c = new EventEmitter();
  c.pid = ++pidSeq;
  c.connected = true;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.sent = [];
  c.kills = [];
  c.send = (m) => c.sent.push(m);
  c.kill = (sig) => c.kills.push(sig);
  c.exit = (code, signal = null) => { c.connected = false; c.emit('exit', code, signal); };
  return c;
}

function fakeTimers() {
  let t = 0;
  const timers = new Set();
  return {
    now: () => t,
    setTimer(fn, ms) { const h = { fn, at: t + ms }; timers.add(h); return h; },
    clearTimer(h) { timers.delete(h); },
    advance(ms) {
      t += ms;
      for (const h of [...timers].sort((a, b) => a.at - b.at)) {
        if (h.at <= t && timers.has(h)) { timers.delete(h); h.fn(); }
      }
    },
    pending: () => timers.size,
  };
}

function setup(opts = {}) {
  const children = [];
  const forks = [];
  const logs = [];
  const warns = [];
  const clock = fakeTimers();
  const sup = createMarketSupervisor({
    fork: (p, args, o) => {
      forks.push({ p, args, o });
      if (opts.forkThrows) throw new Error('boom');
      const c = fakeChild();
      children.push(c);
      return c;
    },
    modulePath: '/x/main.js',
    env: { HOME: '/h', COCO_API_KEY: 'k', GITHUB_TOKEN: 't', ZYLOS_DIR: '/z' },
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...opts.sup,
  });
  return { sup, children, forks, logs, warns, clock };
}

test('childEnv drops credentials', () => {
  assert.deepEqual(childEnv({ HOME: '/h', COCO_X: '1', OPENAI_API_KEY: '2', GH_TOKEN: '3', DB_PASSWORD: '4', ZYLOS_DIR: '/z' }), { HOME: '/h', ZYLOS_DIR: '/z' });
});

test('start forks the module with ipc and a scrubbed env', () => {
  const { sup, forks } = setup();
  sup.start();
  sup.start(); // second start is a no-op while running
  assert.equal(forks.length, 1);
  assert.equal(forks[0].p, '/x/main.js');
  assert.deepEqual(forks[0].o.stdio, ['ignore', 'pipe', 'pipe', 'ipc']);
  assert.deepEqual(forks[0].o.env, { HOME: '/h', ZYLOS_DIR: '/z', OPENMAX_MARKET_SUPERVISED: '1' });
  assert.equal(sup.status().state, 'running');
});

test('child output lines are logged with a prefix', () => {
  const { sup, children, logs, warns } = setup();
  sup.start();
  children[0].stdout.emit('data', 'a line\npart');
  children[0].stdout.emit('data', 'ial\n');
  children[0].stderr.emit('data', 'oops\n');
  assert.ok(logs.includes('[market] a line'));
  assert.ok(logs.includes('[market] partial'));
  assert.ok(warns.includes('[market] oops'));
});

test('crash restarts after the delay', () => {
  const { sup, children, forks, clock } = setup();
  sup.start();
  children[0].exit(1);
  assert.equal(sup.status().state, 'waiting-restart');
  clock.advance(4999);
  assert.equal(forks.length, 1);
  clock.advance(1);
  assert.equal(forks.length, 2);
  assert.equal(sup.status().state, 'running');
});

test('EXIT_CONFIG does not restart', () => {
  const { sup, children, forks, clock } = setup();
  sup.start();
  children[0].exit(EXIT_CONFIG);
  clock.advance(60_000);
  assert.equal(forks.length, 1);
  assert.equal(sup.status().state, 'config-error');
});

test('retryConfig starts the module again after EXIT_CONFIG (#359 R1 P2)', () => {
  const { sup, children, forks } = setup();
  assert.equal(sup.retryConfig('x'), false); // idle: no-op
  sup.start();
  children[0].exit(EXIT_CONFIG);
  assert.equal(sup.status().state, 'config-error');
  assert.equal(sup.retryConfig('self.member_id was written back'), true);
  assert.equal(forks.length, 2);
  assert.equal(sup.status().state, 'running');
  assert.equal(sup.retryConfig('again'), false); // running child: no new fork
  assert.equal(forks.length, 2);
});

test('retryConfig while the child runs makes a following EXIT_CONFIG respawn once', () => {
  const { sup, children, forks, clock } = setup();
  sup.start();
  sup.retryConfig('self.member_id was written back');
  children[0].exit(EXIT_CONFIG);
  assert.equal(forks.length, 2);
  assert.equal(sup.status().state, 'running');
  // The flag is consumed: a second configuration error stays down.
  children[1].exit(EXIT_CONFIG);
  clock.advance(60_000);
  assert.equal(forks.length, 2);
  assert.equal(sup.status().state, 'config-error');
});

test('retryConfig is a no-op after stop', async () => {
  const { sup, children, forks } = setup();
  sup.start();
  const stopped = sup.stop();
  children[0].exit(null, 'SIGTERM');
  await stopped;
  assert.equal(sup.retryConfig('x'), false);
  assert.equal(forks.length, 1);
});

test('EXIT_GUARDED re-checks after guardRecheckMs and never counts as unstable', () => {
  const { sup, children, forks, clock, logs } = setup({ sup: { guardRecheckMs: 600_000, maxRestarts: 2 } });
  sup.start();
  for (let i = 0; i < 5; i++) {
    children[i].exit(EXIT_GUARDED);
    assert.equal(sup.status().state, 'guarded');
    clock.advance(599_999);
    assert.equal(forks.length, i + 1);
    clock.advance(1);
    assert.equal(forks.length, i + 2);
  }
  assert.equal(sup.status().state, 'running');
  assert.ok(logs.some((m) => /standalone-client guard; re-checking in 600 s/.test(m)));
});

test('stop while guarded cancels the re-check', async () => {
  const { sup, children, forks, clock } = setup({ sup: { guardRecheckMs: 1000 } });
  sup.start();
  children[0].exit(EXIT_GUARDED);
  await sup.stop();
  clock.advance(5000);
  assert.equal(forks.length, 1);
});

test('gives up after maxRestarts unstable crashes; a stable run resets the count', () => {
  const { sup, children, forks, clock } = setup({ sup: { maxRestarts: 3 } });
  sup.start();
  // one stable run first
  clock.advance(120_000);
  children.at(-1).exit(1);
  clock.advance(5000);
  for (let i = 0; i < 3; i++) {
    clock.advance(100);
    children.at(-1).exit(1);
    clock.advance(5000);
  }
  assert.equal(forks.length, 5); // initial + 1 after stable crash + 3 after unstable crashes
  children.at(-1).exit(1);
  clock.advance(10_000);
  assert.equal(forks.length, 5);
  assert.equal(sup.status().state, 'gave-up');
});

test('fork failure is only logged', () => {
  const { sup, warns } = setup({ forkThrows: true });
  assert.doesNotThrow(() => sup.start());
  assert.equal(sup.status().state, 'gave-up');
  assert.ok(warns.some((w) => w.includes('fork failed: boom')));
});

test('stop sends SIGTERM and resolves on exit without restarting', async () => {
  const { sup, children, forks, clock } = setup();
  sup.start();
  const p = sup.stop();
  assert.deepEqual(children[0].kills, ['SIGTERM']);
  children[0].exit(0);
  await p;
  clock.advance(60_000);
  assert.equal(forks.length, 1);
  assert.equal(sup.status().state, 'stopped');
});

test('stop escalates to SIGKILL after the grace period', async () => {
  const { sup, children, clock } = setup();
  sup.start();
  const p = sup.stop();
  clock.advance(2999);
  assert.deepEqual(children[0].kills, ['SIGTERM']);
  clock.advance(1);
  assert.deepEqual(children[0].kills, ['SIGTERM', 'SIGKILL']);
  children[0].exit(null, 'SIGKILL');
  await p;
});

test('stop during the restart wait cancels the restart', async () => {
  const { sup, children, forks, clock } = setup();
  sup.start();
  children[0].exit(1);
  await sup.stop();
  clock.advance(60_000);
  assert.equal(forks.length, 1);
});

test('requestSync round trip over IPC', async () => {
  const { sup, children } = setup();
  sup.start();
  const p = sup.requestSync();
  const m = children[0].sent[0];
  assert.equal(m.type, IPC_SYNC);
  children[0].emit('message', { type: IPC_SYNC_DONE, id: m.id, ok: true });
  assert.deepEqual(await p, { ok: true });
});

test('requestSync reports a failed round', async () => {
  const { sup, children } = setup();
  sup.start();
  const p = sup.requestSync();
  children[0].emit('message', { type: IPC_SYNC_DONE, id: children[0].sent[0].id, ok: false, error: 'bad' });
  await assert.rejects(p, /bad/);
});

test('requestSync rejects when not running, on timeout, and on child exit', async () => {
  const { sup, children, clock } = setup();
  await assert.rejects(sup.requestSync(), MarketNotRunningError);
  sup.start();
  const t = sup.requestSync({ timeoutMs: 1000 });
  clock.advance(1000);
  await assert.rejects(t, /timed out/);
  const e = sup.requestSync();
  children[0].exit(1);
  await assert.rejects(e, MarketNotRunningError);
});

test('hasSelfMemberId: true only when an enabled org has a non-empty self.member_id', () => {
  const org = (extra) => ({ org_id: 'o-1', ...extra });
  assert.equal(hasSelfMemberId(undefined), false);
  assert.equal(hasSelfMemberId({}), false);
  assert.equal(hasSelfMemberId({ orgs: { a: org() } }), false);
  assert.equal(hasSelfMemberId({ orgs: { a: org({ self: { member_id: '' } }) } }), false);
  assert.equal(hasSelfMemberId({ orgs: { a: org({ self: { member_id: '  ' } }) } }), false);
  // Disabled orgs are not read by the module, so they do not count (#359 R3 P3-3).
  assert.equal(hasSelfMemberId({ orgs: { a: org({ enabled: false, self: { member_id: 'm-1' } }) } }), false);
  // An entry without org_id uses its key as the org id in the module (openmax-config.js), so it counts (#359 R4 P3-1).
  assert.equal(hasSelfMemberId({ orgs: { 'o-1': { self: { member_id: 'm-1' } } } }), true);
  assert.equal(hasSelfMemberId({ orgs: { 'o-1': { self: { member_id: '' } } } }), false);
  assert.equal(hasSelfMemberId({ orgs: { a: org({ self: { member_id: '' } }), b: org({ self: { member_id: 'm-1' } }) } }), true);
});

// Wiring in src/comm-bridge.js (#359 R2 P3-2): the in-process write-back
// listener and the config watcher (write-back from another process) both
// call retryConfig. Removing either line must fail a test.
test('comm-bridge wires retryConfig to the member_id write-back and the config watcher', () => {
  const src = fs.readFileSync(new URL('../comm-bridge.js', import.meta.url), 'utf8');
  // Anchored to the start of the line, so a commented-out call fails too (#359 R3 P3-2).
  assert.match(src, /^onMemberIdWriteBack\(\(\) => marketSupervisor\.retryConfig\(/m);
  const watcher = src.slice(src.indexOf('watchConfig((next) => {'));
  assert.ok(watcher.length > 0 && src.includes('watchConfig((next) => {'), 'watchConfig callback present');
  const body = watcher.slice(0, watcher.indexOf('\n});'));
  assert.match(body, /^ {2}if \(hasSelfMemberId\(next\)\) marketSupervisor\.retryConfig\(/m);
});
