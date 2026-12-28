/**
 * Configuration loader with hot-reload support.
 *
 * Schema (v0.4 — multi-org):
 *
 *   - One agent identity (`agent.identity_id`, `agent.api_key`) can be a
 *     member of multiple COCO orgs. Each enabled org gets its own WebSocket
 *     connection to cws-comm, its own access policy (lark-style dmPolicy /
 *     groupPolicy / per-group config), and its own owner auto-binding state.
 *
 *   - `server.*` holds the cws-core / cws-comm / cws-kb / cws-as endpoints
 *     and WS connection knobs.
 *
 *   - `orgs.<key>` is keyed by the full COCO org UUID (e.g.
 *     "019ea63a-c01b-7ca6-8463-e8d455bfd537"). Legacy configs may still
 *     use human-readable slugs (e.g. "org-019ea63a", "team-alpha");
 *     the runtime is key-agnostic — only `orgs.<key>.org_id` matters.
 *
 * Access control mirrors zylos-lark's model:
 *
 *   - dmPolicy: 'open' | 'allowlist' | 'owner'
 *       open      — anyone can DM
 *       allowlist — only members listed in dmAllowFrom
 *       owner     — only the bound owner (first DM auto-binds)
 *
 *   - groupPolicy: 'open' | 'allowlist' | 'disabled'
 *       open      — all groups handled
 *       allowlist — only groups listed in `groups` map
 *       disabled  — no group messages handled
 *
 *   - groups[convId].mode: 'mention' | 'smart'
 *       mention — only respond when @-mentioned
 *       smart   — respond to any message in the group
 *
 *   - groups[convId].allowFrom: ['*'] or [member_id, ...]
 *       ['*']   — all members allowed
 *       []      — empty == allow all (legacy lark compat)
 *       [ids]   — only listed members
 */

import fs from 'fs';
import { openmaxDataDir } from './sandbox.js';
import path from 'path';
import { withFileLock } from './file-lock.js';

const CONFIG_PATH = path.join(openmaxDataDir(), 'config.json');

export const DEFAULT_CONFIG = {
  enabled: true,

  server: {
    // The agent only talks to two surfaces:
    //   - cws-core REST     (also handles kb/as forwarding)  → bff_url
    //   - cws-comm WebSocket (long connection)               → ws_url
    //
    // Operational knobs (reconnect_max_delay, heartbeat_interval) are NOT
    // in DEFAULT_CONFIG — their defaults are hardcoded in src/comm-bridge.js
    // (DEFAULT_WS_RECONNECT_MAX_MS, DEFAULT_WS_HEARTBEAT_MS). Config may
    // override either. `platform` is no longer present (was never read).
    bff_url: 'http://127.0.0.1:8080',
    ws_url:  'ws://127.0.0.1:8080/ws',

    // Frontend base path — the SPA mount point on the same origin as bff_url.
    // Used by frontendUrl() to construct browser-navigable links. Override
    // when the deployment mounts cws-fe at a different path.
    frontend_base_path: '/workspace',
  },

  // Cloudflare Access service-token headers, attached to every outbound REST
  // call and the WS handshake when present (gates traffic into Access-protected
  // environments like <bff-host>). Empty by default — NOT a cws-core auth
  // credential. Populated into config.json at install time from operator-
  // supplied env (COCO_CF_ACCESS_CLIENT_ID / COCO_CF_ACCESS_CLIENT_SECRET).
  // When both are empty, no CF-Access headers are sent (direct/unprotected
  // environments). The secret lives only in config.json — never hardcoded in
  // source, never committed.
  cf_access: {
    client_id:     '',
    client_secret: '',
  },

  // Global agent identity — same api_key authenticates the agent across all
  // orgs it has joined. member_id within each org is per-org (see orgs.*).
  agent: {
    identity_id:  '',                           // returned by POST /auth/register/agent
    api_key:      '',                           // canonical store — populated by post-install hook
    device_id:    '',                           // UUIDv4, generated at install time
    app_version:  '0.1.0',                      // sent as X-Client-Version
  },

  // Multi-org map. Empty by default — operator fills in (or post-install
  // bootstraps a placeholder org block). At runtime, comm-bridge opens one
  // WebSocket per enabled org.
  //
  // The map key is the full COCO org UUID (matching `org_id`). Legacy
  // configs may use human-readable slugs; the runtime is key-agnostic.
  //
  // Per-org block:
  //   - `self`   : agent's own member identity within THIS org
  //                (member_id is per-org; the global agent identity is at
  //                top-level `agent.{identity_id, api_key}`).
  //   - `owner`  : the bound human owner for this org (set on first DM
  //                under dmPolicy=owner). An empty `owner.member_id`
  //                means "not yet bound" — the next sender auto-binds.
  //   - `access` : lark-style access policy.
  orgs: {
    // 'default': {
    //   enabled:  true,
    //   org_id:   '',                       // COCO org UUID
    //   org_name: '',                       // display only
    //   self:  { member_id: '', name: 'Zylos', display_name: '' },  // agent's member id + hand-set name (alias) + display_name auto-synced from cws-core (used for @-mention matching)
    //   owner: { member_id: '', name: '' },        // bound human owner (empty = unbound)
    //   access: {
    //     dmPolicy:    'owner',             // 'open' | 'allowlist' | 'owner'
    //     dmAllowFrom: [],
    //     groupPolicy: 'allowlist',         // 'open' | 'allowlist' | 'disabled'
    //     groups: {
    //       // '<conv-uuid>': {
    //       //   name:      '',
    //       //   mode:      'mention',      // 'mention' | 'smart'
    //       //   allowFrom: ['*'],
    //       // }
    //     },
    //   },
    // },
  },

  // Runtime-metrics reporting (periodic tick in src/comm-bridge.js — reads
  // the local zylos-dashboard (Core 1.0.0-beta.12 or later: its object APIs;
  // earlier Core: `/api/state`), PUTs to cws-core runtime-metrics).
  // `enabled` / `intervalSeconds` are NOT in DEFAULT_CONFIG — their defaults
  // are hardcoded in src/comm-bridge.js; config may override either.
  //
  // `dashboardApiKey` — zylos-dashboard API key (`zylos_ak_...`). Used when
  // the dashboard has password auth enabled: unauthenticated reads then
  // return 401 and metrics would never be reported. The bridge's Dashboard
  // client (shared by runtime-metrics and the task inventory) exchanges the
  // key at `POST /api/auth/token` for a short-lived session token and
  // attaches it to its Dashboard reads.
  //
  // Normally left empty: when the dashboard demands auth and no (working)
  // key is configured, the client auto-provisions one via the dashboard's
  // local api-key CLI and writes it back here (see src/lib/dashboard-client.js).
  // A manually configured key is always tried first.
  metricsReport: {
    dashboardApiKey: '',
  },

  // Starting a new OpenMax session group with the conversation's model
  // (src/lib/group-launch.js; multi-session zylos-core >= 1.0.5). Its own
  // Dashboard key, `openmax-groups` (groups.read, groups.control,
  // groups.settings), auto-provisioned and written back here like the
  // metrics key above, which stays read-only.
  groupLaunch: {
    dashboardApiKey: '',
  },

  // Channel-liveness reporting (periodic tick in src/comm-bridge.js —
  // enumerates the 13 IM channel components' pm2 online/offline status and
  // PUTs it to cws-core `/agents/{member_id}/channel-liveness`). Mirrors the
  // metricsReport toggle: `enabled` / `intervalSeconds` are NOT in
  // DEFAULT_CONFIG — their defaults are hardcoded in src/comm-bridge.js
  // (enabled unless explicitly false; ~60s cadence). Set
  // `channelLiveness.enabled: false` to disable, or
  // `channelLiveness.intervalSeconds` to change the cadence.
  channelLiveness: {},

  // Skill-usage reporting (periodic task in src/comm-bridge.js — reports
  // source/reply message ids, completeness and skill ids to cws-core). A local
  // skill id contains its directory name, which can reveal a customer name.
  // 3ai fork: disabled unless `skillUsage.enabled: true` is explicitly set.
  skillUsage: {
    enabled: false,
  },

  // Scheduled-task inventory (periodic tick in src/comm-bridge.js — zylos
  // scheduler tasks read from the local Dashboard plus the user crontab,
  // redacted on this machine and PUT to cws-core
  // `/agents/{member_id}/inventory/tasks` for the Agent's owner; see
  // src/lib/task-inventory-reporter.js). Same toggle style as
  // channelLiveness: `enabled` / `intervalSeconds` are NOT in DEFAULT_CONFIG
  // (their defaults are hardcoded in src/comm-bridge.js).
  //
  // 3ai fork: **disabled unless `enabled: true` is set explicitly.** Upstream
  // defaults to on; this fork does not, because the upload is the whole user
  // crontab of the machine and the redaction before it is a heuristic with
  // documented gaps (README "Redaction is a heuristic"). Turn it on only after
  // someone has looked at what this box actually schedules:
  // `taskInventory.enabled: true` (~60s cadence; the report itself is sent
  // only on change, plus a 5-minute heartbeat).
  taskInventory: {
    enabled: false,
  },

  // Deterministic Workspace troubleshooting commands delivered over the real
  // Agent WebSocket. Disabled by default and intended only for dedicated test
  // agents in non-production environments.
  diagnostics: {
    enabled: false,
  },

  // `activity` (agent execution-process visibility, src/lib/activity/) is NOT
  // in DEFAULT_CONFIG: `activity.enabled` (default off in this fork; a recognized
  // OPENMAX_ACTIVITY env value wins) and `activity.continuation_hold_seconds` (default 60; 0 … 600, above
  // 600 → 600, negative or not a number → 60; how
  // long the live card of work after a reply is held back, so short
  // post-reply work that ends unanswered never shows as a separate card;
  // resolveContinuationHoldMs). Read once at start: a change needs a restart.
  //
  // `message.context_messages` / `message.dedup_ttl` / `message.dedup_max_entries`
  // are NOT in DEFAULT_CONFIG. Defaults are hardcoded in src/comm-bridge.js
  // (DEFAULT_CONTEXT_MESSAGES, DEFAULT_DEDUP_TTL_MS, DEFAULT_DEDUP_MAX_ENTRIES) —
  // aligned with zylos-lark's hardcoded constants. Config may supply a `message`
  // block to override any of these fields; if absent, the hardcoded defaults
  // apply. Keeping these out of DEFAULT_CONFIG means operator-edited config.json
  // files don't need to mention them at all.
  //
  // `message.dm_seen_watch` ({enabled, timeout_seconds, reaction_codes}) follows
  // the same rule; defaults live in src/lib/dm-seen-watch.js (resolveDmSeenConfig).
  //
  // `delivery` (#372, platform messages delivered to a declared session group)
  // follows the same rule; defaults live in src/lib/delivery-session.js
  // (resolveDeliveryConfig), read per message (hot-reloaded):
  //   - `delivery.allowed_sessions`: the `svc-…` session groups a System
  //     Member `delivery` context item may name (default ["svc-wf-butler"];
  //     `[]` turns rerouting off; invalid names are ignored);
  //   - `delivery.legacy_wf_butler_title`: TEMPORARY fallback (default true): a
  //     System Member butler dispatch (title token `[wf-butler <id> <id>]` and
  //     last line `ref: event=task.assigned …`) without a delivery item goes
  //     to svc-wf-butler when allowed. To be removed once the upstream delivery
  //     item ships.
  //
  // `context_preread.timeout_ms` (component-declared agent-context
  // preread) follows the same rule; the default lives in
  // src/lib/context-preread.js (DEFAULT_TIMEOUT_MS, 4000 ms; at most 10000),
  // read per message: the total time one message may wait on its prereads.
};

let currentConfig = null;

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v)
        && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig() {
  if (currentConfig) return currentConfig;

  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    currentConfig = deepMerge(DEFAULT_CONFIG, JSON.parse(raw));
  } catch {
    currentConfig = deepMerge(DEFAULT_CONFIG, {});
  }

  return currentConfig;
}

// =============================================================================
// Multi-org helpers
// =============================================================================

/**
 * Return [{ slug, ...orgConfig }] for every org with `enabled: true`.
 */
export function enabledOrgs() {
  const cfg = loadConfig();
  const out = [];
  for (const [slug, org] of Object.entries(cfg.orgs || {})) {
    if (org?.enabled === false) continue;
    if (!org?.org_id) continue;
    out.push({ slug, ...org });
  }
  return out;
}

/**
 * Find org config by its COCO org UUID. Returns { slug, ...orgConfig } or null.
 */
export function getOrgByOrgId(orgId) {
  if (!orgId) return null;
  const cfg = loadConfig();
  for (const [slug, org] of Object.entries(cfg.orgs || {})) {
    if (org?.org_id === orgId) return { slug, ...org };
  }
  return null;
}

// Quiet, opt-in resolution trace. Bad-value branches WARN unconditionally
// (below); the happy path stays silent unless COCO_ORG_LOG=1 so normal
// single-org operation isn't noisy. Always stderr — CLIs emit JSON on stdout.
function orgDebug(msg) {
  if (process.env.COCO_ORG_LOG === '1') console.error(`[config] ${msg}`);
}

/**
 * Default org resolver for callers (CLIs, REST clients) that don't pass an
 * explicit orgId. Resolution (owner 2026-08-18):
 *   - COCO_ORG_ID set + matches an ENABLED config org → use it (quiet log).
 *   - COCO_ORG_ID set + TRULY EMPTY config.orgs map (0 configured) → trust env
 *     and return it (env-only deployment: nothing to validate against).
 *   - COCO_ORG_ID set but NOT enabled while config.orgs IS populated (bad
 *     value — includes a populated-but-all-disabled tenant): single enabled
 *     org → WARN and fall back to it; otherwise (0 enabled/all-disabled, or >1
 *     enabled) → WARN and return '' so the caller's requireOrgId throws a clean
 *     400 (FAIL CLOSED, never guess).
 *   - COCO_ORG_ID unset → single enabled org → that org; else ''.
 * The enabled check uses enabledOrgs().find(...), NOT getOrgByOrgId(), which
 * matches regardless of the `enabled` flag. The env-only passthrough keys on
 * the CONFIGURED count (Object.keys(orgs)), not the enabled count. All logs go
 * to STDERR only.
 */
export function resolveDefaultOrgId() {
  const envOrg = process.env.COCO_ORG_ID;
  const enabled = enabledOrgs();
  if (envOrg) {
    const match = enabled.find((o) => o.org_id === envOrg);
    if (match) {
      orgDebug(`resolved org ${envOrg} via COCO_ORG_ID (valid, enabled)`);
      return envOrg;
    }
    // Env-only deployment = a TRULY EMPTY config.orgs map (nothing to validate
    // against) → trust the env value. This must key on the CONFIGURED count,
    // not the enabled count: a POPULATED map whose orgs are all disabled is a
    // deliberately-disabled tenant and must FAIL CLOSED, not fall through to
    // trusting the env value.
    const configuredCount = Object.keys(loadConfig().orgs || {}).length;
    if (configuredCount === 0) {
      orgDebug(`COCO_ORG_ID=${envOrg} with no configured orgs; trusting env (env-only deployment)`);
      return envOrg;
    }
    // Bad value RELATIVE TO a populated config.orgs. Exactly one enabled org →
    // fall back to it; otherwise (all disabled = 0 enabled, or >1 enabled) →
    // return '' so the caller's requireOrgId throws a clean 400. Never guess.
    if (enabled.length === 1) {
      console.warn(
        `[config] COCO_ORG_ID=${envOrg} is not an enabled org `
        + `(${enabled.length} enabled / ${configuredCount} configured); `
        + `falling back to sole enabled org ${enabled[0].org_id}`,
      );
      return enabled[0].org_id;
    }
    console.warn(
      `[config] COCO_ORG_ID=${envOrg} is not an enabled org `
      + `(${enabled.length} enabled / ${configuredCount} configured); `
      + `refusing to guess (-> 400)`,
    );
    return '';
  }
  if (enabled.length === 1) {
    orgDebug(`resolved sole enabled org ${enabled[0].org_id} (no COCO_ORG_ID)`);
    return enabled[0].org_id;
  }
  orgDebug(`no COCO_ORG_ID and ${enabled.length} enabled orgs; returning '' (caller decides)`);
  return '';
}

/**
 * Persist a config mutation to disk. Used by owner auto-bind, etc.
 * Read-modify-write with last-writer-wins. Bumps currentConfig cache.
 *
 * `mutate(config)` should modify `config` in place; the result is what gets
 * written. Returns the new config object.
 */
export function updateConfig(mutate, { fresh = false } = {}) {
  if (fresh) return updateConfigFresh(mutate);
  const next = JSON.parse(JSON.stringify(loadConfig()));
  mutate(next);
  // `connector_confirm` is written only by the fresh (locked, on-disk) path
  // (conn.confirm_config). A cached writer must not put back a stale copy and
  // silently undo a change another process just made: take it from disk.
  keepDiskConnectorConfirm(next);
  // config.json holds agent.api_key (long-lived root credential) — 0600,
  // with a defensive chmod so an existing 0644 file gets fixed too.
  const tmp = `${CONFIG_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
  currentConfig = next;
  return next;
}

function keepDiskConnectorConfirm(next) {
  let disk;
  try { disk = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch { return; }
  const diskOrgs = disk && typeof disk === 'object' && disk.orgs && typeof disk.orgs === 'object' ? disk.orgs : {};
  const orgs = next && typeof next === 'object' && next.orgs && typeof next.orgs === 'object' ? next.orgs : {};
  for (const [slug, o] of Object.entries(orgs)) {
    if (!o || typeof o !== 'object') continue;
    const d = diskOrgs[slug];
    if (d && typeof d === 'object' && Object.prototype.hasOwnProperty.call(d, 'connector_confirm')) o.connector_confirm = d.connector_confirm;
    else delete o.connector_confirm;
  }
}

/** Run `fn` holding `<config.json>.lock` (file-lock.js); a 409 error if it cannot be taken. */
function withConfigLock(fn) {
  const lock = `${CONFIG_PATH}.lock`;
  return withFileLock(lock, fn, {
    onTimeout: () => Object.assign(new Error(`config: ${lock} is held by another process — nothing was changed, try again`), { status: 409 }),
  });
}

/**
 * updateConfig(mutate, {fresh:true}): read config.json from DISK (not the
 * in-memory copy cached at process start) under a lock file, mutate, write it
 * back, and refresh the cache. For changes whose checks must run against the
 * stored value (conn.confirm_config): a long-running or stale process can
 * neither write back an old value nor drop another writer's changes. An
 * unreadable / corrupt file is an error here, never replaced by defaults.
 */
function updateConfigFresh(mutate) {
  return withConfigLock(() => {
    let raw = {};
    if (fs.existsSync(CONFIG_PATH)) {
      raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config: config.json is not a JSON object — nothing was changed');
    }
    mutate(raw);
    const tmp = `${CONFIG_PATH}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_PATH);
    try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
    currentConfig = deepMerge(DEFAULT_CONFIG, raw);
    return currentConfig;
  });
}

/**
 * Auto-bind the first DM sender as the owner of the given org. No-op if the
 * org already has an owner bound. Used when dmPolicy='owner' and an unbound
 * sender DMs the agent for the first time.
 *
 * "Bound" is now derived from `owner.member_id` being non-empty — there is
 * no separate `bound` flag in the schema.
 */
export function bindOwner(orgSlug, memberId, displayName) {
  if (!orgSlug || !memberId) return null;
  return updateConfig((cfg) => {
    const org = cfg.orgs?.[orgSlug];
    if (!org) return;
    if (org.owner?.member_id) return;
    org.owner = {
      member_id: memberId,
      name: displayName || '',
    };
  });
}

export function setOwner(orgSlug, memberId, displayName) {
  if (!orgSlug) return null;
  return updateConfig((cfg) => {
    const org = cfg.orgs?.[orgSlug];
    if (!org) return;
    org.owner = {
      member_id: memberId || '',
      name: displayName || '',
    };
  });
}

export function updateOwnerName(orgSlug, displayName) {
  if (!orgSlug || !displayName) return null;
  return updateConfig((cfg) => {
    const org = cfg.orgs?.[orgSlug];
    if (!org?.owner?.member_id) return;
    org.owner.name = displayName;
  });
}

/**
 * Cache the agent's own authoritative display_name (from cws-core) into this
 * org's `self` block, so inbound @-mention detection matches the exact name
 * cws-fe shows — rather than a hand-configured `self.name` that silently
 * drifts (wrong case / suffix / stale) and drops real @s. Per-org so a
 * multi-org agent keeps each org's identity separate. Populated from the
 * existing owner-sync self-member read (no extra API call).
 */
export function setSelfDisplayName(orgSlug, displayName) {
  if (!orgSlug || !displayName) return null;
  return updateConfig((cfg) => {
    const org = cfg.orgs?.[orgSlug];
    if (!org) return;
    org.self = { ...(org.self || {}), display_name: displayName };
  });
}

// =============================================================================
// Hot-reload watcher
// =============================================================================

export function watchConfig(onChange) {
  let debounce = null;
  let watcher;
  // Watch the parent DIRECTORY, not the file (OPENM-1037). updateConfig saves
  // atomically (tmp + rename), and so do most editors; a rename replaces the
  // inode, and a file watch (inotify) stays bound to the old inode — after the
  // first save no further events arrive and hot reload silently dies. A
  // directory watch survives renames; we react only to events naming
  // config.json (tmp files `config.json.tmp.*` are ignored). A null filename
  // (platforms that do not report it) is treated as a possible change.
  const dir = path.dirname(CONFIG_PATH);
  const base = path.basename(CONFIG_PATH);
  try {
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_event, filename) => {
      if (filename != null && String(filename) !== base) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        currentConfig = null;
        const config = loadConfig();
        onChange?.(config);
      }, 100);
    });
  } catch (err) {
    console.warn(`[config] cannot watch ${CONFIG_PATH}: ${err.message} — hot reload disabled`);
    return () => {};
  }
  return () => {
    clearTimeout(debounce);
    watcher.close();
  };
}
