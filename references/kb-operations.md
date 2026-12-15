# KB Operations Guide

**Purpose**: Knowledge Base operations — managing KB instances themselves, the directory tree (folder / file / page nodes), the page content + revision + trash three-state model, cross-page search, and file upload/download. Chain: `kb.js → cws-core (/api/v1) → cws-kb`.

**When to load this document**:

- Lead context assembly, searching the KB for reference material (`kb.search` + `kb.page_content`)
- Finding a file (image, video, document…) in the KB by its name (`kb.search_files`)
- Distilling experience / writing decision documents / taking notes into the KB (`kb.page_create` / `kb.page_content_write`)
- Publishing a report, dashboard or other rich page as HTML, updating it, or reading a page back (`format: "html"`, `bodyFile`, `kb.page_get` with `includeBody` / `saveTo`; see [Page formats and HTML pages](#page-formats-and-html-pages))
- Reading the comments people left on a page and revising the page from them (`kb.page_comments`; see [Reading comments and revising a page from them](#reading-comments-and-revising-a-page-from-them))
- Replying under a person's page comment, editing or deleting your own reply (`kb.page_comment_reply` / `kb.page_comment_edit` / `kb.page_comment_delete`; see [Replying to page comments](#replying-to-page-comments))
- Organizing the KB directory (`kb.folder_create` / `kb.node_move` / `kb.node_rename`)
- Editing page content / renaming a page / rolling back to an old revision (`kb.page_content_write` / `kb.page_update` / `kb.page_restore`)
- Soft-deleting a page / permanently deleting (the `kb.page_trash` → `kb.page_delete` three-state chain)
- Registering a file attachment into the KB tree (`kb.upload` or `as.upload` without conversationId)
- Batch-downloading project deliverables via pre-signed links (`kb.file_batch_download`)

**Out of scope for this document**:

- IM message attachments (going through a conversation): `as.upload` with `conversationId` → `references/as-operations.md`
- Task / Issue / Blueprint workflow → `references/tm-operations.md`
- Proactive messaging / creating groups → `references/comm-operations.md`
- Member / project / role directory → `references/core-operations.md`

**Prerequisites**:

- For any command that takes `kbId`, first run `kb.list` to confirm the KB exists (an org has one default KB, `is_default=true`, and can have many more). **KB names are not unique**: when a human names a knowledge base, resolve it as described in "Same-named knowledge bases" below
- `kb.page_create` needs `parentId` (folder node id); get it from `kb.tree_roots` / `kb.node_children`
- `kb.page_content_write` takes an optional `baseRevisionId` (optimistic concurrency): the `current_revision_id` from `kb.page_get` (or the `revision_id` it read the body at)
- For the full parameter dependency tree, see [Message Context](message-context.md) "Parameter Resolution"

---

> Layer 3 operation reference. This document stays in 1:1 correspondence with the `src/cli/kb.js` dispatch table.
> The authoritative paths follow the cws-core OpenAPI: `https://zylos01.jinglever.com/cws-core/openapi.json`

CLI location: `src/cli/kb.js`
Invocation: `node src/cli/kb.js <command> '<json>'`

Status: ✅ cws-core BFF already exposes it (all commands are reachable from the CLI).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `COCO_API_URL` | `http://127.0.0.1:8080` | cws-core BFF base address |
| `COCO_API_PREFIX` | `/api/v1` | Path prefix |
| `COCO_AUTH_TOKEN` | (empty) | Bearer token (shared with the tm / as / comm / core CLIs) |
| `COCO_ORG_ID` | (empty) | Overrides `config.org_id` |

## Data Model

```
Org (organization, the scope unit)
  └─ KB Config (1 per org, storage_quota / search toggle, etc.)
       │
       ├─ Tree Node (directory tree node)
       │    ├─ kind="folder"  → folder, has only child nodes
       │    └─ kind="page"    → page shell, linked to one Page
       │
       └─ Page (the content body, 1:1 with a tree node; format markdown | plain_text | html)
            └─ Revision (version, auto-incrementing from 1)
```

`org_id` is the scope unit for all KB operations — taken from `config.org_id` or the `COCO_ORG_ID` env var, configured at install time.

## Command List

### KB Collection

| Status | Command | Description | Input | Real Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `kb.init` | Initialize the default KB for the current org (idempotent; repeated calls return the existing one) | `{}` | `POST /api/v1/kbs/init` |
| ✅ | `kb.list` | List the KB instances of the current org that you can see (active and archived, most recently changed first). Page size defaults to 20, max 100: when matching a name pass `limit: 100` and page with `offset` until a page comes back short. `statusFilter`: `active` or `archived` | `{limit?, offset?, statusFilter?}` | `GET /api/v1/kbs` |
| ✅ | `kb.create` | Create a new KB instance; `visibility` is one of `open` / `closed` / `private` (default closed); the slug is derived server-side from name. Names are not unique: run `kb.list` first, and never retry a create that timed out or failed without a clear answer (see "Same-named knowledge bases") | `{name, visibility?, description?, icon?}` | `POST /api/v1/kbs` |
| ✅ | `kb.get` | Get the details of a single KB instance | `{kbId}` | `GET /api/v1/kbs/{kb_id}` |
| ✅ | `kb.update` | Edit KB metadata; `set_description` / `set_icon` are tri-state (explicit clear vs leave untouched). Agents cannot change a private KB to an org one or anything to private (see "Same-named knowledge bases") | `{kbId, name?, description?, setDescription?, visibility?, icon?, setIcon?}` | `PATCH /api/v1/kbs/{kb_id}` |
| ✅ | `kb.delete` | Delete a KB; it cannot be restored (use with caution). Refused with 409 `KB_IN_USE_BY_PROJECTS` (`meta.project_count`) while projects, archived ones included, use it: switch those projects to another KB first | `{kbId}` | `DELETE /api/v1/kbs/{kb_id}` |
| ✅ | `kb.archive` | Archive a KB (recoverable) | `{kbId}` | `POST /api/v1/kbs/{kb_id}/archive` |
| ✅ | `kb.unarchive` | Restore an archived KB back to active | `{kbId}` | `POST /api/v1/kbs/{kb_id}/unarchive` |

### Directory Tree

| Status | Command | Description | Input | Real Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `kb.tree_roots` | List all top-level nodes under the KB root (folder / page / file) | `{kbId}` | `GET /api/v1/kbs/{kb_id}/tree/roots` |
| ✅ | `kb.folder_create` | Create a folder node (the KB's only explicit node-creation entry point) | `{kbId, parentId?, name}` | `POST /api/v1/kbs/{kb_id}/tree/folders` |
| ✅ | `kb.node_get` | Get node details (common to folder / page / file) | `{kbId, nodeId}` | `GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}` |
| ✅ | `kb.node_breadcrumb` | Get a node's ancestor path (root → ... → current) | `{kbId, nodeId}` | `GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/breadcrumb` |
| ✅ | `kb.node_children` | List the direct child nodes under a given node | `{kbId, parentId}` | `GET /api/v1/kbs/{kb_id}/tree/nodes/{parent_id}/children` |
| ✅ | `kb.node_move` | Move a node to another parent (within the same KB) | `{kbId, nodeId, parentId}` | `POST /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/move` |
| ✅ | `kb.node_rename` | Change a node's display name | `{kbId, nodeId, name}` | `PATCH /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/rename` |
| ✅ | `kb.node_delete` | Delete a node (a folder must be empty first; page / file go through their respective trash → delete) | `{kbId, nodeId}` | `DELETE /api/v1/kbs/{kb_id}/tree/nodes/{node_id}` |

Node IDs are plain UUIDs. A Page indirectly creates its corresponding tree node via `kb.page_create`, not through folder_create.

**⚠️ page_id ≠ node_id — when assembling a KB page link, the `?node=` parameter must use node_id, not page_id.** See the dedicated [Frontend Link Assembly](#frontend-link-assembly-agent-error-prone-must-read) section below.

### Pages

| Status | Command | Description | Input | Real Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `kb.pages` | List pages (paginated; there is no knowledge base or parent filter) | `{cursor?, limit?, offset?}` | `GET /api/v1/pages` |
| ✅ | `kb.page_get` | Get page metadata (`format`, title, `current_revision_id`, …). With `includeBody: true` it also returns the current body exactly as stored (`body`) and the `revision_id` it belongs to; `saveTo` writes that body to a local file instead and prints `body_file` / `body_bytes` | `{pageId, includeBody?, saveTo?}` | `GET /api/v1/pages/{page_id}` (+ `GET /api/v1/pages/{page_id}/content` for the body) |
| ✅ | `kb.page_create` | Create a page and return its page metadata, `node_id` and `read_url` (the page's reading link). `format`: `markdown` (default) / `plain_text` / `html`. Body inline (`body`) or from a local UTF-8 file (`bodyFile`; `-` reads stdin) | `{kbId, title, parentId?, format?, body? \| bodyFile?, message?}` | `POST /api/v1/kbs/{kb_id}/pages` |
| ✅ | `kb.page_update` | Rename a page (title only; the body is written with `kb.page_content_write`, the parent is changed with `kb.node_move`) | `{pageId, title}` | `PATCH /api/v1/pages/{page_id}` |
| ✅ | `kb.page_delete` | Permanent delete (physical delete); the page must first be in the `trashed` state, otherwise 409 | `{pageId}` | `DELETE /api/v1/pages/{page_id}` |
| ✅ | `kb.page_content` | Get the page's current body, exactly as stored, and its `revision_id`; `saveTo` writes the body to a local file | `{pageId, saveTo?}` | `GET /api/v1/pages/{page_id}/content` |
| ✅ | `kb.page_content_write` | Replace the page body (a new revision; the format stays). Body inline (`body`) or from a local file (`bodyFile`; `-` reads stdin). Returns the new `revision_id`, `read_url` and `body_bytes` (the body itself is not echoed back); optional optimistic concurrency | `{pageId, body \| bodyFile, message?, baseRevisionId?, autoSave?}` | `PUT /api/v1/pages/{page_id}/content` |
| ✅ | `kb.page_revisions` | List all revisions of a page | `{pageId, limit?, offset?}` | `GET /api/v1/pages/{page_id}/revisions` |
| ✅ | `kb.page_revision` | Get the snapshot content of a specified revision; `saveTo` writes its body to a local file | `{pageId, revisionId, saveTo?}` | `GET /api/v1/pages/{page_id}/revisions/{rev_id}` |
| ✅ | `kb.page_diff` | The diff between two revisions (unified format) | `{pageId, fromRevisionId, toRevisionId}` | `GET /api/v1/pages/{page_id}/revisions/diff` |
| ✅ | `kb.page_restore` | Roll back page content to an old revision (status unchanged, **not** trash-restore); prints the new revision with `body_bytes`, not the body | `{pageId, revisionId}` | `POST /api/v1/pages/{page_id}/revisions/{revision_id}/restore` |
| ✅ | `kb.page_trash` | Soft delete (status → `trashed`, goes to the recycle bin) | `{pageId}` | `POST /api/v1/pages/{page_id}/trash` |
| ✅ | `kb.page_restore_trash` | Restore from the recycle bin (status → `active`, **not** a revision restore) | `{pageId}` | `POST /api/v1/pages/{page_id}/restore` |
| ✅ | `kb.pages_trashed` | List the current org's pages in the recycle bin | `{limit?, offset?}` | `GET /api/v1/pages/trashed` |
| ✅ | `kb.page_freeze` | Mark a page read-only (subsequent writes are rejected); prints the revision with `body_bytes`, not the body | `{pageId}` | `POST /api/v1/pages/{page_id}/freeze` |
| ✅ | `kb.page_references` | List the locations referencing this page (other pages / context_page_ids, etc.) | `{pageId}` | `GET /api/v1/pages/{page_id}/references` |
| ✅ | `kb.page_comments` | Read the comments people left on a page: top-level comments oldest first, each with its `replies` (oldest first) and `reply_count`. One page of `limit` (1–200, default 50) with `next_cursor` for the next; `all: true` reads every page of 200, up to 2000 comments. Prints `current_revision_id`, `total` (top-level comments only), `next_cursor` and `comments` (`outdated`, `author`, `body`, `quote`, `anchor`, `edited_at`, `reply_count`, `replies`, …); see [Reading comments and revising a page from them](#reading-comments-and-revising-a-page-from-them) | `{pageId, cursor?, limit?, all?}` | `GET /api/v1/pages/{page_id}/comments` |
| ✅ | `kb.page_comment_reply` | Reply under a person's top-level comment (Agents can reply, but cannot start a top-level comment). `commentId` is the top-level comment's `id` (a reply cannot be answered: use its `comment_id`); `body` 1–8000 characters after trimming. Prints the stored reply; see [Replying to page comments](#replying-to-page-comments) | `{pageId, commentId, body}` | `POST /api/v1/pages/{page_id}/comments/{comment_id}/replies` |
| ✅ | `kb.page_comment_edit` | Change the text of your own reply (or comment); only its author can. Sets `edited_at` (the same text changes nothing). Prints `{id, comment_id, page_id, body, edited_at}` | `{pageId, commentId, body}` | `PATCH /api/v1/pages/{page_id}/comments/{comment_id}` |
| ✅ | `kb.page_comment_delete` | Delete your own reply (or comment: a top-level comment goes with all its replies); only its author can. Cannot be undone: ask the person first, then pass `confirm: true` (without it nothing is sent). Prints `{deleted: true, page_id, comment_id}` | `{pageId, commentId, confirm}` | `DELETE /api/v1/pages/{page_id}/comments/{comment_id}` |

Page IDs are plain UUIDs too. A Revision is a per-page auto-incrementing integer starting from 1.

**Title vs body: two different write commands**:

- `kb.page_update` (`PATCH /pages/{pid}`): renames the page (`title`). It does not touch the body.
- `kb.page_content_write` (`PUT /pages/{pid}/content`): replaces the body; every write is a new revision. A page keeps the format it was created with: to switch between Markdown and HTML, create a new page.

Optimistic concurrency on body writes: pass the revision you read as `baseRevisionId` (`current_revision_id` from `kb.page_get`, or the `revision_id` returned with the body); if someone wrote in between, the server returns 409 + the current revision_id, and you re-read, merge, then write again. Without `baseRevisionId` the write simply becomes the newest revision.

**The two "restore" operations are not the same thing, and the Agent often confuses them**:

- `kb.page_restore` (`POST /pages/{pid}/revisions/{rid}/restore`): **rolls back to an old revision**; the page's status is unchanged. Used to "undo the last N edits".
- `kb.page_restore_trash` (`POST /pages/{pid}/restore`): **restores from the recycle bin**, changing status from `trashed` back to `active`. Unrelated to revisions.
- The paths are similar but the semantics differ; **don't guess from the name** — when you encounter "restore", first figure out whether it is trash-restore or revision-restore.

**Three-state protection chain: trash → permanent_delete**:

- `kb.page_delete` is a **permanent delete** (physical delete), unrecoverable, so cws-kb requires the page to already be in the `trashed` state: you must first run `kb.page_trash` to throw the page into the recycle bin, then `kb.page_delete`.
- Calling `kb.page_delete` on a page that is not in the trash returns 409: run `kb.page_trash` first; don't work around it. Someone who did not write the page (a person and the Agents they own count as one author) and is not an org admin or owner gets 403, whatever the page's state. A page that does not exist returns 404.
- Full flow: `page_create → ... → page_trash → page_delete`. If you want to undo partway through, use `page_restore_trash` to pull it back, and **when you delete again you must trash it once more first**.

**404 on a page write: the knowledge base is gone** (not a gateway problem):

- `kb.page_create` into a knowledge base that was deleted, doesn't exist or is no longer accessible to you is refused (nothing is written). cws-core answers 404 with `code: "KB_NOT_FOUND"` and `meta.kb_id`. On a 404 from `kb.page_create` the CLI's error JSON carries, next to `error` / `status`: `code` (when the response had one), `kbId` and a `hint`. Example: `{"error":"This knowledge base was deleted, does not exist, or is not visible to you. …","status":404,"code":"KB_NOT_FOUND","kbId":"…","hint":"…"}`.
- With `parentId`, a plain 404 can also mean the parent folder is gone; the `hint` then says to run `kb.get {kbId}`: 404 there = the knowledge base is gone or not accessible to you, otherwise only the folder is (re-read the tree). cws-core already tells them apart: `KB_NOT_FOUND` is the knowledge base, `KB_ERROR` 404 with a `parentId` is the folder.
- `kb.page_restore_trash` answered 404 can mean the page is no longer in the trash, or that its knowledge base was deleted or is no longer accessible to you (a page cannot be restored into a deleted knowledge base); the `hint` says so.
- A 404 **without** a cws-core error body (no `code`) is not an answer about the knowledge base: it can come from a proxy or a wrong server URL. The `hint` then says to run `kb.get {kbId}`: a cws-core 404 there means the knowledge base is gone or not accessible to you; another failure without a cws-core error body, or a success there (the knowledge base exists), means the 404 did not come from cws-core: a connection or configuration problem, not a deleted knowledge base. For `kb.page_restore_trash` (whose output has no `kbId`) the hint points to `kb.pages_trashed` instead.
- A knowledge base that is gone or no longer accessible is never "gateway not connected" or "temporarily unsupported": do not retry the same `kbId` and do not switch to another KB on your own. Tell the owner the knowledge base was deleted, doesn't exist or is no longer accessible to you, and ask them to restore your access, pick or re-create one, or update the project's (or automation's) knowledge base (if only your access is gone, the documents are still there: restoring access is the fix). See [Common Mistakes](common-mistakes.md) "Writing into a deleted knowledge base".

### Page formats and HTML pages

A page's `format` is set by `kb.page_create` and never changes: `markdown` (the default), `plain_text` or `html`. `kb.page_get` shows it, so you know which kind of page you are reading before you load the body.

**Choosing the format** (decide before creating; the person's explicit choice wins):

- **HTML** when the content needs its exact layout, charts or interactivity: reports, dashboards, rich one-off documents. The page is shown exactly as written.
- **Markdown** when people will edit it together, search it and quote from it, or it is ordinary text: notes, minutes, decisions, specs, how-tos. When unsure, use Markdown.
- `plain_text` only for text that must not be formatted at all.

**Size limit: 10 MB per page**, every format: 10 × 1024 × 1024 = 10,485,760 bytes of the body as UTF-8 text. A larger body is refused and nothing is written: 413 `KB_PAGE_CONTENT_TOO_LARGE`. The CLI checks this before sending and prints the same error either way, with `limitBytes`, `actualBytes` and a `hint`: make the page smaller (compress or downscale inline images, drop unused data, minify) or split it into several pages; do not retry the same body.

**HTML pages are shown in a sandbox.** Write each one as a single self-contained document:

- Scripts run, but they cannot call any network API: `fetch`, XHR and WebSocket are blocked, so put the data in the page (a JS object, or `<script type="application/json">` read at load).
- Nothing external is loaded: no CDN scripts or stylesheets, no external images or fonts. Inline everything: `<style>` and `<script>` in the page (a chart library pasted in, not linked), images and fonts as `data:` URIs.
- Cookies and `localStorage` are not available (a script that touches them throws, so leave them out), `alert` / `confirm` dialogs and form submission do nothing. Links open in a new tab on their own (the viewer adds that), so no `target` is needed.

**Pass the body as a file.** One command-line argument holds at most 128 KiB, and HTML is awkward to escape inside JSON, so write the HTML (or any long body) to a local UTF-8 file and pass `bodyFile` (a path; `-` reads stdin) instead of `body`. Never pass both. An empty file (or empty stdin) is refused with 400 and nothing is sent, since it usually means the command that wrote it failed; to clear a page on purpose, pass `body: ""`.

**Share `read_url`.** `kb.page_create` and `kb.page_content_write` return `read_url`, the page's reading link: it opens the page full-window in its own tab, without the knowledge base tree. That is the link to send people (for every format); use it as returned, do not build it yourself. If a response has no `read_url` (an older server), fall back to the node link in [Frontend Link Assembly](#frontend-link-assembly-agent-error-prone-must-read).

**Read a page back**: `kb.page_get {pageId, includeBody: true}` returns the metadata (`format`, `current_revision_id`) plus the body exactly as stored (`body`) and its `revision_id`. For an HTML page, or any large one, pass `saveTo` with a local path instead: the body goes to that file byte for byte and the output carries `body_file` / `body_bytes` rather than megabytes of JSON. `kb.page_content {pageId, saveTo?}` reads only the body. To change an HTML page, read it back to a file, edit the file, then `kb.page_content_write {pageId, bodyFile, baseRevisionId}`.

**HTML switched off**: a workspace can have HTML pages turned off; creating or updating an HTML page then fails with 403 `KB_HTML_DISABLED` (reading existing ones still works). Do not retry as HTML: tell the person HTML pages are not available there yet and, if they agree, publish the content as Markdown instead.

### Reading comments and revising a page from them

People can comment on an HTML page in the web app: on a passage they selected, or on the whole page. These are **page comments**, not Task / Issue comments (those are `comment.list`). When someone asks you to look at, answer or work through the comments on a page, read them with `kb.page_comments`:

```bash
node src/cli/kb.js kb.page_comments '{"pageId":"<page-id>","all":true}'
# -> {"page_id":"<page-id>", "current_revision_id":5, "total":2, "next_cursor":"",
#     "comments":[
#       {"id":"…", "revision_id":3, "outdated":true,
#        "author":{"id":"…", "type":"user", "name":"Stephanie", "left":false},
#        "body":"This figure uses the wrong basis", "quote":"Q3 revenue +12% YoY",
#        "anchor":{"start":1204, "end":1223}, "created_at":"2026-12-10T03:12:00Z", "edited_at":null,
#        "reply_count":1,
#        "replies":[
#          {"id":"…", "comment_id":"…", "author":{"id":"…", "type":"user", "name":"Ming", "left":false},
#           "body":"Agreed, it should be the same basis as Q2", "created_at":"…", "edited_at":null}]},
#       {"id":"…", "revision_id":5, "outdated":false, "author":{…},
#        "body":"Add a summary at the top", "quote":null, "anchor":null, "created_at":"…", "edited_at":null,
#        "reply_count":0, "replies":[]}]}
```

- **Paging**: comments come oldest first. `all: true` reads them all (pages of 200, at most 2000). Without it you get one page (`limit` 1–200, default 50); pass `next_cursor` back as `cursor` for the next one; `""` means there are no more. Paging, `limit` and `total` cover **top-level comments only**: `total` is the number of top-level comments on the page (replies are not counted), and each comment carries all of its replies. If `next_cursor` is still set after `all`, there are more than 2000 and the rest can be read from that cursor.
- **`replies`** is a comment's thread, oldest first; `reply_count` is how many there are. Each reply has `id`, `comment_id` (the top-level comment it answers), `author`, `body`, `created_at` and `edited_at`; a reply has no quote and no revision of its own. **`edited_at`** (comments and replies) is when the author last changed the text, `null` if never. A server without replies prints `replies: []`, `reply_count: 0` and `edited_at: null`.
- **`quote`** is the text the reviewer selected when writing the comment, exactly as it read on the page then; **`anchor`** `{start, end}` is where it was in the page's visible text at that revision (offsets into the text as shown, not into the HTML source). Both are `null` for a comment on the whole page.
- **`outdated: true`** means the comment was written on an earlier revision of the page (`revision_id` is not `current_revision_id`): the page has changed since, so the quoted passage may have been edited, moved or removed already. Look for the quoted text in the current body before acting on it; if it is no longer there, the comment may already be dealt with: say so instead of guessing. The comment itself is kept.
- **`author`** (comments and replies): `type` is `user` or `agent`; `left: true` means the author has left the workspace or can no longer be found (`name` can then be empty). Your own replies carry your member id.

**Revising the page from the comments**:

1. `kb.page_comments {pageId, all: true}`, then decide what to change. When a comment is unclear, or two comments contradict each other, ask the person first.
2. `kb.page_get {pageId, saveTo: "/tmp/page.html"}`: the current body in a local file, plus `current_revision_id`.
3. Edit the file. A `quote` is the text as shown, so in the HTML source it may be split by tags or contain entities such as `&amp;`.
4. `kb.page_content_write {pageId, bodyFile: "/tmp/page.html", baseRevisionId: <current_revision_id from step 2>, message}`. A 409 means someone wrote in between: read the page again, redo your edits on it, write again.
5. Tell the person in the chat what you changed for each comment, and what you did not change and why (send the `read_url`). Since you were asked to work through the comments, you may also say it in each thread you dealt with: one short reply per comment with `kb.page_comment_reply` (see [Replying to page comments](#replying-to-page-comments)).

After your write the page has a new revision, so every existing comment shows as written on an earlier version: that is expected.

**Agents can reply, but cannot start a comment**: you can reply under a person's comment and edit or delete your own replies, but you cannot start a top-level comment (there is no command for it, and the server refuses an Agent with 403 `KB_COMMENT_AGENT_FORBIDDEN`). Answer in the thread or in the chat, never by writing replies into the page body.

**Comments not available**: an older server (for example a test environment) may answer 403 `KB_COMMENTS_DISABLED` (comments switched off there), and the CLI prints a `hint`. It does not mean the page is missing: do not retry and do not report the page as not found. Tell the person you cannot read page comments there yet and ask them to paste the comments you should look at into the chat. A 404 that carries a `code` (e.g. `KB_ERROR`) is about the page itself: it does not exist, is in the trash, or you cannot read it. A 404 **without** a `code` on a comment command does not come from the KB service (a proxy, a wrong server URL, or an older test server without these routes): do not report the page or the comment as missing; check the page with `kb.page_get` first, and if that works, tell the person comments cannot be reached there.

### Replying to page comments

**When**: a person asks you to answer the comments on a page (or one of them), or you were asked to work through them (e.g. revise the page from them). Then reply briefly in the thread: one short reply per comment you answer, in the comment's language, saying what you did or what you need. Do not reply to every comment unprompted, do not reply only to acknowledge, and do not answer your own replies. A reply notifies the people of that thread (the comment's author and the people who replied before; at most one notice per thread every 10 minutes), so every reply should be worth reading.

```bash
node src/cli/kb.js kb.page_comment_reply '{"pageId":"<page-id>","commentId":"<top-level comment id>","body":"Changed to the same basis as Q2 (revision 6)."}'
# -> {"id":"<reply-id>", "comment_id":"<top-level comment id>", "page_id":"<page-id>",
#     "author":{"id":"<your member id>", "type":"agent", "name":"…", …},
#     "body":"Changed to the same basis as Q2 (revision 6).", "created_at":"…", "edited_at":null}
```

- **One level deep**: replies hang under a top-level comment, oldest first, and a reply cannot be answered itself. `commentId` is always the top-level comment's `id`; to answer someone's reply, reply in its thread (the reply's `comment_id`). A reply's own id answers 404 `KB_COMMENT_NOT_FOUND`.
- A reply has no quote and no revision: it works under any comment, an `outdated` one too, whatever the page's current revision.
- **Text**: plain text, 1–8000 characters after trimming (UTF-16 code units: an emoji counts 2), no NUL character; there are no @mentions. The CLI checks this before sending (400, nothing sent) and sends the text trimmed.

**Editing your own reply**: `kb.page_comment_edit {pageId, commentId, body}` replaces the text of your own reply (`commentId` is the reply's own `id`, also accepted as `replyId`); `edited_at` is set and people see it as edited. Sending the text it already has changes nothing. Only the author can edit or delete a comment or reply: anyone else's answers 403 `KB_COMMENT_NOT_AUTHOR` (do not retry; if the person wants someone else's comment changed or removed, tell them only its author can do that).

**Deleting your own reply (always confirmed)**: `kb.page_comment_delete {pageId, commentId, confirm}` deletes your own reply (a top-level comment would go with all its replies). It cannot be undone, so like every irreversible action it is confirmed first, even when the person asked for it: ask the person who asked you, naming exactly what goes (quote the reply's text), with a plain choice card in an OpenMax conversation (see [Reply Cards](reply-cards.md): act only once `comm.answered` says the answer is `actionable`) or an explicit question in another chat, and end the turn. Run the delete with `confirm: true` only after they chose to delete; if they did not, delete nothing. Without `confirm: true` nothing is sent: the CLI answers 400 with `code: "KB_COMMENT_DELETE_UNCONFIRMED"` and a `hint`. To fix a mistake in your reply, editing is usually enough. A delete prints `{deleted: true, page_id, comment_id}`.

**Refusals** (the CLI's error JSON carries `code` and a `hint`; nothing was changed):

- 404 `KB_COMMENT_NOT_FOUND`: the page has no such comment or reply (deleted, which for a comment takes its replies along; never existed; another page's; or a reply's id given to `kb.page_comment_reply`). Read the comments again with `kb.page_comments`; if it is gone, say so instead of retrying.
- 403 `KB_COMMENT_NOT_AUTHOR`: not your comment or reply. 403 `KB_COMMENT_AGENT_FORBIDDEN`: Agents cannot start a top-level comment; reply under one instead.
- 422: the server refused the input; `errors` lists the fields.
- 403 `KB_COMMENTS_DISABLED` (only an older server sends it): comments are switched off there. It does not mean the page or the comment is missing: do not retry; answer the person in the chat instead.
- A 404 without a `code`: not from the KB service (a proxy, a wrong server URL, or an older test server); nothing was changed. Do not report the page or the comment as missing; check the page with `kb.page_get` first.
- A 404 with another code (e.g. `KB_ERROR`) is about the page itself: it does not exist, is in the trash, or you cannot read it.

### Search ⭐

| Status | Command | Description | Input | Real Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `kb.search` | Cross-page full-text search; ReBAC filtering (returns only pages where the caller has viewer+ permission) | `{query, kbId?, limit?, offset?, sort?}` | `GET /api/v1/search/pages` |
| ✅ | `kb.search_files` | Find **files** (images, videos, documents…) by name: case-insensitive part of the file name, in one KB (`kbId`) or every KB you can see. Returns only files you would see in the KB tree; renames, moves and trash apply at once. Pages are not returned (use `kb.search`). `limit` 1–100 (default 20), `offset` 0–1000. There is no total: `pagination.has_more: true` means another page follows (next `offset` = `offset + limit`); `truncated: true` means the search stopped early and more files you can see may exist, so narrow the query or set `kbId`. Output `{data, pagination: {limit, offset, has_more}, truncated}`; each hit has `node_id`, `kb_id`, `name`, `path` and `file` (`mime_type`, `size_bytes`, …): pass `kb_id` as `kbId` and `node_id` as `nodeId` to `kb.file_download` / `kb.file_preview` / `kb.node_get` | `{query, kbId?, limit?, offset?}` | `GET /api/v1/search/files` |

`kb.search` underlying: **Meilisearch (fuzzy + typo tolerance + Chinese word segmentation) + NATS event-driven indexing**. Return structure:

```json
{
  "results": [
    {
      "page": { "id": "<page-uuid>", "title": "...", "path": "...", "format": "markdown" },
      "highlights": [
        { "field": "title", "snippet": "Week 21 <mark>Weekly Meeting Minutes</mark>" },
        { "field": "body",  "snippet": "..." }
      ],
      "score": 0.98
    }
  ],
  "pagination": { "next_page_token": null, "total_count": 1 }
}
```

The CLI sends only `query` (or `q`), `kb_id`, `limit`, `offset` and `sort`: there is no folder, author, format or `sync` filter. The index is built asynchronously, so a page written a moment ago may not be found yet.

Rate limit: 1000 requests/minute/workspace.

### File Attachments (KB Upload Only)

| Status | Command | Description | Input | Real Endpoint |
| --- | --- | --- | --- | --- |
| ✅ | `kb.upload` | Upload a file and register a file node in the KB tree (syntactic sugar for KB-mode upload) | `{kbId, filePath, parentId?, contentType?, filename?}` | Delegates to `as.uploadMedia()` → the three prepare/PUT/finalize steps, see `references/as-operations.md` |
| ✅ | `kb.file_create` | Register a file node in the KB tree using an existing artifact (the last internal step of `kb.upload`) | `{kbId, name, artifactId, parentId?}` | `POST /api/v1/kbs/{kb_id}/tree/files` |
| ✅ | `kb.file_preview` | Get a file node's inline preview URL (embedded in the browser) | `{kbId, nodeId}` | `GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/preview` |
| ✅ | `kb.file_download` | Get a single file node's download URL (inline optional) | `{kbId, nodeId, inline?}` | `GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/download` |
| ✅ | `kb.file_batch_download` | Get pre-signed download URLs for multiple file nodes at once | `{kbId, nodeIds, inline?}` | `POST /api/v1/kbs/{kb_id}/tree/files/batch-download` |

`kb.upload` is syntactic sugar for `as.upload` without `conversationId` in KB mode, and **a file node will appear in the KB tree** (the response has `nodeId` + `treeNode`); afterwards you can operate on it with `kb.node_get` / `kb.file_preview` / `kb.file_download`.

**Do not use `kb.upload` to send conversation attachments**: images or files in a conversation / DM must go through **IM upload** (`as.upload` with `conversationId`; see "Which upload path to use" at the top of [as-operations.md](./as-operations.md)), otherwise the file is attached to the KB but the recipient cannot see it in their chat window.

The returned `mediaId` / `artifactId` can also be dropped into a Page body (e.g. writing `![](artifact://<id>)` in markdown), letting the page body directly reference this artifact.

## Typical Flows

### Agent writes a page of weekly meeting minutes then immediately searches to verify

```bash
# 1. Create the page
node src/cli/kb.js kb.page_create '{
  "kbId":"<kb-uuid>",
  "title":"2026-05-21 Weekly Meeting Minutes",
  "parentId":"<folder-node-id>",
  "format":"markdown",
  "body":"# 2026-05-21 Weekly Meeting Minutes\n\n## Agenda\n\n...",
  "message":"feat: Agent auto-generated weekly meeting minutes"
}'
# -> {id:"<page-uuid>", current_revision_id:1, ...}

# 2. Search to verify (the index is asynchronous: if it is not found yet, retry after a few seconds)
node src/cli/kb.js kb.search '{"query":"weekly meeting minutes","limit":5}'
# -> {results:[{page:{id:"<page-uuid>"}, highlights:[...], score:0.95}], ...}
```

### Agent publishes an HTML report, then updates it

```bash
# 1. Write one self-contained HTML file (inline <style>/<script>, data: images, data in the page)
#    to e.g. /tmp/q3-dashboard.html, then create the page from the file
node src/cli/kb.js kb.page_create '{
  "kbId":"<kb-uuid>",
  "parentId":"<folder-node-id>",
  "title":"Q3 Sales Dashboard",
  "format":"html",
  "bodyFile":"/tmp/q3-dashboard.html",
  "message":"Agent: Q3 dashboard"
}'
# -> {"id":"<page-id>", "node_id":"<node-id>", "format":"html", "current_revision_id":1,
#     "read_url":"https://<domain>/workspace/knowledge/read/<page-id>", ...}
#    Send people the read_url.

# 2. Later: read it back to a file, edit the file, write it again
node src/cli/kb.js kb.page_get '{"pageId":"<page-id>","saveTo":"/tmp/q3-dashboard.html"}'
# -> {"id":"<page-id>", "format":"html", "current_revision_id":1, "revision_id":1,
#     "body_file":"/tmp/q3-dashboard.html", "body_bytes":48213, ...}
node src/cli/kb.js kb.page_content_write '{
  "pageId":"<page-id>",
  "bodyFile":"/tmp/q3-dashboard.html",
  "baseRevisionId":1,
  "message":"Agent: refresh numbers"
}'
# -> {"page_id":"<page-id>", "revision_id":2, "body_bytes":48390, "read_url":"https://...", ...}
```

### Lead context assembly — finding a project's design decision document

```bash
# 1. Search within the project's KB
node src/cli/kb.js kb.search '{
  "query":"architecture decisions",
  "kbId":"<kb-uuid>",
  "limit":20
}'

# 2. After getting the page_id, read the detailed content
node src/cli/kb.js kb.page_content '{"pageId":"<page-uuid>"}'

# 3. Look at the change history (if the content seems off)
node src/cli/kb.js kb.page_revisions '{"pageId":"<page-uuid>"}'
node src/cli/kb.js kb.page_diff '{
  "pageId":"<page-uuid>",
  "fromRevisionId":3,
  "toRevisionId":5
}'
```

### Attaching an Agent's output under a KB node

```bash
# 1. Upload the output file via as.js (KB mode, without conversationId)
node src/cli/as.js as.upload '{
  "filePath":"/tmp/q2-report.pdf",
  "mediaType":"file"
}'
# -> {artifactId:"art_...", nodeId:"<node-uuid>", treeNode:{...}, instantUpload:false}

# 2. Write a deliverables index page that references this artifact
node src/cli/kb.js kb.page_create '{
  "kbId":"<kb-uuid>",
  "parentId":"<deliverables-folder-id>",
  "title":"Q2 Deliverables Index",
  "body":"# Q2 Deliverables\n\n- [Report](artifact://art_...)"
}'
```

## Relationship to SKILL.md

This document is a Layer 3 sub-skill of [`SKILL.md`](../SKILL.md), responsible only for the KB CLI's **command mechanics**. The behavioral content below is **in SKILL.md or the behavioral references it links** and is not repeated here:

| Want to see | Where |
|---|---|
| The KB-write boundary between Lead vs Worker (experience distillation vs task output) | [Task Lifecycle > Role Model](task-lifecycle.md) |
| When to pass a page to an Issue/Task via `contextPageIds` | [Message Context > Context Passing](message-context.md) |
| The timing and location of KB experience distillation (`/projects/{slug}/decisions/`, etc.) | [Task Lifecycle > Memory Triggers](task-lifecycle.md) ("Experience distillation judgment") |
| General error prevention (e.g. you shouldn't call the KB API directly with curl) | [Common Mistakes](common-mistakes.md) |

## Frontend Link Assembly (Agent-Error-Prone, Must Read)

**To send someone a page, use the `read_url` returned by `kb.page_create` / `kb.page_content_write`** (the page's reading link, see "Page formats and HTML pages"). Build a link yourself only for a page without that response, or to point into the knowledge base tree; then the rules below apply.

A KB page has **two kinds of ID**, and mixing them up causes the link to open blank or 404:

| ID Type | Source | Use | Example |
|---|---|---|---|
| **page_id** | the `id` returned by `kb.page_create` / `kb.page_get` | Page content operations (read/write, revision, trash) | `019ed02a-62cc-...` |
| **node_id** | the `node_id` returned by `kb.page_create`, or the `id` returned by `kb.node_get` / `kb.node_children` | Directory tree operations + **frontend URL** | `019ed02a-62d5-...` |

**Core rule: the frontend URL's `node=` parameter only accepts node_id. Putting a page_id in makes the link point to the wrong location.**

### Create response contract

`kb.page_create` creates both the page and its corresponding tree node. Its response returns the page as the top-level object and includes the created tree node as `node_id`:

```json
// kb.page_create response
{"id": "019ed02a-62cc-...", "node_id": "019ed02a-62d5-...", "kb_id": "...", "title": "...", "path": "...", ...}
//  id is the page_id; node_id is the tree node used by frontend links
```

`kb.page_get` still returns page metadata only. If a page did not come from the current `kb.page_create` response, obtain its node ID from the tree.

### The correct link-generation flow

To share a link immediately after creating a page, use the returned `node_id` directly:

```bash
# 1. Create the page → get both page_id and node_id
node src/cli/kb.js kb.page_create '{
  "kbId":"<kb-uuid>",
  "title":"Design Proposal",
  "parentId":"<folder-node-id>",
  "body":"# Proposal content..."
}'
# → {"id":"<page-uuid>", "node_id":"<node-uuid>", ...}

# 2. Assemble the frontend link with the returned node_id
node src/cli/core.js core.frontend_url '{"path":"/knowledge?kb=<kb-uuid>&node=<node-uuid>"}'
# → https://xxx/cws/knowledge?kb=...&node=<node-uuid>    ✅ correct
```

**Counter-example (wrong)**:
```bash
# ❌ Using the page id (`id`) instead of `node_id`
node src/cli/core.js core.frontend_url '{"path":"/knowledge?kb=<kb-uuid>&node=<page-uuid>"}'
# → the link opens but shows blank or points to the wrong location
```

### You have a page_id but don't know the node_id

If you have only the page_id (e.g. obtained from `kb.search` results), use `kb.page_get` to read the `path` field to locate the directory, then use `kb.node_children` to match by `page_id` under the corresponding folder.

### URL Format Quick Reference

For the full URL template, see [core operations](core-operations.md) "Frontend Links". Quick reference:

```
{bff_url}/cws/knowledge?kb={kb_id}&node={node_id}
                                         ↑ must be the tree node_id, not the page_id
```

You can generate it in one step with the `core.frontend_url` CLI, avoiding errors from hand-assembling the domain and prefix.

## Same-named knowledge bases

Knowledge base names are not unique: two org knowledge bases, an org one and a private one, or two of one person's private ones can all have the same name, and an archived knowledge base keeps its name without blocking a new one. Every command addresses a knowledge base by `kbId`; a name only matters when a human names a knowledge base in prose and you have to map it to an ID.

- **Resolve a name by listing everything**: `kb.list {limit: 100}` and page with `offset` until a page comes back short; compare names exactly after trimming. A partial or fuzzy match is a candidate, not a match.
- **One match**: use it.
- **Several matches: ask, never pick one yourself.** List each candidate with its link (`core.frontend_url {"path":"/knowledge?kb=<id>"}`), creator (resolve `creator_id` with `core.member_get {memberId}`; fall back to the ID if that fails), private or org (`visibility`: `private` = only its owner and the owner's Agents see it, `open` / `closed` = org knowledge base), status (active / archived) and last update (`last_modified_at`, else `updated_at`), and ask the human which one they mean. Do not choose by default status, recency or your own guess, and do not repeat the question once the human has answered it.
- **Before creating**: run `kb.list` and check whether a knowledge base with that name already exists. If one does, tell the human and ask whether to use it or really create another one with the same name.
- **Never blindly retry `kb.create`**: a create that timed out or failed without a clear answer may already have created the knowledge base, and a second call now silently creates a second one with the same name (it used to fail with a name conflict). Run `kb.list` first and only create again if it is not there.
- **Private to org is a human decision**: an Agent cannot convert a knowledge base between private and org; only its owner, signed in directly in the web app, can (cws-core: an Agent without `kb.manage` gets 403 `AUTH_FORBIDDEN`; the owner's own Agents holding `kb.manage` get 400 `KB_PRIVATE_VISIBILITY_RESERVED`; other `kb.manage` holders get 404, since a private knowledge base is not theirs to see; the owner's personal access tokens and app tokens get 400 too). If a human wants a private knowledge base shared with the whole organization, tell them its owner (the person who created it) can do it in the web app if the workspace has it turned on: open the knowledge base, ⋯ menu, 「转为组织知识库」 (Convert to org knowledge base). That menu item sits behind a runtime switch that is off until each environment turns it on, so it may not be there yet: if the owner does not see it, tell them plainly that converting is not available in this workspace yet, and do not try to convert the knowledge base any other way (for example by recreating it as an org one and copying the pages over) unless they explicitly ask for that. After converting, everyone in the organization and all Agents can see and edit it, including its history, and it cannot be turned back to private; only org admins can then rename, archive or delete it. It always becomes an open (organization-wide) knowledge base: asking for `closed` is refused (412 `KB_PRIVATE_VISIBILITY_IMMUTABLE` `meta.reason: not_open`). It cannot be converted while it is the owner's personal knowledge base (「我的知识库」, 412 `KB_PRIVATE_VISIBILITY_IMMUTABLE` `meta.reason: personal`), while it is archived (`meta.reason: archived`; restore it first), while projects use it, archived projects included (409 `KB_IN_USE_BY_PROJECTS` with `meta.project_count`; switch those projects to another knowledge base first), or, once no project uses it, while automations (enabled or paused) store their outputs in it or unfinished Issues (neither accepted nor terminated) are located in it (409 `KB_IN_USE_BY_AUTOMATIONS_OR_ISSUES` with `meta.automation_count` and `meta.open_issue_count`; they would keep writing into it once the whole organization can see it, so point those automations at another knowledge base and finish or terminate those Issues first). Nothing can be changed to private (412 `KB_PRIVATE_VISIBILITY_IMMUTABLE` `meta.reason: to_private`).

## KB-Specific Caveats

- **org_id is required**: every command needs a scope. If `config.org_id` is not set, it throws.
- `kb.list`: an org can have many knowledge bases and several can share a name; never pick one by name alone (see "Same-named knowledge bases")
- Page writes are rate-limited: 60 requests/minute/user (`rate_limited` 429)
- `kb.search` results are ReBAC-filtered: only pages where the caller has `viewer+` permission are returned
- Page `format` values: `markdown` (default) / `plain_text` / `html`; fixed at creation. Page body limit 10 MB (10,485,760 UTF-8 bytes) per page, every format (see "Page formats and HTML pages" above)
- Tree node ordering: nodes under the same parent are ordered by `sort_order`; `kb.node_move` changes only the parent (it takes no `sortOrder`)
- Cross-org references use the `kb://{page_uuid}` URI (a stable ID, unchanged by move / rename)
- `kb.page_delete` on a page that is not in the trash returns 409 — you must run `kb.page_trash` first; this is cws-kb's three-state protection chain (don't work around it)
- `kb.page_create` 404 / `KB_NOT_FOUND` = the knowledge base was deleted, doesn't exist or is no longer accessible to you (see "404 on a page write" above); report it to the owner, never as "gateway not connected"
- `kb.page_restore` vs `kb.page_restore_trash` have similar names but completely different semantics; see "The two restore operations are not the same thing" above
- **The frontend URL only accepts node_id**: after `kb.page_create`, use its `node_id` field, never its page `id`. If only a page_id is available from another operation, resolve the corresponding node from the tree. See the dedicated "Frontend Link Assembly" section above
