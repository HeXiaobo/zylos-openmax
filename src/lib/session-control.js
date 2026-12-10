import fs from 'node:fs';
import path from 'node:path';
import { execFile as defaultExecFile } from 'node:child_process';
import { isSandboxed, postSandboxHost, zylosDir } from './sandbox.js';

export function readCoreSettings(home) {
  const root = home === undefined ? zylosDir(process.env, process.env.HOME || '') : path.join(home, 'zylos');
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.zylos/config.json'), 'utf8'));
  } catch {
    return null;
  }
}

const TARGET_REQUIRED = /^(?:Error[: ]\s*)?(?:\[CONTROL_TARGET_REQUIRED\]|CONTROL_TARGET_REQUIRED)(?:\s*:|\s*$)/;

// Core adds a namespace for inbound messages, but control argv needs the full
// group. Migrated single-session Core accepts only origin. In a sandbox only
// groups in this component's namespace (from Core, see core-session-group.js)
// are sent.
export async function enqueueControl(content, {
  execFile = defaultExecFile, nodeBin = process.execPath, controlPath, group,
  sandboxed = isSandboxed(), postHost = postSandboxHost, namespace = 'openmax',
  readSettings = readCoreSettings, label = 'control', log = () => {}, warn = () => {},
}) {
  if (sandboxed) {
    if (typeof group !== 'string' || !group.startsWith(`${namespace}:`) ||
        typeof content !== 'string' || !content.trim() || content.trimStart().startsWith('[KEYSTROKE]')) {
      warn(`skipping ${label} control in sandbox: only plain OpenMax group notices are allowed`);
      return false;
    }
    try {
      const { status, body } = await postHost('/c4/control', { action: 'enqueue', group, content });
      if (status === 200 && JSON.parse(body).exitCode === 0) {
        log(`${label} control enqueued (delivery unconfirmed)`);
        return true;
      }
      warn(`failed to enqueue ${label} control: sandbox gateway HTTP ${status}`);
    } catch {
      warn(`failed to enqueue ${label} control: invalid or unavailable sandbox gateway response`);
    }
    return false;
  }

  const run = (target) => new Promise((resolve) => {
    const args = [controlPath, 'enqueue', '--content', content, '--priority', '2', '--no-ack-suffix'];
    if (target) args.push('--group', target);
    try {
      execFile(nodeBin, args, { timeout: 10_000 }, (error, _stdout, stderr) => {
        const message = String(stderr || '').trim();
        resolve(error ? {
          message: message || `enqueue failed (${error.code ?? 'unknown'})`,
          targetRequired: !error.killed && !error.signal && TARGET_REQUIRED.test(message),
        } : null);
      });
    } catch (error) {
      resolve({ message: `enqueue could not start (${error.code ?? 'unknown'})` });
    }
  });

  const settings = readSettings();
  const target = settings && Object.hasOwn(settings, 'session_mode')
    ? (settings.session_mode === 'single' ? 'origin' : group) : undefined;
  let error = await run(target);
  // A mode transition can require a group before config is updated. This
  // rejection guarantees nothing was queued. Never replay timeouts or unknowns.
  if (!target && group && error?.targetRequired) {
    const mode = readSettings()?.session_mode;
    error = await run(mode === 'single' ? 'origin' : group);
  }
  if (error) warn(`failed to enqueue ${label} control: ${error.message}`);
  else log(`${label} control enqueued (delivery unconfirmed)`);
  return error === null;
}
