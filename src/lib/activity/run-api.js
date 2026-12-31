const REQUEST_TIMEOUT_MS = 10_000;

export function createRunApi({ postForOrg, putForOrg, apiPath }) {
  return {
    async declare(orgId) {
      await putForOrg(orgId, apiPath('/agent-runs/capability'), { protocol_version: '1.0' }, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        quietStatuses: [404],
      });
    },

    async resolve(orgId, body) {
      const result = await postForOrg(orgId, apiPath('/agent-runs'), body, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        quietStatuses: [404],
      });
      if (typeof result?.run_id !== 'string' || !result.run_id) {
        throw Object.assign(new Error('Run response is missing run_id'), { code: 'INVALID_RUN_RESPONSE' });
      }
      return result.run_id;
    },

    async report(orgId, events) {
      return postForOrg(orgId, apiPath('/agent-events'), { events }, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        quietStatuses: [404],
      });
    },
  };
}
