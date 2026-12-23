import fs from 'node:fs';
import path from 'node:path';
import { downloadSignedPackage } from '../download.js';
import { MarketError } from '../http.js';
import { isCanonicalUuid } from '../ids.js';
import { inspectPackage } from '../pkg/hygiene.js';
import { PackageError } from '../pkg/zip.js';
import { SubmitError } from './pack.js';
import { newVersionUnsupported, validateUnavailable } from './submit-api.js';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const invalid = (detail) => new MarketError(detail, { status: 200, code: 'RESPONSE_INVALID', transient: false });
const outConflict = () => new SubmitError('fetch_out_not_empty', 'skill output must be absent or an empty directory');

async function request(http, orgId, method, endpoint, body) {
  try {
    return (await http.request(method, orgId, endpoint, body)).data;
  } catch (err) {
    if (validateUnavailable(err)) throw newVersionUnsupported(err);
    throw err;
  }
}

function listItem(kind, row) {
  const skill = kind === 'skill';
  const id = skill ? row?.skill_id : row?.template_id;
  if (!isCanonicalUuid(id)) throw invalid('created list entry has no resource id');
  const latest = skill ? row.latest_version : row;
  return {
    kind, id, slug: row.slug, name: row.name,
    version_id: (skill ? latest?.skill_version_id : latest?.template_version_id) ?? null,
    version: latest?.version ?? null,
    status: latest?.status ?? null,
  };
}

export async function myCreated({ http, orgId, kind }) {
  const items = [];
  for (const type of kind ? [kind] : ['skill', 'template']) {
    const data = await request(http, orgId, 'GET', `/me/${type}s/created`);
    if (!Array.isArray(data?.items)) throw invalid('created list has no items array');
    items.push(...data.items.map((row) => listItem(type, row)));
  }
  return items;
}

function outputStat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function checkSkillOutput(out) {
  const stat = outputStat(out);
  if (stat && (!stat.isDirectory() || fs.readdirSync(out).length)) throw outConflict();
  return stat;
}

function writeSkill(out, files) {
  const existed = checkSkillOutput(out);
  if (!existed) {
    try {
      fs.mkdirSync(out, { mode: 0o700 });
    } catch (err) {
      if (err.code === 'EEXIST') throw outConflict();
      throw err;
    }
  }
  const made = [];
  try {
    for (const { path: relative, data } of files) {
      const segments = relative.split('/');
      let target = out;
      for (const segment of segments.slice(0, -1)) {
        target = path.join(target, segment);
        if (made.includes(target)) continue;
        fs.mkdirSync(target, { mode: 0o700 });
        made.push(target);
      }
      target = path.join(out, relative);
      const fd = fs.openSync(target, 'wx', 0o600);
      made.push(target);
      try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    }
  } catch (err) {
    for (const target of made.reverse()) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(target);
      else fs.rmSync(target, { force: true });
    }
    if (!existed) fs.rmdirSync(out);
    throw err;
  }
}

export async function fetchVersion({ http, orgId, skillVersion, templateVersion, out, emulatorOrigin, fetchImpl }) {
  if (skillVersion) {
    checkSkillOutput(out);
    const link = await request(http, orgId, 'POST', `/me/skill-versions/${skillVersion}:package-url`, {});
    if (link?.skill_version_id !== skillVersion || typeof link.download_url !== 'string') throw invalid('skill package link does not match the requested version');
    const bytes = await downloadSignedPackage({ url: link.download_url, sha: link.sha256, size: link.size, emulatorOrigin, fetchImpl });
    let files;
    try {
      ({ files } = inspectPackage(bytes));
    } catch (err) {
      if (err instanceof PackageError) throw new SubmitError('PACKAGE_UNSAFE', err.message);
      throw err;
    }
    writeSkill(out, files);
    return { skill_version_id: skillVersion, base_version_id: skillVersion, out };
  }
  if (outputStat(out)) throw new SubmitError('fetch_out_exists', 'manifest output already exists');
  const d = await request(http, orgId, 'POST', `/me/template-versions/${templateVersion}:manifest`, {});
  if (d?.template_version_id !== templateVersion || !isCanonicalUuid(d.template_id) || !object(d.manifest)
      || typeof d.manifest.id !== 'string' || !d.manifest.id || typeof d.manifest.version !== 'string' || !d.manifest.version) {
    throw invalid('manifest does not match the requested template version');
  }
  let fd;
  try {
    fd = fs.openSync(out, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new SubmitError('fetch_out_exists', 'manifest output already exists');
    throw err;
  }
  try {
    fs.writeFileSync(fd, `${JSON.stringify(d.manifest, null, 2)}\n`);
  } catch (err) {
    fs.rmSync(out, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  return { template_id: d.template_id, base_version_id: templateVersion, manifest_sha256: d.manifest_sha256, out };
}
