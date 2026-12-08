import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

// #359 R1 P2: on a fresh self-hosted install self.member_id is empty until the
// first org-scoped token exchange writes it back from the JWT claims. The
// comm-bridge listens for that write-back to restart the market module, which
// exits with a configuration error (78) while member_id is missing.

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'token-mid-'));
process.env.HOME = HOME;
process.env.COCO_API_KEY = 'cwsk_test';
process.env.COCO_API_URL = 'http://127.0.0.1:65535';
process.env.COCO_RPC_LOG = '0';
delete process.env.COCO_MEMBER_ID;

const ORG = '0b6f4f3e-1111-4c2a-9d1e-aaaaaaaaaaaa';
const MEMBER = '7d3e2c1b-2222-4b3a-8c2d-bbbbbbbbbbbb';
const CONFIG = path.join(HOME, 'zylos/components/openmax/config.json');
fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
fs.writeFileSync(CONFIG, JSON.stringify({ orgs: { acme: { org_id: ORG, self: { member_id: '', name: '' } } } }));

const { exchange, onMemberIdWriteBack } = await import('./token.js');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;

const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({
    access_token: jwt({ member_id: MEMBER, org_id: ORG }),
    access_token_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    refresh_token: 'r1',
    refresh_token_expires_at: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
  }),
});
after(() => { globalThis.fetch = realFetch; fs.rmSync(HOME, { recursive: true, force: true }); });

test('listeners fire once when an empty self.member_id is written back', async () => {
  const seen = [];
  // Registered first, so the assertion below proves a throwing listener does
  // not stop the ones registered after it (#359 R2 P3-3).
  const throwing = onMemberIdWriteBack(() => { throw new Error('listener boom'); });
  const off = onMemberIdWriteBack((orgId, memberId) => seen.push([orgId, memberId]));
  await exchange(ORG);
  assert.equal(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).orgs.acme.self.member_id, MEMBER);
  assert.deepEqual(seen, [[ORG, MEMBER]]); // a throwing listener does not stop the others
  // Already set: a later exchange leaves it alone and does not notify again.
  await exchange(ORG);
  assert.equal(seen.length, 1);
  off();
  throwing();
});
