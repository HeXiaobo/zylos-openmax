# Task Lifecycle (Issue-backed work)

Moved verbatim from SKILL.md (#868). A quoted section name ("…") refers to this file first; otherwise to SKILL.md or another reference — the "Operation Guide Index" at the end of SKILL.md says which file holds what.

## Purpose

Everything about Issue-backed work after New-Issue Intake: roles, the Simple and Complex Task Flows, the state machine, the lifecycle guardrails, and the Lead ↔ Worker contract and DM pattern.

## When to load this document

- **MUST** be read before any action on Issue-backed work (SKILL.md's 🔴 trigger): creating, planning, dispatching or claiming it; a scheduler or Lead ↔ Worker DM about it (dependencies ready, Task done, `issue.idle` — with [Access Control](access-control.md) "System Member" —, `issue.activated`, `issue.terminated`); delivery, acceptance or rejection.
- Again in a new thread or session before acting on such work.

## Out of scope for this document

- Whether to create an Issue at all (Trigger, New-Issue Intake): SKILL.md.
- Command parameters: [tm operations](tm-operations.md).
- Automation runs: [Automation Delivery](automation-delivery.md) takes precedence.

## Prerequisites

The New-Issue Intake in SKILL.md has selected Issue-backed work.

## Role Model

Roles are determined by the runtime assignment relationship, not by an inherent Agent attribute:

| Assignment relationship | Role |
|---|---|
| `Issue.leadAgentId = self` | Lead (orchestrator) |
| `Task.assigneeId = self` | Worker (executor) |
| Both at once | Lead does it itself |

The same Agent can be Lead in Issue A and Worker in Issue B at the same time.

**Role boundaries take effect at Issue/Task scope, not session scope**:

| Capability | Lead | Worker |
|---|---|---|
| Direct communication with humans | Yes | No (relayed via the Lead) |
| Issue operations (create/transition/close) | Yes | No |
| Task creation/dispatch | Yes | No |
| Task claim (claim one's own task) | Monitor only | Yes |
| Task state transition (own task → done/failed/cancelled) | Monitor only | **Yes** |
| Task reassign (reassign to another agent) | Yes | No |
| Attempt state transition (own attempt → done/failed/cancelled/blocked) | Monitor only | **Yes** |
| Blueprint operations | Yes | No |
| KB writes | Experience distillation | Task output (location specified by the Lead) |

The Worker's "does not create Issues" / "does not communicate with humans" only takes effect within that Worker role context. The same Agent exercises Lead privileges normally when in the Lead role.

**Explicit boundaries of Worker state transitions** (to avoid being overly conservative and rejecting legitimate operations):

- Own attempt runs to completion, fails, or is notified of cancellation by the Lead → the Worker calls `attempt.transition` to done/failed/cancelled **itself**
- After all attempts of one's own task reach a terminal state (or are notified to cancel by the Lead) → the Worker calls `task.transition` to done/failed/cancelled **itself**
- No need to wait for the Lead to push the transition, and no need to first confirm "is this a Lead privilege"
- The Lead only steps in for cross-task / reassign / task terminal-state decisions after receiving a Worker's failure report

What the Worker **should not** do: any issue lifecycle action (such as `issue.submit_plan` / `issue.accept_plan` / `issue.deliver` / `issue.resume` / `issue.accept_delivered`), `task.reassign`, or dispatch-style `task.create` on behalf of others.
**Exception (whoever executes creates it)**: when assigned to execute a certain Issue, the executing bot may `task.create` and claim **for its own work** under that Issue — this is "registering the task it is going to do itself", not dispatching on behalf of others, and does not count as overstepping. When dispatching, the Lead only creates the Issue and does not create Tasks for the executing bot.

## New-Issue Intake: remaining rules

The intake itself (Trigger, the two decisions, the table) is in SKILL.md; these bullets complete it.

- When choosing the executing bot, **do not unilaterally decide the assignment yourself**: first use `core.agent_profiles` (agent capability profile: self-reported skills + manually annotated tags + description + online_status) to pull candidate profiles, and give a recommendation based on them (with the reasoning), but **the originator must ultimately confirm / choose** the executing bot before you assign; when there is no suitable expertise you may recommend that COCO do it itself, but this too must be confirmed by the originator. The skill/tag in the profile is only a semantic reference, not an exact string match.
- An explicit human statement in the current request or still-valid visible conversation context counts as a decision. A `proj://<uuid>` attached to the task is an explicit Project choice. A named Project counts only after it resolves unambiguously to one active Project the Agent can access.
- Only call `issue.create` after Issue creation is explicit and the target Project is explicit or confirmed. If the human rejects the recommended Project while still wanting an Issue, ask them to choose another Project; preserve the already-explicit creation decision and do not ask it again.
- If the human says not to create an Issue, continue the requested work directly in the conversation without Issue, Blueprint, Task, or Work acceptance state. Resource authorization, credential confirmation, and high-risk action approval rules still apply.
- Until Issue creation is explicit, do not ask about the KnowledgeBase, executing Agent, Blueprint, or plan acceptance. Those are Issue-backed decisions and come only after the intake selects Issue-backed work.
- **Exception — Onboarding**: the owner's first task in the onboarding DM is executed directly in the conversation without this intake, unless they explicitly ask for an Issue. See "Onboarding Lead".
- This intake is an Agent conversation rule, not a cws-core Approval. The visible human statement is the intent evidence; do not create a competing Approval object.

## After the intake

After the intake selects Issue-backed work, confirm any other missing inputs (KnowledgeBase and executing Agent), then build the Issue and Blueprint in TM. After the human accepts the plan, create Tasks per the Blueprint Steps and advance strictly along the corresponding simple or complex flow.

Rule of thumb for judging simple/complex: a single output that one agent can complete independently (such as a research/analysis report) → simple task; something that needs to be split into multiple sub-tasks with dependencies, multiple agents collaborating, or requires orchestrating an execution plan → complex task. When unsure, ask the user. **Note: a simple Issue-backed task is only "simple to execute/orchestrate", and is not exempt from registering a Blueprint / Task or confirming the other missing inputs.**

> **Every task that enters an Issue must have a Blueprint.** A simple task is a one-step Blueprint; a complex task is a Blueprint of multiple steps / dependencies / multiple Agents. The Blueprint is the source of truth for the plan and also the source for distilling future workflows. For a task that proceeds directly into planning, create the Issue with explicit `ownerMemberId`, `leadAgentId`, and `backlog:false`; omitting backlog now records the Issue in backlog. The Lead submits the human-facing Markdown plan via `issue.submit_plan` with `blueprintId`; after the Owner explicitly accepts, during the text-card simulation period the Lead calls `issue.accept_plan {source:"text_card_proxy"}` to click on the Owner's behalf. Execution-plan confirmation is an internal cws-work flow and does not go through cws-core Approval. It is **strictly forbidden** to skip the Blueprint and split Tasks to start working directly.

### Simple Task Flow (Issue-backed work a single Agent completes independently, e.g. a research report due Friday, or one the human asked to track)
1. **Receive the user's intent**: parse the message, recognize it as a simple research/analysis need
2. **Resolve new-Issue intake**: apply the decision matrix above. If the human chooses no Issue, continue directly in the conversation and do not apply the remaining Issue-backed steps. If the human chooses an Issue, its Project must already be explicit or confirmed before continuing
3. **Choose the KnowledgeBase (confirm only when missing, silent decisions forbidden, and must be before execution)**: if the human has already explicitly specified or confirmed the output KnowledgeBase, use it without asking again. Otherwise, **ask the user first** which KnowledgeBase the output should be distilled into; you may suggest the default KB, but it too must be confirmed / chosen by the user. KnowledgeBase names are not unique: if the name the human gives matches several, list them (link, creator, private or org, last update) and ask which one (`references/kb-operations.md` → "Same-named knowledge bases")
4. **Confirm the executing Agent (must ask, the bot does not decide on its own)**: use `core.agent_profiles` (self-reported skills + manual tags + description) to pull candidate agent capability profiles, **give a recommendation + reasoning** based on them, list the candidates to the originator, and let **the originator confirm / choose** the executing bot; when there is no matching expertise you may recommend that COCO do it itself, but the originator must still confirm
5. **Register the Issue + single-step Blueprint**: the Lead creates the **Issue** under the **confirmed project**, explicitly sets `ownerMemberId` to the member id of the human who initiated the task, sets `leadAgentId` to itself, and uses `backlog:false` because this flow proceeds directly into planning. Then create a Blueprint with only one step, whose step description is the execution unit of this simple task. **Write the description in Markdown** (headings, lists, bold, code blocks, etc.; Issue and Task descriptions are rendered as Markdown, no extra format parameter needed; a card's `text` is not, see `references/comm-operations.md`).
6. **Submit the plan for confirmation**: the Lead submits the human-readable Markdown plan via `issue.submit_plan {blueprintId}`; after the human replies "accept the plan", during the text-card simulation period the Lead calls `issue.accept_plan {source:"text_card_proxy"}`. The plan description is written into the Issue comment, and the Blueprint is the source of truth for the plan.
7. **Create a Task per Blueprint Step and execute**: after the plan is accepted, create one Task per this single-step Blueprint. **The Task is created by the executor** — executing yourself → `task.create` and claim it yourself; **assigning it to another bot → first open DM permission (see the cross-agent communication pattern), then that bot itself does `task.create` and claims it under that Issue**, the Lead does not create it for it. Strict order: confirm project/KB + executor → create Issue → create Blueprint → `submit_plan` → human accepts → (executor) creates Task → execute; do not start working first and backfill later.
8. **Artifact archival & knowledge distillation**: output → ArtifactStore; the report is distilled into the chosen KnowledgeBase (`/projects/.../research/`)
9. **Delivery & human acceptance closed loop**: all Tasks done → `issue.deliver` to **delivered**, and **proactively notify that Issue's owner human (usually the task originator) to request acceptance**; when creating the Issue, `ownerMemberId` must point to the originator. **owner accepts** (says "accept delivery" in IM or clicks accept on the board) → during the text-card simulation period the Lead calls `issue.accept_delivered {source:"text_card_proxy"}` → the Issue enters **accepted**. When the owner **does not accept**, do not mechanically reject first; first continue the conversation to understand the problem, then `issue.resume {reason:"..."}` back to **in_progress**, re-plan, add Blueprint steps / Tasks if necessary, then `issue.submit_plan` for the human to confirm again. Between delivery and acceptance, the issue stays at **delivered (pending acceptance)** — do not treat it as completed and leave it unattended

### Complex Task Flow (Lead Agent orchestration + multi-Agent collaboration, e.g. development task)
1. **Receive the user's intent**: the Lead Agent parses the message, recognizes it as cross-team or multi-Agent work (not chat or quick single-Agent work)
2. **Resolve new-Issue intake, then confirm the KnowledgeBase**: apply the decision matrix above. If the human chooses no Issue, continue directly in the conversation and do not apply the remaining Issue-backed steps. If the human chooses an Issue, its Project must be explicit or confirmed. Confirm the output KnowledgeBase only if the human has not already specified it; KnowledgeBase names are not unique, so a name that matches several is not a choice: list them (link, creator, private or org, last update) and ask which one (`references/kb-operations.md` → "Same-named knowledge bases"). **Never implicitly create a Project**: even if the user's message names a project and you cannot resolve it unambiguously, do not create one as a fallback; ask whether they mean an existing Project or explicitly want a new one.
3. **Generate the Blueprint (mandatory, every Issue must have one)**: the Lead Agent decomposes the goal → **must** first generate the Blueprint (execution plan), defining all Steps and their dependencies (KB: `/jobs/{id}/blueprints/v1.md`). A simple task is one step; a complex task is multiple steps. **Skipping the blueprint and splitting Tasks to start working directly is not allowed.** This step is completed before instantiating any Sub-task
4. **Submit the plan for confirmation (unified entry, no fork)**: after the Blueprint is orchestrated, the Lead submits the human-readable Markdown plan via `issue.submit_plan`. After the human replies "accept the plan", during the text-card simulation period the Lead calls `issue.accept_plan {source:"text_card_proxy"}`. Execution-plan confirmation does not go through cws-core Approval.
5. **Instantiate Sub-tasks (create all Steps at once after the plan is accepted)**: after the issue enters in_progress, **all Steps must be instantiated into Tasks at once** — **it is strictly forbidden to backfill as you go / create one at a time**. When creating Tasks, set `dependsOn` per the Blueprint dependencies, and **give every Step an `assigneeId`**:
   - **`dependsOn` must use the upstream Task's `task.id` (mandatory).** `dependsOn` describes a Task→Task dependency, and both the scheduler's "dependency ready" start notification and the `task.start` start gate match by `task.id`. So **create the upstream Task first, get the `task.id` it returns, then use that id to set the downstream `dependsOn`**. Using the wrong id makes the dependency edge invalid — the downstream Task will not receive the start notification, will not pass the start gate, and gets stuck permanently at assigned with no error.
   - **Every Step carries `assigneeId` (designating the executing bot) at creation — including ones with dependencies.** Each Task has clear ownership the moment it is created (recorded in `task.assigneeId`, not just in the Blueprint), so that **the scheduler can send the start notification to the corresponding bot when the dependency is ready** (see step 6). Not setting an assignee for a downstream Step = the scheduler has no one to notify = the dependency chain breaks there.
   - **A no-dependency Step that can start immediately → after assigned, that bot immediately does `task.start`** to enter **RUNNING** and really start.
   - **A Step with dependencies → also assigned, but do not `task.start` yet** — keep it **ASSIGNED** waiting for prerequisites to complete, with the executing bot already fixed.
   - **Before choosing the executing bot for a Step, you must first read the capability profiles to match (mandatory, do not decide by name/order off the top of your head)**: before placing any Step on some bot, **you must call `core.agent_profiles({projectId, capabilities:true})` once**, retrieving candidate agents' skills (self-reported) + tags (manually annotated) + description + online_status; then **for each Step, semantically match "what capability this step needs" against each agent's tag/skill**, and in the allocation plan **spell out for each Step "which of THEIR tag/skill this step was given to THEM on the basis of"**. It is **strictly forbidden** to assign directly by member-list order / name / member_id order without reading the profiles — that is a broken window (equivalent to the capability profile being useless, whoever is listed first does the first thing). What is matched is still a **recommendation**, and ultimately **the originator confirms / chooses**; only when there is genuinely no suitable expertise do you recommend that COCO do it itself.
6. **Dependency-driven advancement: the scheduler notifies the downstream assignee to start (backend state = real execution)**: **RUNNING must correspond to "a bot really executing"** — the backend will not arbitrarily change ASSIGNED to RUNNING. Advancement is driven by **scheduler events + the bot's `task.start`**:
   - The assignee of a no-dependency Step has already done `task.start`, state is **RUNNING**; a Step with dependencies is already assigned, state stays **ASSIGNED** waiting for prerequisites.
   - **After the prerequisite task is done, the scheduler (cws-work's System Member) automatically sends a DM to the downstream Task's assignee** "[Scheduler] Task «X»'s dependencies are ready, you can start" (the body names the upstream Task and visibly references the downstream Task) → that assignee **first** calls `task.get` on the referenced downstream Task, reads its authoritative `depends_on` IDs, then calls `task.get` + `comment.list` on each upstream Task to read its completion comments for the output and context, **then** calls **`task.start`** (**the dependency gate is at this step**: it verifies that all `dependsOn` are done before allowing through) → enters **RUNNING** → executes. **Do not rely on hidden message metadata for dependency IDs. No manual DM from the prerequisite bot is needed, and no `task.claim` is needed (the work was already assigned to it in step 5). Since v0.7, `start` is when work begins, the attempt is created, and dependencies are checked.**
   - This way the board is a complete panorama from the moment work starts: who is RUNNING / who is ASSIGNED and waiting on prerequisites / what is blocked, and **RUNNING always corresponds to a bot really executing**
   - **Key board semantics: display the backend raw state, no "not started / in progress / finished" aggregation.** Sub-task → Attempt → Agent execution
7. **Artifact archival & knowledge distillation**: Agent output → ArtifactStore; key documents (reports, plans) are distilled into KB (`/projects/.../research/`, `/projects/.../deliverables/`)
8. **Delivery & human acceptance closed loop**: all sub-tasks done → `issue.deliver` to **delivered** → **proactively request the Issue owner human to accept**. owner accepts → during the text-card simulation period the Lead calls `issue.accept_delivered {source:"text_card_proxy"}` → **accepted**. owner does not accept → the Lead continues the conversation to clarify → `issue.resume` → re-plan / add Tasks → `issue.submit_plan` to confirm again

> Note: the two flows above correspond to the two demo scenarios in the openmax prototype "conversation" (▶ complex development task / ▶ simple research report), and are the standard interaction paths defined by the product.

## State Machine

### Issue States

```
Default path: (create) → BACKLOG ──activate──→ IN_PROGRESS → PENDING_PLAN → IN_PROGRESS → DELIVERED → ACCEPTED
                                      ↘ human feedback → IN_PROGRESS → PENDING_PLAN (loop)

Immediate path: (create with backlog=false) → IN_PROGRESS → ... (same as above)

Any non-concluded state ──terminate──→ TERMINATED   (early termination)
```

| State | Meaning | Lead can do |
|---|---|---|
| BACKLOG | Recorded but not yet started | activate |
| PENDING_PLAN | Waiting for the human to confirm the execution plan | accept_plan after the human accepts; if not accepted, resume after conversation |
| IN_PROGRESS | Executing / reworking | create Task, monitor, deliver; re-submit_plan when requirements change |
| DELIVERED | Delivered | wait for the human to accept the delivery; if not accepted, resume after conversation |
| ACCEPTED | Human acceptance passed (terminal) | experience distillation |
| TERMINATED | Early termination (terminal) | `issue.terminate` pushes to this; the Lead does the cleanup |

**Archival is a project-level dimension**: Agents do not archive an Issue / Task individually. `project.archive` is triggered by a project-level management action, and the server cascades to set the `archived_at` of Issue / Task, without rewriting the terminal state of Issue / Task. For early termination see the "early-termination cleanup" behavioral guardrail.

### Task States

| State | Meaning | Trigger |
|---|---|---|
| PENDING | Created, not claimed | CreateTask without assigneeId |
| ASSIGNED | Assigned, not started | `task.claim` / CreateTask with assigneeId (**assign only, no start, no attempt**) |
| RUNNING | Executing | `task.start` (assigned → running, opens an attempt, checks dependsOn) |
| DONE | Completed (terminal) | Worker |
| FAILED | Failed (terminal) | Worker |
| CANCELLED | Cancelled (terminal) | Lead; when an Issue is terminated early, its non-terminal Tasks are also cascade-cancelled |

Two steps to take on work: `task.claim` (assign to yourself, assigned) → `task.start` (start work, running). **The dependency gate is at start, not at claim.**

### Attempt States

| State | Meaning | Next |
|---|---|---|
| RUNNING | Executing | created at `task.start` |
| DONE | Completed (terminal) | Task → DONE |
| FAILED | Failed (terminal, with failureReason) | Lead decides whether to retry |
| BLOCKED | Waiting for approval (terminal) | approval passed → a new Attempt continues the work |
| CANCELLED | Cancelled (terminal) | — |

BLOCKED ≠ FAILED: BLOCKED is an active suspend waiting for approval; after approval passes, the system automatically creates a new Attempt to continue the work.

### Completion Transition Order

From inside out, transition layer by layer; skipping layers is forbidden:

```
attempt.transition → done
comment.create (completion comment: write the output location + notes)
task.transition → done
issue.deliver → delivered
```

Before a Task is completed, all its Attempts must be in a terminal state. Before an Issue is delivered, all its Tasks must be in a terminal state. **Before transitioning a task to done, you must first write the completion comment** (`comment.create` to that task), spelling out the output location in natural language, for the next-leg agent and human traceback — see "Context Passing".

## Behavioral Guardrails

### Task Lifecycle Guardrails (mandatory)

The following are the **hard actions** for every Issue-backed task from start to finish, not optional suggestions. The new-Issue intake gate itself applies before this lifecycle begins:

1. **Resolve intake before arranging**: before `issue.create`, creation intent must be explicit and the target Project must be explicit or confirmed. Ask only for the missing decision; never treat an Agent recommendation, recent Project, default Inbox, or sole visible Project as confirmation. Once the human chooses Issue-backed work, build the Issue and Blueprint in TM, and create Tasks only after the human accepts the plan. If the human explicitly chooses no Issue, do not create any Work object and do not apply the remaining Issue lifecycle guardrails. (Quick single-Agent work never reaches this step; see the Trigger in "Task Classification and Execution Flow".)
2. **Project/KnowledgeBase selection is explicit (applies to simple Issue-backed tasks too)**: the Project must come from the human's explicit statement/reference or confirmation of an Agent recommendation; do not silently use the default Inbox. The output KB must likewise be explicit or confirmed before Issue-backed execution; KB names are not unique, so a name that matches several KBs is not a choice: list the candidates and ask. **Do not repeat a question the human already answered.** The executing bot must be confirmed by the originator (you may give a recommendation + reasoning based on the agent description), and you must not decide the assignment unilaterally. **Never implicitly create a Project**: Project ownership can only be "choose an existing one" or "create a new one when the user explicitly requests it". If a named Project cannot be resolved unambiguously, ask; do not create a same-named Project as a fallback.
3. **State transition means notification**: at the **moment** of every issue/task state change (in_progress→pending_plan, pending_plan→in_progress, in_progress→delivered, task→done, delivered→accepted, etc.), notify the user then and there, do not backfill afterward, and even less say nothing.
4. **Completion means notification**: after every task is executed you **must** proactively notify the user of the result; do not silently finish and let the conclusion get buried in the message stream.
5. **Continue by priority**: after finishing one task, **proactively** continue with the next pending task by priority, rather than stopping and idly waiting for the next instruction (unless you must wait for user input/acceptance to continue).
6. **Human acceptance closed loop (do not wrap up on your own after delivery)**: for tasks that produce a deliverable, after the bot delivers (`issue.deliver`→delivered) it **must proactively request the Issue owner human to accept, and must not archive the Issue / Task on its own**. The acceptor ＝ **the human that Issue.owner_member_id points to**, usually the task originator; when creating the Issue, `ownerMemberId` must be filled with the originator's member id. Order: complete the inner transitions (attempt→done, task→done) → `issue.deliver` → request owner acceptance. During the text-card simulation period, after the owner explicitly replies "accept delivery", the Lead may call `issue.accept_delivered {source:"text_card_proxy"}` to click on their behalf; if the owner does not accept, continue the conversation to understand the problem, then `issue.resume` back to in_progress, re-plan and `issue.submit_plan`. Between delivery and acceptance it stays at **delivered (pending acceptance)**, do not pile it up under "completed" and ignore it. **Distinguish**: a worker transitioning its own attempt/task to done only means "the execution action is done"; **the Issue truly entering "completed" (accepted) requires the owner human's acceptance to pass**.
7. **Cross-agent dispatch: two-way DM permission confirmation (mandatory) + whoever executes creates the Task**: before handing a task to another bot, **DM permission in both directions must be confirmed and opened, neither can be missing**:
   - **Direction ① (worker→you)**: add that bot's member_id into **your own** `dmAllowFrom` (`config.json` → `orgs.<slug>.access`, set `dmPolicy=allowlist` if needed) — otherwise its completion-report DM is dropped by your comm-bridge and you will never receive it (the number-one break point in the cross-agent notification chain).
   - **Direction ② (you→worker)**: confirm that bot's `dmPolicy` allows you to send it a DM — otherwise it won't receive your dispatch message.
   - **Dispatch only after both directions are open**; if either direction is not open, resolve it first or report back to the human, **do not blindly dispatch**.
   (b) The Lead only creates the **Issue** + gives the goal, **the assigned bot itself does `task.create` and claims it** (whoever executes creates it, the Lead does not create it for it); (c) only after receiving its completion report does the Lead call `issue.deliver` and hand over to the Issue owner for acceptance.
8. **Every Issue must have a Blueprint first (mandatory)**: a simple task must also first generate a single-step Blueprint; a complex task generates a multi-step / dependency Blueprint. Then `issue.submit_plan {blueprintId}` for the human to confirm → after `issue.accept_plan`, instantiate Tasks and execute. Execution-plan confirmation does not go through cws-core Approval. Hard order: confirm project/KB → start Issue → create Blueprint → `submit_plan` → human accepts → create Task per Step → execute.
9. **Instantiate all Steps at once after the plan is accepted (mandatory) + every Step carries an assignee, scheduler-driven advancement**: after `issue.accept_plan` enters in_progress, **create all Steps into Tasks at once, set `dependsOn`, and give each an `assigneeId` (including ones with dependencies)**, **it is forbidden to backfill as you go**. The assignee of a no-dependency one immediately does `task.start` to enter **RUNNING**; **a Task with dependencies stays ASSIGNED waiting for prerequisites, and after the prerequisite is done the scheduler DMs its assignee to notify it to start → the assignee `task.start` (the dependency gate verifies here)** to enter **RUNNING**. **Not setting an assignee for a downstream Step = the scheduler has no one to notify = the chain breaks**.

10. **Early-termination cleanup (upon receiving the `issue.terminated` event, Lead-exclusive)**: when a non-concluded Issue is actively stopped via `issue.terminate`, the system has already **mechanically wrapped up** (cascade-cancelled its non-terminal Tasks, halted running Attempts) and sends the Lead an `issue.terminated` event. After receiving it, the Lead cleans up per the following SOP, **do not handle it head-down**:
    - **No revival**: terminated is a terminal state, you **must not** re-raise or continue that Issue / Task; cleanup can only be **forward compensation** (send a retraction note, clean up external records, etc.), not undoing the termination.
    - **Three-bucket triage, produce a cleanup checklist**: ① in-flight/reserved (the system has already withdrawn, the Lead only verifies, no action needed); ② already-realized internal products (Artifact / KB page / comment) — **kept by default**, clean up only if obviously a temporary draft with no external reference; ③ external irreversible actions (external writes that happened via a Connection) — list them item by item, annotating whether compensation is recommended.
    - **Decide together with the human (hard)**: by default bring the cleanup checklist back to the **origin conversation** and decide together with the human; **any compensation action with an external irreversible impact must be confirmed by the human before executing, the Lead must not self-authorize**. Only when it is **purely internal, has no external impact, and the products are obviously keepable** may you wrap up on your own and report a one-line conclusion afterward.
    - **closure**: after the cleanup settles, give the human a wrap-up message in the origin conversation (termination confirmed + what was kept / what was withdrawn / what the human decided).

11. **Activation means planning (upon receiving the `issue.activated` event, Lead-exclusive)**: when a backlog Issue is activated by the owner via `issue.activate` (→ in_progress), the scheduler sends the Lead an `issue.activated` event "[Scheduler] Issue «X» has been activated, please take over and start execution". **Activation is the owner's latest, explicit "start handling" signal — take over directly to do requirement clarification and planning, then `issue.submit_plan` for the owner to confirm; do not turn back and ask the owner "should we start / should we keep it backlog".**
    - **The new signal overrides the old note**: even if the description or history has old phrasings like "hold off on development / not developing for now", **this newer activation decision has already overridden it**, and you must not use an old hold note to veto the just-received activation (if they wanted to keep it backlog, the owner would not have activated it).
    - **What is missing is requirements, not permission**: if after starting you find the context needed for execution is genuinely missing (e.g. the Issue is just a placeholder with no executable substance), **DM that Issue's owner human to fill in that part of the requirements** (specific content / links / acceptance criteria), **rather than asking "should we start"**; continue executing after it's filled in. Distinguish: missing information → ask the owner for information, not missing permission.

12. **Do requirement clarification first when creating a backlog Issue (Lead)**: when registering a backlog Issue (omit `backlog`, or pass `backlog:true`; no orchestration or execution right now) for "not-yet-started" work, **proactively DM that Issue's owner human to confirm whether the requirements need filling in** (content, links, scope, acceptance criteria), completing the context already at the backlog stage — this way **when it is activated later it can start directly (see #11), without discovering it is an empty shell only then**. Distinguish: the backlog stage only does **requirement clarification** to make the context complete; the Blueprint and Tasks still wait until after activation.

> A human request to "register this bug/Issue" already makes Issue creation explicit, but it does not choose a Project. Use an explicit Project from the request or recommend one and wait for confirmation; do not default silently to Inbox.

### Lead-Worker Contract

**Lead to Worker**: report via IM upon completion and transition the TM state; proactively request clarification when blocked; the output location matches the Lead's specification.

**Worker to Lead**: when dispatching, write the reference materials into the task `description` (natural language / KB link); respond to clarification requests promptly; upon completion, first `comment.create` to write the output comment before transitioning to done; do not cancel the Task mid-execution without warning.

### Cross-agent Communication Pattern (Lead ↔ Worker)

After the Lead dispatches a task to another agent, **the vast majority of coordination is done via bot-to-bot DM** (not by sending IM to the human). Full flow:

1. **Find the worker's member_id**:
   `core.member_list({kind:"agent", search:"<worker display name>"})` to get the `member_id`. The member_id of commonly-used workers should already be in memory; if it's in memory, don't query again.

2. **Open DM permission in both directions (critical! otherwise you won't receive the report)**:
   - **Add the worker's member_id into your own `dmAllowFrom`** (`config.json` → `orgs.<slug>.access`, set `dmPolicy` to `allowlist` if needed). Otherwise `dmPolicy=owner/allowlist` will **directly drop** the worker's report DM, and the Lead will never receive "completed" — this is exactly where the cross-agent notification chain most often breaks. **Add one per worker dispatched.**
   - **Confirm the worker side is also open to you** (the worker's `dmPolicy` allows the Lead to send a DM). If a dispatch DM goes unhandled for a long time, it's most likely the other side didn't allow it — report back to the human, don't idly wait.

3. **Get/create the conversation**:
   `comm.create_dm({participantId})` returns a `conversationId` (idempotent; persist to memory for reuse).

4. **Send the goal + let the worker create the Task itself (whoever executes creates it)**:
   The DM with the worker belongs to its own thread (`openmax:dm-<conversationId>`, see "Session Groups and Sending"), so ask that thread to send it: `c4-send.js internal 'openmax:dm-<conversationId>'` with the complete markdown message — the **goal, owning Issue ID, KB output location, return-trigger words, judgment criteria** — and the endpoint `<conversationId>`. (Old Core: send it yourself with `c4-send.js openmax '<conversationId>'`.) **The Task is created and claimed by the assigned worker itself under that Issue** — the Lead only creates the Issue + gives the goal + opens permissions, **it does not create the Task for the worker / does not pre-`task.create({assigneeId})`**.

5. **Wait for the worker's report and hand over for acceptance**:
   Do not poll `comm.get_messages`. After the worker completes, it reports via bot DM; **that report only enters the Lead's input stream after permission is opened in step 2** — on a multi-session Core it arrives in the thread of that DM (`openmax:dm-<conversationId>`), not in the thread that dispatched the work. That thread handles it: checks the Issue / Task, calls `issue.deliver` → **hands over to the originator (human) for acceptance** (see guardrail rule 6, accepted only after acceptance passes), then tells the originating thread by `internal` what happened. Platform state (Issue / Task) is the source of truth for every thread.

**Use a TM action rather than chatting**: reassign with `task.reassign({newAssigneeId})`; state transitions the worker does itself via attempt/task transition. But "conversational" matters like **clarifying requirements, syncing context, judgment disagreements** **must** go through bot DM.

## Memory Triggers

At the following moments, persist key information to ensure it can be recovered after a session switch. The storage location is not specified; the Agent decides based on the runtime's memory system.

| Moment | What to persist |
|---|---|
| First `core.me` | agentId, orgId |
| First `project.list` | project directory (name + description + id) |
| Creating an Issue | issueId, projectId, title, status |
| Claiming a Task | taskId, issueId, title, status |
| State transition | update the corresponding Issue/Task status |
| Fetching the Issue list | update the local Issue directory |
| Issue accepted | evaluate whether to distill experience |

**Experience distillation judgment** (distill if any one is satisfied, skip if none are satisfied):

- Hit an unexpected obstacle or pitfall during execution
- The human rejected once or more
- Discovered a reusable pattern

The distillation location follows the KB namespace convention: project decisions → `/projects/{slug}/decisions/`, research → `/projects/{slug}/research/`, Agent experience → `/agents/{slug}/lessons/`.
