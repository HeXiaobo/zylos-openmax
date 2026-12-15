import path from 'node:path';
import { createCoreSessionGroups } from '../lib/core-session-group.js';
import { isCanonicalUuid, isSha256Hex } from './ids.js';
import { enqueueUrgent } from './reconcile.js';
import { credentialUnavailable, requestBlocker } from './dashboard.js';
import { readGroupMarker, readGroupMarkers } from './shard-emitter.js';
import { StateError } from './state.js';

// Template activation on zylos-core 1.x. Every session start loads the current templates, so writing the template is
// the only step that must succeed; the rest is best effort. A template write (hire or update), or a removal that took a
// template out of its slot, is one write event at time T: each session group that was running before T (its marker is older than T, or missing) is restarted through
// the Dashboard once it is idle. A restart that is not accepted is tried again (RETRY_BACKOFF_MS, RETRY_MAX_ATTEMPTS),
// and while the Dashboard cannot be used the event waits for it. Events, with each group's outcome, attempts and next
// try, are kept in the state document STATE_DOC and resumed when the module starts; the starter message holds are kept
// in memory only. A starter message whose DM group is running waits for that group's marker to show the template,
// CONFIRM_WAIT_MS at most. The template loop never waits for a restart: a starter message waits WELCOME_LIST_WAIT_MS at
// most for the running groups to be listed, and is held when they are not listed by then.
// A market skill turned off, uninstalled or revoked (recordSkills) is a write event of its own kind, 'skills': the running
// groups whose session started before it are restarted the same way, so their next session no longer lists the skill.

export const CONFIRM_WAIT_MS = 5 * 60 * 1000;
// How often a held starter message looks at its group's marker, and how often its group is checked for a restart.
export const WELCOME_POLL_MS = 2000;
export const DM_RESTART_CHECK_MS = 5000;
// The DM group of a held starter message (a just hired Agent) is restarted with no idle time required: it must still be
// idle with no tool running and nothing blocked or queued (requestBlocker), so no turn is cut into. Other groups keep
// RESTART_IDLE_MIN_SECONDS.
export const HIRE_IDLE_SECONDS = 0;
export const WELCOME_LIST_WAIT_MS = 5000;
// A partial running-groups list is read again at each tick for this long after the event. A list that could not be read
// (other than for an unusable Dashboard) is read again at each tick for RETRY_WINDOW_MS after the event started.
export const RELIST_MS = CONFIRM_WAIT_MS;
// A held starter message whose job is gone is forgotten this long after its hold ended.
const HOLD_FORGET_MS = 60 * 1000;
// Alerts are logged as a warning at most once per this period per type.
export const ALERT_PUSH_MS = 24 * 60 * 60 * 1000;
export const WELCOME_ALERT = 'welcome_released_unconfirmed';
// Raised when a group's restart, or an event's running list, is given up; cleared once no saved event holds one.
export const GIVEN_UP_ALERT = 'group_restart_given_up';
const MAX_EVENTS = 50;
// A restart answered other than accepted or already_stopped, or that failed, is tried again after these delays (the
// next check after them), at most RETRY_MAX_ATTEMPTS restarts per group and event and none later than RETRY_WINDOW_MS
// after the first; the group's outcome is then given_up. Waiting for an idle group or for the Dashboard is no attempt.
// A group whose run or session changed since a restart was sent to it after the write is not restarted again (renewed):
// its session started after the write, whatever the answer was.
export const RETRY_BACKOFF_MS = [1, 2, 5, 10, 30].map((m) => m * 60 * 1000);
export const RETRY_MAX_ATTEMPTS = 6;
export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
// Outcomes that end a group's restart: the next session loads the template.
const RESTARTED = new Set(['accepted', 'already_stopped']);
export const STATE_DOC = 'group_activation';

// The DM group of an OpenMax conversation: the one Origin group in single mode. In multi mode its full name comes from
// Core (sessionGroups: createCoreSessionGroups), since Core owns the namespace and it may not be `openmax` (#390).
export async function dmGroupId(mode, conversationId, sessionGroups) {
  if (mode === 'single') return 'origin';
  if (mode !== 'multi' || !conversationId) return null;
  return sessionGroups.fullGroup(`dm-${conversationId}`);
}

// Core's session group names, asked through the c4-db.js of this zylos directory.
export const marketSessionGroups = (zylosDir, logger) => createCoreSessionGroups({
  dbPath: path.join(zylosDir, '.claude/skills/comm-bridge/scripts/c4-db.js'),
  warn: (message) => logger.warn(`activation: ${message}`),
});

// A state alert whose warning is logged at most once per ALERT_PUSH_MS per type; otherwise it is logged at info level.
export function createDailyAlerts({ state, logger, now = Date.now }) {
  const pushed = new Map();
  return {
    raise(type, message) {
      state.setAlert(type, message);
      if (now() - (pushed.get(type) ?? -Infinity) >= ALERT_PUSH_MS) {
        pushed.set(type, now());
        logger.warn(message);
      } else {
        logger.info(message);
      }
    },
  };
}

// credential: the Dashboard credential alert (createCredentialAlert); mode(): the zylos session mode.
export function createGroupActivation({
  state, dataDir, zylosDir, logger, dashboard, mode, credential, flush = async () => null, now = Date.now,
  sessionGroups = marketSessionGroups(zylosDir, logger),
}) {
  const alerts = createDailyAlerts({ state, logger, now });
  // Whether GIVEN_UP_ALERT may be set (it may be left from an earlier run).
  let givenUpAlert = true;
  const giveUpAlert = (message) => {
    givenUpAlert = true;
    alerts.raise(GIVEN_UP_ALERT, message);
  };
  let events = [];
  let saved = null;
  // Group -> when this component's last accepted restart of it was sent; dropped once a session started after it, or
  // CONFIRM_WAIT_MS after it was sent (the restart is then taken as not having happened).
  const accepted = new Map();
  // Groups being checked or restarted now, so two events never restart one group together.
  const inflight = new Set();
  // Adoption -> held starter message {group, ev, deadline, checkedAt}.
  const holds = new Map();
  let checkedAt = -Infinity;
  const tag = (ev) => `adoption ${ev.adoptionId}`;
  const what = (ev) => (ev.kind === 'skills' ? 'market skill change' : `${ev.removed ? 'removal' : 'write'} of ${tag(ev)}`);
  const nextSession = (ev) => (ev.kind === 'skills' ? 'its next session lists the current market skills'
    : ev.removed ? 'its next session no longer has the template' : 'its next session loads the template');
  const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);

  // The events as kept in STATE_DOC: per group its outcome ('pending' before its first check, 'given_up' past the
  // retries, at given_up_at), whether it is done, the restarts made (attempts, first_at, last_at, last_outcome), the run
  // the last one was sent to (target: run_id, session_id, seen_at, when the group's detail naming them was read) and
  // when it is tried next (next_at; null when done or not waiting for a retry).
  function save() {
    if (!dashboard) return;
    const doc = {
      events: events.map((ev) => ({
        at: iso(ev.at), ...(ev.kind === 'skills' ? { kind: 'skills' } : {}), adoption_id: ev.adoptionId, rendered_sha256: ev.sha, removed: ev.removed,
        started_at: iso(ev.startedAt), listed_all: ev.listedAll,
        list_given_up_at: iso(ev.listGivenUpAt),
        groups: Object.fromEntries([...new Set([...ev.outcomes.keys(), ...ev.targets.keys()])].map((id) => {
          const tr = ev.tries.get(id);
          return [id, {
            outcome: ev.outcomes.get(id) ?? 'pending', done: !ev.targets.has(id), attempts: tr?.attempts ?? 0,
            first_at: iso(tr?.firstAt), last_at: iso(tr?.lastAt), last_outcome: tr?.last ?? null, next_at: ev.targets.has(id) ? iso(tr?.nextAt) : null,
            given_up_at: iso(tr?.givenUpAt),
            target: tr?.target ? { run_id: tr.target.runId, session_id: tr.target.sessionId, seen_at: iso(tr.target.seenAt) } : null,
          }];
        })),
      })),
    };
    const text = JSON.stringify(doc);
    if (text === saved) return;
    try {
      state.write(STATE_DOC, doc);
      saved = text;
    } catch (err) {
      logger.warn(`activation: session group restarts not saved (${err.message})`);
    }
  }

  function drop(ev, id, why) {
    ev.targets.delete(id);
    ev.outcomes.set(id, why);
    logger.debug(`activation: group ${id} needs no restart for the ${what(ev)} (${why})`);
  }

  // The Dashboard cannot be used now: the event keeps its targets and is checked again later. degraded tells a starter
  // message not to wait for a restart.
  function degrade(ev, err) {
    ev.degraded = true;
    if (credentialUnavailable(err)) credential.unavailable(err);
    else logger.warn(`activation: session groups not restarted yet for the ${what(ev)} (${err.message}); tried again later`);
  }

  // A restart request of the group was made (sent at sentAt) to target {runId, sessionId, seenAt}.
  function attempt(ev, id, sentAt, target) {
    const tr = ev.tries.get(id) ?? { attempts: 0, firstAt: sentAt, lastAt: null, nextAt: null };
    tr.attempts += 1;
    tr.lastAt = sentAt;
    tr.nextAt = null;
    tr.target = target;
    ev.tries.set(id, tr);
    return tr;
  }

  // The target of the last restart sent to the group by any event: the run and session its detail named at seenAt.
  function lastTarget(id) {
    let last = null;
    for (const e of events) {
      const t = e.tries.get(id)?.target;
      if (t && !(last?.seenAt >= t.seenAt)) last = t;
    }
    return last;
  }

  function giveUp(ev, id, subj, next) {
    const tr = ev.tries.get(id);
    ev.targets.delete(id);
    tr.nextAt = null;
    tr.givenUpAt = now();
    ev.outcomes.set(id, 'given_up');
    giveUpAlert(`restart of ${subj} given up after ${tr.attempts} attempt(s) (last: ${tr.last}); ${next}`);
  }

  // A restart that was not accepted: the group is checked again once the backoff of its attempt has passed, unless
  // that was the last attempt or the next would come RETRY_WINDOW_MS or later after the first.
  function retryLater(ev, id, tr, outcome, detail, subj, next) {
    tr.last = outcome;
    const delay = RETRY_BACKOFF_MS[Math.min(tr.attempts, RETRY_BACKOFF_MS.length) - 1];
    if (tr.attempts >= RETRY_MAX_ATTEMPTS || now() + delay - tr.firstAt >= RETRY_WINDOW_MS) return giveUp(ev, id, subj, next);
    tr.nextAt = now() + delay;
    ev.outcomes.set(id, outcome);
    ev.targets.set(id, true);
    const log = outcome === 'stale_target' || outcome === 'identity_unavailable' ? 'info' : 'warn';
    logger[log](`activation: restart of ${subj} ${outcome}${detail ? ` (${detail})` : ''}; tried again in ${delay / 60000} min`
      + ` (attempt ${tr.attempts} of ${RETRY_MAX_ATTEMPTS})`);
    return undefined;
  }

  // One check of a target group: dropped when a session started at or after T, or after an accepted restart of it, or
  // when its run or session is no longer the one a restart was sent to after T (the restart, or another one, happened
  // even if its answer did not say so: its session started after T); restarted once its detail shows it idle
  // (requestBlocker); otherwise kept for the next check. A group waiting for the retry of a restart is not checked
  // before its next try.
  async function step(ev, id, minIdle) {
    if (inflight.has(id) || !ev.targets.has(id)) return;
    const tr = ev.tries.get(id);
    if (tr?.nextAt && now() < tr.nextAt) return;
    inflight.add(id);
    try {
      const m = readGroupMarker(dataDir, id);
      if (m && m.at >= ev.at) return drop(ev, id, 'renewed');
      const acc = accepted.get(id);
      if (acc !== undefined) {
        if ((!m || m.at <= acc) && now() - acc < CONFIRM_WAIT_MS) return drop(ev, id, 'restart_pending');
        accepted.delete(id);
      }
      const subj = `group ${id} for the ${what(ev)}`;
      const next = nextSession(ev);
      if (tr && now() - tr.firstAt >= RETRY_WINDOW_MS) return giveUp(ev, id, subj, next);
      const seenAt = now();
      let g;
      try {
        g = await dashboard.group(id);
      } catch (err) {
        if (err.kind === 'not_found') return drop(ev, id, 'gone');
        throw err;
      }
      ev.degraded = false;
      if (g.presence === 'not_running') return drop(ev, id, 'not_running');
      const last = lastTarget(id);
      if (last && last.seenAt >= ev.at && (g.runId !== last.runId || g.sessionId !== last.sessionId)) {
        logger.info(`activation: ${subj} runs another session than the restart sent at ${iso(last.seenAt)} was for; not restarted again`);
        return drop(ev, id, 'renewed');
      }
      const blocker = requestBlocker(g, minIdle === undefined ? undefined : { minIdle });
      if (blocker) {
        ev.outcomes.set(id, `waiting_${blocker}`);
        return undefined;
      }
      ev.targets.delete(id);
      const sentAt = now();
      const target = { runId: g.runId, sessionId: g.sessionId, seenAt };
      let res;
      try {
        res = await dashboard.restart(id, { runId: g.runId, sessionId: g.sessionId });
      } catch (err) {
        // Not sent, or refused for the key: no attempt; the group waits for the Dashboard.
        if (credentialUnavailable(err)) {
          ev.targets.set(id, true);
          throw err;
        }
        return retryLater(ev, id, attempt(ev, id, sentAt, target), 'failed', err.message, subj, next);
      }
      const done = attempt(ev, id, sentAt, target);
      if (!RESTARTED.has(res.outcome)) {
        return retryLater(ev, id, done, res.outcome, res.reason && res.reason !== res.outcome ? res.reason : null, subj, next);
      }
      done.last = res.outcome;
      ev.outcomes.set(id, res.outcome);
      if (res.outcome === 'accepted') {
        accepted.set(id, sentAt);
        logger.info(`activation: restart of ${subj} accepted${res.requestId ? ` (request ${res.requestId})` : ''}`);
      } else {
        logger.info(`activation: ${subj} had already stopped; ${next}`);
      }
      return undefined;
    } finally {
      inflight.delete(id);
    }
  }

  // Checks the event's targets (only one when given, with its own minIdle). Stops at a Dashboard that cannot be used:
  // 'unavailable', the targets kept for a later check.
  async function checkTargets(ev, only = null, minIdle = undefined) {
    try {
      for (const id of only ? [only] : [...ev.targets.keys()]) {
        try {
          await step(ev, id, minIdle);
        } catch (err) {
          if (credentialUnavailable(err)) {
            degrade(ev, err);
            return 'unavailable';
          }
          logger.warn(`activation: group ${id} not checked for a restart (${err.message}); checked again later`);
        }
      }
      return null;
    } finally {
      save();
    }
  }

  // Takes a running group as a target when its session started before the write and it was not handled yet.
  function consider(ev, id) {
    ev.running.add(id);
    const m = readGroupMarker(dataDir, id);
    if ((!m || m.at < ev.at) && !ev.outcomes.has(id)) ev.targets.set(id, true);
  }

  // The running groups; listing: {p}, one tick's list, read once and shared by its events (and its failure).
  function runningGroups(listing) {
    if (!listing) return dashboard.runningGroups();
    listing.p ??= dashboard.runningGroups();
    return listing.p;
  }

  // Lists the running groups and takes those whose session started before the write as targets. A partial list
  // (listKnown false) is read again at the next ticks, RELIST_MS at most. A list that could not be read is read again at
  // the next ticks, until RETRY_WINDOW_MS after the event started (its first list; then list_given_up_at); 'unavailable'
  // when the Dashboard cannot be used, which is waited for.
  async function list(ev, again = false, listing = null) {
    if (!dashboard) {
      ev.listedAll = true;
      ev.degraded = true;
      return null;
    }
    let groups;
    let listKnown;
    try {
      ({ groups, listKnown } = await runningGroups(listing));
      credential.available();
    } catch (err) {
      if (again && !credentialUnavailable(err)) {
        if (now() - ev.startedAt < RETRY_WINDOW_MS) {
          logger.debug(`activation: running session groups not listed again for the ${what(ev)} (${err.message})`);
          return null;
        }
        ev.listedAll = true;
        ev.listGivenUpAt = now();
        giveUpAlert(`running session groups of the ${what(ev)} not listed within ${RETRY_WINDOW_MS / 3600000} h (last: ${err.message});`
          + ` given up, ${ev.targets.size} group(s) found earlier still restarted`);
        return null;
      }
      degrade(ev, err);
      return credentialUnavailable(err) ? 'unavailable' : null;
    }
    ev.degraded = false;
    for (const g of groups) if (g.id) consider(ev, g.id);
    ev.listedAll = listKnown !== false;
    if (!ev.listedAll && now() - ev.startedAt >= RELIST_MS) {
      ev.listedAll = true;
      logger.info(`activation: running session groups of the ${what(ev)} still listed only in part; not listed again`);
    }
    if (!again || ev.listedAll) {
      logger.info(`activation: ${ev.kind === 'skills' ? '' : 'template '}${what(ev)}: ${ev.targets.size} of ${ev.running.size}`
        + ' running session group(s) to restart once idle'
        + `${ev.listedAll ? '' : ' (partial list; read again later)'}`);
    }
    return null;
  }

  // Whether the DM group of a held starter message runs: when the list is partial and does not name it, its detail
  // is read. Unknown counts as running.
  async function dmRunning(ev, group) {
    if (ev.running.has(group)) return true;
    if (ev.listedAll) return false;
    try {
      const g = await dashboard.group(group);
      if (g.presence === 'not_running') return false;
      consider(ev, group);
      return true;
    } catch (err) {
      return err.kind !== 'not_found';
    }
  }

  function confirmedIn(group, ev) {
    const m = readGroupMarker(dataDir, group);
    return Boolean(m && m.at > ev.at && m.items.some((i) => i.adoption_id === ev.adoptionId && i.rendered_sha256 === ev.sha));
  }

  const queue = (entries) => {
    const ok = entries.filter((e) => e.org_id);
    for (const e of entries.filter((x) => !x.org_id)) logger.warn(`activation: adoption ${e.item.adoption_id} has no org; not reported`);
    return enqueueUrgent(state, ok, { now, logger });
  };

  // Reports each active adoption against the group markers written since the last check and after its last write:
  // template_activated when a marker shows its sha, template_inject_missing when one does not. The report keys name the
  // write, so each is sent once per write. Never restarts anything.
  async function passive() {
    const markers = readGroupMarkers(dataDir).filter((m) => m.at > checkedAt).sort((a, b) => a.at - b.at);
    if (!markers.length) return;
    const adoptions = state.read('adoptions', {});
    const entries = [];
    for (const m of markers) {
      for (const [id, rec] of Object.entries(adoptions)) {
        const w = Date.parse(rec?.written_at);
        if (rec?.state !== 'active' || !isSha256Hex(rec.bundle_sha256) || !Number.isFinite(w) || !(m.at > w)) continue;
        const shown = m.items.some((i) => i.adoption_id === id && i.rendered_sha256 === rec.bundle_sha256);
        const kind = shown ? 'template_activated' : 'template_inject_missing';
        if (!shown) logger.warn(`activation: group ${m.group} started without template adoption ${id} as written; reported as inject missing`);
        entries.push({
          key: `${kind}:${id}:${rec.bundle_sha256}:${rec.written_at}:group`, org_id: rec.org_id,
          item: { kind, adoption_id: id, rendered_sha256: rec.bundle_sha256 },
        });
      }
    }
    checkedAt = markers.at(-1).at;
    const fresh = [...new Map(entries.map((e) => [e.key, e])).values()];
    if (fresh.length && queue(fresh) > 0) await flush();
  }

  // tries: group -> its restarts {attempts, firstAt, lastAt, nextAt, last (outcome), givenUpAt, target}.
  const blank = (fields) => ({
    targets: new Map(), outcomes: new Map(), tries: new Map(), running: new Set(), degraded: false, listedAll: false, listDone: false, startedAt: now(),
    listGivenUpAt: null,
    ...fields,
  });

  function start(fields) {
    const ev = blank(fields);
    events.push(ev);
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    save();
    ev.listed = list(ev).catch((err) => { ev.listedAll = true; degrade(ev, err); }).finally(() => { ev.listDone = true; save(); });
    ev.done = ev.listed.then(() => checkTargets(ev)).catch((err) => logger.warn(`activation: write event (${what(ev)}) failed (${err.message})`));
  }

  // The events kept in STATE_DOC by an earlier run: groups not done are targets again (a retry keeps its next_at),
  // an event not fully listed is listed at the next tick, and accepted restarts count as pending again (CONFIRM_WAIT_MS)
  // so they are not repeated. Unreadable entries are left out; an unreadable document is moved to corrupt/ with an alert.
  function resume() {
    if (!dashboard) return;
    let doc;
    try {
      doc = state.read(STATE_DOC, { events: [] });
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.events)) throw new StateError(`${STATE_DOC}.json has no events list`);
    } catch (err) {
      if (!(err instanceof StateError)) {
        logger.warn(`activation: saved session group restarts not read (${err.message}); not resumed`);
        return;
      }
      state.moveAside(STATE_DOC);
      const msg = `${STATE_DOC}.json is unreadable (${err.message}); it was moved aside and its session group restarts are not resumed`;
      state.setAlert(`corrupt:${STATE_DOC}`, msg);
      logger.error(`activation: ${msg}`);
      return;
    }
    const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
    for (const raw of doc.events.slice(-MAX_EVENTS)) {
      const at = time(raw?.at);
      const startedAt = time(raw?.started_at);
      const removed = raw?.removed === true;
      const skills = raw?.kind === 'skills';
      if (at === null || startedAt === null) continue;
      if (!skills && (!isCanonicalUuid(raw?.adoption_id) || (!removed && !isSha256Hex(raw.rendered_sha256)))) continue;
      const ev = blank({
        at,
        ...(skills ? { kind: 'skills', adoptionId: null, sha: null, removed: false }
          : { adoptionId: raw.adoption_id, sha: removed ? null : raw.rendered_sha256, removed }),
        startedAt, listedAll: raw.listed_all === true, listDone: true, listGivenUpAt: time(raw.list_given_up_at),
      });
      ev.listed = Promise.resolve();
      ev.done = Promise.resolve();
      const groups = raw.groups && typeof raw.groups === 'object' && !Array.isArray(raw.groups) ? raw.groups : {};
      for (const [id, g] of Object.entries(groups)) {
        if (!id || !g || typeof g !== 'object') continue;
        ev.running.add(id);
        if (typeof g.outcome === 'string' && g.outcome !== 'pending') ev.outcomes.set(id, g.outcome);
        if (Number.isSafeInteger(g.attempts) && g.attempts > 0 && time(g.first_at) !== null) {
          const tg = g.target;
          const ref = (v) => (typeof v === 'string' ? v : null);
          ev.tries.set(id, {
            attempts: g.attempts, firstAt: time(g.first_at), lastAt: time(g.last_at), nextAt: time(g.next_at), givenUpAt: time(g.given_up_at),
            last: typeof g.last_outcome === 'string' ? g.last_outcome : g.outcome,
            target: tg && typeof tg === 'object' && time(tg.seen_at) !== null ? { runId: ref(tg.run_id), sessionId: ref(tg.session_id), seenAt: time(tg.seen_at) } : null,
          });
        }
        if (g.done !== true) ev.targets.set(id, true);
        const lastAt = ev.tries.get(id)?.lastAt;
        if (g.outcome === 'accepted' && lastAt !== null && lastAt !== undefined && !(accepted.get(id) >= lastAt)) accepted.set(id, lastAt);
      }
      events.push(ev);
    }
    saved = JSON.stringify(doc);
    const waiting = events.reduce((n, e) => n + e.targets.size, 0);
    if (events.length) {
      logger.info(`activation: ${events.length} template write event(s) resumed: ${waiting} session group(s) still to restart`
        + `${events.some((e) => !e.listedAll) ? ', running groups listed again' : ''}`);
    }
  }

  try {
    resume();
  } catch (err) {
    logger.error(`activation: saved session group restarts not resumed: ${err.message}`);
  }

  return {
    // Market skills turned off, uninstalled or revoked, the latest at `at`: one write event that restarts the running groups whose
    // session started before it. No starter message follows.
    recordSkills({ at }) {
      start({ kind: 'skills', at: Number.isFinite(Date.parse(at)) ? Date.parse(at) : now(), adoptionId: null, sha: null, removed: false });
      return 'pending';
    },

    // A template write the market accepted, made at `at` (when the slots were changed): one write event.
    recordWrite({ adoptionId, renderedSha, at }) {
      if (!isCanonicalUuid(adoptionId) || !isSha256Hex(renderedSha)) return 'invalid';
      const t = Number.isFinite(Date.parse(at)) ? Date.parse(at) : now();
      state.update('adoptions', {}, (d) => {
        if (d[adoptionId]?.bundle_sha256 === renderedSha) d[adoptionId].written_at = new Date(t).toISOString();
      });
      start({ at: t, adoptionId, sha: renderedSha, removed: false });
      return 'pending';
    },

    // A template removal that took the adoption out of its slot at `at`: a write event too. No starter message follows.
    recordRemove({ adoptionId, at }) {
      if (!isCanonicalUuid(adoptionId)) return 'invalid';
      start({ at: Number.isFinite(Date.parse(at)) ? Date.parse(at) : now(), adoptionId, sha: null, removed: true });
      return 'pending';
    },

    // For the starter message of a just written adoption: null to send it now (its DM group is not running, already
    // shows the template, cannot be named, or the Dashboard cannot be used), else {until, group} to hold it. Waits
    // WELCOME_LIST_WAIT_MS at most for the running groups to be listed, never for a restart (the event makes it).
    async welcome(adoptionId, { conversationId = null } = {}) {
      const ev = events.findLast((e) => e.kind !== 'skills' && e.adoptionId === adoptionId && !e.removed);
      if (!ev) return null;
      let timer;
      const listed = await Promise.race([
        ev.listed.then(() => true),
        new Promise((resolve) => { timer = setTimeout(resolve, WELCOME_LIST_WAIT_MS, false); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (listed && ev.degraded) {
        logger.info(`activation: starter message of ${tag(ev)} sent at once: session groups cannot be restarted`);
        return null;
      }
      const group = await dmGroupId(mode(), conversationId, sessionGroups);
      if (!group) {
        alerts.raise(WELCOME_ALERT, `starter message of ${tag(ev)} sent before its template was confirmed (dm_unresolved)`);
        return null;
      }
      if (confirmedIn(group, ev) || (listed && !(await dmRunning(ev, group)))) return null;
      // checkedAt in the past: its group is checked at the next holdTick, not DM_RESTART_CHECK_MS later.
      const hold = { group, ev, deadline: now() + CONFIRM_WAIT_MS, checkedAt: now() - DM_RESTART_CHECK_MS, running: listed ? true : null };
      holds.set(adoptionId, hold);
      logger.info(`activation: starter message of ${tag(ev)} waits until group ${group} has the template`
        + `${listed ? '' : ' (running session groups not listed yet)'}`);
      return { until: hold.deadline, group };
    },

    // The state of a held starter message: 'held', 'confirmed' (its group shows the template), 'degraded' (no restart
    // can come), 'not_running' (its group was found not running once listed), 'expired' (CONFIRM_WAIT_MS passed) or
    // 'lost' (not held by this process: the component restarted).
    welcomeHold(adoptionId) {
      const h = holds.get(adoptionId);
      if (!h) return 'lost';
      if (confirmedIn(h.group, h.ev)) {
        holds.delete(adoptionId);
        return 'confirmed';
      }
      if (h.ev.degraded) {
        holds.delete(adoptionId);
        return 'degraded';
      }
      if (h.running === false) {
        holds.delete(adoptionId);
        return 'not_running';
      }
      if (now() < h.deadline) return 'held';
      holds.delete(adoptionId);
      const restart = h.ev.outcomes.get(h.group) ?? 'none';
      const waited = Math.round((now() - h.deadline + CONFIRM_WAIT_MS) / 1000);
      alerts.raise(WELCOME_ALERT, `starter message of ${tag(h.ev)} sent before group ${h.group} was confirmed to have its template `
        + `(restart: ${restart}, waited ${waited} s)`);
      return 'expired';
    },

    holding: () => holds.size,

    // While starter messages are held: their DM groups are checked for a restart every DM_RESTART_CHECK_MS.
    async holdTick() {
      for (const [id, h] of holds) {
        if (now() - h.deadline >= HOLD_FORGET_MS) {
          holds.delete(id);
          continue;
        }
        if (h.ev.degraded || !h.ev.listDone) continue;
        if (h.running === null) {
          try {
            h.running = await dmRunning(h.ev, h.group);
          } catch (err) {
            logger.debug(`activation: DM group ${h.group} not looked up (${err.message})`);
          }
        }
        if (!h.ev.targets.has(h.group) || now() - h.checkedAt < DM_RESTART_CHECK_MS) continue;
        h.checkedAt = now();
        try {
          await checkTargets(h.ev, h.group, HIRE_IDLE_SECONDS);
        } catch (err) {
          logger.warn(`activation: DM group ${h.group} check failed (${err.message})`);
        }
      }
    },

    // Every ACTIVATION_CHECK_MS: the events not fully listed are listed again (one list read for all of them) and the
    // targets still waiting checked again (until the Dashboard is found unavailable: the rest wait for the next tick),
    // and the markers reported.
    async tick() {
      const listing = { p: null };
      for (const ev of [...events]) {
        try {
          await ev.listed;
          if (!ev.listedAll && (await list(ev, true, listing)) === 'unavailable') break;
          if ((await checkTargets(ev)) === 'unavailable') break;
        } catch (err) {
          logger.warn(`activation: write event (${what(ev)}) not checked (${err.message})`);
        }
      }
      // A handled event is kept CONFIRM_WAIT_MS after it started so the starter message of its write still finds it,
      // and RETRY_WINDOW_MS after a group's restart or its list was given up, so that outcome stays in STATE_DOC.
      const givenUp = (e) => now() - e.listGivenUpAt < RETRY_WINDOW_MS || [...e.tries.values()].some((tr) => now() - tr.givenUpAt < RETRY_WINDOW_MS);
      events = events.filter((e) => e.targets.size > 0 || !e.listedAll || now() - e.startedAt < CONFIRM_WAIT_MS || givenUp(e));
      save();
      if (givenUpAlert && !events.some(givenUp)) {
        state.clearAlert(GIVEN_UP_ALERT);
        givenUpAlert = false;
      }
      try {
        await passive();
      } catch (err) {
        logger.warn(`activation: session markers not checked (${err.message})`);
      }
      return 'groups';
    },

    // Resolves once every write event has been handled as far as it can be now.
    settled: () => Promise.all(events.map((e) => e.done)),
  };
}
