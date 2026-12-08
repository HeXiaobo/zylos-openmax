// Workspace desktop enrollment is a control-plane operation. The Comm frame
// only wakes this Agent; Core authenticates the current operation before a
// component or pairing credential can be changed.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createPublicKey } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { configuredHttpsBaseUrl, publicBaseUrlFromEnv, readZylosEnvValue, resolveAgentBaseUrl } from './agent-domain.js';
import { resolveReleasesUrl, shouldAttachToken } from './auto-upgrade.js';
import { readPm2Statuses } from './channel-connector.js';

const CHANNEL = 'computer-remote';
const SERVICE = 'zylos-computer-remote';
const RELEASE_REPO = 'zylos-ai/zylos-computer-remote';
const AGENT_PATH = '/v1/workspace-enrollment';
const CORE_PATH = '/connect/computer-use/connections';
const UNPAIR_REPORTS_PATH = `${AGENT_PATH}/unpair-reports`;
const UNPAIR_REPORT_PAGE_SIZE = 50;
const TIMEOUT = 15_000;
const WAIT_ONLINE_TIMEOUT = 80_000;
const HIDE_RPC_BODY = { sensitiveBody: true };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_NIL = '00000000-0000-0000-0000-000000000000';
const REMOTE_ERROR_CODES = new Set([
  'not_found', 'enrollment_not_found', 'enrollment_expired', 'enrollment_revoked',
  'enrollment_already_paired', 'enrollment_device_mismatch', 'enrollment_request_mismatch', 'enrollment_capacity',
]);
const exec = promisify(execFile);
const validId = (value) => typeof value === 'string' && UUID.test(value) && value !== UUID_NIL;

export const isComputerRemoteCommand = (data) => data?.channel_type === CHANNEL;

function localError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

function dataDirectory(env = process.env) {
  return env.COMPUTER_REMOTE_DATA_DIR || path.join(os.homedir(), 'zylos/components', CHANNEL);
}

function noLocalRemoteState(env) {
  for (const dir of new Set([dataDirectory(env), dataDirectory({})])) {
    for (const file of ['agent.token', 'agent.port', 'devices.json']) {
      try {
        fs.lstatSync(path.join(dir, file));
        return false;
      } catch (error) {
        if (error.code !== 'ENOENT') return false;
      }
    }
  }
  return true;
}

function readLocalFile(dir, name, fsDep) {
  const fd = fsDep.openSync(path.join(dir, name), fsDep.constants.O_RDONLY | fsDep.constants.O_NOFOLLOW);
  try {
    const stat = fsDep.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 256 ||
        (process.getuid && stat.uid !== process.getuid())) {
      throw localError('remote_credentials_invalid');
    }
    return fsDep.readFileSync(fd, 'utf8').trim();
  } finally {
    fsDep.closeSync(fd);
  }
}

/** No automatic redirects, proxies, public destination, or credential logging. */
export function createComputerRemoteLocalClient({
  dataDir = dataDirectory(),
  fsDep = fs,
  request = http.request,
} = {}) {
  return async (method, route, body, { timeoutMs = TIMEOUT } = {}) => {
    let token;
    let port = 3805;
    try {
      token = readLocalFile(dataDir, 'agent.token', fsDep);
      if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw localError('remote_credentials_invalid');
      try {
        const portText = readLocalFile(dataDir, 'agent.port', fsDep);
        if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
          throw localError('remote_credentials_invalid');
        }
        port = Number(portText);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    } catch (error) {
      throw localError(error.code === 'ENOENT' ? 'remote_credentials_missing' : 'remote_credentials_invalid');
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1',
        port,
        path: route,
        method,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'X-Computer-Remote-Token': token,
          ...(payload === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }),
        },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 16 * 1024) res.destroy(localError('remote_response_invalid'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            let code;
            try { code = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error; } catch { /* HTTP status remains available. */ }
            const error = localError('remote_request_refused', res.statusCode);
            if (REMOTE_ERROR_CODES.has(code)) error.remoteCode = code;
            reject(error);
            return;
          }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(localError('remote_response_invalid')); }
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  };
}

function remoteBase(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Computer Remote public URL must be HTTPS');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/computer-remote`;
  return url.href;
}

export function createPublicBaseResolver({
  getForOrg, apiPath, env, readFresh = () => readZylosEnvValue('AGENT_PUBLIC_BASE_URL'),
  readSettings, resolveBase = resolveAgentBaseUrl,
}) {
  return async (orgId) => {
    const configured = publicBaseUrlFromEnv({ env, readFresh });
    const result = await resolveBase({
      getFn: (route) => getForOrg(orgId, route, undefined, { timeoutMs: TIMEOUT }),
      apiPathFn: apiPath,
      env: { ...env, AGENT_PUBLIC_BASE_URL: configured || '' },
    });
    if (result.ok) return result.base_url;
    const local = configured || readFresh() ? null : configuredHttpsBaseUrl(readSettings);
    if (local) return local;
    throw new Error('Agent public URL unavailable');
  };
}

function validDevicePublicKey(encoded) {
  if (typeof encoded !== 'string' || encoded.length !== 124) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), type: 'spki', format: 'der' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
      key.export({ type: 'spki', format: 'der' }).toString('base64') === encoded;
  } catch { return false; }
}

function payloadOf(response) {
  return response?.data ?? response;
}

function finalPlatformError(error) {
  return [400, 403, 404, 409, 410, 422].includes(error?.status);
}

function prepareRefusal(error) {
  const code = error?.remoteCode;
  if (error?.status === 404 && code === 'not_found') return 'remote_enrollment_unsupported';
  if (error?.status === 410) return code === 'enrollment_revoked' ? code : 'enrollment_expired';
  if (error?.status === 409) {
    return ['enrollment_already_paired', 'enrollment_device_mismatch', 'enrollment_request_mismatch'].includes(code)
      ? code : 'remote_enrollment_conflict';
  }
  if (error?.status === 503 && code === 'enrollment_capacity') return code;
  if (error?.status === 401 || error?.status === 403) return 'remote_authentication_failed';
  if (error?.status >= 400 && error?.status < 500) return 'remote_enrollment_refused';
  if (['remote_credentials_missing', 'remote_credentials_invalid', 'remote_response_invalid'].includes(error?.code)) {
    return error.code;
  }
  return null;
}

const isUnknownRemoteRoute = (error) => error?.status === 404 && error.remoteCode === 'not_found';

export function createComputerRemoteConnector({
  getForOrg,
  postForOrg,
  apiPath,
  env = process.env,
  resolvePublicBase = createPublicBaseResolver({ getForOrg, apiPath, env }),
  remote = createComputerRemoteLocalClient(),
  remoteStateAbsent = () => noLocalRemoteState(env),
  fetchImpl = fetch,
  execFile = exec,
  now = Date.now,
  wait = sleep,
  persistConnectedCheck = () => {},
  reportConnectedNow,
  log = () => {},
  warn = () => {},
}) {
  const running = new Map();
  const onlineWaiters = new Map();
  let releaseInFlight;
  let installInFlight;
  let restartInFlight;

  async function componentInfo() {
    let result;
    try {
      result = await execFile('zylos', ['info', CHANNEL, '--json'], { timeout: TIMEOUT });
    } catch (error) {
      if (String(error?.stderr || '').trim() === 'Error: Component "computer-remote" is not installed.') return null;
      throw new Error('Computer Remote installation status unavailable');
    }
    const info = JSON.parse(String(result.stdout));
    if (info?.name !== CHANNEL || info.service?.name !== SERVICE) {
      throw new Error('Computer Remote service identity is invalid');
    }
    return info;
  }

  async function waitUntilHealthy() {
    let refusal;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        if ((await remote('GET', '/v1/health'))?.ok === true) return;
      } catch (error) {
        refusal = prepareRefusal(error);
        if (refusal && refusal !== 'remote_credentials_missing') throw error;
      }
      if (attempt < 4) await wait(1000);
    }
    throw localError(refusal || 'remote_unavailable');
  }

  async function restartStopped() {
    if (!restartInFlight) restartInFlight = (async () => {
      await execFile('pm2', ['restart', SERVICE], { timeout: TIMEOUT });
      await waitUntilHealthy();
    })().finally(() => { restartInFlight = null; });
    return restartInFlight;
  }

  async function latestEnrollmentRelease() {
    let release;
    try {
      const url = await resolveReleasesUrl({ repo: RELEASE_REPO, env, fetchFn: fetchImpl });
      const headers = { Accept: 'application/vnd.github+json' };
      const token = env.GITHUB_TOKEN || env.GH_TOKEN;
      if (token && shouldAttachToken(url, env)) headers.Authorization = `Bearer ${token}`;
      const response = await fetchImpl(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.ok) release = await response.json();
    } catch {
      throw localError('remote_release_unavailable');
    }
    const version = release?.tag_name;
    if (release?.draft !== false || release?.prerelease !== false ||
        typeof version !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
      throw localError('remote_release_unavailable');
    }
    // Releases through 0.1.6 predate enrollment. Qualify a future major
    // release before allowing it in unattended Workspace pairing.
    if (!version.startsWith('v0.') || /^v0\.(?:0\.\d+|1\.[0-6])$/.test(version)) {
      throw localError('remote_enrollment_unsupported');
    }
    return version;
  }

  async function ensureService(confirmInstall) {
    // Registration can become visible before the authorized installer starts Remote.
    if (installInFlight) return installInFlight;
    const info = await componentInfo();
    if (installInFlight) return installInFlight;
    if (info) {
      if (info.service.status === 'stopped') return restartStopped();
      return waitUntilHealthy();
    }
    releaseInFlight ??= latestEnrollmentRelease().finally(() => { releaseInFlight = null; });
    const version = await releaseInFlight;
    if (!await confirmInstall()) throw localError('invalid_prepare_input');
    installInFlight ??= (async () => {
      // Another authorized request may have finished installation during this
      // request's confirmation. Read the service again before acting.
      const installed = await componentInfo();
      if (!installed) {
        await execFile('zylos', ['add', `${RELEASE_REPO}@${version}`, '--yes'], { timeout: 180_000 });
      } else if (installed.service.status === 'stopped') {
        return restartStopped();
      }
      await waitUntilHealthy();
    })().finally(() => { installInFlight = null; });
    return installInFlight;
  }

  // Keep terminal Core responses distinct from refusals from the local lane.
  async function platformCall(call) {
    try { return await call(); }
    catch (error) {
      throw Object.assign(new Error('Computer Use Core request failed'), {
        status: error?.status,
        terminalCoreResponse: finalPlatformError(error),
      });
    }
  }

  const coreRoute = ({ bindingId }, suffix) => apiPath(`${CORE_PATH}/${bindingId}/${suffix}`);
  const post = (meta, suffix, body) => platformCall(() => postForOrg(meta.orgId, coreRoute(meta, suffix),
    { request_id: meta.requestId, ...body }, {
      timeoutMs: TIMEOUT, ...HIDE_RPC_BODY,
    }));
  const localPayload = (meta) => ({ connection_id: meta.bindingId, request_id: meta.requestId });

  async function input(meta, action) {
    const response = payloadOf(await platformCall(() => getForOrg(meta.orgId, coreRoute(meta, `${action}-input`),
      { request_id: meta.requestId }, {
        timeoutMs: TIMEOUT, quietStatuses: [404, 409, 410], ...HIDE_RPC_BODY,
      })));
    if (response?.connection_id !== meta.bindingId || response?.request_id !== meta.requestId ||
        response?.agent_member_id !== meta.memberId) {
      throw new Error('Computer Use core operation identity mismatch');
    }
    return response;
  }

  async function probePublic(base) {
    const response = await fetchImpl(`${base}/device/v1/ws`, {
      method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT),
    });
    if (response.status !== 426) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Computer Remote public route unavailable');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1024) throw new Error('Invalid Computer Remote public route response');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body?.error !== 'upgrade_required') throw new Error('Computer Remote public route is not a device lane');
  }

  async function failPrepare(meta, phase) {
    // Raw subprocess, HTTP, URL and upstream errors could carry credentials.
    warn(`computer-remote prepare refused binding=${meta.bindingId} reason=${phase}`);
    await post(meta, 'prepare-result', { ok: false, error: phase });
  }

  async function prepare(meta) {
    const initial = await input(meta, 'prepare');
    if (!validDevicePublicKey(initial.public_key) || typeof initial.device_name !== 'string' ||
        !initial.device_name || initial.device_name.length > 120) {
      await failPrepare(meta, 'invalid_prepare_input');
      return;
    }

    let base;
    try { base = remoteBase(await resolvePublicBase(meta.orgId)); }
    catch { await failPrepare(meta, 'public_url_unavailable'); return; }
    // Resolve may wait on Core; confirm the operation again before installation.
    const current = await input(meta, 'prepare');
    if (current.public_key !== initial.public_key || current.device_name !== initial.device_name) return;

    try {
      await ensureService(async () => {
        const confirmed = await input(meta, 'prepare');
        return confirmed.public_key === initial.public_key && confirmed.device_name === initial.device_name;
      });
    }
    catch (error) {
      if (error?.terminalCoreResponse) throw error;
      const refusal = ['remote_release_unavailable', 'remote_enrollment_unsupported', 'invalid_prepare_input'].includes(error?.code)
        ? error.code : prepareRefusal(error);
      await failPrepare(meta, refusal || 'remote_unavailable');
      return;
    }
    try { await probePublic(base); }
    catch { await failPrepare(meta, 'public_route_unavailable'); return; }

    // Installation and the public probe may outlive a revoke or timeout.
    const prepared = await input(meta, 'prepare');
    if (prepared.public_key !== initial.public_key || prepared.device_name !== initial.device_name) return;

    let result;
    try {
      result = await remote('POST', AGENT_PATH, {
        ...localPayload(meta), org_id: meta.orgId, public_key: prepared.public_key, device_name: prepared.device_name,
      });
    } catch (error) {
      // Transport failures leave the issuance outcome unknown. Keep the same
      // operation for Connect's repush so Remote can answer idempotently.
      const refusal = prepareRefusal(error);
      if (refusal) await failPrepare(meta, refusal);
      return;
    }
    if (typeof result?.ticket !== 'string' || !/^[a-zA-Z0-9_-]{32,512}$/.test(result.ticket) ||
        typeof result.expires_at !== 'string' || !(Date.parse(result.expires_at) > now())) {
      await remote('POST', `${AGENT_PATH}/discard`, localPayload(meta)).catch(() => {});
      await failPrepare(meta, 'invalid_remote_enrollment');
      return;
    }
    // Record metadata before reporting the ticket. A service restart or a
    // lost result reply cannot strand an already-paired device unreported.
    if (await persistConnectedCheck({ ...meta, kind: 'computer-connected', status: 'pending' }) === false) {
      await remote('POST', `${AGENT_PATH}/discard`, localPayload(meta)).catch(() => {});
      await failPrepare(meta, 'receipt_storage_unavailable');
      return;
    }
    try {
      await post(meta, 'prepare-result', {
        ok: true, remote_url: base, ticket: result.ticket, expires_at: result.expires_at,
      });
      log(`computer-remote prepare reported binding=${meta.bindingId}`);
      watchForOnline(meta);
    } catch (error) {
      if (error.terminalCoreResponse) {
        // Compensate this exact unconsumed request only, never a different
        // ticket or an already-paired device.
        await remote('POST', `${AGENT_PATH}/discard`, localPayload(meta)).catch(() => {});
      }
      // Non-final responses may have committed the result. Connect either
      // repushes the same operation or our connected reconciliation follows.
      warn(`computer-remote prepare result not confirmed binding=${meta.bindingId}`);
    }
  }

  function watchForOnline(meta) {
    if (!reportConnectedNow) return;
    const key = `${meta.orgId}:${meta.bindingId}:${meta.requestId}`;
    if (onlineWaiters.has(key)) return;
    const query = new URLSearchParams(localPayload(meta));
    const watch = (async () => {
      try {
        const online = await remote('GET', `${AGENT_PATH}/wait-online?${query}`, undefined,
          { timeoutMs: WAIT_ONLINE_TIMEOUT });
        if (online?.state === 'paired' && online.online === true && validId(online.device_id)) {
          await reportConnectedNow(meta);
        }
      } catch (error) {
        // Older Remote versions and transient errors leave the durable retry
        // record in place. Avoid raw errors from the authenticated local lane.
        if (![404, 409, 410].includes(error?.status)) warn(`computer-remote online watch interrupted binding=${meta.bindingId}`);
      }
    })().finally(() => onlineWaiters.delete(key));
    onlineWaiters.set(key, watch);
  }

  async function revoke(meta) {
    await input(meta, 'revoke');
    const revokeRemote = async () => {
      const result = await remote('POST', `${AGENT_PATH}/revoke`, localPayload(meta));
      if (result?.revoked !== true) throw new Error('Computer Remote revocation is not confirmed');
    };
    async function confirmLegacyEmpty(error) {
      if (!isUnknownRemoteRoute(error)) throw error;
      // A legacy service after a downgrade can retain usable device keys.
      // Its authenticated, empty device inventory proves none survived.
      const inventory = await remote('GET', '/v1/devices');
      if (!Array.isArray(inventory?.devices) || inventory.devices.length !== 0) throw error;
      await input(meta, 'revoke');
    }
    try {
      await revokeRemote();
    } catch (error) {
      const missingRoute = isUnknownRemoteRoute(error);
      const unavailable = ['remote_credentials_missing', 'ECONNREFUSED'].includes(error?.code);
      if (!missingRoute && !unavailable) throw error;
      const info = await componentInfo();
      if (missingRoute && info) {
        await confirmLegacyEmpty(error);
      } else if (!info && unavailable && await remoteStateAbsent()) {
        // Registry absence can coexist with a surviving process or state.
        const processes = await readPm2Statuses((file, args) => execFile(file, args, { timeout: TIMEOUT }));
        if (!processes || processes.has(SERVICE)) throw error;
        await input(meta, 'revoke');
      } else if (unavailable && info?.service.status === 'stopped') {
        await restartStopped();
        await input(meta, 'revoke');
        await revokeRemote().catch(confirmLegacyEmpty);
      } else {
        throw error;
      }
    }
    await post(meta, 'revoke-ack', {});
    log(`computer-remote revocation confirmed binding=${meta.bindingId}`);
  }

  async function verifyConnected(meta) {
    if (!validId(meta.orgId) || !validId(meta.bindingId) || !validId(meta.requestId)) return;
    const query = new URLSearchParams(localPayload(meta));
    let result;
    try { result = await remote('GET', `${AGENT_PATH}?${query}`); }
    catch (error) {
      if (error?.status === 410 || (error?.status === 404 && error.remoteCode === 'enrollment_not_found')) return;
      throw new Error('Computer Remote enrollment status unavailable');
    }
    if (result?.state === 'revoked') return;
    if (result?.state !== 'paired' || result.online !== true || !validId(result.device_id)) {
      throw new Error('Waiting for a verified Computer Remote handshake');
    }
    try {
      await post(meta, 'connected', { device_id: result.device_id });
    } catch (error) {
      if (!error.terminalCoreResponse) throw new Error('Computer Use connected report unavailable');
    }
  }

  async function reportUnpair(report, activeOrgIds) {
    const { connection_id, request_id, device_id, org_id } = report ?? {};
    if (![connection_id, request_id, device_id].every(validId)) return;
    const orgIds = org_id === undefined ? activeOrgIds : activeOrgIds.filter(id => id === org_id);
    for (const orgId of orgIds) {
      try {
        await postForOrg(orgId, coreRoute({ bindingId: connection_id }, 'device-unpaired'),
          { request_id, device_id }, {
            timeoutMs: TIMEOUT, quietOnSuccess: true, quietStatuses: [404, 409], ...HIDE_RPC_BODY,
          });
      } catch (error) {
        const code = error?.body?.error?.code ?? error?.body?.code;
        // Older Workspace versions return 404. Only an ownership-checked
        // response can establish that Workspace no longer needs this report.
        if (error?.status !== 409 || code !== 'COMPUTER_USE_OPERATION_SUPERSEDED') continue;
      }
      await remote('POST', `${UNPAIR_REPORTS_PATH}/ack`, { connection_id, request_id, device_id })
        .catch(() => warn('computer-remote unpair report acknowledgement pending'));
      return;
    }
  }

  async function reconcileUnpairs(orgConfigs) {
    const orgIds = [...new Set(orgConfigs
      .filter(org => validId(org?.org_id) && validId(org?.self?.member_id))
      .map(org => org.org_id))];
    if (!orgIds.length) return;
    let cursor;
    do {
      const query = cursor ? `?${new URLSearchParams({ after_connection_id: cursor })}` : '';
      let batch;
      try { batch = await remote('GET', `${UNPAIR_REPORTS_PATH}${query}`); }
      catch (error) {
        if (error?.status === 404 || ['remote_credentials_missing', 'ECONNREFUSED'].includes(error?.code)) return;
        throw new Error('Computer Remote unpair reports unavailable');
      }
      if (!Array.isArray(batch?.reports) || batch.reports.length > UNPAIR_REPORT_PAGE_SIZE ||
          (batch.next_cursor && (!validId(batch.next_cursor) || (cursor && batch.next_cursor <= cursor)))) {
        throw new Error('Invalid Computer Remote unpair report page');
      }
      for (const report of batch.reports) await reportUnpair(report, orgIds);
      cursor = batch.next_cursor;
    } while (cursor);
  }

  async function handleCommand(orgConfig, frame) {
    const data = frame?.payload?.data;
    if (!isComputerRemoteCommand(data) || !['prepare', 'revoke'].includes(data.action)) return;
    const meta = { orgId: orgConfig?.org_id, memberId: orgConfig?.self?.member_id,
      bindingId: data.binding_id, requestId: data.request_id };
    if (!Object.values(meta).every(validId) || data.agent_member_id !== meta.memberId ||
        (data.org_id && data.org_id !== meta.orgId)) return;
    meta.slug = orgConfig.slug;
    const key = `${meta.orgId}:${meta.bindingId}`;
    const previous = running.get(key);
    const command = `${data.action}:${meta.requestId}`;
    if (previous?.command === command) return previous.promise;
    const promise = (previous?.promise || Promise.resolve()).then(async () => {
      try { await (data.action === 'prepare' ? prepare(meta) : revoke(meta)); }
      catch (error) {
        if (!error?.terminalCoreResponse) warn(`computer-remote ${data.action} not confirmed binding=${meta.bindingId}`);
      }
    }).finally(() => {
      if (running.get(key)?.promise === promise) running.delete(key);
    });
    running.set(key, { command, promise });
    return promise;
  }

  return { handleCommand, verifyConnected, reconcileUnpairs };
}
