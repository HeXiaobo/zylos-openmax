import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCoreVersions } from '../lib/core-version.js';
import { isSandboxed } from '../lib/sandbox.js';
import { SHARD_BUDGET, SLOT_COUNT, declaration, defaultZylosDir, manifestCoreVersion, manifestShards, shardName } from './shards.js';

// openmax ships SKILL.md with the four template shards under c4.session_start_shards (read by Core 1.1.0+). Core
// 1.0.0-1.0.5 (comm-bridge c4-channel-hooks.js readBeforeSendHook) and 1.1.0-beta.1-6 (component-hook-declarations.js
// readHookMetadata) accept only before_send / delivery in the c4 block and fail every C4 send of a channel whose
// SKILL.md declares anything else (HOOK_INVALID_OUTPUT "Unsupported channel hook event or declaration"). Core 0.9.x
// does not read the c4 block. So on a Core below 1.1.0 the installed SKILL.md is rewritten without those lines (the
// shards come from shards.d there, see hooks/lib/shards.js), and on 1.1.0+ they are put back when missing (a Core
// upgraded under a rewritten SKILL.md). Nothing else in the file is touched.

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEY = '  session_start_shards:';

// The lines openmax's SKILL.md carries under c4: (exactly as shipped).
export function shardManifestLines() {
  const budget = `{ maxChars: ${SHARD_BUDGET.maxChars}, maxTokens: ${SHARD_BUDGET.maxTokens} }`;
  return [KEY, ...Array.from({ length: SLOT_COUNT }, (_, i) => {
    const n = i + 1;
    return `    - { name: ${shardName(n)}, order: ${declaration(n).order}, entry: src/market/shards/session-start-${n}.js, budget: ${budget} }`;
  })];
}

// {lines, open, close, c4, c4End}: the frontmatter bounds and the c4 block ([c4 + 1, c4End) are its indented lines);
// null without a frontmatter.
function frontmatter(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') return null;
  const close = lines.indexOf('---', 1);
  if (close < 0) return null;
  const c4 = lines.findIndex((l, i) => i > 0 && i < close && /^c4:\s*$/.test(l));
  let c4End = c4;
  if (c4 >= 0) for (c4End = c4 + 1; c4End < close && /^\s+\S/.test(lines[c4End]); c4End++);
  return { lines, close, c4, c4End };
}

// [start, end) of the session_start_shards key and its list inside the c4 block, or null.
function shardRange(fm) {
  if (!fm || fm.c4 < 0) return null;
  const start = fm.lines.findIndex((l, i) => i > fm.c4 && i < fm.c4End && l.trimEnd() === KEY);
  if (start < 0) return null;
  let end = start + 1;
  while (end < fm.c4End && /^ {4}\S/.test(fm.lines[end])) end++;
  return [start, end];
}

export const hasShardManifest = (text) => shardRange(frontmatter(text)) !== null;

export function stripShardManifest(text) {
  const fm = frontmatter(text);
  const range = shardRange(fm);
  if (!range) return text;
  const lines = [...fm.lines];
  lines.splice(range[0], range[1] - range[0]);
  return lines.join('\n');
}

export function addShardManifest(text) {
  const fm = frontmatter(text);
  if (!fm || shardRange(fm)) return text;
  const lines = [...fm.lines];
  if (fm.c4 < 0) lines.splice(fm.close, 0, 'c4:', ...shardManifestLines());
  else lines.splice(fm.c4End, 0, ...shardManifestLines());
  return lines.join('\n');
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const { mode } = fs.statSync(file);
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

// Aligns <skillDir>/SKILL.md with the installed Core: 'stripped' / 'restored' when it was rewritten, 'unchanged',
// 'unknown' (sandboxed and the Core version unreadable: left as it is), 'not_installed' (this package is not the openmax
// skill Core reads, <zylos>/.claude/skills/openmax, e.g. a development checkout or a sandbox mount: left as it is) or
// 'failed'. Never throws. Runs from post-install and post-upgrade (first) and once at service start, so a SKILL.md an
// upgrade put back (openmax's own auto-upgrade overwrites files; a killed upgrade never reaches post-upgrade) or a Core
// changed underneath is corrected at the latest when the service starts again.
//
// Unreadable Core version, not sandboxed: the block is removed. Kept, it fails every C4 send on Core 1.0.x; removed,
// Core 1.1.0+ only stops injecting templates from the manifest until the version is readable again (then it is put
// back), and template writes are refused there anyway while the version is unknown (declarationsReady). Sandboxed: left
// as it is (the sandbox exists only on Core 1.1.0+, where Core's package metadata may be outside the mount).
export function alignSkillManifest({
  env = process.env, zylosDir = defaultZylosDir(env), skillDir = null, version = manifestCoreVersion(zylosDir, env),
  sandboxed = isSandboxed(), log = console.log, error = console.error,
} = {}) {
  if (skillDir === null) {
    if (realOrNull(path.join(zylosDir, '.claude', 'skills', 'openmax')) !== realOrNull(PACKAGE_ROOT)) return 'not_installed';
    skillDir = PACKAGE_ROOT;
  }
  const file = path.join(skillDir, 'SKILL.md');
  try {
    let manifest = manifestShards(version);
    if (manifest === null) {
      if (sandboxed) {
        log('[openmax] SKILL.md left as it is: the Core version cannot be read in this sandbox');
        return 'unknown';
      }
      log('[openmax] the Core version cannot be read (no core-package.json record, no zylos on PATH): SKILL.md is kept without c4.session_start_shards so C4 sends work on Core 1.0.x; it is put back once Core 1.1.0 or later is readable');
      manifest = false;
    }
    const text = fs.readFileSync(file, 'utf8');
    const next = manifest ? addShardManifest(text) : stripShardManifest(text);
    if (next === text) return 'unchanged';
    writeAtomic(file, next);
    if (manifest) {
      log(`[openmax] SKILL.md: c4.session_start_shards put back for Core ${version}`);
      return 'restored';
    }
    const why = version === null ? 'is unknown'
      : compareCoreVersions(version, '1.0.0-0') >= 0
      ? 'rejects it and would fail every C4 send'
      : 'does not read it (and Core 1.0.x would fail every C4 send with it)';
    log(`[openmax] SKILL.md: c4.session_start_shards removed; Core ${version ?? 'version'} ${why}. The template shards use shards.d on this Core`);
    return 'stripped';
  } catch (err) {
    error(`[openmax] SKILL.md not aligned with Core ${version ?? '(unknown)'} (${err.message})`);
    return 'failed';
  }
}
