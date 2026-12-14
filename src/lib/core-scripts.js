import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { zylosDir } from './sandbox.js';

const SCRIPT_TIMEOUT_MS = 30000;
// Core can spend 30 seconds per destination and try Origin after a definite failure.
const OWNER_NOTICE_TIMEOUT_MS = 90000;

export function coreScript(name) {
  const file = path.join(zylosDir(), '.claude/skills/comm-bridge/scripts', name);
  try {
    fs.lstatSync(file);
  } catch (error) {
    // Access errors and broken links must never enable the legacy upgrader.
    if (error.code === 'ENOENT') return null;
  }
  return file;
}

function run(file, input = '', options = { timeout: SCRIPT_TIMEOUT_MS }) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [file], { ...options, maxBuffer: 65536 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    // Core may exit before reading stdin, e.g. on identity rejection.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function sendCoreNotice(file, text) {
  if (Buffer.byteLength(text) > 65536 || text.includes('\0')) return 'invalid';
  const { error, stderr } = await run(file, text, { signal: AbortSignal.timeout(OWNER_NOTICE_TIMEOUT_MS) });
  if (!error) return 'sent';
  if (error.code === 'ABORT_ERR') return 'unknown';
  switch (stderr.trim()) {
    case 'OWNER_NOTICE_SEND_UNKNOWN': return 'unknown';
    case 'INVALID_ARGS': return 'invalid';
    case 'COMPONENT_IDENTITY_REQUIRED':
    case 'COMPONENT_IDENTITY_INVALID': return 'forbidden';
    default: return 'failed';
  }
}

export async function requestCoreUpgrade(file) {
  const { error, stdout } = await run(file);
  try {
    const result = JSON.parse(stdout);
    if (!error && result?.ok === true) {
      const opId = typeof result.opId === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(result.opId)
        ? result.opId : undefined;
      return { status: 'accepted', opId };
    }
    if (result?.ok === false) {
      const code = typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(result.code)
        ? result.code : undefined;
      return { status: code === 'AUTO_UPGRADE_DISABLED' ? 'disabled' : 'failed', code };
    }
  } catch { /* Ignore malformed receipts. */ }
  return { status: 'failed' };
}
