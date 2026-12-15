/**
 * System skill directories (OPENM-1396), mirroring the market's exclusion
 * list in the M1 catalog contract v0.5.1 §6: skills the Agent needs to run
 * itself and to send and receive messages, matched by directory name, case
 * insensitive, `restart-` / `upgrade-` by prefix.
 *
 * ⚠️ This list ONLY applies to reads and runs of a skill's files: a Read /
 * Bash read of one of these skills' files, or a run of its script (the
 * runtime reads comm-bridge's SKILL.md before its first send and runs its
 * c4-send.js, Memory Sync reads zylos-memory's, the openmax CLIs run under
 * openmax/) is not a use of that skill — it is not listed in `skill_ids` and
 * does not affect completeness. A `Skill` tool
 * call of a system skill is listed like any other; cws-core K3 filters system
 * skills with the market's own list. If the two lists diverge, only reads of
 * a skill on one list but not the other are affected (listed here or not).
 */

const SYSTEM_SKILL_DIRS = new Set([
  // run / operate
  'activity-monitor', 'health-check', 'check-context', 'new-session',
  'component-management', 'http', 'dashboard', 'web-console', 'shell',
  // messaging, scheduling, memory
  'comm-bridge', 'scheduler', 'zylos-memory',
  // IM channel components
  'openmax', 'lark', 'feishu', 'telegram', 'wecom', 'dingtalk', 'whatsapp',
]);
const SYSTEM_SKILL_PREFIXES = ['restart-', 'upgrade-'];

/** Whether a skills/<dir> is a system skill (see the note above: file reads and runs only). */
export function isSystemSkillDir(dir) {
  if (typeof dir !== 'string' || !dir) return false;
  const d = dir.toLowerCase();
  return SYSTEM_SKILL_DIRS.has(d) || SYSTEM_SKILL_PREFIXES.some((p) => d.startsWith(p));
}
