import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const HOST_SOCKET = '/zylos/sock/host.sock';

export function isSandboxed(exists = fs.existsSync) {
  return exists(HOST_SOCKET);
}

export function zylosDir(env = process.env, home = env.HOME || os.homedir(), sandboxed = isSandboxed()) {
  return (sandboxed && env.ZYLOS_DIR) || path.join(home, 'zylos');
}

export function openmaxDataDir(env = process.env, home, sandboxed = isSandboxed()) {
  return (sandboxed && env.ZYLOS_DATA_DIR) || path.join(zylosDir(env, home, sandboxed), 'components/openmax');
}

export async function postSandboxHost(route, payload, { request = http.request } = {}) {
  const body = JSON.stringify(payload);
  const response = await new Promise((resolve, reject) => {
    const req = request({
      socketPath: HOST_SOCKET,
      path: route,
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(45_000),
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  let output = '';
  for await (const chunk of response.setEncoding('utf8')) output += chunk;
  return { status: response.statusCode, body: output };
}
