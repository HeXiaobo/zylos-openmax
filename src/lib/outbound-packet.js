import fs from 'node:fs';
import { constants as bufferConstants } from 'node:buffer';

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
const ATTACHMENT_FIELDS = ['kind', 'path', 'name'];
const STAGING_DIR = '/zylos/data/.c4-outbound';
const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/([^/]+)$/;
const MAX_SQLITE_ID = '9223372036854775807';
// Node 20 and 22 enforce kIoMaxLength in fs/promises readFile without
// exporting it. Buffer.MAX_LENGTH alone can be larger than that read limit.
const READ_FILE_MAX_BYTES = Math.min(2 ** 31 - 1, bufferConstants.MAX_LENGTH);
// ArtifactStore's documented single-file limit (references/as-operations.md).
const AS_MAX_UPLOAD_BYTES = 5_000_000_000;
const MAX_ATTACHMENT_BYTES = Math.min(READ_FILE_MAX_BYTES, AS_MAX_UPLOAD_BYTES);

function hasFields(value, required, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id)
    && (id.length < 19 || id <= MAX_SQLITE_ID);
}

function validateAttachment(item, index) {
  const label = `attachments[${index}]`;
  if (!hasFields(item, ATTACHMENT_FIELDS) || !['image', 'file'].includes(item.kind)) {
    throw new Error(`${label} must contain kind (image or file), path and name`);
  }
  const { path, name } = item;
  if (typeof name !== 'string' || !name || /[/\0\r\n]/.test(name) || name === '.' || name === '..') {
    throw new Error(`${label}.name must be a file name`);
  }
  if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)
      || !path.slice(1).split('/').every(part => part && part !== '.' && part !== '..')) {
    throw new Error(`${label}.path must be a normalized absolute path`);
  }
  if (`${path}/`.startsWith(`${STAGING_DIR}/`) && STAGED_PATH.exec(path)?.[1] !== name) {
    throw new Error(`${label}.path must be a staged copy path ending in its attachment name`);
  }
}

// Core starts the sender and writes this packet to stdin. The sandbox has no
// C4 row lookup. Validate the wire shape before opening any attachment.
export function parseOutboundPacket(raw) {
  let packet;
  try { packet = JSON.parse(raw); }
  catch { throw new Error('C4 delivery packet must be valid JSON'); }
  if (!hasFields(packet, PACKET_FIELDS, ['attachments']) || packet.version !== 1
      || !validId(packet.c4_id) || packet.channel !== 'openmax'
      || (packet.endpoint_id !== null && typeof packet.endpoint_id !== 'string')
      || typeof packet.session_group !== 'string' || typeof packet.content !== 'string') {
    throw new Error('Invalid OpenMax C4 delivery packet (expected version 1)');
  }
  if (Object.hasOwn(packet, 'attachments')) {
    if (!Array.isArray(packet.attachments) || packet.attachments.length < 1 || packet.attachments.length > 10) {
      throw new Error('C4 delivery packet must list 1–10 attachments');
    }
    packet.attachments.forEach(validateAttachment);
  }
  return packet;
}

function unreadableAttachment(index, error) {
  return Object.assign(new Error(`Attachment ${index + 1} cannot be read (${error.code || error.message})`), {
    code: 'ATTACHMENT_UNREADABLE',
  });
}

export async function openOutboundAttachment(file, index) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let handle;
  try {
    handle = await fs.promises.open(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('expected a regular file');
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw Object.assign(
        new Error(`Attachment ${index + 1} is ${stat.size} bytes and exceeds the Node.js readFile limit of ${MAX_ATTACHMENT_BYTES} bytes for uploads`),
        { code: 'ATTACHMENT_TOO_LARGE' },
      );
    }
    return handle;
  } catch (error) {
    await handle?.close();
    if (error.code === 'ATTACHMENT_TOO_LARGE') throw error;
    throw unreadableAttachment(index, error);
  }
}

export async function readOutboundAttachment(handle, index) {
  try {
    return await handle.readFile();
  } catch (error) {
    throw unreadableAttachment(index, error);
  }
}
