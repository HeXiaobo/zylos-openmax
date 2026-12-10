import fs from 'node:fs';
import path from 'node:path';
import { execFile as defaultExecFile } from 'node:child_process';
import { zylosDir } from './sandbox.js';

// Core owns the channel namespace. It can differ from the component name (Core
// normalises names and adds `-2`, `-3`, ... on a clash), so full session group
// names come from Core's `c4-db.js`, never from `openmax:` + name. The command
// exists on the host since zylos-core 1.0.0 and inside a component sandbox since
// 1.1.0.
export const COMPONENT = 'openmax';
// Used only when Core cannot answer (a sandbox without c4-db.js, or a failed
// lookup): the prefix the component used before it asked Core.
export const FALLBACK_NAMESPACE = COMPONENT;

export function c4DbPath(env = process.env) {
  return path.join(zylosDir(env, env.HOME || ''), '.claude/skills/comm-bridge/scripts/c4-db.js');
}

/**
 * Full C4 session group names for this component, looked up through Core.
 *
 * The namespace is looked up once with `namespace ensure` (which also assigns it
 * on a fresh install, before which `session-group` fails) and kept; Core never
 * changes it once assigned. Each full group name comes from `session-group`.
 * When Core cannot answer, the known namespace (else `openmax`) is used as the
 * prefix and nothing is kept, so the next call asks again.
 */
export function createCoreSessionGroups({
  execFile = defaultExecFile, nodeBin = process.execPath, dbPath = c4DbPath(),
  exists = fs.existsSync, warn = () => {},
} = {}) {
  let namespace = null;

  const query = (args) => new Promise((resolve) => {
    if (!exists(dbPath)) return resolve({ error: 'Core has no c4-db.js here' });
    try {
      execFile(nodeBin, [dbPath, ...args, '--json'], { timeout: 10_000 }, (error, stdout, stderr) => {
        let out = null;
        try { out = JSON.parse(String(stdout || '')); } catch {}
        if (!error && out?.ok === true) return resolve({ data: out.data });
        resolve({ error: out?.error?.code || String(stderr || '').trim().split('\n')[0] || `exit ${error?.code ?? 'unknown'}` });
      });
    } catch (error) {
      resolve({ error: `c4-db.js could not start (${error.code ?? 'unknown'})` });
    }
  });

  async function ensureNamespace() {
    if (namespace) return namespace;
    const { data, error } = await query(['namespace', 'ensure', COMPONENT]);
    if (typeof data?.namespace === 'string' && data.namespace) return (namespace = data.namespace);
    warn(`namespace lookup failed (${error ?? 'unexpected answer'}); using "${FALLBACK_NAMESPACE}"`);
    return null;
  }

  return {
    /** This component's namespace, or FALLBACK_NAMESPACE when Core cannot answer. */
    async namespace() {
      return (await ensureNamespace()) ?? FALLBACK_NAMESPACE;
    },
    /** The full group of a group name inside this component (e.g. `dm-<id>`). */
    async fullGroup(localGroup) {
      const ns = await ensureNamespace();
      if (ns) {
        const { data, error } = await query(['session-group', COMPONENT, '--session-group', localGroup]);
        if (typeof data === 'string' && data) return data;
        warn(`session group lookup failed for ${localGroup} (${error ?? 'unexpected answer'}); using the "${ns}" prefix`);
      }
      return `${ns ?? FALLBACK_NAMESPACE}:${localGroup}`;
    },
  };
}
