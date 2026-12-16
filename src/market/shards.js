import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_SKILL, MODULE_REL } from './config.js';
import { isCanonicalUuid, isSha256Hex } from './ids.js';
import { readJson, writeJsonAtomic } from './state.js';
import { compareCoreVersions, readCoreVersion } from '../lib/core-version.js';
import { isSandboxed } from '../lib/sandbox.js';

export const SLOT_COUNT = 4;
export const SLOTS_FILE = 'slots.json';
// One template's text (role lines + inject.md); it is split across all SLOT_COUNT shards when it does not fit one.
export const INJECT_MAX_TOKENS = 8000;
export const SHARD_BUDGET = Object.freeze({ maxChars: 10000, maxTokens: 2200 });
// Room kept for the header line zylos prepends to each shard (worst case incl. its "predecessor not ready" note).
export const SHARD_HEADER_RESERVE = Object.freeze({ maxChars: 200, maxTokens: 50 });
const ORDER_BASE = 60;
const SLOTS = Array.from({ length: SLOT_COUNT }, (_, i) => i + 1);
const ENTRY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shards');

export const shardName = (n) => `market-template-${n}`;

// zylos's estimate (shard-registry.js estimateTokens): ceil(ascii/4 + other/1.3) over code points.
export function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4 + other / 1.3);
}

// Control characters and line breaks (C0, DEL, C1 incl. NEL, LS, PS): each role field must stay on one line.
const ROLE_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

// role.json of a template bundle: exactly {boundary, duty}, both strings, duty not blank, neither with a line break or
// control character, in the server's canonical form (which also rules out duplicate keys). Null otherwise.
export function parseRole(text) {
  let r;
  try { r = JSON.parse(text); } catch { return null; }
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).sort().join() !== 'boundary,duty') return null;
  if (typeof r.duty !== 'string' || !r.duty.trim() || typeof r.boundary !== 'string') return null;
  if (ROLE_FORBIDDEN.test(r.duty) || ROLE_FORBIDDEN.test(r.boundary)) return null;
  if (JSON.stringify({ boundary: r.boundary, duty: r.duty }) !== text) return null;
  return { duty: r.duty, boundary: r.boundary };
}

// Duty and boundary lines printed ahead of the inject segment, byte for byte the server's domain.RenderRoleLines (the
// inject budget is measured on these lines plus the segment). No boundary line when it is empty.
export function roleLines({ duty, boundary }) {
  return `Duty: ${duty}\n${boundary ? `Boundary: ${boundary}\n` : ''}\n`;
}

export function defaultZylosDir(env = process.env) {
  return path.resolve(env.ZYLOS_DIR || path.join(env.HOME || os.homedir(), 'zylos'));
}

export const shardsDir = (zylosDir) => path.join(zylosDir, '.zylos', 'shards.d');
const entryFile = (n) => `session-start-${n}.js`;
const emitterRel = (n) => `skills/${HOST_SKILL}/${MODULE_REL}/shards/${entryFile(n)}`;
// Up to 2.41.0 the emitters were shards/market-template-N.js; 2.42.0 renamed them, so a declaration left by an older
// openmax names a file that is gone and Core 0.9.x fails that shard (module not found) at every session start.
const staleEmitterRel = (n) => `skills/${HOST_SKILL}/${MODULE_REL}/shards/${shardName(n)}.js`;

// The shards.d declaration of slot n for Core < MIN_SHARD_CORE_VERSION. Its emitter is the same file Core 1.1.0+ runs
// from the SKILL.md manifest (c4.session_start_shards): Core 0.9.x imports it and calls emit(payload), Core 1.1.0+ runs
// it as a script (see shards/session-start.js).
export function declaration(n) {
  return { name: shardName(n), order: ORDER_BASE + n, emitter: emitterRel(n), budget: { ...SHARD_BUDGET } };
}

// The declaration an openmax before 2.42.0 wrote for slot n.
export function staleDeclaration(n) {
  return { ...declaration(n), emitter: staleEmitterRel(n) };
}

// Core reads the template shards from openmax's SKILL.md from this version on; older Cores only from shards.d.
export const MIN_SHARD_CORE_VERSION = '1.1.0';

export function manifestCoreVersion(zylosDir, env = process.env) {
  return readCoreVersion({ env: { ...env, ZYLOS_DIR: zylosDir } });
}

// True when Core loads the shards from the manifest; false on an older Core; null when the version is unknown.
export function manifestShards(version) {
  const comparison = compareCoreVersions(version, MIN_SHARD_CORE_VERSION);
  return comparison === null ? null : comparison >= 0;
}

const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const registryPresent = (zylosDir) => fs.existsSync(path.join(zylosDir, '.claude', 'skills', 'activity-monitor', 'scripts', 'shard-registry.js'));

// The active zylos runtime, 'claude' or 'codex'.
export function runtimeOf(zylosDir) {
  let runtime = 'claude';
  try { runtime = JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos', 'config.json'), 'utf8')).runtime ?? 'claude'; } catch { /* default */ }
  return runtime === 'codex' ? 'codex' : 'claude';
}

// The hook file of the active runtime: Codex reads .codex/hooks.json, Claude .claude/settings.json.
export function hookFile(zylosDir) {
  return runtimeOf(zylosDir) === 'codex' ? path.join(zylosDir, '.codex', 'hooks.json') : path.join(zylosDir, '.claude', 'settings.json');
}

const SLOT_COMMAND = (n) => (c) => c.includes('session-start-orchestrator.js') && c.trim().endsWith(` --shard ${shardName(n)}`);

// True when Core's hook sync has turned the four declarations into SessionStart hooks of the active runtime.
export function hooksPresent(zylosDir) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(hookFile(zylosDir), 'utf8')); } catch { return false; }
  const groups = cfg?.hooks?.SessionStart;
  const commands = (Array.isArray(groups) ? groups : []).flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []))
    .map((h) => h?.command).filter((c) => typeof c === 'string');
  return SLOTS.every((n) => commands.some(SLOT_COMMAND(n)));
}

// True when every declaration is in shards.d and its emitter resolves to this client's entry file.
export function declarationsInPlace(zylosDir) {
  return SLOTS.every((n) => {
    let raw;
    try { raw = readJson(path.join(shardsDir(zylosDir), `${shardName(n)}.json`), null); } catch { return false; }
    const real = realOrNull(path.join(zylosDir, '.claude', emitterRel(n)));
    return JSON.stringify(raw) === JSON.stringify(declaration(n)) && real !== null && real === realOrNull(path.join(ENTRY_DIR, entryFile(n)));
  });
}

// Whether template writes can reach a session. Core 1.1.0+: the manifest declares the shards. Unknown version: only
// in a sandbox, where Core's package metadata may be outside the component mount namespace. Older Core (not
// sandboxed): the shards.d declarations are in place and the hook sync has added their hooks.
export function declarationsReady(zylosDir, { env = process.env, sandboxed = isSandboxed(),
  version = manifestCoreVersion(zylosDir, env) } = {}) {
  const manifest = manifestShards(version);
  if (manifest === null) return sandboxed;
  if (manifest) return true;
  return !sandboxed && declarationsInPlace(zylosDir) && hooksPresent(zylosDir);
}

// Writes the four declarations for Core < MIN_SHARD_CORE_VERSION; returns the names written. A file that already
// equals the declaration is left alone; any other file of the same name (a stale one from before 2.42.0 included) is
// replaced. No other file in shards.d is touched.
export function ensureDeclarations(zylosDir) {
  if (!registryPresent(zylosDir)) throw new Error('this zylos has no session-start shard registry');
  for (const n of SLOTS) {
    if (realOrNull(path.join(zylosDir, '.claude', emitterRel(n))) !== realOrNull(path.join(ENTRY_DIR, entryFile(n)))) {
      throw new Error(`the market module is not installed under ${path.join(zylosDir, '.claude', 'skills', HOST_SKILL, MODULE_REL)}`);
    }
  }
  const dir = shardsDir(zylosDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const written = [];
  for (const n of SLOTS) {
    const file = path.join(dir, `${shardName(n)}.json`);
    let cur = null;
    try { cur = readJson(file, null); } catch { /* replaced below */ }
    if (JSON.stringify(cur) === JSON.stringify(declaration(n))) continue;
    writeJsonAtomic(file, declaration(n));
    written.push(shardName(n));
  }
  return written;
}

// Core generates session-start hooks from shards.d only in its hook sync (cli/lib/sync-settings-hooks.js in the
// installed zylos package, found through the zylos command on PATH).
export function findHookSyncScript(env = process.env) {
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const bin = realOrNull(path.join(dir, 'zylos'));
    if (!bin) continue;
    const script = path.join(path.dirname(bin), 'lib', 'sync-settings-hooks.js');
    if (fs.existsSync(script)) return script;
  }
  return null;
}

export function syncHooks(zylosDir, { env = process.env, spawn = spawnSync } = {}) {
  const script = findHookSyncScript(env);
  if (!script) throw new Error('zylos hook sync script not found');
  const r = spawn(process.execPath, [script], { env: { ...env, ZYLOS_DIR: zylosDir }, stdio: 'inherit', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`zylos hook sync failed (${r.error?.code ?? `exit ${r.status}`})`);
}

export function* ownedDeclarations(zylosDir) {
  for (const n of SLOTS) {
    const file = path.join(shardsDir(zylosDir), `${shardName(n)}.json`);
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      const raw = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (raw === JSON.stringify(declaration(n)) || raw === JSON.stringify(staleDeclaration(n))) yield file;
    } catch { /* An unreadable declaration cannot be identified as ours. */ }
  }
}

const EMPTY_SLOTS = Object.freeze(Object.fromEntries(SLOTS.map((n) => [String(n), null])));
const validSlot = (v) => v === null || (v && typeof v === 'object' && isCanonicalUuid(v.adoption_id) && isSha256Hex(v.inject_sha256)
  && (v.role_sha256 === undefined || isSha256Hex(v.role_sha256)) && (v.bundle_sha256 === undefined || isSha256Hex(v.bundle_sha256)));

// D/slots.json: slot n -> {adoption_id, inject_sha256, role_sha256?, bundle_sha256?} or null; role_sha256 only for
// bundles with role.json; bundle_sha256 (the rendered bundle, named in the injection marker) on slots written since
// 0.6.0. Returns null when missing; throws when unusable.
export function readSlots(dataDir) {
  const raw = readJson(path.join(dataDir, SLOTS_FILE), null);
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !SLOTS.every((n) => validSlot(raw[String(n)]))) {
    throw new Error('slots.json is malformed');
  }
  return Object.fromEntries(SLOTS.map((n) => [String(n), raw[String(n)]]));
}

export function writeSlots(dataDir, slots) {
  writeJsonAtomic(path.join(dataDir, SLOTS_FILE), { ...EMPTY_SLOTS, ...slots });
}

export const emptySlots = () => ({ ...EMPTY_SLOTS });
