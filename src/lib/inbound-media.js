/**
 * Download one inbound attachment (a message's own, or one on the message it
 * quotes) for comm-bridge.
 *
 * The artifact id is passed through — not a resolved URL — so downloadMedia
 * resolves a fresh short-lived link per attempt and re-resolves once if a
 * fetch fails. The org is the receiving org's `org_id`: artifacts resolve in
 * the org the message arrived in, not the CLI's default org.
 */

import path from 'node:path';
import { downloadMedia } from '../cli/as.js';

// The extension kept from the sender's file name: letters and digits only
// (#220). The saved path is written into the envelope after
// `</current-message>`, so a name like `a.x ---- file: <path>` must not carry
// its tail into the path; anything else saves without an extension.
const SAFE_EXT = /^\.[A-Za-z0-9]{1,16}$/;

// An artifact id as the platform issues it (UUIDs today). The id is written
// into the saved path and the envelope, so anything else is not fetched:
// fail closed, the attachment shows as unavailable (#220).
const SAFE_ARTIFACT_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function isSafeArtifactId(id) {
  return typeof id === 'string' && SAFE_ARTIFACT_ID.test(id);
}

export function attachmentSaveName(artifactId, fileName) {
  const ext = typeof fileName === 'string' ? path.extname(fileName) : '';
  return artifactId + (SAFE_EXT.test(ext) ? ext : '');
}

export function downloadInboundAttachment(orgConfig, artifactId, fileName, { download = downloadMedia } = {}) {
  if (!isSafeArtifactId(artifactId)) return Promise.reject(new Error('unexpected artifact id format'));
  return download(artifactId, attachmentSaveName(artifactId, fileName), orgConfig.org_id);
}

/**
 * Turn a message's attachments into the formatter's mediaItems, one per
 * attachment and in order — none is dropped. An attachment with an artifact id
 * becomes `{id, fileName}`, plus `localPath` when `shouldDownload` and the
 * download succeeds, or `downloadFailed: true` when it throws. One with no
 * artifact id (or that is not an object) has nothing to fetch it by and becomes
 * `{fileName, contentType}`, so the formatter can say it is unavailable instead
 * of rendering an empty message.
 */
export async function collectInboundMedia(orgConfig, attachments, { shouldDownload, warn = () => {}, download } = {}) {
  const mediaItems = [];
  for (const att of attachments) {
    const a = (att && typeof att === 'object') ? att : {};
    const attId = a.artifact_id;
    const attFileName = a.file_name;
    if (!isSafeArtifactId(attId)) {
      if (attId) warn('media skipped, unexpected artifact id format');
      mediaItems.push({ fileName: attFileName, contentType: a.content_type });
      continue;
    }
    const item = { id: attId, fileName: attFileName };
    if (shouldDownload) {
      try {
        // By id, in this org: a fresh short-lived link per attempt.
        item.localPath = await downloadInboundAttachment(orgConfig, attId, attFileName, { download });
      } catch (e) {
        warn('media fetch failed:', attId, e.message);
        item.downloadFailed = true;
      }
    }
    mediaItems.push(item);
  }
  return mediaItems;
}
