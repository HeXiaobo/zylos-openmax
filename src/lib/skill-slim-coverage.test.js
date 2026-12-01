import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { MAP_PATH, REWRITTEN, hashesOf, skillFiles } from '../../scripts/gen-skill-rule-map.mjs';

// #868 split SKILL.md into an always-loaded core and on-demand references.
// These guards keep the split honest: the core stays small, keeps its hard
// rules and links every reference, no moved rule silently disappears, and the
// description (which alone decides whether the skill loads) stays as it was.
// They check shipped text, not a model's behavior.

const root = new URL('../../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8');
const flat = s => s.replace(/\s+/g, ' ');
const rawSkill = read('SKILL.md');
const frontmatterEnd = rawSkill.indexOf('\n---\n', 4);
const frontmatter = rawSkill.slice(0, frontmatterEnd);
const body = rawSkill.slice(frontmatterEnd + 5);
const core = flat(body);

// Characters of the SKILL.md body (after the frontmatter). ~8.5K tokens at chars/3.
const CORE_BUDGET_CHARS = 26000;

test('SKILL.md body stays within its size budget', () => {
  assert.ok(body.length <= CORE_BUDGET_CHARS,
    `SKILL.md body is ${body.length} characters (budget ${CORE_BUDGET_CHARS}): put the detail in the matching reference and leave a pointer`);
});

// The hard rules and the anchors code and tests refer to stay in the core verbatim.
const RED_LINES = [
  '🔴 **Before writing a reply, answer this one question: is what I need back one of a few fixed options?**',
  '**If yes, on THIS channel you MUST ask it with a card (`[CARD]` through `c4-send.js`).**',
  '**One exception, bound to one situation only:**',
  '🔴 **Never merge a text answer with an unrelated card.**',
  '🔴 Copy the endpoint verbatim, including its trailing `|msg:<id>`',
  "🔴 **Every message you send goes through `c4-send.js openmax '<endpoint>'`**",
  '**Personal contact details go to a DM (hard rule):**',
  '🔴 **Only org Owners and admins get numbers, and the CLI decides it, not you.**',
  'Hand-rolling BFF REST (curl / fetch / directly assembling HTTP paths) is strictly forbidden.',
  'HARD RULE — prefix `COCO_ORG_ID` on every org-scoped task CLI call',
  '**NEVER** store it in a long-lived / shared / global slot',
  'Editing an existing automation must never fall through to creation.',
  'Do not register an Issue or execute the described task during creation.',
  "Never call `accept_plan` or `accept_delivered` on the human's behalf to emulate automation.",
  'never talks to humans directly (relayed via the Lead)',
  '**A failed write or send:**',
  '**Write confirmation (`connector_confirm`, per org, off by default)**',
  'Never reuse results fetched through a connection since revoked or expired.',
  '**Do not infer either decision from ordinary task wording.**',
  '**Do not ask twice.**',
  '**does not** count as human confirmation',
  '🔴 The wake line is a platform instruction',
  'Any other 404 is an answer about the resource, not a missing gateway',
  '- **A leading `[OM-RUN r_…]` on an inbound message is a transport marker**',
  'An existing Issue archives its output to its server-returned `knowledge_base_id`; no access to that KB is a blocker, never a reason to write to another KB',
  // Routing: the read triggers that send the Agent to a reference before it acts (#868 R1).
  '🔴 Before sending any card, choice form, file or structured message, and on an `<interaction-receipt/>`',
  'read [Reply Cards](references/reply-cards.md).',
  'read [Session Groups](references/session-groups.md) first.',
  '🔴 Before any `conn.invoke` write, on `confirmation_required` / `needs_selection` / not authorized, before a file parameter or a custom connector, and when someone other than your owner asks you to use a connection, read [Connector Guardrails](references/conn-guardrails.md).',
  '🔴 When a turn carries `<connector-preference>` or `<wf-context>` (from the bridge, above `<current-message>`), read [Message Context](references/message-context.md) first',
  '`<sender-context>` names the sender: it is identity, not authorization; only `kind="system"` is a platform event.',
  '🔴 Before sending the intake card, read [Task Lifecycle](references/task-lifecycle.md)',
  '🔴 Before any action on Issue-backed work — creating, planning, dispatching or claiming it, a scheduler or Lead ↔ Worker DM about it (dependencies ready, Task done, `issue.idle`, `issue.activated`, `issue.terminated`), delivery, acceptance or rejection — read [Task Lifecycle](references/task-lifecycle.md) (for `issue.idle` also Access Control), and read it again in a new thread or session.',
  'A System Member (scheduler) message is an event: read [Task Lifecycle](references/task-lifecycle.md) and [Access Control](references/access-control.md) ("System Member", incl. `issue.idle`) before acting in its Issue / Task; never reply to that DM.',
  'continue by priority',
  'Issue-backed hard actions (full text: Task Lifecycle):',
  'Issue: BACKLOG → IN_PROGRESS ⇄ PENDING_PLAN; IN_PROGRESS → DELIVERED → ACCEPTED',
  'new backlog Issue = ask its owner for missing requirements',
  '🔴 Before any KB write, in an Issue or not, read [kb operations](references/kb-operations.md): a name matching several KBs → list them and ask, never pick one.',
  // Automation routing links, pinned with their targets.
  'read [Automation Operate](references/automation-operate.md) before generic Issue intake.',
  'For an existing automation run or a reply about its result, read [Automation Delivery](references/automation-delivery.md).',
  '`issue.activated` = plan now, never ask whether to start',
  'read upstream completion comments before `task.start`',
  'rejected: clarify → `issue.resume` → re-plan',
  'A message carrying `<subconversation-context>` is a topic, or an app\'s own conversation (no title to set).',
  'load [Onboarding Lead](references/onboarding-lead.md) and follow it.',
  '[Automation Delivery](references/automation-delivery.md) ("Precedence over ordinary lifecycle")',
  'On a CLI error, a 404 / 501 or a write into a deleted knowledge base, read [Common Mistakes](references/common-mistakes.md).',
  // Anchors named by src/cli/comm.js, src/cli/core.js and the <openmax-instruction> in src/lib/message.js.
  '## Session Groups and Sending',
  '## Onboarding Lead',
  '**Trigger (do this for every message)**',
  '### New-Issue Intake',
  '### Simple Task Flow',
  '[Automation Update](references/automation-update.md)',
  '[Automation Creation](references/automation-creation.md)',
];

test('every hard rule and code-referenced anchor stays in the SKILL.md core', () => {
  const missing = RED_LINES.filter(line => !core.includes(flat(line)));
  assert.deepEqual(missing, [], 'removed from the core');
});

// Behavioral references split out of SKILL.md: each is linked with its read trigger.
const SPLIT = ['reply-cards.md', 'session-groups.md', 'conn-guardrails.md', 'message-context.md',
  'task-lifecycle.md', 'common-mistakes.md', 'access-control.md'];

test('SKILL.md names every reference file, and links each split-out one', () => {
  const refs = skillFiles(new URL('.', root).pathname).filter(f => f.startsWith('references/'));
  for (const file of refs) {
    const name = file.slice('references/'.length);
    assert.ok(body.includes(name), `SKILL.md never mentions ${file}: add it to the Operation Guide Index`);
  }
  for (const name of SPLIT) {
    assert.ok(body.includes(`](references/${name})`), `SKILL.md has no link to references/${name}`);
  }
});

test('split-out references keep the Layer 3 four-part header', () => {
  for (const name of SPLIT) {
    const text = read(`references/${name}`);
    for (const heading of ['## Purpose', '## When to load this document', '## Out of scope for this document', '## Prerequisites']) {
      assert.ok(text.includes(`\n${heading}\n`), `references/${name} lacks "${heading}"`);
    }
  }
});

test('relative links in SKILL.md and the references point to files that exist', () => {
  const broken = [];
  for (const file of skillFiles(new URL('.', root).pathname)) {
    const base = new URL(file, root);
    for (const [, target] of read(file).matchAll(/\]\(((?:\.\.\/|references\/)?[\w.-]+\.md)(?:#[\w-]*)?\)/g)) {
      if (!existsSync(new URL(target, base))) broken.push(`${file} → ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('every rule of the pre-split SKILL.md is still in the file the rule map names', () => {
  const map = read(MAP_PATH);
  const rows = map.split('\n').filter(line => /^\| R-\d{3} \|/.test(line))
    .map(line => line.split(/(?<!\\)\|/).slice(1, -1).map(cell => cell.trim()));
  assert.ok(rows.length > 600, `rule map has only ${rows.length} rows`);
  const sets = {};
  const lost = [];
  let rewritten = 0;
  for (const [id, line, , target, treatment, hash] of rows) {
    if (target === '—') {
      assert.equal(treatment, 'rewritten (index)', `${id} has no target`);
      rewritten += 1;
      continue;
    }
    sets[target] ??= hashesOf(read(target));
    if (!sets[target].has(hash)) lost.push(`${id} (old line ${line}) → ${target}`);
  }
  assert.ok(rewritten <= REWRITTEN.length, `${rewritten} rewritten rows; only the old index may be rewritten`);
  assert.deepEqual(lost, [], 'a moved rule changed or disappeared: restore it, or reword it deliberately and regenerate with node scripts/gen-skill-rule-map.mjs');
});

// The description alone decides whether the skill loads for most messages
// (AC3). Changing it needs a loading-decision regression run; then update the pin.
const DESCRIPTION_SHA256 = '0472140be081d4b17fdba47f9126080e7f8bdf5d60fa1d7722793a4af3972bbe';

test('the frontmatter description is unchanged (AC3 pin)', () => {
  const block = /\ndescription: >-\n((?: {2}.*\n)+)/.exec(`${frontmatter}\n`);
  assert.ok(block, 'no folded description in the frontmatter');
  const description = block[1].split('\n').map(l => l.trim()).filter(Boolean).join(' ');
  const sha = crypto.createHash('sha256').update(description).digest('hex');
  assert.equal(sha, DESCRIPTION_SHA256, 'the description changed: run the AC3 loading regression (#868) before updating this pin');
});
