// Built-in creation skills (expert-builder, skill-builder) shipped in src/market/builtin-skills and copied into the
// Agent's skills directory by market-setup on install and upgrade.
//
// <dataDir>/builtin-skills.json records the sha256 of every file as it was last installed. On a later run a file is
//   missing                         → written
//   equal to the shipped file       → left as is (recorded)
//   equal to the recorded sha256    → unmodified, overwritten with the shipped file
//   anything else (or not a file)   → user-modified, kept; its old record is kept so it stays detected
// A file the previous payload had and this one drops is removed only when unmodified.
//
// A skill of the same name installed from the marketplace wins: the built-in copy is skipped, nothing is touched, and
// the skip is recorded for `status`. The marketplace records an install as <dataDir>/state/<scope>/installs.json
// (keyed by skill_id, carrying the slug) and lands it as market--<slug>/ with the .market-managed marker, in the skills
// directory or the disabled area; either counts. A revoked install (state revoked_disabled, its copy quarantined) does
// not: the built-in one is installed again.
// A directory of the same name that this module never installed (a local skill of the user's, or an empty or partial
// directory) is skipped too, unless its SKILL.md is the shipped one.
// A built-in skill whose directory the owner deleted is an opt-out: it is recorded as removed-by-owner and never
// written again until its entry is taken out of <dataDir>/builtin-skills.json (or openmax is uninstalled).
//
// Per skill the recorded state is one of
//   installed                 first install, or nothing to change
//   updated                   an upgrade wrote or removed files
//   user-modified-kept        files were updated, but user-modified ones were kept (listed in user_modified)
//   skipped-market-installed  the marketplace copy is present
//   skipped-local-skill       a directory of the same name that this module did not install is present
//   removed-by-owner          the owner deleted the installed skill directory: not written again
//   skipped-not-directory     <skillsDir>/<name> exists and is not a directory
//   skipped-module-off        setup ran with market.mode "off": nothing installed or updated
//   skipped-standalone-client left by 2.41.0 betas, whose setup skipped them while the standalone client was present;
//                             no longer recorded (cws-marketplace #158): the built-in skills are installed either way
//   failed                    an error (in error)
//   uninstalled-user-modified-kept  openmax was uninstalled; the user-modified files were left (in user_modified)
//
// On uninstall (removeBuiltinSkills) a recorded file is removed only when it still has its recorded sha256; the rest is
// kept and listed, directories left empty are removed, and a skill's entry is dropped once nothing of it is left.
//
// Never throws: a failure is logged and recorded per skill.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_DIR_PREFIX } from '../../land.js';
import { readMarker } from '../../skills.js';

export const BUILTIN_SKILLS = Object.freeze(['expert-builder', 'skill-builder']);
export const BUILTIN_STATE = 'builtin-skills.json';
export const PAYLOAD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'builtin-skills');
const PREFIX = '[openmax market]';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } };

// Relative paths (with '/') of the regular files under dir, sorted.
export function listFiles(dir, rel = '') {
  const out = [];
  for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (ent.name !== '__pycache__') out.push(...listFiles(dir, r));
    } else if (ent.isFile()) out.push(r);
  }
  return out.sort();
}

// sha256 of a regular file; null when missing; 'not-a-file' for a symlink, a directory, anything else, or a file
// below a symlinked or non-directory parent inside the skill directory (never written through).
function currentSha(root, rel) {
  let dir = root;
  for (const seg of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, seg);
    const st = lstatOrNull(dir);
    if (!st) return null;
    if (!st.isDirectory()) return 'not-a-file';
  }
  const file = path.join(root, ...rel.split('/'));
  const st = lstatOrNull(file);
  if (!st) return null;
  return st.isFile() ? sha256(fs.readFileSync(file)) : 'not-a-file';
}

function writeFileAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    throw err;
  }
}

export function statePath(dataDir) {
  return path.join(dataDir, BUILTIN_STATE);
}

export function readBuiltinState(dataDir) {
  try {
    const doc = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return doc && typeof doc === 'object' && doc.skills && typeof doc.skills === 'object' ? doc : { skills: {} };
  } catch {
    return { skills: {} };
  }
}

function writeBuiltinState(dataDir, doc) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(statePath(dataDir), `${JSON.stringify(doc, null, 2)}\n`, 0o600);
}

// Slugs of the live marketplace install records (revoked ones left out), over every state scope (org/member) under
// dataDir.
function recordedSlugs(dataDir) {
  const slugs = new Set();
  let scopes = [];
  try { scopes = fs.readdirSync(path.join(dataDir, 'state'), { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { /* none */ }
  for (const s of scopes) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dataDir, 'state', s.name, 'installs.json'), 'utf8'));
      for (const r of Object.values(doc && typeof doc === 'object' ? doc : {})) {
        if (typeof r?.slug === 'string' && r.state !== 'revoked_disabled') slugs.add(r.slug);
      }
    } catch { /* no installs in this scope */ }
  }
  return slugs;
}

// Where the marketplace copy of a skill is, or null: market--<name> carrying the marker (enabled or disabled), else a
// live install record for that slug (e.g. an install still in progress).
export function marketplaceCopy(name, { skillsDir, dataDir }) {
  for (const dir of [path.join(skillsDir, `${SKILL_DIR_PREFIX}${name}`), path.join(dataDir, 'disabled', `${SKILL_DIR_PREFIX}${name}`)]) {
    if (readMarker(dir)) return dir;
  }
  return recordedSlugs(dataDir).has(name) ? `installs record for ${name}` : null;
}

function frontmatterVersion(file) {
  try {
    return /^version:\s*(\S+)\s*$/m.exec(fs.readFileSync(file, 'utf8').split(/^---$/m)[1] ?? '')?.[1] ?? null;
  } catch {
    return null;
  }
}

const OPTED_OUT = 'removed-by-owner';

// The owner opted out: the skill was recorded as opted out before, or files of it were recorded as installed and its
// directory is gone now. After an uninstall that kept files the directory may be gone too; a reinstall writes it again.
function optedOut(name, prior, skillsDir) {
  if (prior?.state === OPTED_OUT) return true;
  if (!prior?.files || !Object.keys(prior.files).length || prior.state === 'uninstalled-user-modified-kept') return false;
  return lstatOrNull(path.join(skillsDir, name)) === null;
}

function syncOne(name, { skillsDir, payloadDir, prev }) {
  const src = path.join(payloadDir, name);
  const dst = path.join(skillsDir, name);
  const dstSt = lstatOrNull(dst);
  if (dstSt && !dstSt.isDirectory()) return { result: { state: 'skipped-not-directory', dir: dst }, files: prev };
  if (dstSt && !prev) {
    const cur = currentSha(dst, 'SKILL.md');
    if (cur !== sha256(fs.readFileSync(path.join(src, 'SKILL.md')))) {
      return { result: { state: 'skipped-local-skill', dir: dst }, files: prev };
    }
  }
  const recorded = { ...(prev ?? {}) };
  const files = {};
  const written = [];
  const removed = [];
  const userModified = [];
  for (const rel of listFiles(src)) {
    const from = path.join(src, rel);
    const data = fs.readFileSync(from);
    const want = sha256(data);
    const cur = currentSha(dst, rel);
    delete recorded[rel];
    if (cur === want) files[rel] = want;
    else if (cur === null || (prev?.[rel] && cur === prev[rel])) {
      writeFileAtomic(path.join(dst, ...rel.split('/')), data, fs.statSync(from).mode & 0o111 ? 0o755 : 0o644);
      files[rel] = want;
      written.push(rel);
    } else {
      userModified.push(rel);
      if (prev?.[rel]) files[rel] = prev[rel];
    }
  }
  // Files dropped from the payload: removed when unmodified, kept (and still recorded) otherwise.
  for (const [rel, sha] of Object.entries(recorded)) {
    const cur = currentSha(dst, rel);
    if (cur === null) continue;
    if (cur === sha) {
      fs.rmSync(path.join(dst, ...rel.split('/')));
      removed.push(rel);
    } else {
      userModified.push(rel);
      files[rel] = sha;
    }
  }
  let state = 'installed';
  if (userModified.length) state = 'user-modified-kept';
  else if (prev && (written.length || removed.length)) state = 'updated';
  return {
    result: {
      state, dir: dst, version: frontmatterVersion(path.join(src, 'SKILL.md')),
      written: written.length, removed: removed.length, user_modified: userModified.sort(),
    },
    files,
  };
}

export function installBuiltinSkills({
  skillsDir, dataDir, payloadDir = PAYLOAD_DIR, names = BUILTIN_SKILLS, now = Date.now, log = console.log, error = console.error,
}) {
  const prior = readBuiltinState(dataDir);
  const doc = { updated_at: new Date(now()).toISOString(), skills: {} };
  for (const name of names) {
    const prev = prior.skills[name]?.files;
    try {
      const market = marketplaceCopy(name, { skillsDir, dataDir });
      let out;
      if (optedOut(name, prior.skills[name], skillsDir)) {
        out = { result: { state: OPTED_OUT, dir: path.join(skillsDir, name), version: prior.skills[name].version ?? null } };
      } else if (market) out = { result: { state: 'skipped-market-installed', dir: market }, files: prev };
      else {
        fs.mkdirSync(skillsDir, { recursive: true });
        out = syncOne(name, { skillsDir, payloadDir, prev });
      }
      doc.skills[name] = { ...out.result, ...(out.files ? { files: out.files } : {}) };
      log(`${PREFIX} ${describeBuiltin({ name, ...out.result })}`);
    } catch (err) {
      doc.skills[name] = { state: 'failed', error: err.message, ...(prev ? { files: prev } : {}) };
      error(`${PREFIX} ${describeBuiltin(doc.skills[name], name)}`);
    }
  }
  try {
    writeBuiltinState(dataDir, doc);
  } catch (err) {
    error(`${PREFIX} builtin skills state not saved: ${err.message}`);
  }
  return doc;
}

// Setup did not run the copy (module off, or the standalone client present): every built-in skill is recorded with that
// state; file hashes and version of an earlier install are kept, so a later run still detects user changes.
export function recordBuiltinSkip({ dataDir, state, names = BUILTIN_SKILLS, now = Date.now, log = console.log, error = console.error }) {
  const prior = readBuiltinState(dataDir);
  const doc = { updated_at: new Date(now()).toISOString(), skills: {} };
  for (const name of names) {
    const p = prior.skills[name] ?? {};
    if (p.state === OPTED_OUT) {
      doc.skills[name] = p;
      log(`${PREFIX} ${describeBuiltin(p, name)}`);
      continue;
    }
    doc.skills[name] = { state, ...(p.version ? { version: p.version } : {}), ...(p.files ? { files: p.files } : {}) };
    log(`${PREFIX} ${describeBuiltin(doc.skills[name], name)}`);
  }
  try {
    writeBuiltinState(dataDir, doc);
  } catch (err) {
    error(`${PREFIX} builtin skills state not saved: ${err.message}`);
  }
  return doc;
}

// Removes the parent directories of rel inside root that are left empty, deepest first, then root itself when empty.
function pruneEmpty(root, rel) {
  const segs = rel.split('/').slice(0, -1);
  for (let i = segs.length; i >= 0; i--) {
    const dir = path.join(root, ...segs.slice(0, i));
    try {
      if (!lstatOrNull(dir)?.isDirectory() || fs.readdirSync(dir).length) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
  }
}

// Uninstall: removes every recorded file that still has its recorded sha256 and keeps (and lists) the others. Returns
// { skills: [{ name, dir, removed, kept: [rel...] }] }. Never throws.
export function removeBuiltinSkills({ skillsDir, dataDir, now = Date.now, log = console.log, error = console.error }) {
  const prior = readBuiltinState(dataDir);
  const doc = { updated_at: new Date(now()).toISOString(), skills: {} };
  const out = [];
  for (const [name, s] of Object.entries(prior.skills)) {
    if (s.state === OPTED_OUT) continue; // nothing on disk; a reinstall starts afresh
    const dst = path.join(skillsDir, name);
    const kept = [];
    const left = {};
    let removed = 0;
    try {
      const dstSt = lstatOrNull(dst);
      for (const [rel, sha] of Object.entries(s.files ?? {})) {
        const cur = dstSt?.isDirectory() ? currentSha(dst, rel) : null;
        if (cur === null) continue;
        if (cur === sha) {
          fs.rmSync(path.join(dst, ...rel.split('/')));
          removed++;
          pruneEmpty(dst, rel);
        } else {
          kept.push(rel);
          left[rel] = sha;
        }
      }
    } catch (err) {
      error(`${PREFIX} builtin skill ${name} not removed: ${err.message}`);
      doc.skills[name] = s;
      out.push({ name, dir: dst, removed, kept: Object.keys(s.files ?? {}).sort(), error: err.message });
      continue;
    }
    kept.sort();
    out.push({ name, dir: dst, removed, kept });
    if (kept.length) {
      doc.skills[name] = { state: 'uninstalled-user-modified-kept', dir: dst, version: s.version ?? null, user_modified: kept, files: left };
      log(`${PREFIX} builtin skill ${name}: ${removed} file(s) removed; user-modified, kept in ${dst}: ${kept.join(', ')}`);
    } else log(`${PREFIX} builtin skill ${name} removed (${removed} file(s))`);
  }
  try {
    if (Object.keys(doc.skills).length) writeBuiltinState(dataDir, doc);
    else fs.rmSync(statePath(dataDir), { force: true });
  } catch (err) {
    error(`${PREFIX} builtin skills state not saved: ${err.message}`);
  }
  return { skills: out };
}

// One line per skill, shared by the setup log and `status`.
export function describeBuiltin(s, name = s.name) {
  const head = `builtin skill ${name}${s.version ? ` ${s.version}` : ''}`;
  switch (s.state) {
    case 'skipped-market-installed': return `${head} skipped: the marketplace-installed copy is kept (${s.dir})`;
    case 'skipped-local-skill': return `${head} skipped: a local skill of the same name is present (${s.dir})`;
    case OPTED_OUT: return `${head} not installed: the owner deleted it (${s.dir}); remove its entry from builtin-skills.json to get it back`;
    case 'skipped-not-directory': return `${head} skipped: ${s.dir} exists and is not a directory`;
    case 'skipped-module-off': return `${head} skipped: the market module is off (market.mode "off"); not installed or updated`;
    case 'skipped-standalone-client': return `${head} skipped: the standalone om-marketplace-client is present; not installed or updated`;
    case 'uninstalled-user-modified-kept': return `${head} uninstalled; user-modified, kept: ${(s.user_modified ?? []).join(', ')}`;
    case 'failed': return `${head} FAILED: ${s.error}`;
    case 'user-modified-kept': return `${head} ${s.written ? 'updated' : 'installed'}; user-modified, not overwritten: ${(s.user_modified ?? []).join(', ')}`;
    default: return `${head} ${s.state}${s.written || s.removed ? ` (${s.written ?? 0} file(s) written, ${s.removed ?? 0} removed)` : ''}`;
  }
}

// The status view: per skill its state without the file hashes.
export function builtinStatus(dataDir) {
  const doc = readBuiltinState(dataDir);
  return Object.entries(doc.skills).map(([name, s]) => ({
    name, state: s.state, version: s.version ?? null, dir: s.dir ?? null, user_modified: s.user_modified ?? [], error: s.error ?? null,
  }));
}

export function renderBuiltinStatus(list) {
  return [`builtin skills (${list.length}):`, ...list.map((s) => `  ${describeBuiltin(s)}`)];
}
