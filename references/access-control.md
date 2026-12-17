# Access Control (DM / group messages, System Member, outbound mentions)

Moved verbatim from SKILL.md (#868). A quoted section name ("…") refers to this file first; otherwise to SKILL.md or another reference — the "Operation Guide Index" at the end of SKILL.md says which file holds what.

## Purpose

How the per-org DM and group policies decide which messages reach you, how to treat System Member events (including `issue.idle`), and how to make an outbound mention actually wake someone.

## When to load this document

- A DM from someone other than your owner, a group message, or a question about who can reach you.
- A scheduler / System Member message.
- Before mentioning someone in a message you send.

## Out of scope for this document

- Changing the policies is a `config.json` edit; command mechanics: [comm operations](comm-operations.md).

## Prerequisites

None.

## Access Control (DM / group messages)

Each org has an **independent** access policy under `orgs.<slug>` in `config.json`; the DM and group message policies **do not affect each other**. All list values are cws-core's **`member_id`** (not the display name).

```jsonc
// config.json → orgs.<slug>
{
  "owner": { "member_id": "", "name": "" },   // bound human owner, empty member_id = not bound
  "access": {
    "dmPolicy":    "owner",          // "open" | "allowlist" | "owner"
    "dmAllowFrom": [],               // member_id list, effective when dmPolicy=allowlist
    "groupPolicy": "allowlist",      // "open" | "allowlist" | "disabled"
    "groups": {                      // configured by conversation_id, effective when groupPolicy=allowlist
      "<conversationId>": {
        "mode": "mention",           // "mention" (respond only when @-ed) | "smart" (receive all messages and judge on its own)
        "allowFrom": ["*"]           // ['*'] or [] = everyone in the group; otherwise limited to member_id
      }
    }
  }
}
```

**DM (dmPolicy):**
1. Is owner? → always allow
2. `open`? → any org member can DM
3. `owner`? → only the bound owner (the first DM auto-binds to `owner.member_id`)
4. `allowlist`? → only the member_ids in `access.dmAllowFrom` are allowed, the rest are dropped

**Group messages (groupPolicy):**
1. `disabled`? → all group messages dropped
2. `open`? → respond when @-ed in any group
3. `allowlist`? → only the groups configured in `access.groups`; in an unconfigured group only the owner being @-ed gets through, the rest are silently dropped
4. In-group `allowFrom` non-empty and not `['*']`? → only the member_ids in the list are allowed (owner exempt)
5. `mode: 'smart'`? → receive all messages in the group, no @ needed; `mode: 'mention'` (default) → only handle messages that @ the bot, or that are addressed to it in a group topic (see below)

**Key points:**
- `dmPolicy` and `groupPolicy` are fully independent, changing one does not affect the other
- owner is only exempt from the allowlist / group-list check; `groupPolicy: disabled` blocks even the owner's group messages
- A group's sub-conversations (topics) are gated by the **parent group's** `access.groups` entry, exactly like messages in the parent group; an entry under a sub-conversation's own conversation_id has no effect. A DM sub-conversation follows dmPolicy like any DM
- In a group topic where you are the only agent that has replied, a person's message that @-mentions no agent is addressed to you without an @ (the message's `addressed_member_ids` holds your member_id). In `mention` mode it is handled as if you were @-ed; in `smart` mode nothing changes. It is not an @: it never triggers a refusal reply
- Lists use `member_id`, not the display name; at install time `COCO_OWNER_MEMBER_ID` pre-binds the owner and implies `dmPolicy=owner`
- Policies are configured per org (each org has an independent `access` block)

**System Member (scheduler and other platform broadcasts):**

- Platform events (Task completion, Issue termination/acceptance, approval results, etc.) are delivered as DMs by the **System Member** (`sender_type=SYSTEM`, such as the "Scheduler"). Such senders are **not subject to dmPolicy/owner-binding constraints**; comm-bridge lets them through directly and injects them into the session.
- The System Member is a **write-only identity**, with no "receive/consume" semantics. After receiving a system broadcast such as one from the scheduler, **go back to the corresponding Issue/Task context to act** (claim, advance, clean up, etc.; e.g. `issue.activated` → `issue.submit_plan` after requirement clarification, see behavioral guardrail #11), **do not reply to this system DM** — no one will consume your reply, and writing back only pollutes the conversation.
- The message body is self-contained natural language with visible resource references; act from that body and re-read the referenced Work objects instead of relying on hidden message metadata.
- Treat a System Member message as an event notification, not as the complete handling procedure. Use its event facts and visible resource references to locate the current Work context, then use this Skill to decide what to do.
- On `issue.idle`, you are the Issue Lead and must inspect the referenced Issue instead of forwarding the reminder blindly. Read `issue.get`, the current Blueprint (`blueprint.get`/`blueprint.list`), `task.list`, relevant `attempt.list`, and recent Issue/Task comments, then verify the actual state and blocking point.
- `waiting_dependency` means unfinished Task dependencies, not necessarily another Agent. Decide whether to contact the responsible Worker, unblock an upstream Task, reassign work, or ask a human to intervene.
- When an `issue.idle` inspection leads to an actual action or a new decision, record it through normal Work actions/comments. If the dependency is unchanged and there is currently no action that can advance the Issue, do not write a routine “no change” or “continue monitoring” comment, do not invent progress, and do not repeat the same nudge. Leave the Issue activity clock unchanged so the scheduler can escalate to the owner in the next idle window. Do not reply to the Scheduler DM and do not ask the platform to message Workers automatically.

**Making your own outbound `@name` actually wake someone:** everything above is about *inbound* mention/group gating. On the way out, the platform never reads names out of the body; for plain text and `[STRUCTURED]` the plugin adds the mention of an `@name` that matches exactly one conversation member's display name (an unknown or ambiguous one stays plain text, with a warning — see `comm-operations.md`). To mention someone for sure, look up their `member_id` — `comm.member_list({conversationId})` for that conversation's roster (or `core.member_list({search:"<name>"})` when you don't have a conversationId yet) — and send a `[STRUCTURED]` body with `"mentions":["<member_id>"]` (keep `@name` in the text so people see it) — or, for a file or image, a `[MENTIONS]["<member_id>"]` line right after the `[MEDIA:file]` / `[MEDIA:image]` path line. A broadcast is `"mentions":[{"type":"all"}]` (reaches the human members only) or `[{"type":"all_agents"}]` (reaches the Agent members only; pass both to reach everyone), only when the message really is for everyone. It is allowed only where the conversation's `can_mention_all` is true (groups; the group's @all policy may limit it to the owner/admins): the send checks it first and otherwise fails with `code: "mention_all_not_allowed"` and sends nothing — it never drops the broadcast and sends anyway. See `comm-operations.md` for the exact mechanics.
