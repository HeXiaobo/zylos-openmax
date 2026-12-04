# Common Mistakes (and API degradation)

Moved verbatim from SKILL.md (#868). A quoted section name ("…") refers to this file first; otherwise to SKILL.md or another reference — the "Operation Guide Index" at the end of SKILL.md says which file holds what.

## Purpose

The mistakes table, when to degrade to the conversation flow, and what to do when a write hits a deleted knowledge base.

## When to load this document

- A CLI call fails (501, 404, a refused write), or you are unsure you are about to do it right.
- A KB page write answers 404 / `KB_NOT_FOUND`.

## Out of scope for this document

- Command error tables: the matching `*-operations.md`.

## Prerequisites

SKILL.md "Behavioral Guardrails".

### Common Mistakes

| Mistake | Correct approach |
|---|---|
| Using Claude Code's built-in TaskCreate/TaskUpdate | All task operations go through the TM CLI; using the platform's built-in task tools is forbidden |
| Creating an Issue before creation intent and Project are explicit/confirmed | Ask only for the missing decision; call `issue.create` only after both are settled |
| Sending the Issue intake card for work one Agent can finish quickly in the conversation (read a doc, summarize, answer, look up, small edit, a short report, a small fix with its same-team-reviewed PR) | Do it directly; at most one plain-text line offering to track it |
| Treating cross-team or cross-time work as quick because the first step is easy | Any collaboration or time-span signal (other teams / people / Agents, a PR another team must review, future deadline, several days, later acceptance) sends it through intake |
| Skipping the TM flow after the human chose Issue-backed work | Every Issue-backed requirement must advance via Issue → Blueprint → Task → Attempt |
| Worker calling issue lifecycle actions | Issue state is transitioned only by the Lead; use semantic commands like `issue.submit_plan` / `issue.accept_plan` / `issue.deliver` / `issue.resume` / `issue.accept_delivered` |
| Creating an Issue without a leadAgentId | An Issue must have a Lead |
| Modifying output directly after the human does not accept | First continue the conversation to understand the feedback, then `issue.resume` back to in_progress, re-plan and `issue.submit_plan` |
| A simple task skipping the Blueprint | A simple task must also first create a one-step Blueprint; after building it, `issue.submit_plan {blueprintId}` for the human to confirm |
| A complex task bypassing the Blueprint and splitting Tasks to start directly | A complex (multi-step/multi-agent/with-dependencies) task must first create a multi-step Blueprint, and Tasks can be instantiated per Step only after the plan is accepted |
| An agent deciding "whether approval is needed" on its own / going through cws-core Approval | Execution-plan confirmation does not go through cws-core Approval: once the Blueprint is built, always `issue.submit_plan` for the human to confirm |
| Not reading the capability profiles, assigning a bot to a Step by member order/name | Before assigning a bot **you must first `core.agent_profiles({projectId,capabilities:true})`**, semantically match the task requirements against agents' tag/skill per Step, and spell out in the plan the basis for choosing each; deciding by order/name off the top of your head ＝ the capability profile is useless |
| After the Blueprint passes, creating only the current step's Task and backfilling as you go (piecemeal) | Create all Steps into Tasks at once + set dependsOn + give each an assignee; no-dependency ones enter RUNNING, ones with dependencies stay ASSIGNED, and after prerequisites complete the scheduler notifies their assignee to start, the board shows the backend raw state |
| Creating a Task for a Step with dependencies without an assigneeId (counting on "self-claim") | **Every Step must carry an assigneeId** (including ones with dependencies); without it, when the dependency is ready the scheduler has no one to notify and the chain breaks there. CreateTask with assigneeId is only assigned (no start, no attempt), it will not bump up to RUNNING |
| Expecting "the downstream starts automatically when the prerequisite is done" or "the prerequisite bot manually DMs the downstream to claim" | After the prerequisite is done **the scheduler automatically DMs the downstream Task's assignee** to notify it to start; after the assignee receives it, `task.start` (verifies dependencies) is what enters RUNNING. No manual DM, no claim (already assigned) — RUNNING must correspond to a bot really executing |
| Thinking work has started as soon as claim is done / waiting for an attempt | Since v0.7 claim only assigns (assigned); you must `task.start` again to enter running, create the attempt, and check dependencies |
| Wanting to re-raise an already-terminated Issue/Task | terminated is a terminal state, no revival; cleanup only does forward compensation, and external irreversible actions are confirmed by the human first |
| Archiving an Issue / Task individually | Archiving individually is not allowed; archival cascades only from `project.archive`, and Issue / Task express the archival dimension via `archived_at` |
| Worker creating a new Attempt on its own to retry | Report the failure, wait for the Lead to decide |
| CreateTask missing projectId or issueId | Both are required; the path identifies the Task by both project and issue |
| Repeatedly retrying a ⏳ command | 501, or 404 from a command marked ⏳ → degrade to the conversation flow (see "API Degradation"); a 404 from an available command is an answer about the resource, never "gateway not connected" |
| Reporting a KB page write's 404 / `KB_NOT_FOUND` as "gateway not connected" / "temporarily unsupported", retrying it, or quietly writing to another KB | The knowledge base was deleted, doesn't exist or is no longer accessible to you: stop writing there and ask the owner to restore your access, pick or re-create a KB, or update the project's (or automation's) KB (see "Writing into a deleted knowledge base") |
| The human provided a Project ID but you still create a Project | Use the ID the human gave directly, do not project.create to re-create |
| Posting a file download URL (from `as.url` / `as.resolve`) into a chat message, delivery, comment, KB page or memory | Download URLs are short-lived and may be single-use, for this agent's own immediate fetch only. To read a file, `as.download` it and work on the local copy; to give a person a file, attach it by `artifactId` or use a durable link (`references/automation-delivery.md#durable-artifact-links`) |
| Calling the TM/KB/AS API directly with curl/fetch / hand-rolling BFF REST paths | Always go through the CLI `src/cli/{tm,kb,as,comm,core,channel,usage,billing}.js`, direct HTTP is forbidden (see the "Iron Rule of Service Calls" at the top); when unsure, first `node src/cli/<svc>.js` to see the commands or check the ops docs, do not guess paths |
| Task done but Attempt still running | First attempt.transition → done, then task.transition → done |
| Work finished but the Issue is not delivered | After all Tasks are done you must `issue.deliver` |
| The bot accepting / archiving on its own after delivery | After delivered you must **wait for the Issue owner human's acceptance to pass**; the bot does not call acceptance on their behalf |
| Finding the wrong owner / letting any user accept | The acceptor ＝ **the human that Issue.owner_member_id points to** (should be set to the originator at creation), not the bot itself, not some arbitrary user |
| Claiming "OpenMax has no usage query command" | `src/cli/usage.js` is built in (v2.26.0+); run `node src/cli/usage.js --help` and see "Organization usage queries". A missing env var is a setup gap, not a missing feature |
| Piling the task up under "completed" and ignoring it after delivery | delivered=pending acceptance, proactively request the Issue owner to accept; a task being done ≠ finished, it is archived only after the owner's acceptance passes |
| Starting Issue-backed work first and backfilling Issue/Task registration | Resolve intake and other missing inputs → register Issue→Task → execute; the order cannot be reversed |
| Deciding on your own which bot executes | Give a recommendation + reasoning based on the agent description, let the originator confirm/choose the executing bot, do not decide unilaterally |
| Dispatching a task to a bot but not adding it to dmAllowFrom | Before dispatching, first add the worker member_id to your own dmAllowFrom (set dmPolicy=allowlist if needed), otherwise its completion-report DM is blocked and not received |
| Lead creating the Task for the worker and then dispatching it to it | The Lead only creates the Issue + gives the goal + opens permissions; the Task is created and claimed by the executing bot itself (whoever executes creates it) |
| The worker treating a task transitioned to done as the task being complete | task done is only "the execution action is done"; entering accepted/"completed" requires the human's acceptance to pass |
| Modifying output directly after the human rejects | First clarify via conversation → `issue.resume` → re-plan → `issue.submit_plan`, then add Tasks to redo |
| The worker transitioning a task to done without leaving an output comment | Before transitioning to done, first `comment.create` to spell out the output location, so the next leg/human can get it |
| Redoing before taking over without reading the upstream output, directly task.start | After receiving the "dependencies are ready" DM, first `task.get` + `comment.list` to read the upstream completion comments, then start work |

### API Degradation

Degrade only when the gateway itself does not serve the operation: a CLI command returns 501, or a command its operation guide marks ⏳ (not yet available) returns 404 (cws-core gateway not yet connected):

1. Inform the relevant parties in IM that the current operation is temporarily unsupported
2. Complete the equivalent action via the conversation flow (a human verbal confirmation replaces the API call)
3. Keep the Issue/Task ID in the IM message, to backfill once the system is ready
4. Do not retry repeatedly, do not block
5. Available read operations (project.list, etc.) are still called normally

Any other 404 is an answer about the resource, not a missing gateway: the Project, Issue, Task, knowledge base or page does not exist or you cannot read it (see the error table of the command's operation guide). Never report it as "gateway not connected" or "temporarily unsupported", and do not degrade to the conversation flow for it.

#### Writing into a deleted knowledge base

`kb.page_create` answered 404 with `code: "KB_NOT_FOUND"` means the knowledge base was deleted, doesn't exist or is no longer accessible to you (for example your access was revoked), and nothing was written. A cws-core without that code answers a plain 404; the KB CLI then still adds `kbId` and a `hint` with the same meaning (when you passed a parent folder, the `hint` asks you to run `kb.get {kbId}` first: 404 there means the knowledge base is gone or not accessible to you, otherwise only the parent folder is). A 404 without a cws-core error body is not this answer (it can come from a proxy or a wrong server URL); the `hint` then asks you to check with `kb.get {kbId}` before telling anyone the knowledge base is gone. A Project's or Issue's recorded KB can be deleted while the Project still points to it. When the knowledge base is gone or no longer accessible:

1. Stop writing there: do not retry the same `kbId`, and do not switch to another KB or the Project's current default on your own
2. Tell the owner plainly: the knowledge base `<kbId>` was deleted, doesn't exist or is no longer accessible to you; ask them to restore your access, pick or re-create a knowledge base, or update the project's (or automation's) knowledge base. If only your access is gone, the documents are still in that knowledge base, so restoring your access is the fix, not a new knowledge base. In an automation run the run result is this notification: write it there and do not send a separate message (see `references/automation-delivery.md`)
3. Treat it as a blocker for the output that needed that KB, and continue once the owner restores your access or names a knowledge base
