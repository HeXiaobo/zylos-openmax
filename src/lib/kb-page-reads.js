/**
 * The revision of a knowledge-base page this Agent last read the body of (or
 * wrote itself), so `kb.page_content_write` without `baseRevisionId` still
 * writes with a base: a person's edit saved after that read is then refused
 * (409 KB_REVISION_CONFLICT) instead of silently overwritten.
 *
 * The CLI runs as a new process for every command, so the record lives in
 * files: <openmax data dir>/kb-page-reads/<sha256(org, page)>.json, one per
 * page, holding {org_id, page_id, revision_id, at, via}. Each file is replaced
 * atomically (temporary file + rename), so a reader never sees half a record.
 * Recorded by the body reads (kb.page_get with includeBody / saveTo,
 * kb.page_content, kb.page_html_blocks) and by the Agent's own writes
 * (kb.page_create, kb.page_content_write, kb.page_html_edit). A metadata-only
 * kb.page_get is not a read of the body and records nothing.
 *
 * Recording is best effort: a record that cannot be written never fails the
 * command (the write then falls back to the page's current revision, and
 * says so). An explicit `baseRevisionId` always wins over the record.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openmaxDataDir } from './sandbox.js';

// Files kept; older ones (by modification time) are removed past this.
export const PAGE_READS_MAX = 500;

export function pageReadsDir() {
  return path.join(openmaxDataDir(), 'kb-page-reads');
}

function recordFile(orgId, pageId) {
  const key = crypto.createHash('sha256').update(`${orgId}\n${pageId}`).digest('hex').slice(0, 32);
  return path.join(pageReadsDir(), `${key}.json`);
}

const isRevision = value => Number.isSafeInteger(value) && value >= 1;

function prune(dir, keep) {
  let names;
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch {
    return;
  }
  if (names.length <= PAGE_READS_MAX) return;
  const files = [];
  for (const name of names) {
    try {
      files.push({ file: path.join(dir, name), mtime: fs.statSync(path.join(dir, name)).mtimeMs });
    } catch { /* removed meanwhile */ }
  }
  // Newest first; the record just written always stays.
  files.sort((a, b) => (b.file === keep) - (a.file === keep) || b.mtime - a.mtime);
  for (const { file } of files.slice(PAGE_READS_MAX)) {
    try { fs.unlinkSync(file); } catch { /* removed meanwhile */ }
  }
}

/** Records that the body of revision `revisionId` was read (or written). */
export function recordPageRead({ orgId, pageId, revisionId, via }) {
  if (!orgId || typeof pageId !== 'string' || pageId === '' || !isRevision(revisionId)) return false;
  const file = recordFile(orgId, pageId);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({
      org_id: orgId, page_id: pageId, revision_id: revisionId, at: new Date().toISOString(), via,
    }));
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* not written */ }
    return false;
  }
  prune(path.dirname(file), file);
  return true;
}

/** The last recorded read of the page: {revision_id, at, via}, or null. */
export function lastPageRead(orgId, pageId) {
  if (!orgId || typeof pageId !== 'string' || pageId === '') return null;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(recordFile(orgId, pageId), 'utf8'));
  } catch {
    return null;
  }
  if (!record || record.org_id !== orgId || record.page_id !== pageId || !isRevision(record.revision_id)) return null;
  return { revision_id: record.revision_id, at: typeof record.at === 'string' ? record.at : null, via: record.via ?? null };
}
