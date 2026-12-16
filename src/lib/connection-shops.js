/**
 * conn.shops — the shops a connection can use, without the token.
 *
 * A TikTok Shop connection (tiktok_shop, tiktok_shop_affiliate,
 * tiktok_shop_cb, tiktok_shop_cb_affiliate) only accepts the shops saved when
 * the merchant authorized it; its get_authorized_shops action reads TikTok
 * live and can list more (every shop of a cross-border seller). cws-connect
 * hands the saved list out on Acquire as the `authorized_shops` url
 * placeholder: a JSON array string of {id, name, region, seller_type, cipher}.
 *
 * Acquire also returns the access token, which must not reach the Agent's
 * context (references/conn-operations.md, conn.acquire). This reads the
 * Acquire answer and returns ONLY the parsed shop list: no token, no other
 * credential or placeholder field. It does not write the credential cache
 * (same as conn.acquire).
 */

import { acquireCredential } from './connection-events.js';

export const AUTHORIZED_SHOPS_KEY = 'authorized_shops';

// What the Agent tells the merchant when the saved list is empty (the
// signer then refuses every shop of the connection with the same advice;
// cws-connect tiktokShopNewConnectionHint).
export const NO_SAVED_SHOPS_HINT =
  'This connection has no saved shop list, so every shop is refused. An active connection cannot be re-authorized: '
  + 'ask the merchant to create a new connection in OpenMax with the same seller account, grant it to this Agent, '
  + 'then disconnect the old one.';

const USABLE_NOTE =
  'Only these shops work with this connection. A shop that get_authorized_shops lists but is not here is not usable '
  + 'by this connection (calls with its cipher are refused with CONNECT_SHOP_NOT_AUTHORIZED); it needs a new connection.';

function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/**
 * Parse the Acquire answer's authorized_shops placeholder. Pure; exported for
 * tests. Throws (status 422, code `connection_shops_not_available`) when the
 * answer has no such placeholder (not a TikTok Shop connection, or a server
 * that does not send it yet) and (status 502, code
 * `connection_shops_invalid`) when it is not a JSON array.
 */
export function shopsFromCredential(connectionId, cred) {
  const raw = cred?.url_placeholders?.[AUTHORIZED_SHOPS_KEY];
  if (typeof raw !== 'string') {
    throw Object.assign(
      new Error('This connection does not report a saved shop list (only TikTok Shop connections do). '
        + 'Use the connector\'s own shop / account listing action instead.'),
      { status: 422, code: 'connection_shops_not_available' },
    );
  }
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) {
    throw Object.assign(new Error('The server\'s saved shop list is malformed. Report it; do not retry in a loop.'),
      { status: 502, code: 'connection_shops_invalid' });
  }
  // Copy only the five shop fields: nothing else from the answer can leak.
  const shops = list
    .filter((s) => s && typeof s === 'object' && !Array.isArray(s))
    .map((s) => ({
      id: str(s.id),
      name: str(s.name),
      region: str(s.region),
      seller_type: str(s.seller_type),
      cipher: str(s.cipher),
    }))
    .filter((s) => s.cipher !== '');
  const out = { connectionId, count: shops.length, shops };
  out.note = shops.length === 0 ? NO_SAVED_SHOPS_HINT : USABLE_NOTE;
  return out;
}

/** conn.shops {connectionId}: Acquire, then return only the saved shops. */
// The Acquire runs with sensitiveBody: its [rpc] log lines never print the
// answer (token, or e.g. an MCP connection's server headers / env).
export async function connectionShops(orgId, connectionId, { post } = {}) {
  const cred = await acquireCredential(orgId, connectionId, { post, sensitiveBody: true });
  return shopsFromCredential(connectionId, cred);
}
