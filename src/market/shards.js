import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
const emitterRel = (n) => `skills/${HOST_SKILL}/${MODULE_REL}/shards/${shardName(n)}.js`;

export function declaration(n) {
  return { name: shardName(n), order: ORDER_BASE + n, emitter: emitterRel(n), budget: { ...SHARD_BUDGET } };
}

// When this minimum reaches 1.1.1 or later, remove hostCleanupCommand(), its message, and the corresponding tests.
export const MIN_SHARD_CORE_VERSION = '1.1.0';

export function manifestCoreVersion(zylosDir, env = process.env) {
  return readCoreVersion({ env: { ...env, ZYLOS_DIR: zylosDir } });
}

// The manifest makes template writes possible. Session markers still confirm activation.
export function declarationsReady(zylosDir, { env = process.env, sandboxed = isSandboxed(),
  version = manifestCoreVersion(zylosDir, env) } = {}) {
  const comparison = compareCoreVersions(version, MIN_SHARD_CORE_VERSION);
  // Core's package metadata may be outside the component mount namespace.
  return comparison === null ? sandboxed : comparison >= 0;
}

export function* ownedDeclarations(zylosDir) {
  for (const n of SLOTS) {
    const file = path.join(shardsDir(zylosDir), `${shardName(n)}.json`);
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      if (JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(declaration(n))) yield file;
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
