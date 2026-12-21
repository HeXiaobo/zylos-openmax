/**
 * The owner notice about openmax's Dashboard `groups.read` permission (#497).
 *
 * On a multi-session host the progress steps of a message are read from
 * Core's events of its session group (src/lib/activity/session-events.js),
 * which needs `groups.read` for openmax's own channel (declared in SKILL.md
 * `sandbox.dashboard_api`). openmax does not grant it to itself. When Core
 * refuses that read (HTTP 403), the cards show status only and the owner is
 * told once how to grant it.
 *
 * Sent through the IM owner-notice path (the same one-time path as the #418
 * grants notice: Core's c4-owner-notice, deduped by event_id in a persisted
 * set), once per plugin version.
 */

import fs from 'node:fs';

export const GROUPS_READ_GRANT_COMMAND = 'zylos component access openmax grant groups.read --own-channel --yes';

const TEXT = 'openmax 没有 Dashboard 权限 groups.read（仅本频道）。'
  + '在多会话模式下，OpenMax 进度卡因此只显示“处理中 / 完成”，不显示执行步骤。'
  + `如需显示步骤，请运行：${GROUPS_READ_GRANT_COMMAND}`
  + '（或在 Dashboard → 组件中为 openmax 开启 groups.read，并选择“仅本频道”）。';

function pluginVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')).version;
    return typeof v === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(v) ? v : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The notice for an IM owner-notice handler: `{ event_id, kind, text }`. */
export function groupsReadNotice(version = pluginVersion()) {
  return { event_id: `openmax-groups-read-${version}`, kind: 'groups_read_grant', text: TEXT };
}
