import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { groupsReadNotice } from './groups-read-notice.js';

test('groups.read owner notice: one event id per plugin version, shows the exact grant command', () => {
  const version = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')).version;
  const n = groupsReadNotice();
  assert.equal(n.event_id, `openmax-groups-read-${version}`, 'deduped per plugin version by the IM owner-notice set');
  assert.equal(groupsReadNotice('2.44.0').event_id, 'openmax-groups-read-2.44.0');
  assert.ok(n.text.includes('zylos component access openmax grant groups.read --own-channel --yes'), 'the exact command');
  assert.match(n.text, /仅本频道/);
  assert.match(n.text, /Dashboard → 组件/);
  assert.equal(typeof n.kind, 'string');
});
