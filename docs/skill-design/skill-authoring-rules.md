# Skill authoring rules (keep SKILL.md slim)

Binding for every change to `SKILL.md` or `references/*.md`, by people and by Agents. Set after the SKILL.md slim
(#340 / #868, released in 2.40.2): every OpenMax message loads `SKILL.md`, so each character in it is paid on every
turn. The slim cut a whole skill load from ≈37.8K to ≈7.1K tokens; these rules keep it there.

## 1. New behavior goes into a reference, not SKILL.md

Describe a new or changed behavior in the reference that owns its topic. Do not add its description, steps,
examples or exceptions to `SKILL.md`.

| Topic | File |
|---|---|
| Cards, choice forms, receipts, `[STRUCTURED]`, `[MEDIA:…]`, `[MENTIONS]` | `references/reply-cards.md` |
| Sending to or working in another conversation | `references/session-groups.md` |
| Connector writes, confirmation, authorization replies, file params, custom connectors | `references/conn-guardrails.md` |
| Bridge elements (`<connector-preference>`, `<wf-context>`, `<sender-context>`), `proj://` / `issue://`, orgs, IDs | `references/message-context.md` |
| Issue / Task lifecycle, Lead ↔ Worker, scheduler events | `references/task-lifecycle.md` |
| DM / group policy, System Member, mentions | `references/access-control.md` |
| CLI errors, API degradation, deleted KB | `references/common-mistakes.md` |
| Onboarding | `references/onboarding-lead.md` |
| Automations | `references/automation-*.md` (routes in SKILL.md) |
| KB commands, HTML reports, KB page comments | `references/kb-operations.md` |
| How to call one service's CLI | `references/<service>-operations.md` |

When no file fits, add a new reference (section 3) instead of growing `SKILL.md`.

## 2. What may still go into SKILL.md

Only these, each as short as possible, normally one line:

- a **hard rule** (🔴 / HARD RULE) that must hold on every turn, before any reference is read;
- a **routing trigger**: "🔴 Before X, read [Name](references/<file>.md)." — the pointer that makes the Agent read the
  reference at the right moment;
- a change to the request classification, New-Issue Intake or the automation routes (the parts every turn needs).

Everything else — explanations, examples, field lists, error codes, edge cases, CLI parameters — belongs in the
reference the trigger points to.

## 3. Adding a new reference

- Start it with the four-part header: `## Purpose`, `## When to load this document`,
  `## Out of scope for this document`, `## Prerequisites`.
- Add one row to the "Operation Guide Index" table at the end of `SKILL.md`, and a read trigger where the Agent must
  read it before acting.
- If it holds rules split out of the core, add it to `SPLIT` in `src/lib/skill-slim-coverage.test.js` (then the
  header and the link are checked).

## 4. The size budget is a hard limit

- `src/lib/skill-slim-coverage.test.js` fails when the `SKILL.md` body exceeds **26,000 characters**. After 2.40.2
  it is at 25,994, so a new core line must be paid for by shortening or moving existing core text.
- Do not raise `CORE_BUDGET_CHARS`. Raising it needs the owner's explicit approval in the PR.
- A PR that changes the `SKILL.md` body states, in its description, the body size before and after and, for each
  added core line, why it cannot live in a reference.

## 5. Other guards that stay in force

- **Description pin.** The frontmatter `description` decides whether the skill loads at all; its sha256 is pinned.
  Change it only on purpose, after the loading regression (#868 AC3), and update the pin in the same PR.
- **Hard-rule anchors.** The `RED_LINES` in the coverage test must stay in `SKILL.md` verbatim.
- **Migrated rules.** Every rule line moved by the slim is tracked in `docs/skill-design/skill-slim-868-rule-map.md`.
  Rewording or removing one is declared in `docs/skill-design/skill-slim-868-reworded.json` and the map is
  regenerated (`node scripts/gen-skill-rule-map.mjs`); the steps are in that script's header.

## 6. Review checklist

A reviewer treats any of these as blocking:

- new descriptive text in `SKILL.md` that is not a hard rule, a routing trigger or a classification / intake /
  automation-route change;
- a new reference without the four-part header, its index row or its read trigger;
- a raised budget without the owner's approval, or a changed description without the loading regression;
- a missing before/after body size in a PR that changes `SKILL.md`.
