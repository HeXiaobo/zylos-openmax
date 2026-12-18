import assert from 'node:assert/strict';
import test from 'node:test';
import { createGroupEventsReader, eventsPath } from './group-events.js';
import { SESSION_EVENTS_READ_TIMEOUT_MS } from './constants.js';

const G = 'openmax:group-01a259c5:topic-01a28731';

const row = (extra = {}) => ({
  id: 'e1', event_seq: 10, timestamp: '2026-12-18T07:03:13.622Z', runtime: 'claude', session_id: 's', session_group: G,
  run_id: 'r', event_type: 'pre_tool_use', category: 'tool', summary: 'Bash: x', duration_ms: null,
  metadata: { tool_name: 'Bash' }, source: 'core-log', confidence: 'actual', activity: null, ...extra,
});

function reader(answer) {
  const calls = [];
  const dashboard = {
    async get(port, pathname, opts) {
      calls.push({ port, pathname, opts });
      if (typeof answer === 'function') return answer();
      if (answer === null) return null;
      const { status, body } = answer;
      return { ok: status === 200, status, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) };
    },
  };
  return { read: createGroupEventsReader({ dashboard, port: () => 4567 }), calls };
}

test('eventsPath: the group is encoded; level, filter=all, limit=100; a cursor reads after it by default', () => {
  assert.equal(eventsPath(G), `/api/groups/${encodeURIComponent(G)}/events?level=plain&filter=all&limit=100`);
  assert.equal(eventsPath(G, { level: 'technical', cursor: 'c+/=' }),
    `/api/groups/${encodeURIComponent(G)}/events?level=technical&filter=all&limit=100&cursor=c%2B%2F%3D&direction=after`);
  assert.match(eventsPath(G, { cursor: 'x', direction: 'before' }), /direction=before$/);
  assert.match(eventsPath(G, { limit: 20 }), /&limit=20$/, 'a start read asks for a small page');
});

test('a page of the group\'s own events is returned with its cursors; the read, body included, has its own 20 s deadline', async () => {
  const { read, calls } = reader({ status: 200, body: { items: [row()], nextCursor: 'n', afterCursor: 'a' } });
  const res = await read(G, { level: 'plain' });
  assert.deepEqual(res, { ok: true, items: [row()], nextCursor: 'n', afterCursor: 'a' });
  assert.equal(calls[0].port, 4567);
  assert.equal(SESSION_EVENTS_READ_TIMEOUT_MS, 20_000);
  assert.deepEqual(calls[0].opts, { readBody: true, timeoutMs: SESSION_EVENTS_READ_TIMEOUT_MS },
    'longer than the client default (5 s), for this call only');
  const tech = reader({ status: 200, body: { items: [(({ activity, ...r }) => r)(row({ event_type: 'deliver' }))], nextCursor: null, afterCursor: 'a' } });
  assert.equal((await tech.read(G, { level: 'technical' })).ok, true, 'technical rows carry no activity');
});

test('every answer that is not a page of this group\'s events is a failure (fail closed)', async () => {
  const cases = [
    [{ status: 400, body: { error: { code: 'invalid_cursor' } } }, 'invalid_cursor'],
    [{ status: 400, body: { error: 'invalid_cursor' } }, 'invalid_cursor'],
    [{ status: 400, body: { error: { code: 'invalid_parameter' } } }, 'http_400'],
    [{ status: 401, body: {} }, 'forbidden'],
    [{ status: 403, body: { error: { code: 'API_NOT_ALLOWED' } } }, 'forbidden'],
    [{ status: 404, body: 'not json' }, 'not_found'],
    [{ status: 500, body: {} }, 'http_500'],
    [{ status: 503, body: { error: { code: 'unavailable' } } }, 'http_503'],
    [{ status: 200, body: 'not json' }, 'unknown_shape'],
    [{ status: 200, body: { rows: [] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row()], afterCursor: 7 } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ session_group: 'openmax:group-other' })] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ session_group: null })] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [(({ activity, ...r }) => r)(row())] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ activity: 'tool' })] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ event_seq: '10' })] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ id: 5 })] } }, 'unknown_shape'],
    [{ status: 200, body: { items: [row({ metadata: '{"a":1}' })] } }, 'unknown_shape'],
    [null, 'forbidden'],
    [() => { throw new Error('ECONNREFUSED'); }, 'unreachable'],
    [() => { throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); }, 'timeout'],
    [() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, 'timeout'],
  ];
  // Core's refusal code is passed on: only API_NOT_ALLOWED (no grant) asks the owner for it.
  for (const code of ['API_NOT_ALLOWED', 'CROSS_CHANNEL_FORBIDDEN']) {
    const { read } = reader({ status: 403, body: { ok: false, error: { code, message: 'x' } } });
    assert.deepEqual(await read(G, { level: 'plain' }), { ok: false, reason: 'forbidden', status: 403, code });
  }
  for (const [answer, reason] of cases) {
    const { read } = reader(answer);
    const res = await read(G, { level: 'plain' });
    assert.equal(res.ok, false, JSON.stringify(answer));
    assert.equal(res.reason, reason, JSON.stringify(answer));
  }
});
