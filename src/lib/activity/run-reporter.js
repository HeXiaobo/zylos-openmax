import { randomUUID } from 'node:crypto';
import { RUN_FILE_RETENTION_MS } from './constants.js';

const BATCH_DELAY = 300;
const MAX_RETRY = 60_000;
const TERMINAL_REJECTIONS = new Set(['run_closed', 'event_rejected', 'run_not_found']);

export function createRunReporter({ api, runs, persist, now, warn, onUnsupported, redeclare }) {
  const organizations = new Map();
  const resolutionTimers = new Map();

  function organization(id) {
    if (!organizations.has(id)) organizations.set(id, { online: false, timer: null, sending: false, retry: 1000 });
    return organizations.get(id);
  }

  function pending(run) {
    return run.backend_run_id && !run.backend_run_failed && !run.backend_run_stopped && run.outbox?.length;
  }

  function schedule(orgId, wait = BATCH_DELAY) {
    const org = organization(orgId);
    if (!org.online || org.timer || org.sending || ![...runs()].some((r) => r.org_id === orgId && pending(r))) return;
    org.timer = setTimeout(() => {
      org.timer = null;
      void flush(orgId, org);
    }, wait);
    org.timer.unref();
  }

  function stopRun(run) {
    run.outbox = [];
    run.backend_run_stopped = true;
    if (run.backend_run_pending) {
      delete run.backend_run_pending;
      run.backend_run_failed = true;
    }
    cancelResolution(run);
    persist(run);
  }

  function collect(orgId) {
    const batches = [];
    let count = 0;
    let bytes = 0;
    for (const run of runs()) {
      if (run.org_id !== orgId || !pending(run)) continue;
      const events = [];
      let next = (run.acked ?? 0) + 1;
      for (const entry of run.outbox) {
        if (entry.run_seq !== next) break;
        const event = { run_id: run.backend_run_id, ...entry };
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (count === 200 || bytes + size > 900 * 1024) break;
        events.push(event);
        bytes += size;
        count += 1;
        next += 1;
      }
      if (events.length) batches.push({ run, events });
      if (count === 200 || batches.length === 50) break;
    }
    return batches;
  }

  function applyResponse(batches, response) {
    let progressed = false;
    for (const { run } of batches) {
      const id = run.backend_run_id;
      const rejected = (Array.isArray(response?.rejected) ? response.rejected : []).filter((entry) => entry.run_id === id);
      for (const entry of rejected) warn(`[run-events] event ${entry.run_seq} rejected: ${entry.reason}`);
      if (rejected.some((entry) => TERMINAL_REJECTIONS.has(entry.reason))) {
        stopRun(run);
        progressed = true;
        continue;
      }
      const ack = response?.acked?.[id];
      if (Number.isSafeInteger(ack)) run.acked = Math.max(run.acked ?? 0, ack);
      const rejectedSeq = new Set(rejected.map((entry) => entry.run_seq));
      const previousSize = run.outbox.length;
      run.outbox = run.outbox.filter((entry) => entry.run_seq > (run.acked ?? 0) && !rejectedSeq.has(entry.run_seq));
      progressed ||= run.outbox.length < previousSize;
      persist(run);
    }
    return progressed;
  }

  async function report(orgId, batches, split = true) {
    try {
      return applyResponse(batches, await api.report(orgId, batches.flatMap(({ events }) => events)));
    } catch (error) {
      if (error.status !== 400 && error.status !== 422) throw error;
      warn(`[run-events] batch rejected with HTTP ${error.status}`);
      if (!split) {
        stopRun(batches[0].run);
        return true;
      }
      let progressed = false;
      for (const batch of batches) {
        const result = await report(orgId, [batch], false);
        progressed ||= result;
      }
      return progressed;
    }
  }

  async function flush(orgId, org) {
    const batches = collect(orgId);
    if (!batches.length) return;
    org.sending = true;
    let wait = BATCH_DELAY;
    try {
      if (batches.some(({ run }) => persist(run) === false)) {
        throw new Error('Could not persist run before reporting');
      }
      if (await report(orgId, batches)) {
        org.retry = 1000;
      } else {
        wait = org.retry;
        org.retry = Math.min(org.retry * 2, MAX_RETRY);
      }
    } catch (error) {
      if (error.status === 404) {
        stopOrg(orgId);
        onUnsupported(orgId);
      } else {
        wait = Math.max(org.retry, error.status === 429 ? error.retryAfterMs ?? 0 : 0);
        org.retry = Math.min(org.retry * 2, MAX_RETRY);
        warn(`[run-events] reporting failed: ${error.status ?? error.code ?? 'network error'}`);
      }
    } finally {
      org.sending = false;
      schedule(orgId, wait);
    }
  }

  function append(run, event) {
    const runSeq = run.next_seq ?? 1;
    run.next_seq = runSeq + 1;
    (run.outbox ??= []).push({ run_seq: runSeq, event });
  }

  function enqueue(run, events) {
    if (run.backend_run_failed || run.backend_run_stopped || run.backend_run_finished) return;
    for (const event of events) append(run, event);
    persist(run);
    release(run);
    schedule(run.org_id);
  }

  function cancelResolution(run) {
    clearTimeout(resolutionTimers.get(run));
    resolutionTimers.delete(run);
  }

  function failResolution(run) {
    run.backend_run_failed = true;
    run.outbox = [];
    delete run.backend_run_pending;
    persist(run);
  }

  function stopOrg(orgId) {
    for (const run of runs()) {
      if (run.org_id === orgId && run.reporting_mode === 'events' && !run.backend_run_stopped) stopRun(run);
    }
  }

  function scheduleResolution(run, wait = 0) {
    if (!organization(run.org_id).online || run._resolving || !run.backend_run_pending || resolutionTimers.has(run)) return;
    const timer = setTimeout(() => {
      resolutionTimers.delete(run);
      void resolve(run);
    }, wait);
    resolutionTimers.set(run, timer);
    timer.unref();
  }

  function prepareResolution(run, trigger) {
    if (trigger) {
      run.backend_run_pending = trigger;
    } else {
      run.client_run_key ??= randomUUID();
      run.backend_run_pending = {
        conversation_id: run.reply_conversation_id || run.conversation_id,
        client_run_key: run.client_run_key,
      };
    }
    persist(run);
    scheduleResolution(run);
  }

  async function resolve(run) {
    const request = run.backend_run_pending;
    if (!request || run._dropped) return;
    if (now() - run.created_at >= RUN_FILE_RETENTION_MS) {
      failResolution(run);
      return;
    }
    const isLookup = request.trigger_message_id != null;
    const orgId = run.org_id;
    run._resolving = true;
    let wait = 0;
    try {
      if (persist(run) === false) throw new Error('Could not persist pending run request');
      const id = await api.resolve(orgId, request);
      if (!run.backend_run_pending || run._dropped) return;
      run.backend_run_conversation_id = request.conversation_id;
      run.backend_run_id = id;
      delete run.backend_run_pending;
      for (const { event } of run.outbox ?? []) bindEvent(run, event);
      persist(run);
      schedule(orgId);
    } catch (error) {
      if (!run.backend_run_pending || run._dropped) return;
      if (error.code === 'INVALID_RUN_RESPONSE') {
        warn('[run-events] successful run response is missing run_id');
      }
      if (error.status === 404 && isLookup) {
        if (run._allowBackendCreation === false || run.backend_lookup_only) failResolution(run);
        else if (run._allowBackendCreation === true || run.state !== 'created') prepareResolution(run);
        else run._lookupMiss = true;
      } else if (error.status === 404 && !isLookup) {
        onUnsupported(orgId);
        wait = run._resolveBackoff ?? 1000;
        run._resolveBackoff = Math.min(wait * 2, MAX_RETRY);
      } else if (error.status === 422 && !isLookup) {
        warn('[run-events] continuation request rejected with HTTP 422');
        failResolution(run);
      } else if (error.status === 409 && !isLookup
        && (error.body?.error?.code ?? error.body?.code) === 'run_capability_not_declared') {
        if (!run._redeclarationAttempted) {
          run._redeclarationAttempted = true;
          if (!(await redeclare(orgId))) failResolution(run);
        } else {
          failResolution(run);
        }
      } else {
        const backoff = run._resolveBackoff ?? 1000;
        wait = Math.max(backoff, error.status === 429 ? error.retryAfterMs ?? 0 : 0);
        run._resolveBackoff = Math.min(backoff * 2, MAX_RETRY);
      }
    } finally {
      run._resolving = false;
      if (!run._lookupMiss) scheduleResolution(run, wait);
    }
  }

  function bindEvent(run, event) {
    if (run.backend_run_id && (event.type === 'RUN_STARTED' || event.type === 'RUN_FINISHED')) {
      event.runId = run.backend_run_id;
      event.threadId = run.backend_run_conversation_id;
    }
    return event;
  }

  function release(run, { terminal = false } = {}) {
    // Attribution enters thinking before deciding whether to hold the continuation.
    if (!terminal && (run._holdUntil === undefined || run._holdUntil > now())) return;
    if (!run.continues || run._released || run.backend_run_pending || run.backend_run_id || run.backend_run_failed || run.backend_run_stopped
      || !run.outbox?.length) return;
    run._released = true;
    prepareResolution(run);
  }

  return {
    prepareResolution,
    cancelResolution,
    stopOrg,
    confirmDelivery(run, allowed) {
      run._allowBackendCreation = allowed;
      if (!allowed) {
        run.backend_lookup_only = true;
        persist(run);
      }
      if (run._lookupMiss && !run.backend_run_stopped) {
        run._lookupMiss = false;
        if (allowed) prepareResolution(run);
        else failResolution(run);
      }
    },
    open(orgId) {
      organization(orgId).online = true;
      for (const run of runs()) {
        if (run.org_id === orgId) scheduleResolution(run);
      }
      schedule(orgId);
    },
    stop() {
      for (const orgId of organizations.keys()) this.close(orgId);
    },
    close(orgId) {
      const org = organization(orgId);
      org.online = false;
      for (const run of resolutionTimers.keys()) {
        if (run.org_id === orgId) cancelResolution(run);
      }
      clearTimeout(org.timer);
      org.timer = null;
    },
    track() {},
    untrack() {},
    touch() {},
    hold(run, until) { run._holdUntil = until; },
    emitNow(run) {
      run._holdUntil = 0;
      release(run);
    },
    unsent(run) { release(run); return !run._released && !run.backend_run_id; },
    discard: stopRun,
    tick() {
      for (const run of runs()) {
        if (run.reporting_mode === 'events' && run.state !== 'closed') release(run);
      }
    },
    setState(run, state) {
      if (state === 'thinking' && (run.next_seq ?? 1) === 1) {
        enqueue(run, [bindEvent(run, { type: 'RUN_STARTED' })]);
      }
    },
    pushEvent(run, event) {
      if (event.kind !== 'tool' || run.status_only || run.backend_run_failed || run.backend_run_stopped || run.backend_run_finished) return;
      const open = (run.backend_open_tools ??= []);
      if (event.ended_at == null) {
        if (open.includes(event.id)) return;
        open.push(event.id);
        const start = (run.next_seq ?? 1) === 1 ? [bindEvent(run, { type: 'RUN_STARTED' })] : [];
        enqueue(run, [...start, { type: 'TOOL_CALL_START', toolCallId: event.id, toolCallName: event.category }]);
      } else if (open.includes(event.id)) {
        run.backend_open_tools = open.filter((id) => id !== event.id);
        enqueue(run, [{ type: 'TOOL_CALL_END', toolCallId: event.id }]);
      }
    },
    finish(run, state, reason) {
      if (run.backend_run_finished || run.backend_run_failed || run.backend_run_stopped) return;
      for (const id of run.backend_open_tools ?? []) append(run, { type: 'TOOL_CALL_END', toolCallId: id });
      run.backend_open_tools = [];
      append(run, state === 'failed'
        ? { type: 'RUN_ERROR', message: reason === 'delivery_failed' ? 'Message delivery failed' : 'Run interrupted', code: reason ?? 'interrupted' }
        : bindEvent(run, { type: 'RUN_FINISHED' }));
      run.backend_run_finished = true;
      persist(run);
      release(run, { terminal: true });
      schedule(run.org_id);
    },
  };
}
