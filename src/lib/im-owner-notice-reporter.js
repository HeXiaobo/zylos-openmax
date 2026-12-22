const CAP_KINDS = new Set(['agent_cap_90', 'agent_cap_100']);
const TERMINAL_ERRORS = new Set(['forbidden', 'invalid', 'unsupported']);
const PERMANENT_HTTP_ERRORS = new Set([400, 403, 404]);
const RETRY_DELAYS_MS = [30_000, 120_000];

function tracks(notice) {
  return CAP_KINDS.has(notice?.kind);
}

export function prepareImOwnerNoticeReport(notice, selfMemberId, outcome, lastFailure) {
  if (!tracks(notice) || !notice.event_id || !notice.org_id || !selfMemberId) return null;
  let status = outcome;
  let reason = '';
  if (TERMINAL_ERRORS.has(outcome)) {
    status = 'failed';
    reason = outcome;
  } else if (outcome === 'gave_up') {
    status = 'failed';
    reason = lastFailure ? `gave_up:${lastFailure}` : 'gave_up';
  } else if (outcome !== 'sent' && outcome !== 'unknown') {
    return null;
  }
  return {
    eventId: String(notice.event_id), orgId: notice.org_id, memberId: selfMemberId,
    status, reason, attempts: 0, dueAt: 0,
  };
}

export function createImOwnerNoticeReporter({
  dedup, postForOrg, apiPath, warn, now = Date.now,
  setTimer = (callback, delay) => setTimeout(callback, delay).unref(),
}) {
  const scheduled = new Set();

  function schedule(report) {
    if (scheduled.has(report.eventId)) return;
    scheduled.add(report.eventId);
    setTimer(async () => {
      const attempts = report.attempts + 1;
      let retry = null;
      try {
        await postForOrg(
          report.orgId,
          apiPath(`/agents/${encodeURIComponent(report.memberId)}/agent-notice-results`),
          { event_id: report.eventId, status: report.status, reason: report.reason },
          { timeoutMs: 20_000, quietStatuses: [400, 403, 404] },
        );
      } catch (error) {
        const delay = RETRY_DELAYS_MS[attempts - 1];
        if (delay !== undefined && !PERMANENT_HTTP_ERRORS.has(error.status)) {
          retry = { ...report, attempts, dueAt: now() + delay };
        } else {
          warn(`[im-owner-notice] result report stopped (HTTP ${error.status ?? 'unavailable'})`);
        }
      }
      scheduled.delete(report.eventId);
      if (retry) {
        dedup.updateReport(retry);
        schedule(retry);
      } else {
        dedup.removeReport(report.eventId);
      }
    }, Math.max(0, report.dueAt - now()));
  }

  return {
    prepare: prepareImOwnerNoticeReport,
    schedule,
    resume(orgs) {
      for (const report of dedup.pendingReports()) {
        if (orgs.some(org => org.org_id === report.orgId && org.self?.member_id === report.memberId)) {
          schedule(report);
        }
      }
    },
  };
}
