# TM Operations Guide

For server-read `automation_policy: "silent"`, follow
[Automation Delivery](automation-delivery.md) instead of this guide's ordinary
human plan/delivery acceptance steps. Structured delivery persists the result;
the server owns automatic completion and responsible-Agent DM notification.
Never proxy acceptance to simulate that policy.

**Purpose**: Manage the Task Management service workflow — `Project → Issue → Blueprint → Task → Attempt`. The Blueprint is the source of truth for the plan; simple tasks also use a one-step Blueprint, while complex tasks use a multi-step / dependency Blueprint. All commands go through the cws-core BFF down to cws-work.

**When to load this document**:

- When a human's new task has passed the `SKILL.md` new-Issue intake (creation is explicit and the Project is explicit or confirmed), load this reference to look up the `issue.create` parameters, create the Issue, then create a single-step or multi-step Blueprint and go through plan confirmation. If the human chose no Issue, do not call any command in the Issue creation flow
- When you need to dispatch a task to someone else or pick up work yourself, look up `task.create` / `task.claim` → `task.start` (picking up work is two steps: claim to assign, start to begin work)
- When you need to stop an issue early before it reaches a conclusion, look up `issue.terminate` (terminate + cleanup)
- When work is done and you are wrapping up, look up the order `attempt.transition` → `task.transition` → `issue.deliver` → `accept_delivered`; when the human does not accept, do not call reject first — clarify through conversation first, then `issue.resume`
- When a Lead orchestrates the steps of any issue, look up the full `blueprint.*`; even for simple tasks, first build a one-step Blueprint
- When a Worker needs to report a failure / blockage, look up the `failed` / `blocked` options of `attempt.transition`

**Out of scope for this document**:

- KnowledgeBase operations (KB page / folder / file) → `references/kb-operations.md`
- File / artifact upload → `references/as-operations.md`
- IM messages / conversation management → `references/comm-operations.md`
- Member / role / org directory queries → `references/core-operations.md`

**Prerequisites**:

- Before calling, first run `core.me` to confirm the current `member_id` matches the identity in your intent
- Before creating an issue, usually first run `project.list` to get the target projectId
- When you need to reference KB, first use `kb.search` to find the page, then write the link / summary into the Issue/Task description or comment
- After a Worker receives an assignment, start work with the two steps `task.claim` → `task.start`; currently work is not picked up through a task pool

> The complete parameter dependency tree (`core.me → project.list → issue.create → blueprint.create → issue.submit_plan → task.create → ...`) is in [Message Context](message-context.md) "Parameter Resolution". This document does not repeat it and only fills in TM command-level details.

> Layer 3 operations reference. This document maintains a 1:1 correspondence with the `src/cli/tm.js` dispatch table.
> The authoritative real path is the cws-core OpenAPI: `https://zylos01.jinglever.com/cws-core/openapi.json`

CLI location: `src/cli/tm.js`
Invocation: `node src/cli/tm.js <command> '<json>'`
Help: `node src/cli/tm.js help`

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `COCO_API_URL` | `http://127.0.0.1:8080` | cws-core BFF base address |
| `COCO_AUTH_TOKEN` | (empty) | Bearer token, required for authenticated endpoints |
| `COCO_API_PREFIX` | `/api/v1` | Path prefix; only needs to be overridden in non-default scenarios |

## Current Coverage at a Glance

All 45 commands are aligned with the cws-core BFF and can be called directly.

| Domain | Command Count | Status |
| --- | --- | --- |
| Project | 8 | ✅ All available |
| Issue | 14 | ✅ All available |
| Task | 8 | ✅ All available |
| Comment | 3 | ✅ All available |
| Blueprint | 4 | ✅ All available |
| Attempt | 4 | ✅ All available |
| Event Binding | 4 | ✅ All available |

## Error Handling

When the CLI fails, it outputs `{"error":"...","status":<httpStatus>}` to stderr with exit code 1. Common errors:

| HTTP | Meaning | Agent Response |
| --- | --- | --- |
| 400 | Invalid parameters | Check parameters and retry |
| 404 | Resource does not exist or no read permission | Switch to search / ask the Lead |
| 409 | State conflict / already exists | Re-read the latest state before deciding |
| 504 | Backend timeout | For outcome-unknown writes, first follow command-specific read/reconcile instructions; never blindly replay the write. Back off and retry only reads or writes with explicitly supported idempotent retry. |

## Command Listing

### Project (8 commands)

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `project.list` | List the project directory (paginated, supports name/description search) | `{status?, query?, page?, pageSize?, orderBy?}` | `GET /projects` |
| ✅ | `project.create` | Create a new project; members are explicitly supplied through memberIds | `{name, leadMemberId, description?, slug?, isDefault?, knowledgeBaseId?, memberIds?}` | `POST /projects` |
| ✅ | `project.get` | Get details of a single project | `{id}` | `GET /projects/{id}` |
| ✅ | `project.update` | Change project name / description / lead / default KB | `{id, name?, description?, leadMemberId?, knowledgeBaseId?}` | `PATCH /projects/{id}` |
| ✅ | `project.archive` | Archive a project (the frontend "delete" maps to this, no hard delete) | `{id}` | `POST /projects/{id}/archive` |
| ✅ | `project.members` | List project members (pulled from cws-work) | `{id, page?, pageSize?, orderBy?}` | `GET /projects/{id}/members` |
| ✅ | `project.member_add` | Explicitly add a project member | `{id, memberId, role?}` | `POST /projects/{id}/members` |
| ✅ | `project.member_remove` | Remove a project member | `{id, memberId}` | `DELETE /projects/{id}/members/{memberId}` |

### Issue (14 commands)

The write path uses the flat path `/issues/{id}`, not `/projects/{pid}/issues/{id}`. Each state change is a semantic action with invariant validation and side effects; the generic `POST /issues/{id}/transition` and the old acceptance-rejection interface have been removed.

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `issue.list` | List visible issues in the organization (automation-run Issues only with `includeAutomation: true`) | `{status?, statuses?, priority?, includeArchived?, includeAutomation?, query?, page?, pageSize?, orderBy?}` | `GET /issues` |
| ✅ | `issue.list_in_project` | List issues within a project (supports filters and search; automation-run Issues only with `includeAutomation: true`) | `{projectId, status?, statuses?, priority?, includeArchived?, includeAutomation?, query?, page?, pageSize?, orderBy?}` | `GET /projects/{pid}/issues` |
| ✅ | `issue.get` | Get details of a single issue | `{id}` | `GET /issues/{id}` |
| ✅ | `issue.create` | Register an issue; defaults to `backlog`, set `backlog=false` only when it should enter `in_progress` immediately; Owner and Lead are required | `{projectId, title, leadAgentId, ownerMemberId, priority?, description?, originConversationId?, originMessageId?, backlog?}` | `POST /projects/{pid}/issues` |
| ✅ | `issue.update` | Change issue metadata (does not touch state) | `{id, title?, description?, priority?}` | `PATCH /issues/{id}` |
| ✅ | `issue.activate` | backlog → in_progress; decides whether to wake the Lead based on source | `{id, source?}` | `POST /issues/{id}/activate` |
| ✅ | `issue.submit_plan` | Submit the exact Blueprint to the Issue. Ordinary plans enter pending_plan; server-trusted silent automation plans are automatically accepted and return in_progress with current_blueprint_id. Verify the Issue plan-state gate in Automation Delivery; Blueprint draft is not an approval gate | `{id, planText, blueprintId, source?, cardMessageId?}` | `POST /issues/{id}/submit-plan` |
| ✅ | `issue.accept_plan` | Human accepts the execution plan; during the text-card simulation period the Lead clicks on their behalf, defaulting to `source=text_card_proxy`; state → in_progress | `{id, source?}` | `POST /issues/{id}/accept-plan` — `source` accepts `im` / `explicit` / `text_card_proxy`; default `text_card_proxy` |
| ✅ | `issue.deliver` | Ordinary: in_progress → delivered; trusted automation: persist result and complete under server policy | `{id, summary?, outcome?, artifacts?, idempotencyKey?}` | `POST /issues/{id}/deliver`; structured result requires summary/outcome/key; artifacts are `{title,url}` |
| ✅ | `issue.create_revision` | Create a linked revision of a trusted automation result after a human DM request | `{id, description, originMessageId, idempotencyKey}` | `POST /issues/{id}/revisions`; server verifies lineage and human message, inherits policy |
| ✅ | `issue.resume` | After human feedback, continue the conversation, re-plan, or rework; pending_plan/delivered → in_progress | `{id, reason?, source?}` | `POST /issues/{id}/resume` |
| ✅ | `issue.accept_delivered` | Owner accepts the delivery; during the text-card simulation period the Lead clicks on their behalf, defaulting to `source=text_card_proxy`; delivered → accepted | `{id, source?}` | `POST /issues/{id}/accept-delivered` — `source` accepts `im` / `explicit` / `text_card_proxy`; default `text_card_proxy` |
| ✅ | `issue.reassign_owner` | Change the issue owner (ownerMemberId); archived objects cannot be changed | `{id, newOwnerMemberId (or 'ownerMemberId')}` | `POST /issues/{id}/reassign-owner` |
| ✅ | `issue.move_project` | Move the entire issue to another project | `{id, newProjectId (or 'targetProjectId')}` | `POST /issues/{id}/move` |
| ✅ | `issue.terminate` | Terminate an inconclusive issue early → terminated; the server cascades to cancel non-terminal Tasks + sends an `issue.terminated` event to the Lead for cleanup (does not roll back side effects that have already occurred) | `{id, reason?, source?}` | `POST /issues/{id}/terminate` — `source` defaults to `lead_chat` |

**Automation-run Issues are not listed by default.** `issue.list` and `issue.list_in_project` leave out every Issue created by an automation run (and the total count leaves them out too) unless you pass `includeAutomation: true`, sent as `include_automation=true`; without it (or with `false`) the parameter is not sent. `includeAutomation` must be a JSON boolean: any other value, such as the string `"true"`, `1` or `null`, is rejected before the request. Even with `includeAutomation: true`, `issue.list_in_project` leaves out runs of automations attached to no project (and their revisions); for those use `issue.list` (org-wide) with `includeAutomation: true`, or `event-binding.runs` → `created_issue_id` → `issue.get`. Issues archived together with their project likewise need `includeArchived: true`. So an empty list, or a list without the run you expected, does not mean the automation produced nothing. Before concluding that, list again with `includeAutomation: true` (for finished runs add `includeArchived: true` and `statuses: "accepted,terminated"`), or read the run with `event-binding.runs` and open its `created_issue_id` with `issue.get`. The default order puts `accepted` and `terminated` Issues last, 20 per page, so a finished run may be on a later page; `orderBy: "created_at:desc"` with a larger `pageSize` (up to 100) shows the newest first.

`ownerMemberId` is the acceptance / governance owner of the Issue and is always required. An Agent creating on behalf of a human must pass **the member id of that human in the conversation**, while `leadAgentId` must be the creating Agent. During the text-card simulation period, the Lead is allowed to use `source=text_card_proxy` to click `accept_plan` / `accept_delivered` only after the Owner explicitly accepts in the conversation. When the human does not accept the plan or delivery, do not call the reject interface; the Lead first continues the conversation to understand the feedback, then `issue.resume` back to `in_progress`, changes the Blueprint / Task, and re-runs `issue.submit_plan`.

### Task (8 commands)

`task.create` uses the doubly-nested path `/projects/{pid}/issues/{iid}/tasks`; the rest use the flat path `/tasks/{id}`.

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `task.list` | List tasks (can filter by project / issue / backend status / archived dimension) | `{projectId?, issueId?, status?, includeArchived?, page?, pageSize?, orderBy?}` | `GET /tasks` |
| ✅ | `task.get` | Get details of a single task | `{id}` | `GET /tasks/{id}` |
| ✅ | `task.create` | Dispatch a task; with `assigneeId` it goes directly to assigned (assigned, awaiting start), without it, pending awaiting someone to claim | `{projectId, issueId, title, description?, assigneeId?, blueprintStepId?, dependsOn?}` | `POST /projects/{pid}/issues/{iid}/tasks` |
| ✅ | `task.claim` | Claim a task for yourself, **assign only** (pending → assigned); no longer auto-creates an attempt, run `task.start` after claiming | `{id}` | `POST /tasks/{id}/claim` |
| ✅ | `task.start` | Begin work (assigned → running) and open an attempt; the dependency gate (all dependsOn done) is validated here | `{id}` | `POST /tasks/{id}/start` |
| ✅ | `task.transition` | Push the task to a terminal state (done / failed / cancelled); all attempts must reach a terminal state first | `{id, targetStatus (or 'status')}` | `POST /tasks/{id}/transition` |
| ✅ | `task.status` | Alias for `task.transition` | `{id, targetStatus (or 'status')}` | `POST /tasks/{id}/transition` |
| ✅ | `task.reassign` | Reassign an already-claimed task to another member (Lead-only) | `{id, newAssigneeId (or 'assigneeId')}` | `POST /tasks/{id}/reassign` |

`task.claim` / `task.start` both have no body; the principal is inferred from the auth header. Starting from v0.7, claim and start are separated: **claim only assigns the task to yourself (assigned), start actually begins work and creates the Attempt**. The standard two steps for a Worker to pick up work are `task.claim` → `task.start`.

### Comment (3 commands)

Conversations on an Issue / Task, plan explanations, state-change explanations, and agent handoff context are all written as comments. The state change itself is done by the semantic interfaces; comments are used to trace back "why it changed this way".

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `comment.create` | Write a Markdown comment on an Issue or Task | `{workType, workId, bodyMarkdown}` | `POST /comments` |
| ✅ | `comment.get` | Get a single comment | `{id}` | `GET /comments/{id}` |
| ✅ | `comment.list` | List the comments of an Issue / Task | `{workType, workId, cursor?, limit?, orderBy?}` | `GET /comments` |

### Blueprint (4 commands)

`blueprint.create` and `blueprint.list` use the issue-nested path; `blueprint.set_steps` has full-replacement semantics (PUT), not append.

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `blueprint.create` | Start a blueprint draft, provide all steps at once (can later be changed with set_steps) | `{issueId, steps[], estimatedBudget?, notes?}` | `POST /issues/{iid}/blueprints` — the server derives the author from the auth principal |
| ✅ | `blueprint.get` | Get a blueprint (with/without steps) | `{id, includeSteps?}` | `GET /blueprints/{id}` |
| ✅ | `blueprint.list` | List the blueprint versions under an issue (view revision history) | `{issueId, page?, pageSize?, orderBy?}` | `GET /issues/{iid}/blueprints` |
| ✅ | `blueprint.set_steps` | Replace steps in a single batch (full replacement, not append) | `{blueprintId (or 'id'), steps[]}` | `PUT /blueprints/{id}/steps` |

### Attempt (4 commands)

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `attempt.create` | Manually open a new round (the standard start flow creates the attempt through `task.start`) | `{taskId}` | `POST /tasks/{taskId}/attempts` |
| ✅ | `attempt.get` | Get attempt details (view status / startedAt / failureReason) | `{id}` | `GET /attempts/{id}` |
| ✅ | `attempt.list` | List all attempts of a task (view each retry / failure reason) | `{taskId, page?, pageSize?, orderBy?}` | `GET /tasks/{taskId}/attempts` |
| ✅ | `attempt.transition` | Push the attempt state (done / failed / blocked / cancelled); a Worker uses this to mark their own execution result | `{id, targetStatus (or 'status'), failureReason?, blockedOnApprovalRequestIds?}` | `POST /attempts/{id}/transition` |

`attempt.create` usually does not need to be called directly — `task.start` automatically creates the Attempt. Use it only when you need to manually start a new round of attempts.

### Automation creation

Before automation writes, read [Automation Creation](automation-creation.md) or
[Automation Update](automation-update.md), and their required
[Automation Common](automation-common.md) contract. These take precedence over
generic Issue intake. Do not execute commands from this table alone.
The shared guide owns identity, explicit org, server-sent card confirmation,
exact operation/configuration proof and uncertain-write reconciliation.
The operation guides retain result checks and source-kind replacement rules.
Read their conditional recovery guide for known old proposal rejection,
proposal-store outage or coordinated rollout; this is not deployment permission.

`source_kind` must match the command (`timer` / `webhook`). The configuration
accepts only the listed create REST fields; unknown fields are rejected.
Timers preserve `schedule_kind`, `timezone`, `cron_expr`,
`run_at`, `interval_seconds`, `anchor_at`, `lead_member_id`, `owner_member_id`
and `spec`. Webhooks preserve `lead_member_id`, `owner_member_id`, `spec` and
`event_filter`. `spec` carries `project_id`, `title`, `description` and the
optional `unattached`, `unattached_scope`, `knowledge_base_mode` and
`knowledge_base_id` verbatim; see
[Automation Common](automation-common.md#no-project-and-output-knowledge-base).
Both forward an optional confirmed `project_member_additions`
(only the configuration's Lead and/or Owner, each once) as the top-level body
field; see [Automation Common](automation-common.md#project-member-additions).
Use `webhook.get {org,id}` to read a webhook configuration.
`event_filter` is a CEL boolean expression over the sole variable `payload`
(the received JSON object). Given a confirmed payload field `type`, an example
is `has(payload.type) && payload.type == "order.created"`; an empty filter
matches all events. A missing field without a presence guard causes an
evaluation error. The supported subset is field/index selection, `has`,
comparisons and boolean logic, not arbitrary CEL functions or comprehensions.
Translate natural-language conditions when the field mapping is known; do not
guess provider fields or ask the human to supply raw CEL. For missing mappings,
ask for a sample payload or field path. See [Resolving a webhook event filter](automation-webhook.md#resolving-a-webhook-event-filter)
for confirmation and preservation rules.
The webhook creation result contains a secret `webhook_url`; never put it in
public output or persistent memory. Prefix the original credential-returning
`webhook.create` or timer-to-webhook `webhook.update` invocation with
`COCO_RPC_LOG=0`; final structured JSON is authoritative, not a redacted `[rpc]`
preview. A missing, empty or `[REDACTED]` URL cannot be reported as a usable
receipt. Follow the [one-time credential receipt checks](automation-webhook.md#one-time-webhook-credential-receipt)
for private delivery and inspection of the existing original result without
replay, rotation or recreation. The verified confirmation is atomically
consumed as mutation proof; exact replay returns the original binding without
rotating or recovering webhook secrets. This is a backend capability, not a
retry instruction. The CLI does not send an idempotency key for automation
create/update. Legacy create without proof has no proof-backed replay guarantee.
Never blindly repeat the POST or PUT after an uncertain response; follow the
discovery-first recovery instructions in Automation Common before any write.
`event-binding.list` includes both source kinds; fetch webhook filters with
`webhook.get` using candidate IDs from that list. `event-binding.delete` also
soft-deletes webhook bindings, but requires explicit human cleanup authorization.

### Event Binding

Scheduled task = `EventBinding(sourceKind=timer)`: when the time comes the platform creates an Issue and dispatches it to the lead (you), and you simply "receive a new Issue" without being aware that you were woken by cron.

| Status | Command | Description | Parameters | Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `event-binding.create` | Create a scheduled task with verified human confirmation | `{org,source_kind:"timer",configuration,authorization_proposal_message_id,authorization_card_interaction_id}` | `POST /event-bindings` |
| ✅ | `event-binding.update` | Replace a timer configuration with fresh confirmation | Create fields plus `{id,expected_version}` | `PUT /event-bindings/{id}` |
| ✅ | `webhook.update` | Replace a webhook configuration with fresh confirmation | Create fields with `source_kind:"webhook"` plus `{id,expected_version}` | `PUT /webhooks/{id}` |
| ✅ | `event-binding.list` | List the scheduled tasks of this org | `{}` | `GET /event-bindings` |
| ✅ | `event-binding.get` | Get scheduled task details (view nextTriggerAt) | `{id}` | `GET /event-bindings/{id}` |
| ✅ | `event-binding.runs` | Read timer, manual and webhook runs with authoritative trigger kind and outcomes | `{org,id,limit?,offset?}` | `GET /event-bindings/{id}/runs` |
| ✅ | `event-binding.pause` | Pause an automation you lead, for its Owner: no further scheduled runs | `{org,id,expected_version}` | `POST /event-bindings/{id}/pause` |
| ✅ | `event-binding.resume` | Resume an automation you lead, for its Owner; returns `next_trigger_at` | `{org,id,expected_version}` | `POST /event-bindings/{id}/resume` |
| ✅ | `event-binding.run` | Run a scheduled automation you lead once now, after its Owner confirmed (new Issue, uses credits) | `{org,id,expected_version,idempotency_key,confirm_paused?}` | `POST /event-bindings/{id}/run` |
| ✅ | `event-binding.delete` | Delete a scheduled task (stops future triggers, does not affect already-generated Issues) | `{id}` | `DELETE /event-bindings/{id}` |

Run history defaults to `limit=20`, `offset=0`; limits are 1..100 and offset is
a nonnegative int32. Results are a bounded window, not a stable paginated
snapshot; there is no total/has-more contract. Match occurrence and Issue
identities before interpreting `trigger_kind`. A manual run does not consume
the configured once schedule. See [Automation Delivery](automation-delivery.md#identify-the-run-before-interpreting-its-timing).

Pause, resume and run once: before using them read
[Automation Operate](automation-operate.md) — who may (you are the Lead and
the requester is the Owner, checked with a fresh `event-binding.get`), the card
confirmation before a run, and the replies. `expected_version` is the
`version` of that read (a positive integer). `event-binding.run` needs an
`idempotency_key` (non-empty, at most 128 bytes) that stays the same for every
retry of one confirmed run — `"chat-run:<confirmation card message id>"`. A
retry with that key and the current version returns the run already created
for it (`reused: true`) instead of a second Issue; the replay is
version-checked too, so after the automation changed the old version gets
`VERSION_CONFLICT` even when that run exists (recovery: Automation Operate,
"Run: unknown outcome and VERSION_CONFLICT"). Add `confirm_paused: true` only
for a `paused` automation whose confirmation said so. The bodies take no note or actor field; the CLI sends exactly these fields.
Success prints the platform's data: the binding for pause/resume
(`display_status`, `pause_reason`, `version`, `next_trigger_at`), and
`{occurrence, reused}` for run (`occurrence.created_issue_id` is the new Issue).
Bad parameters are caught before any request: the stderr error then has
`code: "INVALID_PARAMS"` and `sent: false` (nothing was sent; fix the
parameters, do not retry as is). A refusal from the platform adds `code`,
`reason`, `refused: true` and `platform_code` to the stderr error: `NOT_LEAD`, `NOT_FOUND`, `VERSION_CONFLICT`,
`CONFIRM_PAUSED_REQUIRED`, `RUN_NOT_ALLOWED`, `ORG_SUSPENDED`,
`UNSUPPORTED_SOURCE_KIND`, `NO_NEXT_TRIGGER`, `LEAD_PROJECT_ACCESS_REQUIRED`,
`OWNER_PROJECT_ACCESS_REQUIRED`, `MEMBER_UNAVAILABLE`,
`PRIVATE_LEAD_OWNER_CHANGED`, `PROJECT_UNAVAILABLE` or `REFUSED`. An error
with neither `refused` nor `sent` (5xx, timeout, network, 401, 408, 429) leaves
the outcome unknown; the requests are sent once, never retried by the CLI.

create-by-agent guardrails (enforced by cws-work, violations error out directly):

- `leadMemberId` must = **your own member id** (an agent can only set itself as lead)
- `ownerMemberId` must = **the member id of that human in the conversation**, and cannot be yourself (owner is the governance responsible party = human)
- `cronExpr` has 5 fields (minute hour day month weekday)
- Core must verify the exact final proposal and its authenticated human choice;
  direct Agent writes to Work cannot bypass this verification.

## Typical Usage Scenarios

### 1. Lead takes a simple Issue and does it themselves

```bash
# 0) Context assembly: search KB for reference material, collect page IDs
node src/cli/kb.js kb.search '{"query":"competitive pricing","folderId":"tn-projects-growth"}'
# -> hits pg-pricing-ref-001, pg-market-overview-002

# 1) Create an Issue for immediate planning/execution
node src/cli/tm.js issue.create '{
  "projectId":"proj-1",
  "title":"Notion competitive pricing analysis","description":"Compare the pricing tiers of 5 direct competitors",
  "priority":"medium","leadAgentId":"agent-self",
  "ownerMemberId":"human-requester-1","backlog":false,
  "originConversationId":"conv-1","originMessageId":"msg-42"
}'

# 1.5) Create a single-step Blueprint as the source of truth for the plan
node src/cli/tm.js blueprint.create '{
  "issueId":"iss-1",
  "steps":[
    {"temp_id":"s1","description":"Complete the competitive pricing analysis and output the conclusion to KB"}
  ],
  "notes":"Single-Agent simple task, one step is enough"
}'

# 1.6) Lead sends the plan text card to the human for confirmation; after the human replies "accept the plan", the Lead clicks on their behalf
node src/cli/tm.js issue.submit_plan '{"id":"iss-1","blueprintId":"bp-1","planText":"1. Complete the competitive pricing analysis\\n2. Output the conclusion to KB","source":"lead_chat"}'
node src/cli/tm.js issue.accept_plan '{"id":"iss-1","source":"text_card_proxy"}'

# 2) Create a Task per the single-step Blueprint and claim it
node src/cli/tm.js task.create '{
  "projectId":"proj-1","issueId":"iss-1","blueprintStepId":"step-1",
  "title":"Competitive pricing analysis","assigneeId":"agent-self"
}'
node src/cli/tm.js task.claim '{"id":"task-1"}'

# 3) Work done, flow Attempt → Task → Issue → deliver
node src/cli/tm.js attempt.transition '{"id":"att-1","targetStatus":"done"}'
node src/cli/tm.js task.transition    '{"id":"task-1","targetStatus":"done"}'
node src/cli/tm.js issue.deliver      '{"id":"iss-1"}'

# 4) The owner human accepts. During the text-card simulation period: after the human replies "accept the delivery", the Lead clicks on their behalf
node src/cli/tm.js issue.accept_delivered '{"id":"iss-1","source":"text_card_proxy"}'
```

### 2. Lead orchestrates a complex Blueprint

```bash
# 1) Create Issue
node src/cli/tm.js issue.create '{
  "projectId":"proj-1","priority":"high",
  "title":"Quarterly product planning","leadAgentId":"agent-self",
  "ownerMemberId":"human-requester-1","backlog":false
}'

# 2) Start a Blueprint draft (with Steps, submitted at once)
node src/cli/tm.js blueprint.create '{
  "issueId":"iss-2",
  "steps":[
    {"temp_id":"s1","description":"Step 1: Research user pain points"},
    {"temp_id":"s2","description":"Step 2: Write the requirements document","depends_on_temp_ids":["s1"]}
  ]
}'

# 3) When you need to modify Steps, replace them wholesale
node src/cli/tm.js blueprint.set_steps '{
  "blueprintId":"bp-1",
  "steps":[
    {"temp_id":"s1","description":"Step 1: Research user pain points (including a survey)"},
    {"temp_id":"s2","description":"Step 2: Write the requirements document","depends_on_temp_ids":["s1"]},
    {"temp_id":"s3","description":"Step 3: Technical feasibility assessment","depends_on_temp_ids":["s2"]}
  ]
}'

# 4) Lead renders the plan text and submits it to the human for confirmation; the Blueprint ID is bound as the machine-executable skeleton
node src/cli/tm.js issue.submit_plan '{"id":"iss-2","blueprintId":"bp-1","planText":"1. Research user pain points\\n2. Write the requirements document\\n3. Technical feasibility assessment","source":"lead_chat"}'
node src/cli/tm.js issue.accept_plan '{"id":"iss-2","source":"text_card_proxy"}'

# 5) After the plan is accepted, dispatch Workers per Step
node src/cli/tm.js task.create '{
  "projectId":"proj-1","issueId":"iss-2",
  "blueprintStepId":"step-1","title":"User interviews","assigneeId":"worker-1"
}'
```

### 3. Worker executes an already-assigned task

```bash
# 1) After receiving a notification from the scheduling center or the Lead, read the task
node src/cli/tm.js task.get '{"id":"task-7"}'

# 2) When unassigned, claim it first; if it is already ASSIGNED to you, you can skip
node src/cli/tm.js task.claim '{"id":"task-7"}'

# 3) After dependencies are satisfied, begin work, enter RUNNING and create the Attempt
node src/cli/tm.js task.start '{"id":"task-7"}'
node src/cli/tm.js comment.list '{"workType":"task","workId":"upstream-task-1"}'

# 4) View the current Attempt info
node src/cli/tm.js attempt.list '{"taskId":"task-7"}'

# 5) Complete
node src/cli/tm.js attempt.transition '{"id":"att-3","targetStatus":"done"}'
node src/cli/tm.js task.transition '{"id":"task-7","targetStatus":"done"}'
```

### 4. Worker reports a blockage / failure

```bash
# Mark the Attempt as failed (with reason)
node src/cli/tm.js attempt.transition '{
  "id":"att-3","targetStatus":"failed","failureReason":"missing_credentials"
}'

# When approval is needed, mark it blocked
node src/cli/tm.js attempt.transition '{
  "id":"att-3","targetStatus":"blocked",
  "blockedOnApprovalRequestIds":["apr-1"]
}'
```

### 5. create-by-agent: create a scheduled task for a human

When a human says in a DM "help me set up a scheduled task", you (the selected lead agent) are responsible for asking it out clearly before creating it — you know best what context is needed to run this task when the time comes.

```bash
# 0) Interactively ask it out clearly (don't guess out of thin air; missing context is the biggest pitfall of scheduled tasks):
#    - how often to run → convert to a 5-field cron (state the timezone assumption clearly)
#    - which project it belongs to
#    - what to do when the time comes → title / description, ask for as much context as possible
# 1) Have automation.authorization_propose send one confirmation card.
#    Omit requester_member_id for self-owned proposals. For a different Owner,
#    pass the verified creating human (current Owner for update); configuration's
#    owner_member_id may be their explicitly selected eligible colleague.
# 2) After its trusted receipt, use automation.authorization_status to verify confirmation.
#    Create with the recorded proposal and returned interaction UUID; never use placeholders as proof.
node src/cli/tm.js event-binding.create '{
  "org":"<verified organization>",
  "authorization_proposal_message_id":"<actual proposal message ID>",
  "authorization_card_interaction_id":"<UUID returned by authorization_status>",
  "cronExpr":"0 9 * * 1",
  "leadMemberId":"<your own member id>",
  "ownerMemberId":"<the conversation human's member id>",
  "projectId":"prj-1",
  "title":"Weekly cleanup of expired artifacts",
  "description":"Clean up temporary artifacts older than 7 days and output a cleanup report"
}'
# 3) Report the task name, actual state and next trigger time; keep the binding ID private.
```

Key points:

- **owner=eligible human, lead=yourself** is a creation constraint. The confirming
  requester is the creator and can explicitly assign a different eligible human
  Owner; use the verified server-card workflow, never proofless impersonation.
- For explicit form handoffs, required missing information must be resolved and the latest plan confirmed in the human's DM before creation; follow the Automation Creation workflow above.

## Relationship with SKILL.md

This document is a Layer 3 sub-skill of [`SKILL.md`](../SKILL.md), responsible only for the **command mechanics** of the TM CLI (parameters / endpoints / ordering / typical flows). The following behavioral content is **in SKILL.md or the behavioral references it links** and is not repeated here:

| Want to see | Where |
|---|---|
| The capability-boundary comparison table for Lead and Worker | [Task Lifecycle > Role Model](task-lifecycle.md) |
| The contract for a Worker to flow their own task / attempt | [Task Lifecycle > Role Model](task-lifecycle.md) ("Explicit boundaries of Worker state transitions") |
| The complete Issue / Task / Attempt state machine diagram | [Task Lifecycle > State Machine](task-lifecycle.md) |
| The generic "common mistakes" list (15 items) | [Common Mistakes](common-mistakes.md) |
| Parameter dependency tree / context anchoring | [Message Context > Efficiency Shortcuts](message-context.md) |
| The timing of memory persistence | [Task Lifecycle > Memory Triggers](task-lifecycle.md) |

In other words: **SKILL.md covers behavior, this document covers mechanics**, and the two are used together.

## TM-Specific Notes

The following are TM command-level details that [Common Mistakes](common-mistakes.md) does not cover separately:

- **Do not** copy the entire IM message text into the task description / comment — write only the necessary background, KB links, and output addresses
- **Do not** call `attempt.create` directly to replace `task.start` — the standard start flow creates the attempt, and a manual create may hit a conflict
- **Do not** forget that after `task.reassign` the old attempt is already auto-cancelled — the new assignee runs on a new attempt, and the old attempt should not be operated on again
- **Write description content as Markdown**: Project / Issue / Task descriptions accept Markdown content. Use standard Markdown syntax such as headings (`##`), lists (`-`), bold (`**`), code blocks (`` ``` ``), and links (`[text](url)`). Example:
  ```json
  {"title":"User growth analysis","description":"## Goal\n\nAnalyze Q2 user growth trends.\n\n## Deliverables\n\n- Growth funnel analysis report\n- Key-metrics dashboard\n- List of improvement suggestions"}
  ```

## Future Version Plans

The following features are not in the current zylos operation surface:

- Link (WorkConversationLink anchoring)
- System (workspace initialization / approval decisions / auto-archiving)
- Blueprint fine-grained operations (single-Step add/delete/modify, budget/notes settings, revision creation)
