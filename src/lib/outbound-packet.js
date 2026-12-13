import fs from 'node:fs';

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
const ATTACHMENT_FIELDS = ['kind', 'path', 'name'];
const STAGING_DIR = '/zylos/data/.c4-outbound';
const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/([^/]+)$/;
const MAX_SQLITE_ID = '9223372036854775807';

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

export async function readOutboundAttachment(file, index) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  try {
    const handle = await fs.promises.open(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    try {
      if (!(await handle.stat()).isFile()) throw new Error('expected a regular file');
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw Object.assign(new Error(`Attachment ${index + 1} cannot be read (${error.code || error.message})`), {
      code: 'ATTACHMENT_UNREADABLE',
    });
  }
}
