import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunApi } from './run-api.js';

function fixture(...responses) {
  const requests = [];
  const send = async (org, path, body) => {
    requests.push({ org, path, body });
    assert.ok(responses.length, 'Unexpected request');
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const api = createRunApi({
    postForOrg: send,
    putForOrg: send,
    apiPath: (path) => '/api/v1' + path,
  });
  return { api, requests };
}

const status = (value) => Object.assign(new Error('HTTP failure'), { status: value });
const continuation = { conversation_id: 'destination' };
const trigger = { conversation_id: 'source', trigger_message_id: '123' };

test('declares protocol support for the specified organization', async () => {
  const { api, requests } = fixture({});
  await api.declare('org');
  assert.deepEqual(requests, [{
    org: 'org',
    path: '/api/v1/agent-runs/capability',
    body: { protocol_version: '1.0' },
  }]);
});

test('passes both lookup and continuation requests through without rewriting IDs', async () => {
  const { api, requests } = fixture({ run_id: 'original' }, { run_id: 'continuation' });
  const continuationRequest = { ...continuation, client_run_key: 'key' };
  assert.equal(await api.resolve('org', trigger), 'original');
  assert.equal(await api.resolve('org', continuationRequest), 'continuation');
  assert.deepEqual(requests.map((request) => request.body), [trigger, continuationRequest]);
});

test('preserves errors for the persisted retry queue to handle', async () => {
  const { api, requests } = fixture(status(429));
  await assert.rejects(api.resolve('org', trigger), { status: 429 });
  assert.equal(requests.length, 1);
});

test('a successful response without a run ID has a protocol error code', async () => {
  const { api } = fixture({});
  await assert.rejects(api.resolve('org', trigger), (error) =>
    error.code === 'INVALID_RUN_RESPONSE' && error.status === undefined);
});
