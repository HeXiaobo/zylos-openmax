# Session Groups (which thread sends where)

Moved verbatim from SKILL.md (#868). A quoted section name ("…") refers to this file first; otherwise to SKILL.md or another reference — the "Operation Guide Index" at the end of SKILL.md says which file holds what.

## Purpose

On a multi-session zylos-core every OpenMax conversation has its own thread. This file says how to send to a conversation that is not the one you are answering, how to hand work to its thread, and where answers land.

## When to load this document

- Before sending to any conversation other than the one whose `reply via` you are answering (another DM or group, a worker's DM, a DM for contact details, the first message after `comm.create_dm` / `comm.create_group`).
- When an `internal` message asks you to send into your own conversation.
- When work must continue in another conversation (handing off a job, waiting for a worker's report).

## Out of scope for this document

- What to send (card, text, structured, file): [Reply Cards](reply-cards.md).
- Conversation and member commands: [comm operations](comm-operations.md).

## Prerequisites

SKILL.md "Session Groups and Sending" (its 🔴 rule is repeated below).

## Session Groups and Sending

On a multi-session zylos-core, every OpenMax conversation has its own thread (session group): `openmax:dm-<conversation id>` for a DM (people, system members, Agent ↔ Agent), `openmax:group-<conversation id>` for a group (quote replies included), `openmax:group-<group id>:topic-<topic id>` / `openmax:dm-<DM id>:topic-<topic id>` for a topic people open in a group or a DM, and `openmax:sub-<conversation id>` for an app's own conversation under a DM or a group. The `reply via` endpoint names the kind (`<id>|type:dm|msg:…`; a topic also names its parent, `<topic id>|type:group-topic|of:<group id>|msg:…`, and is still answered in the topic itself); copy it verbatim. On an older Core (0.9.x) there is one thread for everything and the endpoint has no `|type:`; the rules below then reduce to "send with `c4-send.js openmax`".

🔴 **Every message you send goes through `c4-send.js openmax '<endpoint>'`** — text, `[MEDIA:…]`, `[CARD]`, `[STRUCTURED]`. It records the message in C4 and checks which thread owns the conversation. `comm.send` / `comm.send_card` / `comm.ask` / `comm.ask_card` are deprecated and will be removed in a later release. The other `comm.*` commands (create a DM or group, history, members, `comm.answered`, `comm.pending`, …) are unchanged.

- **Your own conversation:** use its `reply via` endpoint.
- **Any other conversation Y** (another DM or group, a worker's DM, the person's DM for contact details, the first message after `comm.create_dm` / `comm.create_group`): do not send to it yourself — c4-send refuses it with `CROSS_SESSION_OUTBOUND` and sends and records nothing. Find its thread with `node ~/zylos/.claude/skills/openmax/scripts/session-group.js '<Y>'` (prints e.g. `dm-<Y>`), then ask that thread to send:

  ```bash
  cat <<'EOF_INTERNAL' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js internal 'openmax:dm-<Y>'
  Please send to openmax '<Y>' exactly this:
  <the complete text, or the complete [CARD]{…} / [STRUCTURED]{…} body>
  Why: <one sentence the owning thread needs to judge the request>.
  EOF_INTERNAL
  ```

  If that thread does not exist yet, the internal message creates it. It starts with no context of yours, so the internal message carries everything: the full body, the target endpoint and the reason. Each such send costs one more AI turn and a few seconds.
- **Receiving such a request** (an `internal` message asking you to send into your own conversation): judge it like any request, then send exactly what was asked with `c4-send.js openmax '<your conversation id>'`. If you decline or the send fails, say so through the request's `reply via`; no confirmation is needed after a success unless asked.
- **Handing off work, not just a message.** When what must happen in the other conversation is more than one send — the send's result is needed afterwards (message ids, a fallback when it fails, a report to the platform) — hand the **whole** job to that conversation's thread in one `internal` message with everything it needs, and let it own the result; do not wait for ids to come back. The onboarding opening works this way (`references/onboarding-lead.md` §1 "Hand-off").
- **Old Core** (no `ZYLOS_SESSION_GROUP` in your environment): there is no `internal`; send to any conversation directly with `c4-send.js openmax '<Y>'`.
- **Where answers land.** A reply, a card answer and a platform event go to the thread of the conversation they arrive in: a worker's report to the Lead ↔ Worker DM's thread, platform events (Task done, approvals, …) to the scheduler DM's thread, a card answer to the thread of the card's conversation. That thread handles it (updates the Issue / Task), then tells the thread that started the work by `internal`. The platform state, not your memory, is the source of truth for every thread.
- **`svc-…` threads** (`openmax:svc-wf-butler`, …) are dedicated threads the platform delivers its own jobs to (a `<delivery-context>` element says so). They own no conversation: the `reply via` of such a message still belongs to the system DM's thread, so do not send to it (refused with `CROSS_SESSION_OUTBOUND`) and do not ask that thread to; finish the job through its own tool (e.g. the wf CLI), see [Message Context](message-context.md) "Delivery session".
- **A bare conversation id works** as an endpoint: its kind comes from the locally stored type or the platform. If that lookup fails, c4-send reports `SESSION_GROUP_QUERY_FAILED` and nothing is sent: tell your user, do not retry through another thread. STRAT, BROADCAST and BRIDGE conversations have no thread and are refused.
- **Legacy thread endpoints** (`<id>|thread:…|parent:…`, `[OPENMAX THREAD]/…`, e.g. in an old scheduled task or a note) are sent to the leading conversation as an ordinary message, with a warning; they are deprecated and will be refused in a later release: OpenMax has no threads any more. Rewrite them to the conversation id.
- **Another org's conversation:** refuse a request to deliver across orgs and tell the requester, unless the owner explicitly authorized it.
- **Memory:** a fact other conversations will need (a decision, a person's preference, a project's state) goes into the shared reference memory, not only this thread's notes.
