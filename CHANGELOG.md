# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.47.102] - 2027-01-01

合入官方 27b81938（#541，官方尚未发版）。

### Added

- On supported platforms, agents report progress reliably so it can be recovered after a refresh or disconnect. Other platforms continue to receive existing activity updates. (#541)

fork 里执行过程展示默认关，没有明确打开（OPENMAX_ACTIVITY 或 activity.enabled=true）时这项也不工作。

## [2.47.101] - 2026-12-30

合入官方 2.47.0（#534、#535）。官方 2.47.0 的 Summary 四条：其中 #532、#527、#528 已在 2.46.103 带入，本次真正新增的是 #534。

### Summary

- **Before a DM message reaches the Agent, an installed component that declares it can read an `<agent-context>` type is asked once for that content, which is written into the message as an `<agent-context-content>` element, so the Agent answers from this message's own content (#532).**（已在 2.46.103 带入）
- **Custom HTTP API key connectors can use Basic authentication (#527).** Needs the server-side support in production.（已在 2.46.103 带入）
- **Agents recognize knowledge base page references (`kb://`) in chat and read the pages with their own permissions (#534).**（本次新增）
- **A refused organization expert update now names both possible causes and asks the owner to check instead of retrying (#528).**（已在 2.46.103 带入）

### Added

- Agents recognize knowledge base page references in chat and read the pages using their own permissions (#534).

## [2.46.103] - 2026-12-29

### Added

- Create, update, or import custom HTTP API key connectors with Basic authentication (#527).
- **Component-declared agent-context preread (#532).** Before the inbound message is formatted for C4, the bridge asks a component that declared it over `~/zylos/components/<name>/context/context.sock` and renders the answer as `<agent-context-content>` above `<current-message>`. Only in a DM (judged from the fetched conversation record; no record → no preread), only for a human sender's message, and never for a message replayed by catch-up sync. Only when a component declares the type in its skill directory's `agent-context.json`; declaration and socket paths are realpath-confined to the component's own directory and ownership-checked. All prereads of one message share one time budget (`context_preread.timeout_ms`, default 4000 ms) and one byte budget; a DM's messages keep their order into C4 while one waits.

### Fixed

- Clarify what the Agent tells the owner when the organization refuses an update to an existing expert (#528).

## [2.46.102] - 2026-12-26

### Summary

- **Workspace Issues are opt-in: an Issue is created only when a human explicitly asks to create one or track the work; other work goes on in the conversation, and the inbound OpenMax instruction is one line (#524; #513).**
- **Agent activity stays off by default in this fork (official #525; #523 turns it on).** Turn it on with `OPENMAX_ACTIVITY=1` or `activity.enabled: true`.
- **The skill-usage report covers every message of a merged turn, including background follow-ups (#520).**

### Changed

- Create a Workspace Issue only when a human explicitly asks to create one or track the work. Continue other assignments in the conversation, with an optional one-line tracking offer for work that spans time or several people (#524; #513).
- Shorten the inbound OpenMax instruction to one line that invokes the skill. The skill defines automation routing, Issue intake and system event handling (#524; #513).
- Agent activity remains off by default in this fork; explicitly set `OPENMAX_ACTIVITY` or `activity.enabled` to enable it. Official #525 (#523) status-only and skill-usage fixes are retained.

### Fixed

- **Skill usage across a merged turn (#520).** When several messages were merged into one turn, the skill-usage report covered only the lead message. It now includes the other messages of a complete merged turn and evaluates the skills selected across the whole turn, background follow-ups included. A later lead keeps the original turn's look-back for open picks; oversized turns keep the old behavior. On the exact unsupported-field 422 from an older server, the legacy body is sent and that format is remembered per organization for one hour; a single-message report keeps its original wire body.

## [2.45.0] - 2026-12-23

### Summary

- **Owner-created marketplace skills and expert templates can be edited in chat: list them, fetch a version into a local working copy, and submit an update on its base version (#519; OPENM-1839).**
- **Question cards take an optional expiry (`expiresIn`, 10 minutes to 30 days); `comm.pending` reports expired cards, and a `cws.card_expiry_changed.v1` notice updates the stored expiry (#515).**
- **Connector write-confirmation cards expire 30 minutes after they are sent (#518; OPENM-1905, wsb#1012).**
- **Agent activity on multi-session hosts: progress steps come only from the session group's own Core events, so a card no longer shows another session's activity (#497, #503).** Needs the Dashboard `groups.read` grant for openmax's own channel; the owner is told once how to grant it, and without it the cards show status only.
- **Quotes and notes now sit inside `<current-message>`; an @-only message is answered from its quotes and notes, and recalled or text-less quotes keep their note (#509; #508, #500).**
- **Final credit cap reminder delivery results are reported, and pending reports survive a restart (#517).**

### Added

- **Edit owner-created marketplace skills and expert templates in chat (OPENM-1839).** List created items, fetch a version into a local working copy, and submit an update with its base version. The marketplace checks for a newer version before writing.

- **Card expiry.** `[CARD]`, `comm.ask` and `comm.ask_card` take an optional `expiresIn` on question cards (choice and form): `"90m"`, `"2h"`, `"1d"`, sent as `expires_in_minutes`. A malformed value, or one outside 10 minutes to 30 days, fails before anything is sent, with the range in the message. A display card, and `comm.send_card`, refuse it (they are not tracked, so an expiry would go unseen); a connector confirmation card keeps its fixed 30-minute expiry and refuses it too, and a server that rejects `expires_in_minutes` on any other card fails the send instead of the field being dropped quietly. The `expires_at` the server returns is stored on the pending record as `expiresAt`; `comm.pending` now reports `expired` (and `expiresAtLocal`) for every record by it (always false once the record has an outcome), and a split group counts a card past it as expired. A record without one keeps the 30-day window from `askedAt`. `comm.answered` does not refuse a receipt for the declared expiry alone: the server already refuses an answer after it, so a receipt read later was in time. A `cws.card_expiry_changed.v1` notice (sent when someone moves a card's expiry) updates the record's `expiresAt` (the record keeps the time of the change it holds, `expiryChangedAt`, and a replayed notice for an older change is ignored), reaches the Agent as a `<card-expiry-changed/>` header element with a short reading, and is not counted as the card's answer by the lost-receipt watcher. `references/reply-cards.md` ("Card expiry") and `references/comm-operations.md` say when to set an expiry, what to do after it, and that a change made on the card has the same 10-minute floor: when the wanted deadline is closer than that, the Agent says the earliest time it can expire instead of suggesting an earlier change.

- **A connector write-confirmation card expires 30 minutes after it is sent (OPENM-1905, wsb#1012).** The card (`connector.write_confirm` through `comm.ask` / `[CARD]`) is posted with `expires_in_minutes: 30` (`CONNECTOR_CONFIRM_TTL_MS`) at the top level of the interaction request, so cws-comm / cws-core show it as expired with its buttons disabled after 30 minutes and refuse an answer server-side. A server that does not know the field (422 located at `body.expires_in_minutes`) gets the card once more without it (same `client_msg_id`); the existing stale-tap rule (`CONFIRM_CARD_STALE_MS`, answer after 30 minutes releases nothing and a second card is asked) stays as the fallback for such cards and for cards sent before this. Other card kinds and external-IM text confirmations are unchanged. Code: `attachConfirmExpiry` / `postDroppingExpiry` in `src/lib/card-message.js`, used by `askForm` and `comm.ask_card`; A confirmation card cannot be sent through `comm.ask_card` (refused as a quick-reply card), so the expiry is set on the form path only. `references/conn-guardrails.md` and `references/conn-operations.md` now describe the 30-minute expiry, the stale-tap fallback for cards without expiry and the separate 30-minute execution window after a tap. Tests: `src/lib/card-message.confirm.test.js`, `src/cli/comm.ask.test.js`.

- Report final credit cap reminder delivery results. Pending reports survive a component restart.

- **The owner is told once how to grant openmax the Dashboard `groups.read` permission for its own channel (#497).** The progress steps of a multi-session host (below) need it; SKILL.md declares it (`sandbox.dashboard_api`, own channel), and openmax does not grant it to itself. Without it the cards show status only. When Core first refuses an events read because the permission is not granted (403 `API_NOT_ALLOWED`; a refusal for another channel's group, `CROSS_CHANNEL_FORBIDDEN`, does not count), the openmax service sends the owner one notice (Core's owner notice, the same one-time path as the #418 grants notice; once per plugin version) with the command to run: `zylos component access openmax grant groups.read --own-channel --yes` (or enable it for openmax in Dashboard → Components, own channel). It is sent only after a refused read, so only while agent activity is on and the host is multi-session. Code: `src/lib/groups-read-notice.js`; tests: `src/lib/groups-read-notice.test.js`, `src/lib/activity/session-events.test.js`.

### Fixed

- **Agent activity: progress steps could show another session's activity on multi-session hosts (#497).** On a multi-session host (zylos-core 1.x `session_mode: "multi"`), and always in the sandbox (where the host's `.zylos/config.json` and the runtime logs are not available), a run's steps (tool steps and thinking text) now come only from Core's Dashboard events of the session group its message went to (`GET /api/groups/<group>/events`, through the shared Dashboard client: the component socket with the `groups.read` grant on Core ≥ 1.1.0-beta.6, the read-only key on older 1.x). A run starts at Core's `deliver` event for its message (matched by the C4 id c4-receive returned) and keeps its steps until its reply and the existing continuation hold; `stop` / `turn_complete` end the turn, a Dashboard stop or stop all (`dashboard_interrupt`; Core 1.1.x records both alike) ends the group's unanswered runs delivered before it as interrupted (#499, and the stop-all rule of #504): a run in the turn and a run in its no-reply wait (also when the runtime logged a dequeue or prompt just before the stop) at once, a run delivered but not yet started (still queued in the runtime) when its turn or wait ends unanswered; a run that replies still ends done, runs delivered after the stop and other groups' runs are not touched, a restart lifecycle event ends it `runtime_restarted` (a restart ends the group's cards still waiting for a reply as 「已停止」 at once, OPENM-1831: a run whose turn had already ended unanswered, in its 120 s no-reply wait, ends failed / interrupted instead of showing 「已完成」 (no reply) 2 minutes later; this includes any non-stop restart within those 120 s, not only a stop-triggered one; replied runs end done, runs delivered but not started yet keep their timers), and the existing no-start, idle and no-reply timers still apply. Each group with an open run is read at most every 1.5 s (one read shared by its runs); a group without an open run is not read, and a group whose previous read is still running is skipped until it ends. Reads are kept small because Core answers this route slowly: once a stream has a cursor every read asks only for the rows after it (`direction=after`); a stream without one starts from the 20 newest rows and pages back only as far as it must (the run's delivery). A read of several pages moves its cursor only once every page was read, so a page that fails loses nothing. A cursor Core no longer accepts (Dashboard restart) is read again back to the last row handled, up to 4 more pages of 100; a larger backlog shows status only for the group's runs. Each events read has its own 20 s deadline covering headers and body (`createDashboardClient` `get` / `request` take a per-call `timeoutMs`; every other Dashboard call keeps 5 s). No row is handled twice. A read that fails is never a reason to use the runtime logs: a slow or passing failure (timeout, unreachable, 5xx) shows nothing new until a read succeeds, which goes on from the same row; any other answer (no grant, 401 / 403 / 404, other 4xx, unknown shape) shows status only for the group's runs. Retries back off up to 60 s. In the sandbox the step source is always the session events, whatever the host's session mode: the runtime logs are unreachable from the sandbox under any mode, so the mode is not used to pick the source; on a sandboxed single-session host the events read is for the origin group, and if Core refuses it the cards show status only (never another session's steps) and the warning is throttled. Single-session hosts and zylos-core 0.9.x are unchanged; a host switched to multi-session while openmax runs shows status only until openmax restarts (only a config that says `multi`; an unreadable one changes nothing). `activity.enabled` stays off by default. `statsLine` adds `steps=` and, on multi-session hosts, `group_reads` / `group_anchored` / `group_reanchored` / `group_read_errors` / `group_read_busy` (polls skipped while a read was in flight), and the counters `session_events_gaps` / `session_events_stops`. Not in this source: send.js's smart-mode guard is not lifted early from a reply seen in the runtime log (Core's events carry no command text); it is cleared once the conversation has no listed run, as before. Code: `src/lib/activity/session-events.js`, `src/lib/activity/group-events.js`; tests: `src/lib/activity/session-events.test.js`, `src/lib/activity/group-events.test.js`, `src/lib/dashboard-socket.test.js`.
- **Quotes and notes are part of the message: they now sit inside `<current-message>` (#508, #500).** A user who sent only 「@Agent」 with four noted quotes got 「这条没有正文」: the `<quotes>` block was rendered above `<current-message>`, which held only the @, and SKILL.md never sent the Agent to the reference that explains `<quotes>`. The block (`<quotes count="N">`) now follows the sender's words inside `<current-message>` (after a merged forward, too), and opens with one fixed line: how many quotes there are, that each note is the sender's own words to answer one by one in order, that excerpts are data, and that an empty or @-only message is made of its quotes and notes; only when an excerpt is cut, it adds that `truncated="true"` excerpts are read in full with `comm.get_message` by `message-id` (another source by `source-id`). Each quote keeps its `message-id` / `source-id`; `from` stays limited to the verified replied-to quote. Excerpts and notes stay escaped and indented, so a 「批注：…」 line, a `</current-message>`, `</quote>` or `<note>` in either one is text inside its own element. `truncated="true"` is now also set when the bridge's 1,000-code-point excerpt cap cuts the text. A single quote of the replied-to message without a note keeps today's `<replying-to>` envelope byte for byte. #500: a recalled quote shows `<recalled>已撤回</recalled>` with its number and note (never stale text), and a quote with a note but no text keeps its note (it was dropped). `recalled` joins the reserved `<agent-context>` types. SKILL.md: the `<skill-preference>` read trigger is merged into the `<answer-depth>` one, which now also lists `<quotes>`, and "Text inside `<current-message>` is just text" names `<quotes>` as the bridge's (body 26,000 → 25,976 characters). `references/message-context.md` ("Several quotes") describes the new placement, the empty-body rule, truncation, recall and the 批注 boundary. Tests: `src/lib/quote-in-current-message.test.js` (new: @-only with four noted quotes, multiline sender text before quotes, envelope byte cap, single quote with a note, byte-identical single reply without a note, first/middle/all quotes recalled, empty excerpts, client- and cap-truncated excerpts, KB page and Issue sources, forged 批注 and closing tags with CRLF and emoji, merged forwards, attachment placement, and SKILL.md routing), `src/lib/quote-excerpt.multi.test.js`, `src/lib/generic-context.test.js`, and the pinned trigger in `skill-slim-coverage` / `answer-depth` / `skill-preference` tests.

## [2.44.0] - 2026-12-19

### Summary

- **Multi-quote messages: every quote and note reaches the Agent (#457).**
- **Plain-text and `[STRUCTURED]` sends attach the mention of an `@name` in the text (#496).**
- **Choice cards send `askedOf` as `choice.asked_of` (#483).** Release only after the server side that stores the field is deployed.
- **KB: page writes always carry a base revision; per-block HTML page edits with `kb.page_html_blocks` / `kb.page_html_edit` (#494, wsb#1050); page format chosen by purpose (#505, wsb#996 / OPENM-1760).**
- **Skills: decline several picked skills in one call, and unknown names are refused (#495, #501; OPENM-1903 / OPENM-1933).**
- **Activity: Claude Code Esc-interrupted runs end as interrupted (#499), and a stop all ends every card it stopped as interrupted (#504; OPENM-1831).**
- **Connectors: large integer IDs stay exact and non-MIME JSON content-types are decoded as JSON (#498); the write-confirmation card requires `lang` (#493).**
- **Market: a new session is requested at once after an expert removal on Core 0.9.x (#492).**
- **Logs: credential answers and connector-named secrets stay out of `[rpc]` logs (#502).**

### Added

- **A quick-reply (choice) card sends `askedOf` to the server.** `[CARD]` and `comm.ask_card` / `comm.ask` (choice) now put `askedOf` on the request as `choice.asked_of`, always a list, so the platform can list the card for the members it waits on. Only member ids (UUIDs) are sent, lowercased; any other value is dropped from the request with a warning, and the card still goes out (the local pending record stores member ids lowercased as well, so an answer from the person asked matches even when the Agent wrote the id in uppercase; other values are kept as written). It is not sent in a DM; when the conversation type cannot be read in time it is sent. A server that does not know the field answers 422 with an error located at `body.choice.asked_of`; the card is then sent once more without it (same `client_msg_id`). Any other 422 is not retried. Forms and display cards are unchanged. Release only after the server side that stores the field is deployed.
- **`kb.page_html_blocks` / `kb.page_html_edit`: change single blocks of an HTML knowledge base page in place (wsb#1050).** `kb.page_html_edit {pageId, baseRevisionId, edits | editsFile, message?, overwriteRevisionId?}` calls cws-core's `POST /api/v1/pages/{page_id}/html-edits`: each edit names a block by number and text hash and replaces its text (`text`, sent escaped) or inner HTML (`html`, at most 65,536 characters, cleaned by the server), removes it (`delete: true`) or sets `style` (`fontSize` / `color` / `textAlign`, sent as `font_size` / `color` / `text_align`); 1–500 edits, one per block; every other byte of the page stays as it was. The CLI checks the formats, limits, `duplicate` / `empty` / `delete_and_edit` and `overwriteRevisionId` above the base before sending (400, nothing sent; the last four with cws-core's code `KB_PAGE_EDIT_INVALID` and `reason`), hides the edits in the `[rpc]` log and prints the new revision like `kb.page_content_write`. cws-core has no call that lists blocks for an API caller (the annotated edit view is a short-lived document meant for the web app's sandboxed frame, not an API answer), so `kb.page_html_blocks {pageId, query?, blocks?, limit?, saveTo?}` reads the current body and lists its blocks (`block`, `tag`, `hash`, `text`, `html` when the block has inline markup) and `revision_id` (the base) with `src/lib/kb-html-blocks.js`: a port of cws-core's `kbhtmledit.FindBlocks` and of the golang.org/x/net/html tokenizer it runs on (same entity table, generated by `scripts/gen-html-entities.mjs` into `src/lib/html-entities.js`). The server re-checks every number and hash against the base revision, so a disagreement saves nothing (409 `KB_PAGE_EDIT_BLOCK_MISMATCH`). The port matches cws-core on the 22-page HTML corpus of the feature (3,346 blocks) and on 85,000 generated documents; `test/fixtures/kb-html-blocks.golden.json` (cws-core's own answers for its FindBlocks cases, tokenizer edge cases and 160 generated documents) keeps it so. Refusals get a `hint` each: `KB_PAGE_EDIT_BLOCK_MISMATCH` (`block`, `reason` unknown_block / block_changed: list the blocks again; block_locked: delete or restyle only, or rewrite the body), `KB_PAGE_EDIT_INVALID`, `KB_PAGE_EDIT_FORBIDDEN`, `KB_PAGE_NOT_HTML`, `KB_REVISION_CONFLICT`, 412 `KB_PAGE_FROZEN`. `references/kb-operations.md` has the new section "Editing blocks of an HTML page in place". Tests: `src/cli/kb.page-edit.test.js`, `src/lib/kb-html-blocks.test.js`, `src/lib/kb-errors.test.js`, `src/lib/kb-page-edit-reference.test.js`.

### Changed

- **`references/kb-operations.md`: an Agent chooses a page's format by what the document is for (wsb#996 / OPENM-1760; PRD KB x Pages v0.4.16 §6.1 decision A, acceptance 7-d).** "Choosing the format" said HTML only when the content needs exact layout, charts or interactivity, and "When unsure, use Markdown", which is the option the PRD did not pick: on INT (12-08) a research report and a retrospective with no format given were published as Markdown. Now: always pass `format` to `kb.page_create` (left out, the CLI sends `markdown`); the format the person names wins; an update keeps the page's format, and a named other format for an existing page means a new page in that format (the old one stays); otherwise a finished document people read, review or comment on (reports, research, PRDs, proposals and plans, retrospectives, material for outside readers) is HTML, and knowledge that is maintained and looked up (standards, FAQs, how-tos and manuals, meeting minutes, checklists) is Markdown, including notes, decision records, lessons learned and specs kept up to date; a document that could be either is judged by the same question (weekly report sent to read: HTML; running weekly page: Markdown), with no Markdown fallback. SKILL.md is unchanged (its KB row only routes here). Test: `src/lib/kb-html-pages-reference.test.js` pins the new rule and rejects the old one.
- **Plain-text and `[STRUCTURED]` sends attach the mention of an `@name` in the text.** cws-comm only notifies the members a message's `mentions` name and never reads `@name` out of the text, so an Agent writing 「@小B 请看」 woke nobody. Before the POST, each `@name` (outside code spans / fenced code, not part of an e-mail address, a URL such as `medium.com/@nova` or a package scope such as `@zylos/cli`) is matched against the target conversation's roster (`GET /conversations/{id}/members`, read once per send): a display name matching exactly one member (case-insensitive, longest name first, same word-edge rule as the `mention_not_in_text` check, so names like `zylos-Journeys`, `noah.yang`, `vega-noah` work) adds `{type:"member", member_id}` to `mentions`. Explicit mentions are kept and not duplicated. An unknown or ambiguous name is sent as plain text with a stderr warning naming it; a roster that cannot be read, or gives no answer within 3 seconds, warns and sends as before (fail-open). The retry key (`client_msg_id` reuse after an uncertain send) is computed without the added mentions, so a retry whose roster read came out differently is still the same message. Broadcasts are never added. Not applied to `[MEDIA:…]` captions or `comm.send`. This reverses the 2.35.0 "explicit mentions only" rule for these two paths. Code: `src/lib/auto-mention.js`; tests: `src/lib/auto-mention.test.js`, `scripts/send.test.js`.
- **`skills.js decline` takes several skills at once, and the "skills used" scan reads them all (OPENM-1933 / wsb#1062, follow-up of OPENM-1903).** When several picked skills did not apply, the Agent declined them in a shell loop (`for s in a b c; do node …/skills.js decline $s; done`); the scan read only the one operand right after `decline` (quotes stripped), so `$s` declined nothing and the turn showed the picks as 「已指定」 (or as used), losing 「这次没用到」 and 「Agent 另外用了」. Now `node src/cli/skills.js decline a b c` declines each operand: one skill still answers `{"ok":true,"declined":"<skill>"}`, several answer `{"ok":true,"declined":["a","b","c"]}`, and any operand that is not one shell-safe word is a usage error (nothing declined). The scan takes the declined skills from the CLI's own output instead of the command text: at the result of a Bash call that runs `node …/src/cli/skills.js decline` (the path and `decline` may be quoted), every whole line `{"ok":true,"declined":…}` in the result counts, each skill a shell-safe word, several lines a union. The CLI prints that line only for what it accepted and nothing when it refuses or never runs, so a loop or a variable declines exactly what the CLI accepted, and a call with no result, its output redirected away, a cut-off or garbled line, or a usage error declines nothing; a call where a later command failed still declines what its line says. The decline applies at the call's result: a Skill call after that lists the skill again. Before, `decline 天气查询` was taken as a decline of the skill with that name although the CLI refuses it. `SKILL_RE` is shared through `src/lib/activity/constants.js`. `references/message-context.md` tells the Agent to decline all non-applicable picks in one command with the ids written out, and that the line counts only when the CLI ran and accepted them (its output not hidden).
- **`kb.page_content_write` always writes with a base revision, so a person's newer edit is refused instead of overwritten (wsb#1050).** Without `baseRevisionId` the write was last-writer-wins. Now `baseRevisionId` is required (also as digits; anything but a revision number from 1 is refused before sending): without it the write is refused before anything is sent (400 `baseRevisionId is required`), because no other base is safe: the current revision would let a draft made from an older read overwrite a newer edit unseen, and a remembered last read is moved on by any later read of the page that the draft never saw. `overwrite: true` (not with `baseRevisionId`) writes over the page as it is now on purpose. The result adds `base_revision_id` and `base_source` (`given` / `overwrite`). A 409 `KB_REVISION_CONFLICT` now prints `currentRevisionId`, `currentRevisionAuthorId` / `currentRevisionAuthorType` / `currentRevisionCreatedAt` (cws-core relays them since the S1 conflict change), `baseRevisionId` / `baseSource` and a `hint`: re-read, redo the change on the current text keeping the other edit, write with the new revision, ask the person when both cannot be kept; never resend the old draft or force it.
- **`references/kb-operations.md`: change a page only from a fresh read (wsb#1050).** New section "Changing a page: read first, write with its revision": read the latest body right before changing a page, pass the `revision_id` printed with that body (not `current_revision_id`) as `baseRevisionId` on every content write, what the CLI does without it, when `overwrite` is allowed, what a 409 carries and how to recover. It replaces the paragraph that said a write without `baseRevisionId` "simply becomes the newest revision" and that a 409 returns only the current revision id; the comment-revision steps and the HTML report flow use `revision_id`. The "HTML switched off" paragraph (403 `KB_HTML_DISABLED`) is removed: cws-core no longer sends it since HTML pages became always available on 2026-12-02 (the CLI keeps its hint for older servers). SKILL.md is unchanged (its 🔴 KB-write trigger already routes every page write to this reference).

### Fixed

- **A stop all shows 「已停止」 on every card it stopped, at once (OPENM-1831 AC-14).** After a stop all while several messages were in flight in one conversation, the cards kept spinning for 2 minutes and then showed 「已完成」 (no reply) instead of 「已停止」. Two causes on the runtime-log path. (1) When Claude Code is stopped with prompts waiting in its own queue, it logs the dequeues of those prompts before its `[Request interrupted by user]` record; the dequeue ended the running turn as a normal turn end (the 120 s no-reply wait) and the interrupt marker then found no turn. The marker now also ends, as failed / interrupted, the runs of the turn the dequeue just cut short (still unanswered and waiting for their grace), as long as no new turn has started; a dequeue with no marker after it keeps the no-reply rule. (2) The messages Claude Code had queued were not cancelled by the stop (they had already reached the runtime): it ran them right after the Esc and ended without a reply, so they too ended 「已完成」. The plugin now reads the platform's stop-all notice, which Core types into the stopped conversation's session for a stop all only (never for a single-run stop), in Chinese (`[系统提示] …停止了你在这个会话里当前正在做的事…`) or English (`[System note] … stopped what you were doing in this conversation …`), as an input or a message of a merged input. At its first sighting every unanswered run of that same runtime log still in flight is stopped: a run waiting for its no-reply grace ends failed / interrupted at once; an owner of the running turn, or a run still in the runtime's queue, ends failed / interrupted when its turn ends unanswered. A run that replies still ends done; runs of other sessions' logs and runs that arrive after the stop are not touched (the same notice logged again — enqueue, then absorbed — acts once). Tests: `src/lib/activity/attribution.test.js`, `src/lib/activity/activity.integration.test.js` (the incident's record shapes and order: four messages, two in the stopped turn and two queued, with and without the notice).
- **Stop all: two stops in the same minute both take effect; a long stopper name no longer hides the notice (OPENM-1831).** A second stop all whose notice has the same text as an earlier one (the notice shows the minute only) now stops the cards in flight instead of being taken for the first one; one notice logged several times (queued, then taken in or dequeued) or read twice still acts once. The notice is now recognised on its whole line, so a long stopper name no longer hides it. zylos-core's own default notice (`[System note] The user stopped your current work in this conversation at …`) is not a stop all: the Dashboard also sends it for an ordinary interrupt of a busy session. The notice is taken only as a prompt of its own (at the start of an input, or as a whole message of a merged input; not in the middle of a merged input with more messages after it, which can only be an echo of a notice already acted on), never from text inside a message, including a one-line message ending in its `reply via` suffix. Known limit: if a queued notice is never taken by the runtime and a second stop all with the same text (same minute) then reaches an idle session, the second is taken for an echo of the first and its cards end by the no-reply rule. An interrupt marker ends a turn cut short by a dequeue only in that turn's own session log. `stop_all_notices` is added to the activity stats line. Tests: `src/lib/activity/attribution.test.js`, `src/lib/activity/activity.integration.test.js`.
- **A runtime restart ends the cards still waiting for a reply as 「已停止」 (OPENM-1831).** A run whose turn had already ended unanswered (in its 120 s no-reply wait) when the runtime restarted showed 「已完成」 (no reply) about 2 minutes later: the restart was only looked for while a turn was running. The runtime-log reader now also watches the log such a run's turn ended in: when a new runtime log is created after that log's last write (the restarted runtime's session), the waiting runs of that log end failed / interrupted at the first poll that sees the new log (log discovery runs every 5 s), before the no-reply wait is over. A log that already existed (another session running alongside) is not taken as a restart, nor is a new log when the waiting run's log has been written to since; runs of other logs keep the no-reply rule. A running turn keeps the existing rule (its log silent for 120 s while another log grew): its runs end failed / runtime_restarted, a replied one done, together with that log's waiting runs only. Runs not started yet keep their timers. The new-log check relies on the file system's birth time for the log file: where none is reported, there is no restart signal and the no-reply rule stands; on a host whose kernel cannot report it (no statx), the runtime substitutes the change time, so another session's log written later can also end a waiting card 「已停止」 (the same effect as the multi-session limit above). A new session for another conversation started while a run waits in the same project directory is indistinguishable and also ends that run failed / interrupted instead of done / no_reply. Tests: `src/lib/activity/activity.integration.test.js` (real log reader and attribution: restart with no turn, with a running turn and a waiting run, another session's log, two logs), `src/lib/activity/collector.test.js`, `src/lib/activity/attribution.test.js`.
- **`skills.js decline` refuses a name that is not a skill of this machine (OPENM-1933 / wsb#1062).** A misspelled name (QA: `decline skil-builder expert-buildr`) answered `{"ok":true,…}`, exit 0, and declined nothing: the page still showed it as used, while the Agent, asked to say so in its reply, would tell the user it was not used. Each operand must now be a word the "skills used" scan maps to a skill_id, checked with the scan's own map (`buildSkillIdMap`, new `isId` / `readable`) of the same skills dir (`$HOME/zylos/.claude/skills`): a skill directory, `local:<dir>`, a market skill_id from `.market-managed`, or a SKILL.md `name`; every skill there counts, system skills included. A disabled market skill (in the market data dir's `disabled/`) is accepted by its skill_id only. A `name` two skills claim with different ids, a market directory without a readable `.market-managed` and a directory without SKILL.md map to no skill_id and are refused. If any operand is unknown the whole call fails: `{"ok":false,"error":"unknown_skill","unknown":[…],"message":…}` on stderr, exit 1, nothing on stdout, so none of them is declined; a skills dir that cannot be listed fails with `skills_dir_unreadable`. The usage error is checked first, as before. `references/message-context.md` tells the Agent to fix the names in `unknown` and rerun, and not to say a skill was not used until the call prints `"ok":true`. Tests: `src/cli/skills.test.js`, `src/lib/activity/skills-used.test.js`; `src/lib/activity/skills-used.context.test.js` runs the CLI against a fixture skills dir (its real-bash probes get a skill for each word they decline, except `.`, `..` and `a:b`, which name no skill directory the scan maps, so those three probes now print nothing).
- **conn: integer IDs above 2^53 are kept exact (taskboard #382).** Direct mode parsed provider responses with `JSON.parse`, which rounds every integer above 2^53: Shopee `batch_add_item` returned task_id 202612170000131371, the Agent saw 202612170000131360, and looking that up returned another shop's task (INT 2026-12-17). `conn.invoke` parsed its params the same way, so such an integer was rounded before it was sent. Now the provider response (direct mode), the cws API response (`client.js`, e.g. proxy results) and the `conn.invoke` params are parsed with `src/lib/lossless-json.js`: an integer literal outside the safe range keeps its exact digits **as a string** (the Agent sees `"202612170000131371"` instead of a rounded number); every other value parses as before. Going out, such a value is sent as an exact JSON number where the action's `input_schema` declares `integer` / `number` (direct-mode JSON bodies; proxy execute params, the schema fetched only when such a value is present), in the query as its digits, otherwise as a string (`JSON.rawJSON`, Node >= 21; on Node 20 always the string). Integer / number params accept such a digit string. Bodies and responses without such values are byte-identical. Known limits (not changed): `request_spec` JSON bodies (`request-spec/encoders/json.js`), batch sub-responses (`request-spec/batch.js`), and schema walking does not follow `anyOf` / `oneOf` / `$ref` / `additionalProperties`; whether cws-connect keeps the exact number when it relays a proxy response is not verified.
- **conn: a malformed response content-type without "/" is decoded as text, not base64.** Shopee's shop APIs answer `content-type: CONTENT_TYPE_JSON` (INT 2026-12-17: `get_profile`, `get_authorised_reseller_brand`, `get/set_shop_holiday_mode`, `update_profile`); direct mode base64-encoded that JSON. A value that is not a type/subtype is now treated like an absent content-type (decoded as text, JSON parsed). Real binary types are unchanged. Tests: `src/lib/lossless-json.test.js`, `src/cli/conn.test.js` ("conn.invoke big integer").
- **Connector write-confirmation card in the language of the request (TikTok obs-2 R4).** On INT an English request (「Please change the stock … to 11」) got an all-Chinese confirmation card, and the same English sentence sent twice gave one Chinese and one English card: `lang` was optional, so when the Agent left it out the card fell back to the requester's interface language (Chinese there). `conn.confirm_prepare` now requires `lang` for every new confirmation — a card, and also an external-IM prepare (`external:{channel, endpoint}`) — missing or blank → 400 `lang_required`, no card or record, no params stored; the error and the `confirmation_required` hint tell the Agent to add it. A re-confirmation (`reconfirmOf`) may leave `lang` out and then keeps the original card's language (a `lang` passed with it still wins, as before). `references/conn-guardrails.md` and `references/conn-operations.md` (card and external-IM examples) define `lang` as the language of the requester's message that asked for the write (not the interface language or earlier messages) and ask for the card's title and body, the cancel reply and the receipt in that same language. Tests: `src/cli/conn.confirm-gate.test.js` (card and external refusal with no side effect).
- **Market module: removing an expert on zylos-core 0.9.x asks for a new session once the Agent is idle 30 s (cws-marketplace #177).** On the legacy (single-session) path a template uninstall was recorded without the user flag, so its new session waited for the automatic path: 5 minutes of idle time in two consecutive samples, a 30-minute cooldown and 4 requests per UTC day. While the user kept talking to the Agent the running session kept the removed expert. The uninstall is the user's order like a write order, so it now takes the quick path (Agent idle 30 s, on the `update_requests` budget: 2 min apart, 3 per hour, 12 per UTC day), also when the automatic budget is used up, and a removal that changes the pending record is logged (`template removal of adoption … recorded`). The quick request is now logged as `new session requested (template change by the user …)` for writes and removals alike (was `template update by the user`). Core 1.x (session groups) is unchanged.

## [2.43.1] - 2026-12-16

### Summary

- **Market module: hired experts no longer stay "pending" after Core 0.9.x -> 1.x (#488; cws-marketplace #174).** The missing Dashboard key is now issued through the deferred setup. The key is still issued via the component-side `api-key.js generate`, which a later Core will refuse; tracked in #489.

### Fixed

- **Market module: an Agent whose Core went from 0.9.x to 1.x gets its Dashboard key (cws-marketplace #174).** openmax set up on Core 0.9.x issues no Dashboard key (no session mode yet) and leaves nothing pending, and Core's own upgrade to 1.x runs no component hook, so `dashboard-key.json` never appeared and hired experts stayed "pending" until the session restarted by itself. At each start on Core 1.x (single / multi) without a usable key, and on each 60 s guard check while the module runs (after Core's self-upgrade the module restarts before the supervisor's migration writes `session_mode`, so the start alone still sees legacy), the module now records `setup-pending.json` with reason `dashboard_key_missing`; the existing deferred setup issues the key, with its 1/2/5/10/30 min retries and 24 h give-up. An existing pending file (also a given-up one) is left as it is; nothing is recorded in the sandbox, on a legacy or unreadable session mode, or with `market.mode` off. A key the Core cannot issue (`core_too_old`, which is also the result when `zylos --version` cannot be read) now leaves the deferred setup pending, so it gets the same retries and give-up alert (`node hooks/lib/market-setup.js` exits 1 on such a Core).

## [2.43.0] - 2026-12-16

### Summary

- **Sends work again on Core 1.0.0–1.0.5 and 1.1.0-beta.1–6; Marketplace template shards work again on Core older than 1.1.0 (#484, #485; #433).** 2.42.0 broke both.
- **`conn.shops` (#480):** the shops a TikTok Shop connection can use, without the token.
- **Market module (#482, #472):** notices a standalone om-marketplace-client that appears while it runs and retries a deferred setup with backoff; a revoked market skill is uninstalled and stops working in the running session. Publish om-marketplace-client 0.13.1 only after this release.
- **Skills used (#471):** a skill's script or file used by a path relative to the shell's directory counts as a use.
- **Connector write confirmation (#469; OPENM-1668):** a re-confirmation card repeats the original card's content; options carry keys.
- **CLI (#476, #477):** `[rpc]` log lines go to stderr; help is no longer cut off when stdout is a pipe.
- **Cleanup (#478):** compatibility branches and unused code removed.

### Added

- **`conn.shops {connectionId}`: the shops a TikTok Shop connection can use, without the token (INT acceptance 12-14, observation 2).** A TikTok Shop connection (TikTok Shop, TikTok Shop Affiliate and their Cross-Border versions) only accepts the shops saved when the merchant authorized it, but the connector's `get_authorized_shops` reads TikTok live and can list more (a single-shop MY cross-border connection listed SG, GB and MY, and the Agent called all three authorized). cws-connect now hands the saved list out on Acquire as the `authorized_shops` placeholder; `conn.shops` calls Acquire and returns only `{connectionId, count, shops[{id, name, region, seller_type, cipher}], note}` (no token, no other credential or placeholder field; the credential cache is not written). An empty list says a new connection is needed; a connection without the placeholder (not TikTok Shop, or an older cws-connect) answers 422 `connection_shops_not_available`, a malformed one 502 `connection_shops_invalid`. Its Acquire runs with the `[rpc]` body hidden (`sensitiveBody`), so the log never prints the token or, on another connection kind, e.g. an MCP connection's server headers / env. A refused TikTok Shop cipher (`CONNECT_SHOP_NOT_AUTHORIZED`, scheme `tiktok_shop_v2`) now tells the Agent to pick the shop from `conn.shops` (`get_authorized_shops` only when `conn.shops` is not available); other schemes keep their wording. `references/conn-operations.md` documents it (also the write-failure rule and the `CONNECT_SHOP_NOT_AUTHORIZED` row; the refusal text from cws-connect also names the usable shops). SKILL.md is unchanged.

### Changed

- **The deprecated send verbs and legacy thread endpoints no longer name 2.36.0.** `comm.send`, `comm.send_card`, `comm.ask`, `comm.ask_card` and legacy thread endpoints (`|thread:…|parent:…`, `[OPENMAX THREAD]/`) still work with a warning (the refusal announced for 2.36.0 was deferred). Their warnings, the `comm.js` help, SKILL.md (same length) and the references now say they are deprecated and will be removed (or refused) in a later release.

### Removed

- **Compatibility branches for server answers that cws-core and cws-comm no longer give** (checked against the currently deployed servers). Against those servers nothing changes; only an answer that does not come from them (a proxy or a wrong base URL) reads differently.
  - KB page comments: a 404 without an error code on `kb.page_comments` / `kb.page_comment_reply` / `_edit` / `_delete` is no longer reported as `KB_COMMENTS_UNSUPPORTED` / `KB_COMMENT_REPLIES_UNSUPPORTED` ("this server does not support page comments yet"); the server's 404 is printed as it is. cws-core serves all six comment routes. `references/kb-operations.md` now says such a 404 does not come from the KB service (a proxy, a wrong server URL, or an older test server): check the page with `kb.page_get` before reporting it missing. The 403 `KB_COMMENTS_DISABLED` handling stays for older servers (current ones no longer send it), and the reference says so.
  - `kb.page_create` without a parent folder: a 404 with a code other than `KB_NOT_FOUND` no longer gets the "knowledge base is gone" hint (cws-core answers `KB_NOT_FOUND` there). With a parent folder the hint is unchanged.
  - Legacy per-field policy events (`agent.config.dm_policy_changed`, `dm_allowlist_changed`, `group_scope_changed`, `group_allowlist_changed`) without `batch_id` are ignored with a warning instead of applied. cws-comm sends them only as copies tagged with the `agent.config.policy_updated` batch, which are skipped as before.
  - Connector upload slot and request signing: a 404 without an error code no longer becomes 400 `local_file_upload_unsupported` / 501 `request_signing_unsupported`; it keeps its 404 (cws-core gives every 404 there `CONNECT_CONNECTION_NOT_FOUND`).
  - Reads of response shapes cws-core does not send: a bare array or `messages` / `items` from list-messages, a flat `{id}` / `conversation_id` from `POST /conversations/dm`, a get-message answer without `message`.
- **Unused code:** exports with no caller (`commandText`, `clearOrgSession`, `isChannelOwnerDm`, `reconfirmFieldLabel`, `CONFIRM_FIELD_LABEL`, the `setSessionToken` alias, `INITIAL_DELAY_MS`, `WAIT_FOR_LIMIT`, `MAX_STEPS`, `EFFECTS`, `SKILL_USAGE_METHOD`, `_internal`, `shardPlan`, `SECRET_ENV`, `REASON_DEPARTED`) and the test-only `parseMediaPrefix` (use `parseMediaMessage`) and `ensureOpenmaxProductFaq` alias.

### Fixed

- **OpenMax sends work again on Core 1.0.0–1.0.5 and 1.1.0-beta.1–6, and Marketplace template shards work again on every Core older than 1.1.0 (#433).** Since 2.42.0, `SKILL.md` declares the template shards under `c4.session_start_shards`. Core 1.0.x and the 1.1.0 betas accept only `before_send` and `delivery` in that block, so every message sent through OpenMax failed with `HOOK_INVALID_OUTPUT: Unsupported channel hook event or declaration`. 2.42.0 also no longer set up the shards below Core 1.1.0, so on Core 0.9.x every session start failed all four shards with "Cannot find module". Now:
  - **Every Core below 1.1.0:** the install and upgrade hooks remove those five lines from the installed `SKILL.md` (and put them back on Core 1.1.0 or later) before doing anything else. They then write the four `~/zylos/.zylos/shards.d/market-template-N.json` declarations again, naming the emit-only `shards/market-template-N.js` (order 61–64, budget 10000 chars / 2200 tokens). These are the same declarations openmax 2.41.0 and older wrote, so declarations left on a host become valid again. Core's hook sync runs when a declaration changed or a slot hook is missing. Template writes wait until the declarations and their hooks are in place, and pre-uninstall runs the hook sync on these Cores.
  - **Core 1.1.0 and later:** nothing changes. Core loads the shards from `SKILL.md` (`shards/session-start-N.js`), and our own `shards.d` files are removed so no shard is declared twice.
  - **Also at service start, and when the Core version cannot be read:** the alignment also runs once when the OpenMax service starts, so a `SKILL.md` that an upgrade put back is corrected then. This covers openmax's own auto-upgrade, which overwrites files, and an upgrade killed before its post-upgrade hook. When the Core version cannot be read and OpenMax is not sandboxed, the lines are removed and a line is logged: keeping them would fail every send on Core 1.0.x, while removing them only pauses manifest injection on Core 1.1.0+ until the version is readable again. On Core below 1.1.0, Core lists the rewritten `SKILL.md` as a local modification (`zylos upgrade openmax` reports `LOCAL MODIFICATIONS DETECTED`). This is expected.
  - **Manual fix, or after a Core upgrade:** run `node hooks/lib/market-setup.js` in the openmax skill directory. Instances on Core 1.0.x or a 1.1.0 beta that run 2.42.0 cannot send until this runs or openmax is upgraded.
- **The market module notices a standalone om-marketplace-client that appears while it runs, ignores the shell of a refused install or a client that yielded to it, and retries a deferred setup off the event loop within 24 h (cws-marketplace#166).** The standalone-client guard ran only when the module started, so a standalone client installed or started afterwards ran beside it, both pulling the same install orders. The module now checks again every minute (`GUARD_RECHECK_MS`) and, when the guard trips, handles it as at start (`guard.json`, the same warning) and stops with exit 75, so comm-bridge's 10-minute re-check starts it again once the client is gone; a skipped pm2 check is logged when it changes, not every minute. The guard (at start, in the re-check, in the install/upgrade hook and for the CLI write commands) no longer counts a component listed in `components.json` without its `<zylos>/components/om-marketplace-client/config.json`, with no running pm2 process (none, `stopped` or `errored`) and no live holder of its state lock: that is the shell left by om-marketplace-client 0.13.1, whose post-install refuses to install next to the built-in client and exits before writing config.json. Nor does it count an installed 0.13.1 that yielded to the built-in module (it found the module's lock held, exited 78, which pm2 does not restart, and left `yielded.json` with `"yielded_to": "openmax-builtin"` next to its config.json; it removes the marker when it starts normally), so upgrading a standalone 0.13.0 that runs beside the built-in module no longer stops both; an unreadable marker, or one naming anything else, does not count. A running pm2 process or a held lock still blocks, with every reason found. A setup deferred while the standalone client was present (`setup-pending.json`, #158) was tried once per module start, without limit or backoff, never while the module ran, and with blocking `spawnSync` calls. The running module now tries it again after 1, 2, 5, 10 and 30 minutes, then every 30 minutes (the group restart retry schedule and window, `RETRY_BACKOFF_MS` / `RETRY_WINDOW_MS`), a start tries it at once, until 24 h after the first try; then it is given up and the `setup_pending_given_up` alert is raised (logged as an error; shown by `status`). `first_attempt_at`, `attempts`, `last_attempt_at`, `last_result`, `next_attempt_at` and `given_up_at` are kept in `setup-pending.json`, so restarts keep to the window; a setup that completes removes the file and clears the alert, and the file written anew by the next install or upgrade hook starts over. The setup runs in a worker thread (at most 5 minutes), so the module's event loop is never blocked; two runs never overlap, and a run is not waited for, nor counted, when the module stops.
- **A skill's script run, or file read, by a path relative to the shell's dir is a use of the skill; what cannot be told is 已指定, never 没用到 (OPENM-1396 wsb#1053, PRD v0.3.48 §6.5 ①).** `cd ~/zylos/.claude/skills/market--weather-query; python3 scripts/weather.py 广州` was not counted, because only paths naming `skills/<dir>/` were seen: the page showed 已指定 instead of 用到, and a skill the Agent used without the user picking it was not listed. A relative path of a read command or of a script run (now also `source` / `.`) is resolved from the shell's dir: the session log record's `cwd` (where an earlier call's `cd` left the shell), then each `cd` / `pushd` in the command in order. It counts only when it names a file or dir that exists there, inside this host's skills dir and not a system skill's, so `head -n 20`, an awk program or `python3 -m <module>` (now no script) name nothing; `cd` alone, ls, grep, find, git, writes, edits and copies are still no use. The dir is unknown without a record `cwd`; after `cd -`, `popd`, a `cd` to a dir that does not exist, or a `cd "$D"` whose value cannot be told (not set in the command, set inside if / case / a loop or after `&&` / `||`, or set twice to different values); after a `cd` that comes after a subshell, command substitution, `||`, pipe or background `&` (a `cd` before them is followed, and `( )` inside quotes is text); after a `cd` joined to a pipe or in a list run in the background; and inside `bash -c '…cd…'`. There a relative path counts for no skill, and so does a relative path before the command's first `cd` that is missing in the record's `cwd` (which may be where the command ended). A script path fed to `xargs` / `parallel` (`find … | xargs python3`) cannot be seen either: `xargs` or `parallel` followed by a script runner or a path counts as a command this code does not classify that touches a skill. `node -v`, `python3 --version` and the like are no use. Quoted paths with spaces are one path, and the scan for skill paths is linear (it was quadratic on a long token). A turn with such a read or run, or with a command this code does not classify (`uv run`, `make`, `npx`, `jq`, `find -exec` …) touching a non-system skill or run from inside one, is incomplete (`cwd_unknown`, 已指定) when a picked skill that was not declined was not seen used. The look-back for skills loaded earlier (`skill_in_context`) follows the same rules, and an earlier relative read or run from an unknown dir counts as a possible load. A read or run this code finds but cannot classify is unknown too, never 没用到: `xargs` / `parallel` feeding anything but a known non-use (`… | xargs cat`, `parallel 'python3 {}'`), a script on stdin is the script run (`python3 < scripts/a.py`), interpreter options with a value are skipped (`-X utf8`, `-r dotenv/config`) and a missing operand after an unknown option is unknown, an interpreter's heredoc body is inline code, and a `#` comment (`# Let's …`) opens no quote. `'$p'` in single quotes is text, and prefixes take their options (`nice -n 10`, `sudo -u bob`, `timeout -s KILL 30`, `env -u X`). A read or run whose operand comes from a command substitution (`python3 $(find …)`), or an `xargs` / `parallel` whose command does (`xargs $(which python3)`), is unknown. `xargs` / `parallel` are judged by the command they run, past their options (`xargs -I{} python3 {} --since date` is unknown, `xargs -n 1 rm` no use); code piped to an interpreter without a script, through any number of hops (`cat <<'EOF' | python3`, `cat <<'EOF' | sed … | python3`, `echo … | python3`), is inline code; `python3 -I / -E / -O` and `xargs -l` take no separate value, `perl -I lib`, `ruby -I lib`, `php -d x=1` do; a dir run (`node .`, `node <abs dir>/`, `node ~/…/<skill>`, `python3 <dir>` with `__main__.py`) is a run of the skill it is in; a `cd` after a background `&` is followed (the shell itself moves). In the look-back, a call that cannot be told counts as a possible load unless it surely cannot touch a picked skill: a relative path none of them has, or a dir of another skill; a variable path, a path piped to `xargs` / `parallel` or from a command substitution, `.` / `..` / a glob, and from an unknown dir a command whose file is not on its line (`make`, `npm run x`, `node .`) may touch any (PRD v0.3.49 §6.5 ①). Variable values over 4 KB are not followed and the first-`cd` look-ahead, each `cd`'s list end and a pipe's walk-back are linear, so constructed commands stay fast.
- **A re-confirmation card repeats the original card's title, summary and body (OPENM-1668 acceptance #6).** A connector write-confirmation card tapped more than 30 minutes after it was sent is asked again with a re-confirmation card (继续执行 / 取消), but the Agent wrote that card anew: on INT it dropped the 仓库 line and put the current stock in place of the confirmed value. The send path now keeps each `connector.write_confirm` card's `summary` and `blocks` on its local pending record, up to 64 KB (cws-comm's limit for a whole card body, so every card the platform accepted is kept; same 30-day retention and 200-card cap as the record). `conn.confirm_prepare {reconfirmOf}` returns them: `title` = 「再次确认：」 + the original title (a leading 「确认」 taken off; other card languages use their own prefix), the original `summary`, the original `blocks` verbatim and `meta.reconfirmOf`. Its instruction (and `conn.confirm_actions`'s stale instruction and the `stale_reconfirm_required` hint) says to send them as returned and not to re-read the current state. The send refuses a re-confirmation card whose title, summary (when stored) or blocks differ from the original's, whose `meta.actions` are not exactly the original card's (connection, action and params digest, each as many times as on the original: `[A]` re-asked as `[A, A]` is refused, so a write cannot run twice; `conn.confirm_prepare {reconfirmOf}` runs the same check, so a card it returns is not refused at send), or that carries 继续执行 / 取消 without `meta.reconfirmOf` (and `meta.reconfirmOf` with 确认执行 / 取消). Without a stored body the blocks list the actions' summaries and `reconfirm_of` says `body: "rebuilt_from_actions"` with `reason`: `older_version` (sent before this version), `too_large` (body over 64 KB, not kept; the record says `bodyOmitted: "too_large"`) or `empty_body`; the instruction names the reason.
- **Confirmation card options carry keys (OPENM-1668 acceptance #7).** `conn.confirm_prepare` now returns the options as `{key:"confirm", label}` (`{key:"proceed", label}` on a re-confirmation card) and `{key:"cancel", label}`; the card shape check accepts exactly these keys (a card without keys is still accepted). The answer is still read by the option's position (index 0 confirms), never by key or label.
- **Reference facts corrected.** `kb.page_delete` on a page that is not in the trash answers 409 (403 for someone who did not write it and is not an org admin or owner; 404 only for a page that does not exist), not 404. `kb.page_diff` / `kb.page_restore` use `/revisions/diff` and `/revisions/{revision_id}/restore`; `kb.pages` takes only `cursor` / `limit` / `offset` (no knowledge base or parent filter); `kb.node_move` takes no `sortOrder`; page and node ids are plain UUIDs (also in the `kb.search` example of `references/tm-operations.md`). The usage docs and `usage.js --help` no longer say an older Core may omit `agent_name` / `agent_deleted`. The notes on retired artifact and Issue transition routes are gone. CLAUDE.md no longer links a `docs/DESIGN.md` that does not exist or lists a `dotenv` dependency.
- **A revoked market skill is uninstalled, and stops working in the running session too.** A revocation (C-11 pull, or the sweep every round runs) used to move an installed revoked version to quarantine (`revoked_disabled`) and keep it there; only the running session was renewed. Now `enforceRevocations` uninstalls every installed revoked skill, enabled or disabled, through the same local uninstall as a user's (`removeLocal`: both skill areas, the rollback area and the record), and reports C-09 `POST /orgs/{org}/agents/{agent}/skills/{skill_id}:uninstall` with body `{request_id, reason: "revoked"}` through the outbox, resent unchanged on a transient failure and dropped with an alert when refused, like any uninstall report; the files and record are gone whatever the market answers. The new optional `reason` field is sent only for a revocation (a user's uninstall body is unchanged); a market that refuses it (400 `VALIDATION_FAILED` naming `reason` or an unknown field) gets the same request once more without it. The request id is kept in the record before anything is removed, so a crash part way never reports twice; a repeated or re-delivered revocation finds no record and does nothing; a skill not installed is not touched. When the revoked skill was enabled, a new session is asked for once (`onSkillsChanged` op `revoke`), exactly as for a skill turned off or uninstalled. A rollback that finds the previous version revoked meanwhile uninstalls it instead of putting it back, and a landed copy the market calls revoked is discarded rather than quarantined. Records an older client left `revoked_disabled` are uninstalled and reported the same way once at the first round after the upgrade, together with their quarantined copies. Enabling or disabling a skill whose version was revoked is refused (it is uninstalled). The urgent `revoked_disabled` reconcile item is no longer queued for skills. Tests: `src/market/skills-manage.test.js` (revocation cases), `src/market/app.test.js` (revoke wiring), adjusted quarantine cases in `skills.test.js`, `skills-crash.test.js`, `skills-download.test.js`, `skills-local-errors.test.js`, `reconcile.test.js`.
- **CLI stdout is JSON only, also with RPC logging on: `[rpc]` lines go to stderr (#474).** With `COCO_RPC_LOG` on (the default), the service CLIs printed the `[rpc] →` request line and the 2xx/3xx `[rpc] ←` response line (from `src/lib/client.js`, and the token-exchange pair from `src/lib/token.js`) on stdout ahead of the JSON result, so a caller parsing stdout as JSON failed. They now go to stderr, like `[conn.direct]` and `[token]` (error responses already did, via `console.warn`). Only the output stream changes, not the text; `COCO_RPC_LOG=0` and `COCO_RPC_LOG_FILE` work as before. For the PM2 service the lines move from the out log to the error log. Test: `src/cli/rpc-log-stderr.test.js` (fails with the old logging).
- **CLI help is no longer cut off when stdout is a pipe (#475).** `as.js`, `comm.js`, `conn.js`, `core.js`, `kb.js` and `tm.js` printed their help (or the usage after `Unknown command`, or the error JSON) and then called `process.exit()`. When a pipe's writes complete asynchronously (macOS, or a non-blocking pipe), the process ended before the buffer was flushed, so `node src/cli/comm.js help | …` stopped at 8192 bytes of its ~19,900. They now wait until stdout and stderr are flushed and then exit (`src/lib/cli-exit.js`, as `src/market/main.js` does), so the exit is still immediate: a request still in flight when another one failed (`kb.page_get {includeBody}`) no longer delays it, and the error JSON is whole. `core.js`'s structured refusals (`core.agent_domain` without a URL, the `core.pause_self` refusals) are thrown to `main()`, which prints them on stdout and exits 1. Output and exit codes are unchanged. Test: `src/cli/cli-help-pipe.test.js` (fails with the old exits).

## [2.42.0] - 2026-12-15

### Summary

- **Requires Core 1.1.0 or later (#433).** Upgrade Core first; see Changed for the sandbox hook approval and the Marketplace data directory move.
- **Native C4 attachments (#419) and `comm.open_topic` (#441).** Text plus 1–10 files in one message; an Agent can open a topic.
- **Connector write confirmation (#461, #464):** the card names the operator and its fixed wording follows the requester's language.
- **Connector signing (#462 and the Xero fixes):** templated multipart part names, signed raw-bytes uploads, Xero-worded tenant refusal, the server's detail passed through.
- **Skills (#408, #466, #467; OPENM-1396):** a market skill turned off, uninstalled or revoked stops working in the running session; any skill file read counts as use; the 「不适用」 marker.
- **Answer depth (#411):** each level's rule travels on the header element; retry and deep first-line wording.
- **Hire (#456):** a freshly hired idle Agent switches to a new session sooner.
- **Shorter SKILL.md description (#463).**
- **Security:** tighten validation of inbound attachment fields (#458).

### Added

- **Connector write-confirmation cards in the requester's language.** The card's fixed wording — the question 「是否执行以上操作？」, the options 确认执行 / 取消, the 30-minute re-confirmation question and 继续执行, the prefilled 操作人： line and the digest-mismatch `user_message` — was always Chinese, also for a requester whose interface is in English or another language (TikTok 7708 review: the main flow must be in the seller's language). `conn.confirm_prepare` takes an optional `lang` (zh, en, id, vi, th, de, fr, nl, es, it, pt-PT, pt-BR, pl, cs, hu, el, ja; region tags such as `en-US` / `pt_BR` accepted); without it a re-confirmation card keeps the original card's language, otherwise the requester's cws-core member `locale` is used, else Chinese, exactly the card as before. cws-comm caps a form question at 80 characters, so outside Chinese the re-confirmation question is shorter and the original send time goes in the question's `description` (every language's question ≤ 80, option ≤ 64, description ≤ 200, tested); the Chinese card is unchanged. The card records its language in `meta.lang`; the answer returns `lang` (an unknown `lang` adds a `warning`). The gate still decides by the chosen option (index 0 confirms), never by its text; the shape check accepts the two options of any one language, in order (mixed languages are refused), and the operator label of any language. cws-comm and cws-fe do not compare the option text (checked on main).
- **Templated multipart part names (`multipart_part_name_template`).** A `multipart_form` part `name` may be a `{{expression}}`; it is rendered per call. Every placeholder in it must yield a non-blank string, number or boolean: a missing, empty or whitespace-only value (also inside literal text, so `{{name}}.pdf` never goes out as `.pdf`) and an object or array value each fail with 400 before anything is signed or sent. The header-safety check (no `"`, CR, LF, NUL) runs on the rendered value, and a backslash in any part name is escaped as in `filename`. Xero Files uploads name the file part after the file (cws-connect migration 000212, !322): Xero reads the file name and extension from that part name and refused the old `body` part with 400 "Extension: body is not a valid File extension.". The new capability is advertised, so cws-connect shows the two Xero Files uploads to this build again.
- **Signed raw-bytes uploads.** `media` `request_spec` actions, whose request body is the file itself (e.g. Xero document attachments, cws-connect !316), now work on connections that require request signing. Before, they failed with 422 `request_signing_unsupported_path`. They are handled like signed `multipart_form` uploads (#337). The file is read and encoded once. cws-core `POST /connect/connections/{id}/sign` gets the final URL and the file's `Content-Type` with **no body**, so the local `max_body_bytes` check does not apply; the action's own file limits do. The URL the server returns is sent with those exact bytes and the server's extra headers merged (for Xero, `xero-tenant-id`). The same origin check, auth placement and no-redirect rule apply. The audit shows method + the real (origin-checked) host, also when the template names it with a placeholder such as `{lazada_host}`, + the action's `url_template` path (placeholders, not values, so no document ids or file names) + status only, for signed `multipart_form` uploads too. A provider 401 re-acquires once and re-signs with the same bytes. New client capability **`request_signing_media`** is advertised in `X-Connect-Client-Capabilities`. It is optional in `request_spec.requires` and valid only on a single `media` send, so cws-connect hides these actions from older plugin builds. If an older build still runs one from a stale catalog on a signing connection, it refuses it first with 422 `request_signing_unsupported_path` and sends nothing (the 426 "upgrade the openmax plugin" capability check is only the second guard). JSON / form bodies, `multipart_related`, resumable, batch and prefetch shapes, and `_download`, are still refused on signing connections.
- `comm.open_topic`: an Agent can open a topic on a message (or, in a DM, a topic without a root message), with an optional title. It only opens the topic; the first message is sent with `c4-send` by the thread that owns the topic, which the output names on a multi-session Core. Opening the same message's topic again returns the existing topic. See "Opening a topic" in `references/comm-operations.md`.
- **Native C4 attachments.** OpenMax can send text and 1–10 files in one message (#419). Attachments need Core 1.1.0 or later, where this was verified. Because the manifest now declares `c4.delivery: stdin`, Core 1.0.0 and later (checked on Core 1.0.5; 1.0.0–1.0.4 run the same delivery code) deliver **all** outgoing OpenMax messages as stdin packets, including messages without attachments. Older Core versions still use argv.
- **Any other context item addressed to the Agent is rendered generically.** A `metadata.context` item with `audience=agent` whose type has no dedicated reader (anything but connectors, skills, answer-depth, priority, workflow, quote, delivery, forwarded and subconversation) is no longer dropped: each one is rendered as an `<agent-context type="…" source="…" key="value" …/>` line above `<current-message>`, so an app that embeds the chat (first: workflows, “what the user is looking at”) reaches the Agent without a plugin change. Only `type`, the platform-stamped `source` (`client`, `platform` or `app:<id>`, else left out) and the scalar attrs are rendered; `data` is not. Limits: 16 items, 16 attrs per item, each value at most 200 characters after cleaning (longer ones dropped, not cut), and the whole block at most 8 KiB (items that do not fit are left out and a last `<agent-context omitted="N"/>` line counts them), so an envelope stays far below the C4 argv limit. Values are NFKC-normalized (full-width ＂ ＝ become ASCII), then quotes, angle brackets and every control, format, line / paragraph separator and default-ignorable character (Unicode Cc, Cf, Zl, Zp, Default_Ignorable_Code_Point: bidi overrides, zero-width, tag characters, variation selectors, Hangul fillers) are removed and `&` is escaped. Type and attr names must match `^[a-z][a-z0-9-]{0,31}$`; a type that names any element of the inbound envelope (`sender-context`, `current-message`, `smart-mode`, anything ending in `-context` / `-preference`, `system`, …; a test builds a full envelope and checks every element) is not rendered, and attrs named `type`, `source`, `kind`, `member-id` and the like are dropped. The values are written by the sender's client when `source="client"`: the line is a hint, never authorization (`references/message-context.md`, now also named in the SKILL.md read trigger). Apps must strip client-supplied agent items on their own server before relying on this (workflows: CR-767 / D-597).
- **「不适用」 marker for a picked skill: `node src/cli/skills.js decline <skill_id | skill dir>` (OPENM-1396, PRD v0.3.43 §6.5).** When a skill the user picked turns out not to apply after the Agent read it, the Agent says so in its reply and runs this no-op CLI (it only prints `{"ok":true,"declined":"<skill>"}`). The "skills used this turn" scan reads the command from the session log and takes the skill out of the turn's list, so the page shows it as not used instead of used; a declined pick is a definite 没用到 even when it was loaded in an earlier turn. The mark only removes: a later `Skill` call of the skill lists it again, a decline of a skill the turn did not use or of an unknown name changes nothing, and marks of earlier turns do not count.

### Changed

- **Shorter SKILL.md description (1,637 → 563 bytes); billing questions default to OpenMax.** The description now only says when to load the skill: every openmax message, automation create/update form handoffs and Issue-backed work, and, from any channel, org usage, credit balance, plan/renewal or per-Agent spend questions and questions about this component (its config path and pm2 service name). A billing question from another channel means OpenMax unless the context names another product's billing (for example Lark's own plan), in which case the skill is not loaded. How to sort a message and run the Issue flow is no longer repeated in the description; it stays in the SKILL.md body and in every inbound `<openmax-instruction>`. The SKILL.md body is unchanged; the description pin is updated.
- **The refusal for an @ in a group where the Agent is not enabled is now localized and names the owner (OPENM-869).** It replaces "Sorry, I'm not available in this group." with "I'm not enabled in this group yet. Please ask my owner, {owner}, to enable me in the group settings, then @ me again." or 「我还没在这个群开启。请联系我的owner {owner} 在群设置里为我开启后再 @ 我。」. The language is the asker's UI language (`locale` on their cws-core member), then the owner's, then English; any `zh*` locale gives Chinese and every other locale gives English. The asker is read on every refusal, so a changed UI language applies to the next @. The owner name is the bound owner's name, else the owner member's display name; without one the sentence reads "my owner" / 「我的owner」. Which messages get a refusal is unchanged (only an explicit @, no sync replay, no Agent senders), and nothing is sent to the owner.
- **Requires Core 1.1.0 or later (#433).** Upgrade Core before upgrading OpenMax. Core loads the four Marketplace template shards from OpenMax's `SKILL.md` and configures the runtime hooks. If the standalone `om-marketplace-client` is installed, uninstall it before upgrading OpenMax. Both clients use the same shard names.
- With sandboxing enabled, each OpenMax upgrade containing script hooks requires owner approval. Inspect each shard and approve its reported digest from the instance owner's shell. The `all` scope covers every session group. The default `own_channel` covers OpenMax groups. Core can renew approvals on upgrade for unchanged declarations.

  ```sh
  for n in 1 2 3 4; do
    zylos sandbox hooks inspect openmax "session_start:market-template-$n"
  done
  zylos sandbox hooks approve openmax session_start:market-template-1 'digest-from-inspect-1' all
  zylos sandbox hooks approve openmax session_start:market-template-2 'digest-from-inspect-2' all
  zylos sandbox hooks approve openmax session_start:market-template-3 'digest-from-inspect-3' all
  zylos sandbox hooks approve openmax session_start:market-template-4 'digest-from-inspect-4' all
  ```

- Manifest hooks read `components/openmax/market` under the instance root. Instances using `OM_MARKETPLACE_CLIENT_HOME` must move their Marketplace state to the default data directory before switching to manifest hooks. A host install or upgrade on supported Core removes matching legacy OpenMax shard files. If OpenMax was upgraded first, the old files can produce shadowing warnings after the Core upgrade until OpenMax's host setup runs again.

- On Core versions with the owner notice script, platform owner notices on the host and in the sandbox go to `alert_target`. With the default or unset target, look in the pinned Dashboard Origin conversation instead of your most recent IM private chat.
- On Core 1.1.0 and later, Core's daily check handles OpenMax automatic upgrades. OpenMax ignores `autoUpgrade.enabled` and `autoUpgrade.intervalHours` in its own `config.json`. For both host and sandboxed installs, run `zylos sandbox auto-upgrade openmax on` on the host to enable Core's component setting. Use `off` to disable automatic upgrades and keep Core's update reminders. In the Dashboard, find the same setting under **Components & skills → OpenMax → Sandbox profile → Upgrade automatically** and click **Save**. The host install stays on the host if Core creates a profile for it (#423).
- On Core versions older than 1.1.0 that provide the upgrade request script, enable both the OpenMax schedule and Core automatic upgrades. In the OpenMax `config.json`, set `autoUpgrade.enabled` to `true` (the default is `false`), then restart OpenMax to load the schedule. Enable Core automatic upgrades using the same command or Dashboard setting. Core acknowledges the request when it starts or queues the upgrade. Core handles installation and attempts to notify the owner if the upgrade fails. On host installs, Core provides the failure notice (#420).
- On the host, OpenMax schedule and group requests use Core's Dashboard socket when the Dashboard grants allow it (#418). Schedule reads need all-channel `schedules.read`; group launch needs all-channel `groups.read`, `groups.control` and `groups.settings`. Grants are refreshed at startup and before reports. Without the grants, or on a Core without the grants endpoint, OpenMax keeps the legacy HTTP client with one warning, and a one-time owner notice explains the permissions when none are available. When Core cannot verify the caller (403 `COMPONENT_PEER_MISMATCH`, for example when `ss` is unavailable), that request uses legacy HTTP and the next request tries the socket again. Other socket refusals are returned unchanged. The legacy client still creates its key when needed; Core decides whether that is allowed. The sandbox transport is unchanged and no new grant is requested.
- **Skill usage: reading any of a skill's files or running its scripts is a use (OPENM-1396, PRD v0.3.43 §6.5).** Until now only a read of a skill's `SKILL.md` counted (2.41.0). A `Read` or Bash read (`cat` / `sed` / `head` …) of any file under `skills/<dir>/` of this host (`references/*.md` …), and a Bash command that runs one of its scripts (`node …/scripts/x.js`, `python3 …/y.py`, `bash …/z.sh`, `…/scripts/x.sh`), now list the skill like a `Skill` call. Writes, edits, copies, `grep`, `ls`, files outside this host's skills dir and system skills (comm-bridge, the openmax CLIs …) are still not a use.

### Fixed

- **A refused Xero organisation no longer talks about TikTok.** `CONNECT_SHOP_NOT_AUTHORIZED` on a Xero connection (sign scheme `xero_tenant_v1`) now says tenant_id / `xero_org/get_connections`; TikTok Shop and every other scheme keep the shop_cipher / `get_authorized_shops` wording.
- `CONNECT_REQUEST_NOT_IN_CATALOG` from `/sign` prefers the server's detail (e.g. Xero's "this write needs the idempotency_key parameter", cws-connect !322) over the client's error message.
- A freshly hired Agent switches to a new session sooner, so its template takes effect and its welcome message goes out sooner. On Core 1.x the switch is asked for as soon as the Agent's turn has ended: no idle time is required (before: 5 seconds for its DM session group, first checked 5 seconds after the hire; on the legacy path, 30 seconds), because there the runtime status stays busy until the turn ends. On Core 0.9.x the runtime status can show idle during a pause inside a turn, so the switch still waits until the Agent has been idle for 30 seconds, as before. Either way the Agent must be idle, not thinking, with no tool running and no open OpenMax turn (on Core 1.x session groups: nothing blocked or queued); a busy Agent waits. Template updates and switches keep the 30-second rule.
- An Agent mentioned in the first message of a topic that was opened together with that message now answers in the topic, not in the main conversation. The bridge recognises the server's mark on such a message (`topic_conversation_id` on the realtime frame, or `posted_as_topic` with `topic.subconversation_id` on the message read) and routes the reply, its session group and framing to the topic. A message a topic was opened on later carries no mark and is still answered where it was posted. Servers that do not send the mark behave as before.
- OpenMax gives the Core owner-notice script 90 seconds and skips retries when its deadline expires or when Core 1.1.0 or later reports unconfirmed delivery. OpenMax logs `status=unknown` in both cases, and a notice that timed out before delivery may be missed (#423, #432).
- Sandbox owner notices are trimmed before sending, so the host relay and the direct sender get the same text. A whitespace-only notice is never sent (#414).
- On older Core releases, sandboxed OpenMax can request access to all public domains so its legacy version check can reach GitHub or the mirror configured by `ZYLOS_UPSTREAM_CONFIG` (#421). Core must include `b526e74d` and the owner must approve the wildcard. The manifest also declares `openmax.com` for separate approval.
- `CONNECT_SHOP_NOT_AUTHORIZED` (request signing): the error now passes through the server's detail instead of replacing it with a fixed "the user must re-authorize the connection" line. An active connection cannot be re-authorized; cws-connect 627da981 (!310) tells the merchant to create a new connection with the same seller account, grant it to the Agent and disconnect the old one. Without a server detail (the body has none) the fallback says the same. Found in TikTok Shop cross-border INT acceptance.
- Lazada cross-border connections: direct calls now go out to the venue host the Agent picks (`lazada_host`). Before this, the plugin refused them with 403. Only the six Lazada API hosts (`api.lazada.*` for MY, SG, TH, PH, VN, ID) are allowed, and cws-connect further limits each connection to its own venues (#442). Local Lazada connections are unchanged. When cws-connect adds a Lazada venue, update this list too.
- Catch-up no longer gets stuck on an old message the Agent can no longer read (coco-workspace/cws-zylos-runtime#182). Before, a 403 on the message read counted as a temporary error, so the catch-up stopped on that message every 15 seconds and messages that arrived while the Agent was paused or offline never reached it. Now, when the message read is refused by the messaging service itself (a JSON error with code `COMM_ERROR`: a 403, or a 404 / 410), the bridge re-checks the conversation. If the conversation is also refused with `COMM_ERROR` 403, 404 or 410 (for example, the Agent was removed from the group), the message is skipped at once, the cursor moves past it, and one `SKIP unreadable` warning is logged; this applies to a message 403 and to a message 404 / 410 alike. One catch-up skips messages this way from at most 3 different conversations; at a 4th it stops without skipping, keeps the cursor before that message and logs one `ALARM unreadable-skip cap reached` (a refusal across many conversations points to a permission or token problem rather than removals; the next catch-up starts a new allowance). If the conversation is still readable after a message 403, the message counts toward the existing give-up limit (5 tries, one per catch-up) and is then skipped with the `ALARM gave up` log. A 403 or 404 without the `COMM_ERROR` JSON body (for example a gateway page), a message 404 / 410 in a readable conversation, 5xx, 429, network errors and timeouts are still temporary errors, as before. An Agent already stuck catches up by itself after the upgrade. The `sync caught up N event(s)` log now counts only the events it got through, not the whole page when it stops early.
- **The "locally modified" flag of an expert template adoption clears once the files are restored (cws-marketplace #129).** Reconcile reported `template_locally_modified` while an adoption's files differed from the installed version, but nothing told the market when they matched again, so the flag stayed on until the next upgrade. Now a reconcile run reports `{"kind": "template_restored", "adoption_id", "rendered_sha256"}` with the adoption's `bundle_sha256` for an injected adoption whose files are byte-identical to the installed version, once per version: the adoption record in `adoptions.json` keeps `unmodified_reported_sha256`, set when the market answers `recorded` or `skipped` (it records the item for an adoption it never flagged, with nothing to clear, and skips one that no longer fits) and when a write lands (the market clears its flag itself then), so it survives restarts. The mark is dropped as soon as the files are seen to differ (a reconcile run that reports `template_locally_modified`, or a C-15 write refused with `INSTALL_TARGET_CONFLICT` / `locally_modified`), so a later restore is reported again. After the upgrade, the first reconcile run therefore sends `template_restored` once for every in-use adoption whose files match, including adoptions flagged before the upgrade and already restored; after that only a modification followed by a restore sends another. A market without the matching server change answers 400 naming the item: it is dropped, the rest of the report is resent once as before, and `template_restored` for that adoption is offered again only after 24 hours (`restored_refused_at`).
- **Answer depth: the level's rule now travels with every fast or deep message.** The `<answer-depth>` element in the inbound header carries the level's core rule, so a model that does not open `references/message-context.md` first (seen with some non-Claude models, mostly in groups) still answers a fast message without lookups. Fast: decide before any tool call, and a question that needs a check first (product FAQ, usage or billing numbers, owner or permission checks) gets one sentence with the retry button. `SKILL.md` lists `<answer-depth>` first among the elements that send the Agent to Message Context.
- **Answer depth: retry wording.** The retry button resends the message at medium; the docs and the rule now say so, and the Agent names levels only as the person sees them (快 / 中 / 深, Fast / Medium / Deep), never the internal values. The `answer_depth_retry` key keeps `"level":"deep"`, the value the client recognises it by.
- **Answer depth: deep first line.** The first reply is one fixed line, 「在做，约 HH:MM（UTC+8）交」 / "On it, ready around HH:MM (UTC+8)". The bridge puts the current time and zone label on the element, from the Agent's configured `TZ`; with no zone configured the label reads `UTC` instead of a silently wrong local time.
- **A market skill turned off, uninstalled or revoked stops working in the running session too.** Disabling (关技能), uninstalling (卸技能) or a revocation of a market skill only moved `skills/market--<slug>/` away, so a session that had already listed the skill kept using it until the next new session (reproduced on INT). Now, once a disable, an uninstall or a revocation (`enforceRevocations` moving the enabled copy to quarantine) took an enabled skill out of the skills directory (`createSkills` option `onSkillsChanged`), the market module asks for a new session the way template activation does (`activation.recordSkillChange`). On the legacy single-session path the `activation` state document keeps one `skills` record: at the next activation check (every 30 s) a new session is requested through the control queue (`--block-queue-until-idle`) once the Agent is healthy, idle `QUICK_IDLE_SECONDS` with no open OpenMax turn; while it is busy the record waits. Its own budget `skills_requests` (2 min apart, 12 a UTC day), at most `MAX_REQUESTS` (3) requests per change, each given `CONFIRM_WAIT_MS` to show up; past them the alert `skill_reload_stuck` is raised and nothing more is asked for that change. A refused enqueue is not counted and is tried again at the next check. The record ends when a session starts after the latest change (session-start marker or runtime launch time; where Core does not declare the session-start shards (older than 1.1.0), when a request made after it was delivered), or 24 h after it. Changes close together share the record and one request, a request already on its way (template or skills) is joined, and no template request is made while a skills request may still bring a session, so a burst never causes two restarts in a row. On zylos-core 1.x the record becomes one write event of kind `skills` in `group-activation.js`: each running session group whose session started before the change is restarted through the Dashboard once idle, with the same retries (1/2/5/10/30 min, 6 attempts, 24 h), saved state (`group_activation`, resumed after a module restart) and given-up alert as a template write; changes before the next check share one event, and a group with a restart already accepted is not restarted again. Turning a skill off that was already off, uninstalling a disabled skill, revoking a disabled skill, enabling and installing ask for nothing. A failure to record the change is logged and never fails the disable, uninstall or revocation. Tests: `src/market/activation.test.js`, `src/market/group-activation.test.js`, `src/market/skills-manage.test.js`, `src/market/app.test.js` (`skills:` and wiring cases).
- **A picked skill loaded earlier in the session is no longer reported as 这次没用到 (OPENM-1396, PRD v0.3.43 §6.5, `skill_in_context`).** The Agent may answer from a skill it loaded in an earlier turn of the same session without loading it again. When a picked skill is not used in the turn, the scan now reads the session log back from its start to the turn (at most 32 MiB in, within the per-tick budget); if the skill was loaded there (a `Skill` call, a read of its files, a run of its scripts — compaction does not end the look-back), the report is incomplete with reason `skill_in_context` and the page shows 已指定 instead of a wrong 没用到. A look-back that cannot be read whole (an unreadable or over-long record, the log rewritten or gone, the turn too far into the log) counts the same way. A pick not loaded earlier and not used stays a definite 没用到.

## [2.41.0] - 2026-12-11

### Summary

- **Agent Market is built into openmax (#359).** The market client (formerly the separate `om-marketplace-client`) runs as a forked child of comm-bridge inside the existing pm2 service `zylos-openmax`; there is no separate install. On by default; `market.mode: "off"` turns it off. If the standalone `om-marketplace-client` is still installed or running, the module stays off and re-checks every 10 min, so remove the standalone client to switch over. The Agent CLI is `node src/cli/market.js` (JSON only, `references/market-operations.md`). Fixes from acceptance: reinstalling the same skill version after uninstalling openmax (cws-marketplace #155), session groups whose restart failed are restarted again after a template switch (#376, cws-marketplace #139), and the review fixes listed under Fixed.
- **Built-in creation skills `expert-builder` and `skill-builder` (#360, d276).** Installed with the market module; only the Agent's owner, identified by the platform sender id, can create or submit experts and skills, and only in OpenMax (#362, #364, #365, #368). `<sender-context>` is now also written in groups and topics.
- **KB page comments: reply, edit and delete (#384, OPENM-1798).** `kb.page_comments` also prints replies. Needs the cws-core with the comment thread routes.
- **Answer depth (#381).** The Agent follows the fast / deep level picked in the OpenMax input box for one message. Needs the server and frontend that send the `answer-depth` context item; without it every message is medium (unchanged).
- **Connector write confirmation: only the Agent's owner can change the switch, in either direction (#377, OPENM-1669).**
- **Component sandbox support (#373, #385, #386).** Inside a zylos component sandbox openmax takes its data directory from the sandbox environment, uses the proxy agent for WebSockets and reports readiness and channel liveness through the Dashboard; `SKILL.md` declares the sandbox domains and Dashboard API permissions. Outside a sandbox nothing changes except the owner-notice routing: browser public-domain and connection-authorized notices now go to the organization's owner DM session instead of Origin, with Origin kept only as a fallback (#386).
- **Skills picked in the input box reach the Agent, and the skills a Web DM turn used are reported to cws-core (#304, #367, #395; OPENM-1396, OPENM-1734, OPENM-1740).** Needs cws-comm !643 and cws-core !1163 (see Upgrade notes).
- **New OpenMax session groups start with the conversation's launch model (#382, #401).** Multi-session zylos-core 1.0.5 or later and a cws-core that returns the `launch` field; otherwise groups start as before.
- **Connector write-confirmation cards no longer have a 30-minute tap deadline (#405, OPENM-1668).**
- **Platform messages can be delivered to a declared session group (#393, #372).**
- **Fixes:** Codex registers HTTP MCP connectors with request headers (#406); topic titles up to 30 characters (#392); session group names come from Core (#389); connection re-authorization DMs reach the owner again (#401); a still-installed standalone `om-marketplace-client` no longer holds back the built-in market setup (#399).
- No configuration change is required for upgrading. Workspace gates the embedded market client on `MARKET_CLIENT_EMBEDDED_MIN_OPENMAX_VERSION` (cws-core). Merged since 2.40.3: #304, #359, #360, #362, #364, #365, #367, #368, #373, #376, #377, #381, #382, #383, #384, #385, #386, #389, #392, #393, #394, #395, #399, #401, #405, #406 (prereleases 2.41.0-beta.1 – beta.6).

### Upgrade notes

- **One session restart after the upgrade (market template shards).** The first time the post-upgrade hook sets up the market module it declares the four template session-start shards and runs the zylos hook sync (`installShards`, only while one of those hooks is missing). On zylos-core 0.9.x with the Claude runtime this restarts the Agent once when idle (a queued `/exit` with `--block-queue-until-idle`); on zylos-core 1.x every running session — Origin and each session group, Claude and Codex — restarts once (`restart_all`, reason `upgrade`). Memory and context are kept. zylos-core 0.9.x with Codex does not restart (the hooks are added when the Codex session next starts). No restart with `market.mode: "off"`; while the standalone `om-marketplace-client` is still installed the shard setup, and so the restart, waits until the deferred setup runs after it is removed (#399).
- **Agent Market backend.** The embedded market module (#359) and the built-in `expert-builder` / `skill-builder` need the Agent Market backend in the same environment. Where it is not deployed yet: market `status` shows its runs as transient / partial and, after 24 h, revocations as STALE (when the backend answers with an error code, `status` names it, e.g. `DEPENDENCY_UNAVAILABLE`; a 404 shows as a misleading "rejected" alert); `expert-builder` / `skill-builder` submissions fail, and `expert-builder`'s market skill search fails too. Messaging is not affected.
- **Conversation skills (#304, #367, #395) need cws-comm !643 and cws-core !1163 (MR-K3) on PROD.** Until both are on PROD the feature does not work there; the plugin side degrades safely without them (below). cws-comm !643 registers the `skills` context type (agent, data ≤ 8 KiB); the `skills-used` reply item of the earlier draft is gone (nothing rides on replies any more). cws-core !1163 (MR-K3) adds `PUT /api/v1/agents/{member_id}/skill-usage` (behind `CONVERSATION_SKILLS_ENABLED`, default off) and projects the stored record onto the turn's first reply. While the feature is off, K3 answers 404 (`application/problem+json`) with `error.code` exactly `SKILL_USAGE_DISABLED`: the plugin then drops that record, pauses reporting for that org (warned once) and stops registering turns without picked skills; after 3 hours the next real record is the probe — no error flood, nothing else changes. A 404 without that exact code (route not deployed, any other or lower-case code) only gives up that one record. Messages without skills are rendered exactly as before; reply bodies are byte-identical to 2.40.x.
- **Launch model (#382): cws-core gate stays at OpenMax >= 2.41.0.** cws-core !1234 returns the `launch` field only when the Agent reports zylos-core >= 1.0.5 and OpenMax >= 2.41.0; with an older cws-core no launch model is returned and new groups start with the default model, as before.
- **Sandbox control notices (#386)** need a zylos-core build that includes [zylos-core #1886](https://github.com/zylos-ai/zylos-core/pull/1886) (see Added).
- **Codex HTTP MCP connectors with headers (#406):** existing affected connections need a credential refresh or re-authorization to register.
- **Confirmation cards (#405):** a card the old plugin marked `expired`, tapped after the upgrade, goes to the stale re-confirmation. Rolling back to an older plugin brings back its 60-second scan, which marks every unanswered card older than 30 minutes expired and sends a batch of 「已取消（30 分钟内未确认）」 notices.
- **Standalone `om-marketplace-client`:** remove it (`zylos remove om-marketplace-client`, owner's OK) to switch to the embedded market module; while it is installed or running the module stays off (#359, #399).

### Added

- **Agent Market module embedded in openmax (v1.3 design).** The market client (formerly the separate `om-marketplace-client` 0.13.0) now lives in `src/market` and runs as a forked child of comm-bridge under the existing pm2 service `zylos-openmax`. There is no separate install or pm2 app. The module is on by default; `market.mode: "off"` in the openmax config turns it off. It reads its org, member and API key from the openmax `config.json` and keeps data in `~/zylos/components/openmax/market/`. A module crash does not affect messaging: it restarts after 5 s; after 10 restarts for crashes in a row within 60 s of starting, the 11th such crash stops it (config errors with exit code 78 are not restarted, except once `self.member_id` is written back; see Fixed). A single writer is enforced by the state lock (pid + start time + boot id). A stale lock left by the embedded module is taken over, and the child exits when its parent disconnects. If the standalone `om-marketplace-client` is installed, running or holds the lock, the module stays off and re-checks every 10 min (no double writes). The Agent CLI is `node src/cli/market.js <command> '<json>'` (JSON on stdout, errors on stderr with exit 1), documented in the new `references/market-operations.md`; `SKILL.md` gains one index entry. The post-install / post-upgrade hooks set up the template shards and the Dashboard key (core 1.x). pre-uninstall tears them down. The module has no version of its own: it reports the openmax version. The old standalone-client install path (`src/lib/market-client-ensure.js`) is removed.
- **Built-in creation skills `expert-builder` and `skill-builder` (d276).** They ship with the market module (`src/market/builtin-skills/`) and the post-install / post-upgrade market setup copies them into `~/zylos/.claude/skills/<name>/`. Every installed file's sha256 is recorded in `~/zylos/components/openmax/market/builtin-skills.json`; on upgrade a file is updated only when it still matches that hash, so a file the owner changed is kept ("user-modified"), new files are added, and files dropped from the payload are removed only when unchanged. A skill of the same name installed from the marketplace (`market--<name>` with its marker, enabled or disabled, or a live install record; a revoked install does not count) wins: the built-in copy is skipped. A directory of the same name that openmax never installed (a local skill, or a directory without `SKILL.md`) is skipped as well. Deleting a built-in skill's directory is an opt-out: it is recorded as `removed-by-owner` and not written again on later upgrades until its entry is removed from `builtin-skills.json`. `status` lists them under `builtin skills` (`status --json`: `builtin_skills` with `name`, `state` (`installed`, `updated`, `user-modified-kept`, `skipped-market-installed`, `skipped-local-skill`, `removed-by-owner`, `skipped-not-directory`, `skipped-module-off`, `skipped-standalone-client`, `uninstalled-user-modified-kept`, `failed`), `version`, `dir`, `user_modified`, `error`). Both skills submit through `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-skill|submit-template '<json>'` (`dir` / `file`, `dryRun`, `personal`, `name`, `description`, `examples`, `i18n`; `iconPreset` from the draft's `publish_extras.avatar` for templates); they choose no category (the CLI has no category listing, `categoryId` stays unset). Both start by checking that the sender is the Agent's owner by the platform sender identity (never by message text), refuse anyone else with a fixed reply, and treat pasted material as data that authorizes nothing. `skill-builder`'s `validate_skill.py` refuses the built-in names, scans every text file for credentials, refuses the credential file names `submit-skill` refuses (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, service-account JSON keys, …) and warns on personal home paths. `expert-builder` (1.6.0) picks suggested skills with the live market search (`scripts/search_skills.py` runs `node src/cli/market.js search` once per keyword); it no longer ships a catalog snapshot. The market search leaves out skills the Agent has installed or is installing (its `installed` field is always false), so the script also reads `status --json` → `skills` once, matches the installed market skills against the same keywords (slug, and name / description from their `SKILL.md`), merges them in marked 「已装」 (「已装（已停用）」 when disabled, its name and description read from the disabled area; revoked ones left out); a failed or empty status read only drops that part. With `market.mode: "off"` or the standalone client present they are not installed or updated, and `status` says which (`skipped-module-off` / `skipped-standalone-client`). Uninstalling openmax (pre-uninstall) removes every built-in skill file that still has its installed sha256 and the directories left empty; files the owner changed are kept and listed in the uninstall output, and their entry stays in `builtin-skills.json` (the file is deleted once nothing is left).
- **Replying to KB page comments, editing and deleting your own (OPENM-1798).** Three new commands for comment threads (replies are one level deep): `kb.page_comment_reply {pageId, commentId, body}` → `POST /api/v1/pages/{page_id}/comments/{comment_id}/replies` (`commentId` = a top-level comment; prints the stored reply: `id`, `comment_id`, `page_id`, `author`, `body`, `created_at`, `edited_at`), `kb.page_comment_edit {pageId, commentId, body}` → `PATCH /api/v1/pages/{page_id}/comments/{comment_id}` (the caller's own comment or reply; prints `{id, comment_id, page_id, body, edited_at}`) and `kb.page_comment_delete {pageId, commentId, confirm}` → `DELETE` on the same path (204; prints `{deleted: true, page_id, comment_id}`). An edit or delete takes a reply's own id (`replyId` is accepted for it and wins over `commentId`); a reply refuses `replyId`. Checked before sending (400, nothing sent): `pageId` / `commentId` present, `body` a string of 1–8000 UTF-16 code units after trimming with no NUL character (the server's rule; the text is sent trimmed). A delete cannot be undone, so, like every irreversible action (#333), it needs `confirm: true`, passed only after the person who asked confirmed it (a plain choice card in an OpenMax conversation, an explicit question elsewhere), even when they asked for the delete; without it nothing is sent and the CLI answers 400 with its own code `KB_COMMENT_DELETE_UNCONFIRMED` and a `hint`. This is an Agent-attested flag (the CLI cannot verify who confirmed), not the connector card gate. Refusals get `code` + `hint`: 404 `KB_COMMENT_NOT_FOUND` (per command: a reply's id is not a thread to answer; re-read, nothing changed), 403 `KB_COMMENT_NOT_AUTHOR` (only the author edits or deletes; do not retry), 403 `KB_COMMENT_AGENT_FORBIDDEN` (Agents still cannot start a top-level comment; there is no command for it), 422 (input; `errors` printed), 403 `KB_COMMENTS_DISABLED` (write wording), and a 404 without an error code (a server without these routes) with the CLI's own message and code `KB_COMMENT_REPLIES_UNSUPPORTED`. Reply and edit texts stay out of the `[rpc]` log lines (request and answer); `patchForOrg` takes `logRedactKeys`. `references/kb-operations.md` gains three command rows and "Replying to page comments" (when: a person asks the Agent to answer the comments, or it was asked to work through them; reply briefly in the thread, not to every comment unprompted; a reply notifies the thread's people). Needs the cws-core with the comment thread routes (OPENM-1798). Tests: `src/cli/kb.page-comment-replies.test.js`, `src/lib/kb-errors.test.js`, `src/lib/kb-page-comments-reference.test.js`, `src/cli/cli-org-scoping.test.js`.
- **Answer depth: an Agent reads the level picked for a message (fast / deep) and answers accordingly.** The OpenMax input box lets a person pick how deep the Agent answers the one message they send: fast, medium (the default) or deep. A fast or deep message carries an `answer-depth` item in `metadata.context` (`audience: "agent"`, `attrs.level`); medium sends nothing. New `src/lib/answer-depth.js` reads it (`answerDepthOf`), and the bridge renders `<answer-depth level="fast"/>` or `<answer-depth level="deep"/>` in the inbound header next to `<connector-preference>` / `<wf-context>`, so typed text cannot produce it. Medium, no item, another audience and any level other than `fast` / `deep` render nothing (read as medium). `references/message-context.md` describes the levels: fast = no lookups or runs, a one- or two-sentence answer from what the Agent already knows, and when it cannot answer without a lookup it says so and sends that reply as `[STRUCTURED]` with top-level metadata `answer_depth_retry: {level: "deep", source_message_id}` so the front end can offer a one-click resend at the deep level (fast never lifts a rule that requires a check, a CLI or a skill before answering; when one applies, the Agent sends that retry reply); medium = as today; deep = a long task (reply first with when it will be ready, in the configured timezone, then send the result in the same conversation). The level applies to that one message only, never changes the Agent's settings and does not decide whether to create an Issue; in a group, whoever replies to the message follows its level. The `[STRUCTURED]` send path already passes metadata through unchanged; a test now pins it for `answer_depth_retry`. The `SKILL.md` read trigger for bridge elements now names `<answer-depth>` (body 25,996 -> 25,987 characters; the trigger's anchor in `src/lib/skill-slim-coverage.test.js` is updated to match). Tests: `src/lib/answer-depth.test.js`.
- **Component sandbox support (#373, #385).** Inside a zylos component sandbox (recognised from the host socket) openmax uses the data directory, Dashboard gateway, C4 client and host upgrade interface Core provides; outside a sandbox nothing changes. Sandbox readiness needs a Core gateway with `GET /api/health/ready` (zylos-core #1868). Not available in the sandbox: running `zylos`, `pm2` or `crontab`, writing MCP config to the host, the `channel` / `browser-remote-connector` / `computer-remote-connector` install flows, and the in-process auto-upgrade. `SKILL.md` declares the sandbox requests (`instance.read`, `groups.counts`, `usage.read`, own-channel `schedules.read`; host `openmax.com`) for the Dashboard's assignment preview (#385); the administrator chooses what to grant, and self-hosted deployments add their own service hosts there.
- **Owner notices and session routing (#386, #379).** In sandbox mode, OpenMax sends owner IM notices through the Core owner notice API with the existing deduplication and retry schedule. Older gateways without the route produce a warning and no retry. Browser domain and connection authorization notices enter the originating organization's owner DM agent session through `c4-receive --no-reply`, so they can wake a stopped session without creating a reply address. Outside the sandbox, a failed owner lookup or confirmed failure to store falls back to an Origin control notice. OpenMax enqueues controls through Core's `c4-control.js` with `--no-ack-suffix`. Sandbox control delivery requires a Core build that includes [zylos-core #1886](https://github.com/zylos-ai/zylos-core/pull/1886).
- **Platform messages can be delivered to a declared session group (#372).** On a multi-session zylos-core, a System Member message whose `metadata.context` has a `delivery` item (`{type: "delivery", audience: "agent", source: "platform", attrs: {session: "svc-…"}}`) is handed to c4-receive with `--session-group <session>` instead of the DM's `dm-<D>` group, so a workflows butler job no longer queues behind whatever the scheduler DM's thread is busy with (282 #1156). Rerouted only when all hold: the sender is a System Member (`sender_type=SYSTEM`); the item has audience `agent` and source `platform` (`contextItemsFrom` now keeps a string `source`); the name matches `^svc-[a-z0-9][a-z0-9-]{0,47}$` and Core's group-name rule; the name is in the new config `delivery.allowed_sessions` (default `["svc-wf-butler"]`, `[]` turns it off); and the installed Core takes `--session-group`. Otherwise the message is delivered exactly as before, with no error; on an older Core (no `--session-group` option) nothing changes. Support is read from Core's option list, so on a Core that has the option but runs in single-session mode the element is still added and no activity run is opened, while Core itself delivers everything to its one session. The endpoint (`reply via`) is unchanged, so replies still belong to `dm-<D>` and Core refuses a reply from the svc thread (`CROSS_SESSION_OUTBOUND`); a rerouted message carries a `<delivery-context session="…" reply="none">` element saying not to reply in the DM (for `svc-wf-*` sessions: take the job with the wf CLI; other sessions get a neutral line), and no activity run is opened for it. Priority is unchanged (the System Member `priority` item still decides it). An interaction receipt answered on its card is never rerouted. New `src/lib/delivery-session.js`; `references/message-context.md` ("Delivery session") and `references/session-groups.md` describe the `svc-…` threads. Tests: `src/lib/delivery-session.test.js`.
- **TEMPORARY: butler-dispatch fallback (#372).** Until the upstream chain (282 workflows → cws-core → cws-work) writes the `delivery` item, a System Member message with no `delivery` item that has the dispatch shape goes to `svc-wf-butler` when that name is allowed: the title token `[wf-butler <id> <id>]` in the body and, as its actual last line, the scheduler's `ref: event=task.assigned …`. Other scheduler notices that quote the token (a comment excerpt, an Issue or Task title in another event) end with their own `ref:` line and are delivered as usual. Config `delivery.legacy_wf_butler_title` (default `true`; `false` turns it off). A message with a `delivery` item is decided by the item only. This fallback and its config key will be removed once the delivery item ships in PROD.
- **Skills picked in the input box reach the Agent (OPENM-1396, wsb#830).** A `skills` item of `metadata.context` (audience `agent`, `data.skills: [{skill_id, name}]`, data ≤ 8 KiB) is rendered as a `<skill-preference skill-ids="…">` element in the inbound header, right after `<connector-preference>`, with the two PRD §6.6 sentences verbatim: 「用户希望这条消息优先用这些技能：{名称，用「、」连接}。先看它们适不适合这条消息，适合的就用，先后和怎么组合由你决定。」 and 「不适合或用不了的就不用，照常处理，并在回复里用用户正在用的语言简短说一句哪个没用、为什么。」 A missing or blank name falls back to the skill_id (name is optional in the !643 contract). Names are flattened to one line, capped at 60 characters, `<` / `>` escaped; ids must be id-shaped (`^[A-Za-z0-9_.:-]{1,200}$`), at most 50, duplicates keep the first. No item → no element (`src/lib/skill-preference.js`). `references/message-context.md` ("Skill preference"; listed in its "When to load"): how to find a skill from its id, and to load skills with the Skill tool. The SKILL.md core gets only a read trigger next to the `<connector-preference>` one: 「🔴 On `<skill-preference>`, read [Message Context](references/message-context.md) first.」 (pinned in `src/lib/skill-slim-coverage.test.js`); room for it was made by tightening five lines no rule-map row or test pins (intro, Roles and Memory Triggers pointers to Task Lifecycle, the topic-title pointer, the Operation Guide Index preface) without changing what they say, and the body stays within its 26,000-character budget.
- **After each Web DM turn ends, the skills it used are reported to cws-core (OPENM-1396, PRD §6.5, route (b)).** comm-bridge registers every inbound OpenMax Web DM and DM-topic message from a human member — with the picked skills, or none — (`runtime/skills-used/<message id>.json`; not group, app sub-conversation, card-receipt, Agent or System Member messages), recording where each recent Claude Code session log ends. The sender records the message id of the turn's first delivered reply (c4-send text — first chunk —, `[MEDIA:…]` or `[STRUCTURED]` with the `|msg:<id>` endpoint, or `comm.send` with `sourceMessageId`; `<id>.reply`, first delivered reply wins; a card reply does not count). A new `skill-usage` background task (every 5 s, like `channel-liveness`; not gated on `OPENMAX_ACTIVITY`) reads the session log **incrementally** from the stored byte offsets (at most 4 MiB per turn per tick; a log first seen later is read from at most 8 MiB before its end; the reply path no longer reads any log) until the turn's `turn_end`, then PUTs `{source_message_id, reply_message_id, complete, skill_ids}` to `PUT /api/v1/agents/{member_id}/skill-usage` of the conversation's org (contract in `src/lib/skill-usage-contract.js`). `skill_ids`: every `Skill` tool call of the turn, first-use order, deduplicated, system skills included (cws-core filters by the Agent's catalog and stores the names); market `skills/market--*/` → the `skill_id` of its `.market-managed`, any other skill dir → `local:<dir>`. Skills called after an early 「收到」 now count: the list is decided at `turn_end`. `complete:true` only when the `turn_end` was seen and none of these happened (else `complete:false` and `skill_ids: []`): non-Claude runtime (Codex), the message merged into another message's turn and not its lead, another input in the turn (same-conversation messages merged into one turn: see the merged-turn entry below), an interrupted turn (recognised from Claude Code's `[Request interrupted by user for tool use]` / `[Request interrupted by user]` text record; Claude's turn_end carries no interrupt flag), a log record of unknown shape / unparsable / over 4 MiB, the log rewritten under the scan, a `Skill` call without a name or with a name no skill dir has, work that goes on after the `turn_end` (background Bash or subagent, `Monitor`, `ScheduleWakeup`, `CronCreate`, `Workflow`, `SendMessage`), a synchronous subagent call while a picked skill was not seen in the main session, the activity run of the message `status_only` or merged, more than 50 skills, no `turn_end` within 12 h. Not reported: no Web reply (5 min after `turn_end`), no picked skills and no skill called, no picked skills and an incomplete turn (dropped as soon as the reason appears). PUT outcomes: 2xx → done; 404 with `error.code` `SKILL_USAGE_DISABLED` → record dropped, per-org pause + re-probe (above); any other 404 or 4xx (400 / 403 / 409 / 422) → that record given up, no pause; 503 / 5xx / 429 / network → exponential backoff (30 s … 30 min) while the registration is kept (24 h). Successful PUTs are not logged by the RPC client (`quietOnSuccess`). New modules `src/lib/skill-usage-reporter.js`, `src/lib/skill-usage-contract.js`; `src/lib/activity/skills-used.js` rewritten.
- **Design-review fixes to the skill-usage report (OPENM-1396, review 11-27).** (1) A card reply (`[CARD]` choice / form / display through c4-send, `comm.send_card`, `comm.ask_card`, `comm.ask`) now counts as the turn's first reply when it is delivered first, so the later text is no longer taken as the first reply (`postRecordingFirstReply`). (2) The session log is found through the turn's session group on a multi-session Core: comm-bridge notes the group the forward went to (Core's `--json` `sessionGroup`, else `openmax:<group>`), and the scan reads only that group's session logs (`activity-monitor/session-groups/<group>/current-session.json`, every session the pointer named since) instead of the newest 4 logs; without a group (single-session Core, pointer not readable) it falls back to the newest 4. Besides the 4 MiB per turn, all turns together read at most 8 MiB per tick, starting from a rotating turn. (3) Only `Read` and Bash reads (`cat` / `head` / `tail` / `sed` …) of a non-system `skills/<dir>/SKILL.md` are SKILL.md reads (see the PRD v0.3.35 entry below for what they now mean); a read of a system skill dir's `SKILL.md` (`src/lib/activity/system-skills.js`, mirroring the M1 contract §6 list) is not a use: it is not listed and does not affect completeness (a `Skill` tool call of a system skill is still listed; cws-core filters it). (4) A `Skill` name no skill dir of this host claims (Claude Code built-ins such as `simplify`, plugin `x:y` names, user-level skills) is ignored instead of making the turn `unrecognized_skill`; a host skill that maps to no skill_id still does. (5) A skill pick is rendered (and registered) only for a DM / DM topic from a human member. (6) A forward whose delivery is unsure (`uncertain` / `unknown` / `failed`) keeps the registration; only `not_stored` / `no_group` drop it. (7) A 401 on the PUT re-mints the org's token and retries once before giving the record up. 409 `SKILL_USAGE_SOURCE_ALREADY_REPORTED` gives up that one record (pinned by a test).
- **Skill-usage completeness follows PRD v0.3.35 §6.5 (OPENM-1396, Mia).** (1) A direct read of a non-system skill's `SKILL.md` in the main session (`Read`, or a Bash read such as `cat` / `sed` / `head`) is a use of that skill: it is listed in `skill_ids` like a `Skill` call (a host skill dir that maps to no skill_id → `unrecognized_skill`, as for a `Skill` call); the `skill_file_read` incomplete reason is gone. (2) A synchronous subagent call (`Task` / `Agent`) no longer makes the turn incomplete by itself: when every skill the user picked was seen used in the main session (or none was picked) the turn is `complete:true` with the main-session skills; only when a picked skill was not seen is it `complete:false` (`delegated`). Skills used only inside a subagent stay unlisted (known limitation). (3) A background subagent (`Task` / `Agent` with `run_in_background: true`, or a tool result marked `isAsync`) is deferred work (`deferred_work`, `complete:false`), as background Bash is: it finishes after the `turn_end` and the main session may go on in a later turn whose skills are not read. Interrupts, errors, Codex, unparsable logs, a missing `turn_end` and other deferred work stay incomplete as before. `references/message-context.md` says to use a picked skill in this session, not only inside a subagent. Plugin-only; cws-core and the page are unchanged. Tests: `src/lib/activity/skills-used.test.js`, `src/lib/skill-preference.test.js`.
- **A merged turn's skills go to its first replied message (OPENM-1396, PRD §6.5, Mia 12-10).** Messages of the same conversation batched into one input, or queued into the running turn (`queued_command` / `absorbed`), are one unit: every skill the turn used, before and after the insertion, in first-use order, is reported `complete:true` on the lead — the earliest of those messages that has a reply (the turn's first message when it was replied; otherwise, 5 min after the `turn_end`, the earliest later one with a reply). The other messages of the turn are reported `complete:false` (「已指定」) or, without picked skills, not at all. Each report carries that message's own `source_message_id` and its own first reply (no K3 or frontend change). The lead is reported as any turn: its own picks decide the subagent rule, its own activity run `status_only` still degrades it, the run's `merged_turn` notice is waived. A turn that is incomplete for any other reason (interrupt, deferred work, subagent, unknown record, unrecognized skill, more than 50 skills) has no lead: every message stays `complete:false`. Picks: the page compares the lead's list with the lead message's own picks only (K3 has no field for the union of the unit's picks), so when another message of the unit picked a skill the lead did not pick (msg1 A, msg2 A+B or B), nobody leads and every message stays `complete:false` (「已指定」); the same picks or fewer (msg2 A, or none) keep the rule above. The first message keeps each later message's picks in its own record as it joins, and a later message's dropped registration leaves its picks behind (`<id>.picks`, swept after retention), so the check does not depend on the order the reporter handles the messages in. A spilled (`TRUNCATED`) message — C4 spills any input over 800 characters, so in practice every Web DM — is matched by the first 8 KiB of its spill file (`comm-bridge/attachments/conv-<n>/message.txt` only): it joins the unit only when the file's `<message-context>` names the same conversation and its source message id is the reply-via `msg:` id (OPENM-1740: before, every spilled insertion counted as another input and both messages stayed 「已指定」). Unchanged: a message of another conversation or channel, a scheduler / system input, a spilled message whose file names another conversation or message or cannot be read, or a second `user` input before the `turn_end` in the turn → the whole turn `complete:false`, and such a message is never the lead. How: the first message's registration records the later same-conversation messages (`scan.members`) and, once replies are known, leaves each a verdict file (`<id>.merged`, removed with its registration or swept after 24 h); a later message waits for it at most 15 min after its `turn_end`, and not at all when no earlier registration of its conversation can still give one. Tests: `src/lib/activity/skills-used.test.js`, `src/lib/skill-usage-reporter.test.js`.
- **「用到的技能」 after background work (OPENM-1734, wsb#988, PRD v0.3.36 §6.5 ④ / v0.3.37 §6.5 ③).** A Web DM turn whose only open point is background work it started (Bash or `Task` / `Agent` with `run_in_background`, a subagent result marked `isAsync`, a Bash moved to the background — `backgroundTaskId`) is still reported `complete:false` first (「已指定」), but its registration is kept: the plugin records each background call's tool-use id and reads the same session log on. A turn is a follow-up turn of the message only when it carries a wake-up (`<task-notification>`) naming one of those ids; other turns are skipped and their skills are never credited. A call that already ended and notifies again (woken anew, e.g. by `SendMessage` from another message) is not a wake-up of the message: a turn with only such notifications is skipped, and one that mixes them with a still-pending call of the message gives up (stays 「已指定」). A skipped turn (another input's) that sends one of the message's still-running calls more work (`SendMessage` to its task-id) also gives up, since that call's later rounds may be the other input's work. When every call has ended (its final wake-up) and those turns ended, the message is PUT once more to the same first reply, `complete:true`, with the skills of the first and follow-up turns — only when every picked skill is among them (a subagent's own skills are not seen). No re-report — it stays 「已指定」 — when a wake-up is not `completed`, a follow-up turn also carries another task's wake-up, shares the turn with another message and uses a skill or starts work, is interrupted / has an unknown record / an unrecognized skill, starts `Monitor` / `ScheduleWakeup` / `CronCreate` / `Workflow` / `SendMessage`, more than 3 follow-up turns are needed, the session group's pointer moves to another session, or the task never wakes (Agent restart, `/clear`: expires silently after 24 h). The plugin never re-reports `complete:false`. A wake-up of the turn's own background call inside that turn is no longer taken for another input. **③:** a turn another input entered (`merged_input`, or the activity run's `merged_turn`) is now `complete:true` with 0 skills (「这次没用到」) when that is its only reason and the whole turn, read from its start, used no skill — never for a message queued into or batched behind another message's turn (Mia 12-10: such a message stays 「已指定」; with same-conversation messages merged into one turn the turn's skills go to its first replied message, see the merged-turn entry above). A merged turn left with background work has no lead in its first report; only its first message is followed, and not when another message of the unit picked a skill it did not pick (`merged_picks`) (the skills it used after the insertion count for it), an inserted message never is. A same-conversation message queued into a later wake-up turn is not part of the first turn's unit: for the follow-up it is another input. Registrations are v3; v2 ones in flight are reported as before. A wake-up is tied to its call by the tool-use id or, when it has none (a background agent's final notification often has none), by its task-id — taken from the call's result (`agentId` / `backgroundTaskId`) or learned from an earlier notification naming both; a wake-up matching neither leaves the message 「已指定」. A background agent's mid-run notification (it stopped with background work of its own still running) does not end its call: an `Agent` / `Task` call ends only on a notification in the final format (`completed`, and its note says it stopped with no live background children — or, with no note, its summary says it finished); any other wording, including wording the plugin does not recognize, counts as not finished and the message stays 「已指定」 until the final one. cws-core and the page are unchanged. Tests: `src/lib/activity/skills-used.followup.test.js`, `src/lib/skill-usage-reporter.followup.test.js`.
- **A new OpenMax session group starts with the conversation's model (conv-model-at-creation plan v0.4 §5.2; #382).** On a multi-session zylos-core 1.0.5 or later (`POST /api/groups/:id/actions/start {model, effort}`, zylos-core #1825), before c4-receive hands a message to a session group this process has not seen yet, the bridge asks the local Dashboard whether the group exists (`GET /api/groups/<ns>%3A<G>`, where `<ns>` is the namespace Core assigned to openmax, asked from Core as in #387/#389, `openmax` only when Core cannot answer). 200: remembered, nothing else. 404 (a new DM / group / platform topic): it reads the conversation's launch model from cws-core (the Agent's own `GET /api/v1/agents/{self}/conversations/{C}/model-config`, field `launch: {model_id, reason_effort}`, 2.5s; for a topic C is the topic itself) and, when there is one, starts the group with it; `accepted` / `already_running` count as started. Then the message is delivered as before. Nothing else changes: no launch model → started as today with the default; `no_capacity`, a rejection, an unknown result, a cws-core timeout / 5xx or any Dashboard error → delivered as today, and the next message for that group within 10 minutes reads the launch model again and, if the group still runs the default model (no model of any kind is set for it, so a local `zylos group model set` or a not-yet-confirmed Workspace switch is never overwritten), saves it with `PUT /api/groups/:id/config {kind:"model", runtime, model, effort, confirmed:false}`. Unconfirmed on purpose (owner decision): a running group is never restarted for this. Core stores the pair at once for a stopped group (its next start uses it) and refuses a running one with 409 `CONFIRMATION_REQUIRED`, storing nothing; the group then stays queued and later messages try again (at most once a minute, for up to 24 hours) until Core has released the idle group. When the group config already reports the group running, the write is skipped. A passing failure (cws-core timeout / 5xx, Dashboard error, a `RESULT_UNKNOWN` write) keeps the group queued the same way; a second message arriving while a repair is in progress waits for it. Until the write lands the session runs the default model while cws-core shows the launch model; after 24 hours the plugin gives up with a warning, and the queue is in memory only, so a plugin restart drops it. A message is never held back or dropped: the whole step is capped at 20s and any error only logs. Concurrent messages for one new group share one check. Not changed: single-session Cores, Cores below 1.0.5, `openmax:sub-<S>` app sub-conversations (Workflows; owner decision Q9), and a message rerouted to a declared delivery group (#372, e.g. `svc-wf-butler`), which is shared by many conversations. Dashboard auth: a second auto-provisioned key `openmax-groups` scoped `groups.read,groups.control,groups.settings`, saved at `groupLaunch.dashboardApiKey`; the existing `openmax-metrics` read key is untouched. A key without those permissions (403), a Dashboard without the start route (404 / 405) or a sandboxed plugin (the sandbox gateway passes only GET) turn the step off or make it fall back, with a warning. Needs cws-core with the `launch` field (conv-model-at-creation); with an older cws-core no launch model is returned and groups start as today. New `src/lib/group-launch.js`; `createDashboardClient` gains `request(port, method, path, {body})` and `keyName` / `keyScope` / `persistKey` / `purpose` / `configKey` options. Tests: `src/lib/group-launch.test.js`, `src/lib/dashboard-client.test.js`. Owner session notices (#386) take the same step (#401): `notifyOwnerSession` forwards through `forwardToC4` with the same `prepareGroup` step as ordinary inbound messages, and records the owner DM's organization first (as inbound messages do) so the step also finds the conversation's model on a multi-organization Agent.

### Changed

- **Creating or submitting experts and skills works only in OpenMax.** Feishu, Lark, WeCom and Telegram messages reach the Agent with the sender's display name only, no sender id, so the owner cannot be told apart there. The built-in `expert-builder` and `skill-builder` now refuse such a request on any channel other than `openmax` (judged by the channel in the message's `reply via` line), owner or not, with 「创建和提交专家、技能请到 OpenMax 里私聊我。」 / "Please message me privately in OpenMax to create or submit experts and skills." The old "other channels: the runtime's recorded owner" rule is removed.
- **`<sender-context>` in groups and topics too.** The bridge now writes the sender's member id (from the server frame) above `<current-message>` in group conversations and their topics, not only in DMs. The built-in creation skills use it: only the Agent's owner can create or submit an expert / skill in a DM, group or topic, and only the owner's 「确认提交」 counts; anyone else gets one fixed sentence. A group message without the line (older plugin) gets "ask in a DM".
- **Agent market CLI output now matches design v1.3 §2.1/§3.1 (user-visible contract change).** `node src/cli/market.js` always prints JSON: on success JSON on stdout and exit 0; on error one object `{"ok":false,"error":"<code>","message"}` on stderr and exit 1, and progress lines go to stderr. The exit-code table of 2.41.0-beta.1 (2 usage, 3 refused, 4 busy, 5 market check unavailable, 78 config) is replaced by the error codes `usage`, `refused`, `busy`, `market_check_unavailable`, `config`, `failed`, `interrupted`, `mode_off`, `guard_tripped` (or a more specific code from the market). `sync`, `rollback`, `enable`, `disable` and `uninstall` return `{"ok":true,"message"}` with the same message text as before (e.g. "poll round finished"). `"json": true` is still accepted but no longer needed. The module process exit codes seen by comm-bridge (78 configuration error or `market.mode: "off"`, 75 standalone client present) and the supervisor behaviour are unchanged. The module's start log line now reads `openmax market module <version> starting`.
- **`kb.page_comments` prints each comment's replies (OPENM-1798).** Every comment now also carries `edited_at` (`null` when never edited), `reply_count` and `replies` (oldest first, as the server lists them), each reply with `id`, `comment_id`, `author {id, type, name, left}` (the same mapping as comments: no avatar or owner), `body`, `created_at` and `edited_at`. `total`, paging and `limit` cover top-level comments only (replies are not counted; each comment carries all of its replies); `total` stays top-level only and is not added per comment. An older server without these fields keeps working: `replies: []`, `reply_count: 0`, `edited_at: null`; `reply_count` is never printed below the number of replies. `references/kb-operations.md` no longer says Agents cannot post comments: Agents can reply under a person's comment and edit or delete their own replies, but cannot start a top-level comment. The `SKILL.md` index row for `kb-operations.md` now reads "read, reply to or act on KB page comments" instead of "read or act on KB page comments (read-only)" (body 25,998 → 25,996 characters; a routing trigger, the detail is in the reference). Tests: `src/cli/kb.page-comments.test.js`, `src/lib/kb-page-comments-reference.test.js`.
- **Connector write confirmation: only the Agent's owner can change the switch, in either direction (OPENM-1669, cws-connect#38).** `conn.confirm_config {action:"set"}` now runs the Agent-owner check for every change — turning it on, widening the scope, anything → `"all"`, turning it off, narrowing, swapping — with the same rule as loosening had: the source message `{conversationId, messageId}` must be readable in this org, not recalled, at most 30 minutes old, and sent by this Agent's owner as cws-core records it (billing-gate `checkInitiator`, requirement `agent_owner`). An external-IM initiator is refused (`external_channel_refused`, external reply), a missing source message is refused (`missing_initiator`), a lookup that cannot be made is refused (`verification_unavailable`, unchanged reply); a refusal writes nothing, returns `{allowed:false, reason, loosening, reply, instruction}` and is audited `denied`. On success the requester stored in `requested_by` / `requested_by_member_id`, returned in `changed_by` / `changed_by_member_id` and named in `notice` is only the verified owner; self-declared requester names are no longer used: `requestedBy` / `requesterMemberId` are dropped from the documented `set` params and the help (a caller that still sends them is not refused; the values are ignored). Allowed changes are audited with reason `verified_agent_owner` (the `tightening_no_check` reason is gone); the `loosening` classification stays in the result and the audit line for information. The on-disk re-read guard is kept (a change classified as tightening that would loosen the value now on disk is refused with 409). New reply texts: 「只有这个 Agent 的主人可以修改连接器写操作确认设置，设置没有改动。」 / "Only this Agent's owner can change the connector write confirmation setting. Nothing was changed." and 「修改连接器写操作确认设置需要这个 Agent 的主人在 Workspace 里提出，设置没有改动。」 / "Changing the connector write confirmation setting must be asked by this Agent's owner in Workspace. Nothing was changed." `get` stays open to anyone. `references/conn-operations.md`, `references/conn-guardrails.md` (R-301 rewording declared in `docs/skill-design/skill-slim-868-reworded.json`, map regenerated) and the `conn.js` help are updated; `SKILL.md` is unchanged. Why: the owner decided (2026-12-09) that the switch is core Agent config, which supersedes the OPENM-1239 design v1.4 rule that tightening was open to anyone; it also removes the case where a non-owner turned it on and the notice named nobody. A plugin-layer guardrail, not a hard security boundary. Acceptance impact: testers who are not the Agent's owner can no longer turn the switch on themselves; the owner has to ask in Workspace. Tests: `src/cli/conn.confirm-config.test.js`, `src/cli/conn.confirm-config.fresh.test.js`, `src/cli/conn.confirm-gate.test.js`.
- **Connector write-confirmation cards no longer have a 30-minute tap deadline (OPENM-1668, plan v0.3; #405).** A web confirmation card (`connector.write_confirm`) can be answered for as long as the platform keeps it clickable (30 days): the `expired` tap check, the 60-second expiry scan (`write-confirm-expiry`, `scanExpiredConfirmCards`, `expiredCardNotice`) and the 「已取消（30 分钟内未确认）」 notice are removed. `conn.confirm_prepare` now stores each gated action's params on this host by digest, in one place only: `runtime/confirm-params.json` (mode 0600, compact JSON, lock + atomic write, new `src/lib/confirm-params.js`) — never on the card, whose text lands in c4.db, and not in `pending-questions.json` (the card record keeps only the digests and references the entries; `comm.pending` / `comm.answered` never show params). `pending-questions.json` is now written 0600 as well. Retention follows the cards: an entry is deleted on a later prepare or card send once no card still in use references it (the set of cards in use is read under the pending-questions lock, so a card another session records at the same moment keeps its params), and at most 30 days after the card was recorded; an entry prepared for a card never sent is cleared on the next write after 1 hour. Over 64 KB for one action, or 256 KB for one card → 413 `PARAMS_TOO_LARGE` and no card (split into smaller batches). Credential-looking params are not stored (`params_not_stored` + `warning`) and are re-supplied by the Agent as before: key names whose last part names a credential (token, secret, password / pwd / pass, passphrase, auth, authorization, cookie, credential, jwt, signature, hmac, pin, otp, `sessionid`, `api_key` / `client_key` / `AccountKey`-style keys …; camelCase, separators and full-width letters ignored) with a value other than empty / true / false / null — only the exact Lark / Feishu resource-token keys (`app_token`, `obj_token`, `page_token`, `next_page_token`, `file_token`, `folder_token`, `node_token`, `wiki_token`, `doc_token`, `sheet_token`, `spreadsheet_token`, … and their plurals), pagination cursors (`sync_token`, `continuation_token`) and token counts (`max_tokens`, `input_tokens`, `max_output_tokens`, `budget_tokens`, …) are data among keys ending in token (`slack_app_token`, `upload_token` are credentials), and `session_id`, `auth_required`, `signing_date`, `coauthor` are data and stored; `{name|key|header, value|content}` pairs (a `content` only when it is one word, not body text — except for Authorization / Proxy-Authorization / Cookie / Set-Cookie, whose values have spaces) and `[name, value]` header tuples with such a name; string values flagged by the existing secret detectors, now shared (`text-redact.js` `containsSecretText`, `activity/privacy.js` `containsSecretShape`: inline Authorization / Cookie headers, Bearer / Basic, JWTs, PEM keys, GitHub / GitLab / Slack / `sk-` / `AIza` / AWS `AKIA…` tokens, `password=` and other secret `key=value`, URLs with `user:password@` or secret query parameters), plus Stripe `sk_live_…`, Slack `xapp-…`, Azure `AccountKey=` and a value that is only `Bearer|Basic|Token|Digest <credential-looking word>`; JSON or base64-encoded text inside strings; and anything nested deeper than 20 levels. The check is linear in the size of the params, key names included (combining marks are dropped before NFKC folding; a 256 KB card in milliseconds). After the requester's confirm is recorded, the receipt the Agent sees ends with one line naming the new `conn.confirm_actions {card}`, which returns each action's app / action / connection / summary / original params, the send and tap times and a `stale` flag. A card tapped more than 30 minutes after it was sent is stale: its actions are not released (`stale_reconfirm_required`), and the Agent re-asks with `conn.confirm_prepare {reconfirmOf}` (only for such a stale confirm that is not used up; passed actions must carry the original digests) — the same actions and digests on a re-confirmation card 「这张卡发出已超过 30 分钟（发出时间 X），是否仍按以下内容执行？」 with 继续执行 / 取消 (the card shape check accepts these options); no state is read (owner decision A). The 30-minute execution window after a tap is unchanged. Retention: confirmation card records are dropped 30 days after they were sent and counted on their own (cap 200: cards no longer in use — used, stopped, cancelled, execution window over — go first, then the oldest); other pending questions keep their cap of 50. A dropped card tapped later is `card_not_found`. Unchanged: external-IM text confirmations (30 minutes), and cards sent by an older plugin (no stored params: the Agent re-supplies identical params). Docs: `references/conn-guardrails.md`, `references/conn-operations.md`. Tests: `src/lib/confirm-params.test.js`, `src/lib/connector-confirm.test.js`, `src/cli/conn.confirm-gate.test.js`.

### Fixed

- **Session groups whose restart failed are restarted again after a template switch (cws-marketplace #139).** On zylos-core 1.x (multi-session) a template write or removal restarts each running session group whose session predates it, through the Dashboard, so its next session loads the template. A restart that failed or was not accepted (`failed`, `rejected`, `not_submitted`, `unknown`, `stale_target`, `identity_unavailable`) was never tried again, a Dashboard that could not be used (no key, key refused, not reachable) ended the whole write event, and the events were kept in memory only, so a module restart lost them: such a group kept running without the new template until its session happened to restart. Now a restart that is not `accepted` or `already_stopped` is tried again after 1, 2, 5, 10 and 30 minutes, at most 6 restarts per group and write event and none later than 24 h after the first; the group's outcome is then `given_up` (kept in state 24 h, with the status alert `group_restart_given_up`, logged as a warning at most once a day and cleared once no saved event holds a given-up outcome). Each restart records the run and session it was sent to (`target`); a group that runs another run or session when its retry is due (or when another write event comes to it) after a restart was sent to it since the write is not restarted again (`renewed`): its session started after the write, even when the restart was answered `unknown` or `stale_target` and the new session wrote no marker. Waiting for a busy group or for the Dashboard is not an attempt: while the Dashboard cannot be used the event keeps its groups (and an event whose running groups could not be listed is listed again) and they are checked again at the next check once it can. A running list that fails for another reason (HTTP 5xx, 404, an unreadable answer) is read again at most once per check for all events, and given up 24 h after the event started (`list_given_up_at`, same alert). The events are saved in the state document `group_activation.json` (per event `list_given_up_at`; per group: `outcome`, `done`, `attempts`, `first_at`, `last_at`, `last_outcome`, `next_at`, `given_up_at`, `target` {`run_id`, `session_id`, `seen_at`}) and resumed when the module starts, keeping each retry's `next_at`; a restart that was accepted before the module restarted still counts as pending (5 min), so it is not repeated. A restart is saved only once its answer is in: if the module stops between sending a restart and saving it, that restart can be sent once more after the module starts. An unreadable `group_activation.json` is moved to `corrupt/` with the alert `corrupt:group_activation`. The starter-message hold is unchanged (in memory; sent at once while the Dashboard cannot be used). Tests: `src/market/group-activation.test.js` (#139 ×24; the tests that asserted "not tried again" now assert the retry).
- **Reinstalling the same skill version after uninstalling openmax works again (cws-marketplace #155).** pre-uninstall moved market skills into quarantine but left their install records (`installs.json`, state `enabled`, same `version_no`), so after reinstalling openmax the market's install of the same version was refused as `INSTALL_TARGET_CONFLICT` / `not_higher` ("conflicts with content already on the Agent"). pre-uninstall now also moves disabled copies (`market/disabled/market--<slug>`) into quarantine and drops every install record whose copy is no longer in the skills directory or the disabled area; the dropped records are kept as they were in `market/uninstalled/installs-<time>.json` (outside `quarantine/`, so nothing reads them as a skill or template). A skill left in place (e.g. it could not be moved) keeps its record. Templates were not affected (their quarantine leaves no directory behind, so a re-hire is not refused). Tests: `src/market/uninstall.test.js` (#155 ×2), `src/market/skills-manage.test.js` (same version installs again after the copy is gone).
- **Local market write commands are refused while the market module is off (#359 review, acceptance case B-04).** `sync`, `rollback`, `enable`, `disable` and `uninstall` took the state lock and ran a poll round locally without checking `market.mode` or the standalone-client guard, so a second writer could run beside the standalone `om-marketplace-client`. They are now refused with error `mode_off` (`market.mode: "off"`) or `guard_tripped` (live guard check: the standalone client is installed, running or holds its lock); nothing is written. Read-only commands (`status`, `search`, `submissions`, `install-requests`, `install-permission`) and the Agent Market commands, which only call the market API, are not affected.
- **The standalone-client guard fails closed (#359 review).** A guard check that throws no longer lets things through. The module treats it as a tripped guard: reason `guard_check_failed` is recorded in `guard.json`, the module exits 75 and the 10-minute re-check starts it once the check runs. Local write commands are refused with `guard_tripped` ("guard check could not run: …"). A check that skipped a part (pm2 unavailable) is now visible: `status` shows `guard check: DEGRADED … <check> skipped (<error>)` and `status --json` has `guard_skipped`. `guard_check_failed` is added to the troubleshooting codes in `references/market-operations.md`.
- **Ctrl-C on a market write command behaves the same in both paths; error JSON is one line (#359 review).** Whether `sync`, `rollback`, `enable`, `disable` or `uninstall` runs locally or waits for the running module, an interrupt now gives one `{"ok":false,"error":"interrupted","message"}` on stderr and exit 130 for Ctrl-C / SIGINT or 143 (128+15) for SIGTERM, the first signal deciding (before: waiting printed only "request withdrawn" and exited 130, a local run gave `interrupted` with exit 1). The message says what happened: the current step finished first, stopped before it finished (second Ctrl-C), the request was withdrawn, or the module already started it. Error JSON on stderr from `node src/cli/market.js` is now a single line (success JSON on stdout stays indented), and `help` lists `interrupted` among the error codes. The Agent Market commands (search, submissions, submit-*, install requests), which used to die from the default signal with no JSON, now give the same `interrupted` error, with exit 130 on Ctrl-C and 143 on SIGTERM, from one top-level handler in `src/cli/market.js`: reads say "interrupted"; writes (`submit-skill`, `submit-template`, `request-install`, `confirm-install`, `decline-install`) say the outcome is unknown and point to `submissions` / `install-requests`.
- **The market module starts on a fresh self-hosted install once the member id is known (#359 R1 P2).** Without `COCO_MEMBER_ID`, `orgs.<org>.self.member_id` stays empty until the first org-scoped token exchange writes it back from the JWT. The module started before that, exited with configuration error 78 (`openmax config is missing: orgs.<org>.self.member_id`) and was never restarted, so install requests were not picked up even after the Agent was set up. `src/lib/token.js` now notifies listeners (`onMemberIdWriteBack`) when it fills an empty `self.member_id`; comm-bridge then calls the supervisor's new `retryConfig()`, which starts the module again if it is down with a configuration error, or, if a child is still running on the old config, restarts it once on its next exit 78. Other configuration errors still stay down. Tests: `src/lib/market-supervisor.test.js` (retryConfig ×3), `src/lib/token.member-id-writeback.test.js`. The same happens when another process (e.g. the CLI) does the first exchange: comm-bridge's config-file watcher sees a non-empty `self.member_id` on an enabled org and starts the module again, without a pm2 restart (#359 R2 P3-1). As a result, while the module is stopped with 78, any `config.json` write after which an enabled org has a non-empty `self.member_id` starts it once, so fixing the config or setting `market.mode` back to `auto` no longer needs a pm2 restart (`references/market-operations.md` updated, #359 R3).
- **comm-bridge shutdown finishes within pm2 `kill_timeout`.** Cleanup on SIGTERM/SIGINT (reaction removal and similar HTTP calls) is capped at 4.5 s, so the process exits inside pm2's 5 s `kill_timeout` instead of being killed mid-cleanup. The market child is stopped with SIGTERM → 3 s → SIGKILL. (The module process's own exit is unchanged: it exits 0 after a SIGTERM / SIGINT shutdown; 130 / 143 are only the market CLI's exit codes.)
- **Codex registers HTTP MCP connectors with request headers (#406, #404).** Headers are saved in the new server's private Codex configuration after CLI registration and verified through CLI readback. A failed write or verification triggers removal of the incomplete entry. Existing connections need a credential refresh or re-authorization to register.
- **Connection re-authorization DMs reach the owner again (#401).** `POST /conversations/dm` answers `{conversation: {id, …}, created}`, but the re-authorization DM (since 2.14.3) read a flat `id`, found none, and was not sent (`no-conversation`; it has no Origin fallback). It now reads `conversation.id` (a flat `id` is still accepted), as `comm.create_dm` and auto-upgrade already do; the new owner session notices (#386) use the same lookup.
- **Topic titles may be up to 30 characters, the platform's limit (#391, OPENM-1820).** `comm.set_topic_title` refused a title over 20 characters locally, while the platform accepts 30 (cws-core `topicTitleMaxRunes = 30`, cws-fe `TOPIC_TITLE_MAX_LENGTH = 30`), so an Agent could not set a title of the length a person can type. The local limit is now 30, still counted in Unicode code points after trimming, the same way cws-core counts runes (an emoji outside the BMP is one character, not two UTF-16 units). `references/comm-operations.md` (command row, "The title" and the abbreviation rule) and the CLI help say 30. The line on `display_title` (the first 20 characters of the root message) is unchanged: cws-comm still cuts that preview at 20 runes (`TopicTitleMaxRunes = 20`). Tests: `src/cli/comm.topic-title.test.js` (CJK, emoji and mixed titles at 30 and 31 code points), `src/lib/topic-title-reference.test.js`; the reworded migrated line is updated in `docs/skill-design/skill-slim-868-reworded.json` and the rule map regenerated.
- **Session group names come from Core instead of a hard-coded `openmax:` prefix (#387).** Agent-DM notices (dm-unseen) ask Core for the full group (`c4-db.js namespace ensure` once, then `session-group`), and in a component sandbox control notices are allowed for the namespace Core assigned. Core can bind a different namespace (`openmax-2`, ...); notices then reach the right group instead of the wrong one or being dropped. The lookup works on the host with any zylos-core 1.x and in a sandbox with zylos-core 1.1.0+; when Core cannot answer, the `openmax` prefix is used as before.
- **Market: the DM session group of a starter message is also named by Core (#390).** `dmGroupId` in `src/market/group-activation.js` built `openmax:dm-<conversation>` itself. With a namespace other than `openmax`, a running DM group was taken as not running and its template marker was never found, so the starter message went out at once, before the session had the new template, and without an alert. It now asks Core through the same helper (`fullGroup`), with the same `openmax` fallback.
- **Sandbox channel status reports accept an empty channel list and channels without a status (#383).** Inside a component sandbox the channel liveness reporter read the Dashboard channel snapshot and dropped it when a channel status was `null` or when no channel was installed, so no liveness report went out. A `null` status now counts as offline, and an empty channel list from the Dashboard is reported with every channel offline; outside a sandbox an empty `pm2 jlist` is still treated as unknown and nothing is reported. The comment on the C4 receive timeout now states the 45 s value in use.
- **Upgrading with the standalone `om-marketplace-client` still installed no longer holds back the built-in market setup (cws-marketplace #158).** The upgrade hook used to skip everything while the standalone client was present, including the built-in skills `expert-builder` and `skill-builder`. After the client was removed, the module's guard re-check started the module, but nothing finished the skipped setup until someone ran `node hooks/lib/market-setup.js` or upgraded openmax again; restarting `zylos-openmax` did not do it. Now the built-in skills are installed either way; only the template shard declarations and the Dashboard API key wait, recorded in `~/zylos/components/openmax/market/setup-pending.json`. The hook says the standalone client is superseded and what to remove: `zylos remove om-marketplace-client` (owner's OK) while it is installed, `pm2 delete zylos-om-marketplace-client` for a leftover pm2 process. Once it is gone, the module finishes the deferred setup when it next starts: at the supervisor's next guard re-check, within about 10 minutes, or at once after `pm2 restart zylos-openmax`. The file is removed only when both the shard declarations and the Dashboard key were set up; otherwise it stays and the next module start tries again. The standalone client is not removed automatically.

## [2.40.301] - 2026-12-10

### Summary

- 合入上游 2.40.3 及 20 个新提交；保留 fork 的自动升级来源与标签回退、定时任务清单默认关闭、沙箱适配和既有 fork 文档改动。
- fork 版本按上游 2.40.3 加两位序号发布为 2.40.301。

## [2.40.3] - 2026-12-09

### Summary

- **Direct actions check input_schema `enum` values (#369)** and **send `{}` for a JSON POST / PUT / PATCH with no body param (#370).** An out-of-enum value is refused before anything is sent; note that a query value whose enum lists only `"true"` / `"20"` (or only `true` / `20`) now refuses the other form.
- **`kb.search_files` finds KB files by name (#366, OPENM-1414).** Needs a cws-core with `GET /api/v1/search/files`.
- **An Agent titles a topic only once, when it has no title yet (#371).**
- **Computer Use: an unpair started on the device is reported to Workspace (#363).**
- **Docs:** skill authoring rules for contributors (#358).
- No configuration change is required for upgrading. Merged since 2.40.2: #358, #363, #366, #369, #370, #371. The Agent Market line (2.41.0-beta.x) is not in this release.

### Added

- **Direct actions: input_schema `enum` values are enforced.** New `validateEnums()` in `src/lib/direct-exec.js` refuses (HTTP 400, before any prefetch, file read or send) a param whose value is not in the `enum` its input_schema property declares, top-level and for the items of a top-level array property with `items.enum`. Unlike `validateParams` it parses the catalog's schema TEXT, so it applies to every direct action, including legacy actions without `request_spec` (for which `validateParams` has always been a no-op). Runs in `invokeDirect` and for each batch item. Absent / null values, properties without an enum and empty enums are not checked; required / type checks are unchanged. Why: a managed catalog that splits one platform API into a safe action and a dangerous one (shopee_ads `edit_manual_product_ads` without stop / delete vs `[IRREVERSIBLE]` `stop_or_delete_manual_product_ads`) relied on the enum, but a stop / delete passed to the safe action went out unchecked and without the forced confirmation (cws-connect !297 review). Note: a query param's value used to be sent as `String(v)`, so `true` / `20` and `"true"` / `"20"` were interchangeable; when an enum lists only one form, the other is now refused with a message naming the allowed values (affects e.g. shopee_ads `enhanced_cpc`, amazon_ads `validPaymentMethodFilter`, two TikTok affiliate `page_size` query params). The confirmation gate still runs before this check, so an out-of-enum write may be confirmed and then refused. `references/conn-operations.md` (Action-def schema semantics) documents it. Tests: `src/lib/direct-exec.test.js` (EN ×4), `src/lib/direct-exec.request-spec.test.js` (batch item enum, request_spec action enum).
- **Find KB files by name: `kb.search_files` (OPENM-1414).** `{query|q, kbId?, limit?, offset?}` → `GET /api/v1/search/files?query=&kb_id=&limit=&offset=` (cws-core; needs a cws-core with that route). Matches a case-insensitive part of the file name, in one knowledge base or every one the Agent can see, and returns only files it would see in the KB tree; output is `{data, pagination: {limit, offset, has_more}, truncated}` (no total: `has_more` says another page follows, `truncated` says the search stopped early, so narrow the query or set `kbId`; `limit` 1–100, `offset` 0–1000), each hit with `node_id` / `kb_id` / `name` / `path` / `file` for `kb.file_download` / `kb.file_preview` / `kb.node_get`. An empty query is refused before sending (400). `kb.search` and `comm.search` are unchanged. `references/kb-operations.md` documents it and now lists only the `kb.search` parameters the CLI sends (`query`, `kbId`, `limit`, `offset`, `sort`; no `folderId` / `format` / `sync`); `references/as-operations.md` points to it. Tests: `src/cli/kb.search-files.test.js`, `src/lib/kb-search-files-reference.test.js`, `src/cli/cli-org-scoping.test.js`.

### Changed

- **Topic titles: an Agent titles a topic only once, and only when it has no title yet.** Agents used to retitle a topic whenever the discussion clearly turned to another subject, and every Agent replying in a topic set its own title, so a topic people knew by name got renamed without anyone asking. `references/comm-operations.md` ("Topic titles: when to set one") now says: after its first reply in a topic the Agent reads the topic with `comm.get_conversation` (fields at the top level of the printed object) and sets a title only when `title_set_by` is absent (no Agent or person has set one); it also sets none when the topic list already shows the whole root message (`display_title` equals `root_message.preview`) and it reads like a subject name; if the read fails it skips and checks again at its next reply; it never retitles on its own when the discussion moves on or another Agent titled the topic; the only exception is an explicit request in the topic ("rename this topic to X", abbreviated past 20 characters) or a title rule the group's owner gave it. Title requirements (at most 20 characters, the conversation's language, covering the whole topic) and the error-code handling are unchanged; after a failed call the next chance is the next reply while the topic still has no title. The `SKILL.md` line now reads "Title an untitled topic once, silently; retitle only if asked" (body 25,994 → 25,998 characters). The Comm-Specific Notes no longer claim the CLI leaves the `{data, ...}` envelope in place: a single record is printed as the object itself. Skill text only: the platform does not yet refuse an Agent overwriting another Agent's title, and two Agents replying first at the same moment may both set one. Tests: `src/lib/topic-title-reference.test.js`; the two reworded migrated lines are declared in `docs/skill-design/skill-slim-868-reworded.json`.
- **Skill authoring rules for contributors (docs only).** `docs/skill-design/skill-authoring-rules.md`, linked from `CLAUDE.md`: a new or changed behavior is described in the reference that owns its topic, never in `SKILL.md`; the core only gains a hard rule, a routing trigger or a classification / intake / automation-route change, one short line each; the 26,000-character body budget (now nearly full) is not raised without the owner's approval; what a new reference needs depends on its kind (a behavior reference split out of `SKILL.md`: four-part header, index row, 🔴 read trigger, `SPLIT` entry; a service operation guide: its bold header and index name; a sub-document: the parent's link and its index name), and index rows and read triggers count against the budget; a PR that changes the `SKILL.md` body states its size before/after. No runtime change.

### Fixed

- **Computer Use: an unpair started on the device reaches Workspace (#363).** After org bootstrap the Agent reads the unpair reports the local Computer Remote kept (`GET …/unpair-reports`, paged by 50) and reports each to cws-core (`POST …/device-unpaired` with `request_id` / `device_id`) under the matching org, then acknowledges it to Remote. A Workspace without the route (404) leaves the report for a later run; a `409 COMPUTER_USE_OPERATION_SUPERSEDED` answer also acknowledges it. A Remote without the endpoint (404) or not running is skipped. Tests: `src/lib/computer-remote-connector.test.js`, `src/lib/computer-remote-unpair-startup.test.js`.

- **Direct mode: a JSON POST / PUT / PATCH with no body param sends `{}`.** When an action declares `Content-Type: application/json` (any `…+json` type, any parameters) in its headers and the call has no body param (every body field optional, or none), `assembleRequest` now sends an empty JSON object instead of no body. Shopee rejects the bodyless request with HTTP 400 error_param "Invalid param type" and accepts `{}`; this was found in INT acceptance of cws-connect !297 (shopee_ams `remove_all_products_open_campaign_setting` / `edit_all_products_open_campaign_setting`, request_id e3e3e7f3620de2d2fdd5ca3fdd53be00). Blast radius (managed seed at cws-connect main 82d9acc, 24 POST actions declare a JSON Content-Type): shopee_ams edit_all / remove_all (the target), shopee_ads `list_gms_user_deleted_item`, 16 TikTok Shop / TikTok Shop Affiliate actions (signed: the signature now covers the `{}` that is sent, e.g. `approve_cancellation` always sends `{}`), and Amazon Ads `sp/list_campaigns` / `list_ad_groups` / `list_keywords` / `list_targets` / `reporting/create_report` when called with no body field. cws-connect's proxy path sends `{}` for every JSON POST / PUT / PATCH with empty params (declared header or not); direct mode does it only when the action declares a JSON Content-Type. Unchanged: actions without a declared JSON Content-Type, DELETE, `encoding` `none` / `form`, GET, and calls with body params. Tests: `src/lib/direct-exec.test.js` (JB ×3).

## [2.40.202] - 2026-12-08

### Changed

- Release version metadata only; no runtime changes.

## [2.40.201] - 2026-12-05

### Summary

- 合入上游 v2.40.2；保留 fork 补丁：stdin 回复契约移入 `references/reply-cards.md`、fork 升级源、定时任务清单默认关闭。

### Changed

- Release version metadata only; `SKILL.md`正文预算不变。

## [2.40.2] - 2026-12-04

### Summary

- **First published release with the 2.40.1 changes.** 2.40.1 (#333 irreversible actions always confirm, #345 `kb.page_comments`) was set on main but never tagged or released; instances that installed main at 2.40.1 would treat a v2.40.1 tag as "already up to date" and never get the fixes below, so this release is 2.40.2. Upgrading from 2.40.0 gets everything in [2.40.1] plus this section.
- **Connector write confirmation (#349, #351, #346).** In a group only the requester can answer the write-confirmation card (OPENM-1667); the "switch changed" notice no longer says 「未注明 / unspecified」 when tightening (OPENM-1239); read-only POST queries marked `[READ-ONLY]` in the catalog no longer pop a confirmation card (#903).
- **CLI stdout is JSON only again (#350):** `[token]` log lines go to stderr.
- **SKILL.md is now a short core; the details are read on demand (#340, #868).** Every OpenMax message loads the skill, so its length was paid on every turn. SKILL.md now holds only what every turn needs (how to sort a request, new-Issue intake, automation routes, the hard rules) and points to `references/` files, each with a plain "read X before Y" trigger; the moved text is copied word for word. No rule was removed or reworded: a rule map assigns each of the old body's 696 rule lines to the file that now holds it, and a test fails if any of them goes missing. An Agent now reads about 81% less per turn (a whole skill load ≈37.8K → ≈7.1K tokens). When the skill loads is unchanged (the description is byte-identical).
- **Docs (#348):** cards must never replace the user's numbers in tables and charts.
- **Mentions must be visible in the text (#354).** A message that notifies someone through `mentions` must also show them as `@name` in the text (`@所有人` for everyone); otherwise it is refused with `mention_not_in_text` and nothing is sent, so nobody is pinged without seeing why. Messages without mentions are unchanged.
- No configuration change is required for upgrading. Merged since 2.40.1 was set: #340, #346, #348, #349, #350, #351, #354.
- **Upgrade notes for this release.** (a) #354 was not smoke-tested on INT; it is covered by unit and CLI tests and code review. If a send fails with `mention_not_in_text`, add the missing `@name` to the text (or remove the mention only if nobody should be notified) and report it. (b) Instances that installed 2.40.2 before #354 (main `35f3c591`, or `da994c2` / `5dc7432` on the `release/2.40.2` branch) report the same version but do not have #354; a plain `zylos upgrade` treats them as up to date, so reinstall them with `zylos upgrade openmax --branch main --yes` and check the installed commit.

### Fixed

- **In a group, only the requester can answer a connector write-confirmation card (OPENM-1667).** The `connector.write_confirm` card was a quick-reply card, which has no answerers: any member's first click settled it, the gate refused that answer (`answerer_not_asked`), the Agent sent a new card, and that one could be closed again, so the requester could never confirm (nothing ever ran by mistake). The card is now a one-question form (the existing choice form with `answerers`) whose `answerers` is the requester alone: the platform refuses anyone else's submit and shows them the card greyed out with 「仅指定作答人可操作 · <requester>」, the card stays open, no receipt reaches the Agent and nothing is resent. The requester picks 确认执行 / 取消 and submits; the bridge records the answer from the form receipt as before, and the gate, windows, digests and single use are unchanged. `conn.confirm_prepare` returns the new `card` (`askedOf`, `answerers: [requester]`, `fields: [{key:"confirm", label, required:true, allow_other:false, options:["确认执行","取消"]}]`, `meta`); a `connector.write_confirm` card sent as a quick-reply card (`options`), with other answerers, a second question, "other", `group`, or a changed key or option is refused before it is posted. In a DM `answerers` is dropped as for every form (one person to answer); a stray answer by anyone else is still never accepted. Quick-reply confirmation cards sent before the upgrade still resolve as before. `comm.answered` on the form card carries the same `receiptOutcome` / gate note as on the old card. Plugin-only: uses the form-card answerers the platform already supports. SKILL.md and `references/conn-operations.md` describe the new card. Tests: `src/lib/connector-confirm.test.js`, `src/lib/card-message.confirm.test.js`, `src/cli/conn.confirm-gate.test.js`, `src/cli/comm.ask.test.js`.
- **CLI stdout is JSON only again: `[token]` log lines go to stderr.** On a call that exchanged or refreshed the token (or auto-filled `self.member_id`, or fetched a ws-ticket), the service CLIs printed `[token] …` lines on stdout ahead of the JSON result, so a caller parsing stdout as JSON failed on exactly that call and succeeded on the retry (seen as the INT smoke `01-auth` first-call failure). They now go to stderr, as the CLI contract says (JSON on stdout, diagnostics on stderr). Only the output stream changes, not the text; for the PM2 service they move from the out log to the error log. `[rpc]` lines (opt-in `COCO_RPC_LOG` stdout echo) are unchanged. Tests: `src/cli/comm.local-time.test.js` and `src/cli/comm.dm-answerers.test.js` now require stdout to be pure JSON (they fail with the old logging).
- **Connector write confirmation: the "switch changed" notice no longer says 「未注明 / unspecified」 (OPENM-1239 acceptance).** Turning the switch on or widening it needs no check, so the asker was never looked up and the notice named a placeholder. `conn.confirm_config set` now makes the same owner lookup for a tightening too, best effort and never blocking: a verified Agent owner is named in `notice` and `requested_by`; anyone else, or a failed lookup, gets a notice that names nobody (「连接器写操作确认开关已改为：…」 / "Connector write confirmation changed to: …"). Loosening is unchanged. Tests: `src/cli/conn.confirm-config.test.js`.
- **Read-only POST queries no longer pop a write-confirmation card (acceptance #903).** With `connector_confirm` on, direct REST actions that query via POST (TikTok Shop `search_creators`, `search_products`, …) were classified as writes. A direct REST `POST` action is now a `read` (basis `rest:POST:readonly_marker`) when its catalog description starts with `[READ-ONLY]` (exact case), carries none of `[WRITE]` `[IRREVERSIBLE]` `[SENDS MESSAGE]` `[SPENDS MONEY]` `[PUBLIC]` `[SHARES DATA]` (any case, anywhere), has no `request_spec` batch / prefetch / files, and the connection's credential source is exactly `managed`. `PUT`/`PATCH`/`DELETE` stay writes. Custom connectors stay writes; `[IRREVERSIBLE]` still always needs confirmation. The connections index keeps `credentialSource` again (from cws-core's `credential_source` on the agent-connections list; additive, like `credentialMode`; not used for routing). An older index entry without it is refreshed once by `conn.invoke` / `conn.confirm_prepare` when a marked action is called; still missing (or refresh failed) → write (fail closed). Tests: `src/lib/conn-effect.test.js`, `src/lib/connector-confirm.test.js`, `src/lib/connect-store.test.js`, `src/cli/conn.confirm-gate.test.js`.

### Changed

- **A mention must be visible in the text as `@name`, or the send is refused (#354).** `mentions` is what notifies people, but readers only see the text: a review-venue reply carried an Agent's member_id in `mentions` with no visible `@`, so someone was pinged with no visible reason. `[STRUCTURED]`, `comm.send` and `[MEDIA:…]` + `[MENTIONS]` now check every mention against the text (`content.body.text` / the caption, plus `fallback_text`) before anything is sent (and, for `[MEDIA:…]`, before the upload): `{type:"member"}` needs `@<display name>` from the conversation roster (`GET /conversations/{id}/members`; case-insensitive; a name ending in a Latin letter/digit/`_` must be a whole word — `@luna.coco` does not count for `luna` — while any other name may run straight into the next text — `@小B请看`, `@张三3点开会`, `@小明PR已合并` count); `{type:"all"}` needs `@所有人` / `@everyone` / `@all` (not `@all agents`); `{type:"all_agents"}` needs `@所有Agent` / `@all agents` / `@all_agents` / `@allagents`. When a member's name cannot be read (failed roster lookup — warned on stderr — or not in the roster) the text must contain at least one `@`. A missing one fails with exit 1, `status: 400`, `code: "mention_not_in_text"`, naming every missing `@…`; nothing is posted or uploaded, and nothing is inserted into the text. The check runs after the `can_mention_all` broadcast check and before any run claim. `references/comm-operations.md` and the `comm.send` help describe the rule. Tests: `src/lib/send-body.test.js`, `scripts/send-broadcast.test.js`, `src/cli/comm.send-broadcast.test.js`, `scripts/send-media-mentions.test.js`, `scripts/send.test.js` (existing fixtures now carry the `@…`).
- **SKILL.md slimmed to a core; the details moved to references (#868, OPENM-1455).** Every OpenMax message loads the skill, so its size was paid per message. The SKILL.md body goes from ≈156.2K to ≈26.0K characters (≈52.1K → ≈8.7K tokens at chars/3; cl100k_base 36,894 → 6,188), a whole load from ≈37.8K to ≈7.1K cl100k tokens (−81%). The core keeps the classification Trigger and its example table, New-Issue Intake, the automation routes, the Iron Rule, the 🔴 / HARD RULE lines, the anchors code refers to (`Session Groups and Sending`, `Onboarding Lead`), and a pointer with its read trigger ("read X before Y") to every reference, including the threads that only see later lifecycle events (a scheduler or Lead ↔ Worker DM reads `task-lifecycle.md` before acting, and again in a new session). Moved text is copied verbatim, no rule is reworded: seven new references — `reply-cards.md` (cards, choice forms, receipts, `[STRUCTURED]`, `[MEDIA:…]`), `session-groups.md`, `conn-guardrails.md` (write confirmation, authorization replies, file params, visitors, custom connectors), `message-context.md` (`<connector-preference>` / `<wf-context>` / `<sender-context>`, `proj://` / `issue://`, anchoring, multi-org, parameter resolution), `task-lifecycle.md` (Role Model, Simple / Complex Task Flow, state machine, lifecycle guardrails, Lead ↔ Worker, Memory Triggers), `common-mistakes.md` (with API Degradation and the deleted-KB rule), `access-control.md` — and sections appended to `automation-delivery.md` ("Precedence over ordinary lifecycle"), `usage-operations.md`, `billing-operations.md`, `comm-operations.md` ("Topic titles: when to set one"), `core-operations.md` ("Frontend Links") and `onboarding-lead.md`. Cross-references in the references now name the new files. The core's write-confirmation paragraph is a shorter summary that keeps the `[IRREVERSIBLE]` rule; the full paragraph (from #333) is in `conn-guardrails.md`, and #348's "Never replace the user's numbers" card rule is in `reply-cards.md`. The frontmatter `description` is unchanged byte for byte, so whether the skill loads does not change. `docs/skill-design/skill-slim-868-rule-map.md` maps each of the 696 rule lines of the old body to the file that now holds it (`node scripts/gen-skill-rule-map.mjs` regenerates it). A deliberate rewording of a migrated rule is declared in `docs/skill-design/skill-slim-868-reworded.json` (old line hash → file and new line, with a reason) and then shows as a "reworded" map row; an undeclared change or removal still fails (steps in the script header; `scripts/gen-skill-rule-map.test.js`). Tests: `src/lib/skill-slim-coverage.test.js` (core size budget 26,000 characters, hard rules and anchors in the core, every reference named and the split ones linked, four-part headers, relative links resolve, every mapped rule still in its file, description sha256 pin); the wording tests that read moved text now read its new file and check SKILL.md links it.
- **Cards never replace the user's numbers (#348).** `references/comm-operations.md` (tables and charts; the short card rule is in `references/reply-cards.md` since #340): a table or chart shows the numbers from the user's own table, including any summary or total it already has; computed totals, ratios and shares fill only cells the user's table does not give. If the user's numbers do not agree, the original numbers are drawn unchanged and the difference is stated separately for the user to check; recomputed numbers only when the user asks for a recompute, labelled with their basis. Docs only. Tests: `src/lib/card-tables-charts-reference.test.js`.

## [2.40.1] - 2026-12-02 (not released separately; shipped in 2.40.2)

### Summary

- **Irreversible connector actions always need a confirmation (#333, OPENM-1364).** A direct-connector action marked `[IRREVERSIBLE]` in its catalog description (e.g. TikTok Shop `cancel_order`) now always goes through the write confirmation card, even with `connector_confirm` off or the connector out of scope. Ordinary writes are unchanged. Plugin-only.
- **Reading KB page comments (#345).** New read-only `kb.page_comments`. Needs the cws-core and cws-kb releases with page comments, switched on (`KB_COMMENTS_ENABLED`).
- No configuration change is required for upgrading. Merged since 2.40.0: #333, #345.

### Added

- **Reading KB page comments (batch 2: comments).** New read-only `kb.page_comments {pageId, cursor?, limit?, all?}` (`GET /api/v1/pages/{page_id}/comments`): one page of `limit` (1–200, default 50) with `next_cursor`, or `all: true` for every page of 200, up to 2000 comments (`next_cursor` stays set when more are left). Prints `{page_id, current_revision_id, total, next_cursor, comments}`; each comment carries `id`, `revision_id`, `outdated`, `author {id, type, name, left}`, `body`, `quote` (the selected text, `null` for a whole-page comment), `anchor` `{start, end}` (or `null`) and `created_at`, and nothing of the anchor internals (prefix / suffix / snapshot). The comments stay out of the `[rpc]` log lines. A server without the comments route (404 without an error code) prints its own message, `code: "KB_COMMENTS_UNSUPPORTED"` and a `hint`; 403 `KB_COMMENTS_DISABLED` gets a `hint` too: comments cannot be read there yet, the page is not missing, ask the person to paste them. `references/kb-operations.md` gains a command row and "Reading comments and revising a page from them" (what `outdated` and `quote` mean; revise with `kb.page_get saveTo` → edit the file → `kb.page_content_write {bodyFile, baseRevisionId}`; Agents cannot post comments, they answer in the chat); SKILL.md routes "look at / act on the comments on a KB page" there. `getForOrg` takes `keepEnvelope`. Needs the cws-core and cws-kb releases with page comments, switched on (`KB_COMMENTS_ENABLED`). Tests: `src/cli/kb.page-comments.test.js`, `src/lib/kb-errors.test.js`, `src/lib/client.cursor.test.js`, `src/lib/kb-page-comments-reference.test.js`.

### Changed

- **Irreversible connector actions always need the requester's confirmation (OPENM-1364).** A direct-connector action whose catalog description contains `[IRREVERSIBLE]` (the seeds' `[WRITE] [IRREVERSIBLE] …`, e.g. TikTok Shop `tiktok_shop_return/cancel_order`) now goes through the `connector_confirm` gate whatever the switch and scope say: off, missing, or on with the connector out of scope, `conn.invoke` without a valid `confirmation` answers 403 `confirmation_required` with `irreversible: true` and sends nothing; `conn.confirm_prepare` marks it `irreversible: true, needs_confirmation: true` and returns the card (or the external-IM record). `conn.confirm_config` only changes the switch and scope, so turning it off or narrowing it cannot turn this off. A batch action (`request_spec.batch`) is gated as a whole when any item of the call resolves (same catalog, exact `toolkit/action`, as the batch sender) to an `[IRREVERSIBLE]` action; an unresolvable item is refused by the batch sender (400, nothing sent) anyway. Likewise an action whose `request_spec.prefetch` lists a step resolving (same catalog, exact `toolkit/action`, as the prefetch runner) to an `[IRREVERSIBLE]` action, even when the action itself is unmarked: every listed step counts, `when` ignored, since the prefetch GET is sent first. Any `[IRREVERSIBLE]` action is gated, whatever its effect classification (a `GET` included): the catalog's own word wins over the method-based guess. The catalog has no structured irreversible flag, so the description marker is the signal; proxy (Composio) actions have no catalog description and keep the switch / scope rule. Card, windows, digest, single use, external-IM path and receipt are unchanged; ordinary writes behave exactly as before. The effect log gains an `irreversible` field. `references/conn-operations.md` gains "Irreversible actions (always confirmed)"; SKILL.md says a message that only gives a reason is not a confirmation. Tests: `src/lib/connector-confirm.test.js`, `src/cli/conn.confirm-gate.test.js`.

## [2.40.0] - 2026-12-02

### Summary

- **Upstream v2.40.0 merged.** Includes the upstream changes below; fork patches from v2.39.1 are retained.
- **Tables and charts in cards (#335, #341, #343).** The Agent is taught to put GFM tables and `chart` blocks (line / bar / pie) in card bodies, with the server's limits, a total row in every table that adds up, never dropping a field on its own (wide tables are split), ratios recomputed in total rows and shares that add up to exactly 100%. A `[CARD]` without options is now a display card (`interaction_type: "display"`). Long ordinary replies are no longer cut inside a table or a fenced block. Needs the server releases that accept tables, chart blocks and display requests; until then such cards are refused by the server.
- **HTML knowledge base pages (#332).** `kb.page_create` / `kb.page_content_write` take `format: "html"` and `bodyFile`, print the page's `read_url`, and pages can be read back to a file (`saveTo`). Needs the matching cws-core and cws-kb releases.
- **Signed multipart uploads (#337).** `multipart_form` uploads now work on connections that require request signing (TikTok Shop product images); new client capability `request_signing_multipart`.
- **Work after a reply is held 60 s before it shows as its own card (#334, OPENM-1545).** Was 10 s; configurable with `activity.continuation_hold_seconds`.
- **Computer Remote (#339, #342).** Workspace pairing is reported as soon as the device authenticates instead of at the next 60 s retry (uses the Relay wait endpoint from zylos-computer-remote#13; without it the periodic retry still delivers). A missing Remote is installed from the latest official stable release; `COMPUTER_REMOTE_ENROLLMENT_VERSION` is no longer read. Needs a stable Computer Remote release after v0.1.6: until one is published (v0.1.6 is the latest stable today; the Workspace-pairing build is only a pre-release), a missing Remote is not installed automatically.
- **Connector writes (#327).** A failed write or send is reported as-is and never retried with changed inputs.
- No configuration change is required for upgrading. Merged since 2.39.0: #327, #332, #334, #335, #337, #339, #341, #342, #343.

### Added

- **Tables and charts in card bodies (#335).** SKILL.md and `references/comm-operations.md` teach GFM tables in `markdown` blocks (at most 8 columns, 20 data rows + 1 total row, 2 tables per card; `---:` for number columns, pre-formatted numbers with units in the headers, `—` for empty cells, the conclusion sentence first) and the total-row convention (last row, every non-empty cell in `**…**`, first cell non-empty, at least 2 body rows); and the `chart` block: `line` / `bar` / `pie`, at most 31 labels, 1–3 series for line / bar and exactly 1 for pie, one unit per chart (`currency` / `count` / `ratio` / `percent`), raw numbers, `null` = missing (not `0`), at most 2 charts per card and tables + charts + images at most 3, which type to pick and what to do when the server refuses a chart. No local validation is added; the server stays the only judge of these limits. The text-block hint in `card-text-markdown.js` no longer says markdown blocks reject tables. Test `src/lib/card-tables-charts-reference.test.js`.
- **Display cards (#335).** A `[CARD]` without options is a display card that needs no answer: it is posted as `interaction_type: "display"` with only `title`, `summary` and `blocks`, and nothing is recorded locally. `options`, `confirm` and `cardKind` are refused on it by name. Cards whose options all do something other than answer keep their current path. Needs server support for the display variant. Test `src/lib/card-message.test.js`.
- **File uploads on connections that require request signing (TikTok Shop product listing, plan §4).** A `multipart_form` `request_spec` action (e.g. `POST /product/202309/images/upload`: file part `data` + text part `use_case`) now runs on a connection whose credential carries `request_signing`, instead of failing with 422 `request_signing_unsupported_path`. Order: the multipart body is assembled once (the boundary is fixed), then cws-core `POST /connect/connections/{id}/sign` gets the final URL and the `Content-Type` with that boundary and **no body** (the provider's algorithm excludes a multipart body from the signature; the server accepts an empty body for `multipart/form-data` and skips its body-size cap, and the plugin's local `max_body_bytes` check does not apply either), and the URL the server returns is sent with the assembled bytes — same origin check, header merge, auth placement, no-redirect rule and audit (method + host + path + status only) as the plain signed path, now shared in `signAndSend`. An already-expired signature and a provider 401 (re-acquire once) are re-signed with the same bytes, never reassembled. Every other `request_spec` shape on a signing connection (JSON / form bodies, `multipart_related`, `media`, resumable, batch, or `multipart_form` with a prefetch) and `_download` are still refused exactly as before. New client capability **`request_signing_multipart`**: advertised in `X-Connect-Client-Capabilities` (catalog requests and Acquire), optional in `request_spec.requires` and valid only on a single `multipart_form` send, so the catalog can hide signed upload actions from older plugin builds. Connections without `request_signing` send exactly as before.
- **HTML knowledge base pages: publish, update and read back in one call.** `kb.page_create` accepts `format: "html"` (next to `markdown` / `plain_text`; cws-core validates) and prints the server's `read_url`, the page's reading link; so does `kb.page_content_write`. Both take the body from a local UTF-8 file with `bodyFile` (`-` reads stdin; a leading BOM is dropped; not together with `body`), since one command-line argument holds at most 128 KiB. `kb.page_get` takes `includeBody: true` (adds the current body exactly as stored and its `revision_id`, next to `format`) and `saveTo` (writes that body to a local file and prints `body_file` / `body_bytes`); `kb.page_content` and `kb.page_revision` take `saveTo` too. A body over 10 MiB (10,485,760 UTF-8 bytes, every format) is refused before sending; that and cws-core's 413 `KB_PAGE_CONTENT_TOO_LARGE` print `code`, `limitBytes`, `actualBytes` and a `hint`; 403 `KB_HTML_DISABLED` and a 413 without that code on a page write get a `hint` as well. `references/kb-operations.md` gains "Page formats and HTML pages" (HTML for exact layout, charts or interactivity, Markdown for pages people edit together, search and quote; the 10 MB limit; the sandbox: scripts run without network access and nothing external loads, so inline everything; share `read_url`; read back with `saveTo`), corrects the stale format values and the `kb.page_update` / `kb.page_content_write` rows (rename vs body write, `PUT`); SKILL.md points to `read_url` when sharing a page. Needs the matching cws-core and cws-kb releases for `html` and `read_url`. Tests: `src/cli/kb.html-pages.test.js`, `src/lib/kb-errors.test.js`, `src/lib/kb-html-pages-reference.test.js`.

### Changed

- **Fresh Agents install Computer Remote from the latest official stable release.** An authorized Workspace pairing can install a missing Remote through the configured Zylos GitHub upstream. The old `COMPUTER_REMOTE_ENROLLMENT_VERSION` setting is no longer read. Existing installations keep their versions. Automatic installation accepts stable `v0.x` releases after `v0.1.6`.
- **Work after a reply is held back 60 s instead of 10 s before it shows as its own card (OPENM-1545, option A2).** After the Agent replied and keeps working in the same turn (a command, memory notes…), that work opens a continuation run whose live card is held; if the turn ends unanswered while it is still held, the card is dropped and Workspace never shows a separate 「已完成 · 运行命令」 card above the reply (2.37.0). The hold was 10 s, so post-reply work of 10–60 s still left such a card; it is now 60 s. Configurable with `activity.continuation_hold_seconds` in `config.json` (default 60; 0 … 600, above 600 → 600; negative or not a number → 60; 0 shows the work live at once, as before 2.37.0; read at start, a change needs a restart). Trade-off: longer work after a reply shows its live progress up to 60 s later; a reply still carries the work's full process, work over the hold still shows live and closes done, and an interrupted turn still fails visibly. Work longer than the hold that ends unanswered still leaves a card (the frame protocol has no retraction). Plugin-only. Tests: `src/lib/activity/attribution.test.js`, `src/lib/activity/index.test.js`, `src/lib/activity/activity.integration.test.js`.
- **A failed connector write is reported as-is, never retried with changed inputs.** `references/conn-operations.md` (loaded before any `conn.invoke`) gains a paragraph after the `conn.invoke` step, and SKILL.md's connector reflex a one-line pointer to it: when a write or send (create, update, cancel, refund, ship, delete, send a message…) fails, tell the user what the provider said in plain words without changing its meaning and ask how to proceed (gate refusals follow "Gate errors"); never retry on your own with a different business choice (reason code, amount, recipient, target record, option or action), since that is a new operation the user never asked for. The fixes the file already prescribes for named errors (`CONNECT_SHOP_NOT_AUTHORIZED` cipher, declared params only, file copied into the allowed directory, `connectionId` after `needs_selection`) still apply. An identical retry only when the write certainly did not run (`sent: false`, 429, or an error row that says to retry); after a timeout, 5xx or no response, check the result or ask first, since the write may already have taken effect. `confirmation_required` goes through the write confirmation flow, and a confirmed write that fails needs a new card. Seen in TikTok Shop acceptance (OPENM-1364 S12): after a cancel failed, the Agent cancelled again with another reason on its own. Test `src/lib/conn-write-failure-reference.test.js`.
- **KB page bodies stay out of the `[rpc]` log and stdout echoes.** Page create, content write, content read, revision read, revision restore (`kb.page_restore`) and freeze (`kb.page_freeze`) hide the `body` field in the `[rpc]` request / response lines (stdout and `COCO_RPC_LOG_FILE`); content write, revision restore and freeze no longer print back the stored body: `body_bytes` stands in for it. `kb.page_get` / `kb.page_content` / `kb.page_revision` still print the body unless `saveTo` is given (that is what they are for).
- **An empty `bodyFile` is refused.** An empty file or empty stdin (e.g. a failed command upstream) answers 400 and sends nothing, instead of writing an empty revision; clearing a page takes an explicit `body: ""`. `putForOrg` passes `logRedactKeys` through like `getForOrg` / `postForOrg`.
- **Table rules: every field, totals by default (#341).** A table the Agent was given goes out with every field, in its original order (personal details such as phone numbers included); more than 8 fields are split into several tables in field order, each repeating the first column, so a wide table may span several cards. Fields are chosen only when a summary or highlights are asked for, and then the opening sentence says how many fields there are, how many are shown and which are omitted. Every table with a column that adds up gets a total row, each part of a split table its own. Docs only (`references/comm-operations.md`, SKILL.md).
- **Table rules: recomputed ratios, shares add up to 100% (#343).** A rate or ratio column in a total or subtotal row is computed from that row's own totals (e.g. total conversions / total clicks), never added up or averaged; a bold `**—**` appears only where nothing can be computed from the table. Shares of one whole are rounded with the largest-remainder method wherever they appear (table, sentence, `fallback_text`), and a share column's total row says `**100.0%**`. Docs only.
- **Workspace pairing reported right after device authentication (#339).** After Workspace accepts a Computer Use prepare result, the Agent watches that enrollment on the authenticated local Relay lane; when Relay signals the device authenticated, it wakes that one persisted receipt and reports the verified online device at once, instead of at the next periodic retry (up to 60 s; one INT run took about 63 s). Retry and event paths share the same receipt delivery; a failed report, a missed event or a Relay without the wait endpoint (zylos-computer-remote#13) falls back to the durable periodic retry. Tests `src/lib/computer-remote-connector.test.js`, `src/lib/connect-result-queue.test.js`.
- **Long replies are not cut inside a table or a fenced block (#335).** `splitMessage` now breaks before a GFM table or fenced block when that break fits, so a second chunk no longer starts mid-table without its header or inside an unclosed fence; a fence closing line is kept whole on a hard cut, and ```` ```inline``` ```` is not taken for a fence. A block longer than the chunk size is still cut at a line break; a fenced block cut that way is now closed at the end of the chunk and reopened with its info string (e.g. ```` ```log ````) at the start of the next, so each chunk renders as code and the prose after the block stays out of it (before, the first chunk ended inside an open fence and the next started without one). Only a fence whose opening and closing lines fit in half a chunk is reopened this way. A table longer than the chunk size is cut at a line break as before. Test `src/lib/message.split.test.js`.

## [2.39.1] - 2026-12-02

### Summary

- Based on official 2.39.0. This fork release is `2.39.1`; it is not the official OpenMax `2.39.1`.

### Changed

- Merged upstream work in PR #15 (`446a4d9`): card split-table rules and rounding guidance from #341/#343, plus automatic installation of the latest stable Computer Remote from #342.
- Retained fork patches: fork update discovery and numeric version ordering; updates target `HeXiaobo/zylos-openmax`; scheduled-task inventory remains opt-in to avoid uploading machine-wide schedule data without an explicit deployment choice.

## [2.37.101] - 2026-12-01

### Changed

- Set the fork version to `2.37.101`. Fork patch numbers now use `official patch × 100 + sequence` (for example, the first fork release on official `2.37.1` is `2.37.101`; the next is `2.37.102`). When upstream moves to `2.37.2`, the sequence starts at `2.37.201`. Do not use `+3ai.N`, because core version comparison can produce `NaN`.
- Updated non-historical source and test examples from the legacy suffixed format to the numeric fork version scheme. Historical changelog entries remain unchanged.

## [2.39.0] - 2026-11-28

### Summary

- **Market changes reach the Agent in seconds.** The Agent handles the new `agent.config.market_sync_requested` push and runs the market client's sync at once instead of waiting for its 5-minute poll. Needs the matching cws-comm and market service releases; until then nothing changes. No configuration change is required for upgrading.

### Added

- **`agent.config.market_sync_requested` handling.** Accepted only when `agent_member_id` is this Agent and `request_id` is a non-empty id (letters, digits, `.`, `_`, `:`, `-`; up to 128); other fields are ignored and `reason` is only logged. Runs `<zylos dir>/bin/market-client sync --wait 5` with a fixed path and argv (no shell, 60 s timeout); nothing from the frame is executed or passed on. Deduped by `request_id` (last 256 ids, 10 minutes). Leading-edge coalescing: the first request runs at once; a request during a run queues one follow-up that starts when the run ends, a request within 2 s after a run queues one at the end of those 2 s; at most one is queued. Exit 0 and 4 (client service busy, request handed over) are logged as info, any other exit or a timeout as a warning; client output is not logged. A missing binary runs the market-client install check for every org at once (not re-entered while one is running). Every WebSocket open, including the first after a restart, triggers one sync through the same queue, since pushes sent while the Agent was offline are not redelivered. New module `src/lib/market-sync.js`.

## [2.38.0] - 2026-11-28

### Summary

- **Scheduled-task inventory (#324, #325).** The Agent now reports its zylos scheduler tasks and user crontab, redacted on the machine, to Workspace so the owner can see them (read-only) on the Agent's page. On zylos core 0.9.x, whose Dashboard cannot list tasks, the scheduler database is read directly (read-only). Needs the cws-core inventory endpoint (!1155); an older server answers 404 and the report turns itself off until restart. On by default; `taskInventory.enabled: false` turns it off.
- **`conn.link` Connections page deep links (#323, OPENM-1570).** The Agent builds links straight to a connector's drawer or dialog instead of the old `?connect=` / `?edit=` links; `conn.auth_notice`'s fallback text now carries such a link.
- **Workspace Computer Use enrollment on the Agent (#322).** The Agent handles Workspace `computer-remote` prepare / revoke requests: installs or starts `zylos-computer-remote`, mints the pairing ticket and confirms revocation through the authenticated local Remote lane. Takes effect only with the matching cws-core / cws-connect routes and an enrollment-capable Remote release (pin `COMPUTER_REMOTE_ENROLLMENT_VERSION`). Same PR: OpenMax Browser notices are routed per session group on multi-session zylos-core, and the browser relay falls back to the host's own configured HTTPS domain.
- **Knowledge base names are no longer unique (#326).** Docs tell the Agent to list and ask when a name matches several knowledge bases, never to retry `kb.create` blindly, and that only the owner can convert a private knowledge base to an org one in the web app. `kb.list` takes `statusFilter`.
- No configuration change is required for upgrading. Merged since 2.37.1: #322, #323, #324, #325, #326.

### Added

- **Workspace Computer Use enrollment (#322).** Computer Use `prepare` and `revoke` events (`channel_type: computer-remote`) are dispatched separately from browser and IM connectors (`src/lib/computer-remote-connector.js`). Before touching Remote, the Agent re-reads the exact current request from cws-core (`/connect/computer-use/connections`) under the targeted Agent's org. Prepare: installs the trusted `zylos-computer-remote` when missing (only from the official `zylos-ai/zylos-computer-remote` GitHub release pinned by `COMPUTER_REMOTE_ENROLLMENT_VERSION` in the process environment or `~/zylos/.env`, an exact `vX.Y.Z` later than `v0.1.6`; when Remote is not installed and there is no such pin, the prepare is refused with `remote_install_version_required`), reuses a healthy service and starts a known stopped one; an already installed service keeps its version. It checks the public HTTPS device route separately from loopback health, mints the request-bound pairing ticket over the private authenticated local Remote lane, reports it, and persists only IDs (a `computer-connected` entry in the connect-result queue) to report connected once Remote sees a live paired device. A prepare superseded by a revoke or timeout only discards its pending ticket. Revoke goes through the same lane and is acknowledged only after Remote confirms; revocation can restart a stopped installed Remote; a legacy Remote without the enrollment route finishes revocation only when its authenticated device inventory is empty, otherwise revocation stays pending. Request and response bodies on these routes are kept out of the `[rpc]` log and redirects are refused (`sensitiveBody` on `getForOrg` / `postForOrg`). README has an operator section "Workspace Computer Use enrollment". Releases of Remote through `v0.1.6` predate enrollment.

- **Scheduled-task inventory on zylos core 0.9.x: scheduler tasks read from the scheduler database.** The 0.9.x Dashboard (component 0.6.x) has no `GET /api/schedules`, so a 0.9.x Agent reported `scheduler: failed` and only its crontab. When the Dashboard list read fails (404, no Dashboard, no session token, reads turned off after an API-key failure, timeout), the collector now reads `<zylos>/scheduler/scheduler.db` directly (`$ZYLOS_DIR` honoured): read-only, file must exist, busy timeout 3 s, one read transaction, opened and closed inside one synchronous block (the process never holds two connections to the file). It reads the same data file and lists in the same order as the core 1.0 Dashboard (enabled by next run → failed → paused → completed); the inventory's own 7-day window for completed one-time tasks is applied in SQL; at most 1000 rows, the rest counted; the last 30 runs are read per task with one indexed `LIMIT 30` query each (`idx_history_task`, newest first by id: the scheduler inserts each run at its start time, so this is start-time order without a sort). Rows are shaped like the Dashboard's list rows and detail reads, so status, runs, delivery target and redaction are mapped by the same code, with the full instruction and the last 30 runs on every read. Next runs: cron in the task's own zone (else the scheduler's zone: `TZ=` in `<zylos>/.env`, else `$TZ`, else UTC); an expression the plugin's parser cannot read keeps the scheduler's own `next_run_at` and is not marked unparsable; interval series advanced past now; one-time `next_run_at`. On core 1.0 the `session_component` / `session_group_name` columns are used for the target when present (no group display name on this path). Driver: built-in `node:sqlite` (Node ≥ 22.13), else the better-sqlite3 of zylos' comm-bridge skill, then of its scheduler skill; nothing new in `package.json`. A readable database → source `ok` (noted once per streak); no database file → `not_installed`; neither readable → `failed` with the last good read, one warning naming both errors. The Dashboard stays first on every tick, so a core 1.0 upgrade switches back by itself; a database read keeps the Dashboard's detail cache, so after a passing Dashboard failure unchanged tasks are not read again. New module `src/lib/scheduler-db-read.js`.

- **`conn.link` — Connections page deep links (OPENM-1570).** Builds a clickable link on the org's web origin (same source as `core.frontend_url`) to the exact drawer or dialog: `/connections?app=…&conn=…&grant=…&panel=new|edit|add-action|rename`, or `?panel=new-custom`. `app` may be the application_id or a slug / name (resolved from the catalog; unknown → `404 unknown_connector`); `grant: true` always means this Agent. Combinations the web app would silently drop are refused with `400`. No links for destructive operations. Needs the web app's persistent Connections URLs (cws-fe 3c9c0faf); older web builds just show the connection list.
- **Scheduled-task inventory for the Agent's page in Workspace.** Every ~60 s the bridge collects the zylos scheduler tasks (local Dashboard `GET /api/schedules`; `GET /api/schedules/:id` + `/history?limit=30` only for a task whose list row changed) and the user crontab (`crontab -l`, next runs computed in the machine's time zone), and PUTs the snapshot to `PUT /api/v1/agents/{member_id}/inventory/tasks` of the primary org (the org runtime-metrics goes to). Sent when the content changes, otherwise sent again every 5 minutes as a heartbeat (same content, fresh `sources[].last_ok_at`); 429 is retried next tick; 404 (older server) is warned once and the report stops until restart; the body is kept out of the `[rpc]` log. Status per task: enabled / paused / attention (undeliverable: latest run failed or timed out; missed: past its run time and miss window; unparsable: cron text or interval unusable) / expired (one-time missed or failed) / delivered (one-time, last 7 days only). Names, instructions, cron commands, error texts and group names are redacted on the machine first (Lark/Feishu/WeCom/DingTalk/OpenMax chat and user ids, UUIDs, numeric ids of 9+ digits, email addresses, `Authorization` values of any scheme, Bearer/JWT/`sk-`/`ghp_`-style tokens, `-u user:pass`, mysql `-p<pw>`, `redis-cli -a`, `sshpass -p`, webhook URL tokens, `?key=`/`&sig=`-style query parameters, `docker|podman … login -p`, `smbclient -U user%pass`, `lftp -u user,pass`, `ldap… -w`, `zip -P`, `7z -p…`, `openssl -k`/`pass:`, `aws configure set <secret key>`, quoted values with spaces as a whole, `key=value` secrets incl. keys ending in `pass`/`pw` (not `passed`, `compass`, `bypass_…`), home paths → `~/`; `user@host:path`, `uid:gid`, `date -u +%H:%M`, `?code=`, plain …/hooks/… paths and `Authorization:` prose stay; U+0000 removed; every pattern linear) and then cut to the Workspace limits. A huge text is redacted only up to the field limit + 1 KB (growing to 64 KB when the text before shrinks): the lines before the last, cut line redact exactly as in the whole text, and the cut line is never shown. Results are cached per text (LRU, 4096), so an unchanged inventory costs a hash per field per tick. An empty channel (only U+0000) means no target; a name of only U+0000 is unnamed; delivery targets carry channel, group display name and group/DM only. A source that cannot be read is reported `failed` and keeps its last good tasks. At most 200 tasks (the rest counted), body under ~1.9 MiB. On by default; `taskInventory.enabled: false` turns it off. New modules: `src/lib/task-inventory.js`, `src/lib/task-inventory-reporter.js`, `src/lib/cron-expr.js`, `src/lib/text-redact.js`.

### Changed

- **Knowledge base names are no longer unique; Agents ask when a name matches several.** cws-kb now allows duplicate knowledge base names (an archived one no longer blocks its name) and lets the owner of a private knowledge base convert it to an org one (backend: cws-kb !300 and !301, cws-core !1159, !1160 and !1161, cws-work !223). The web app's 「转为组织知识库」 menu item (cws-fe !3441 and !3459, not yet merged) sits behind a runtime switch that is off until each environment turns it on. `references/kb-operations.md` gains "Same-named knowledge bases": resolve a name the human gives with `kb.list {limit: 100}` paged to the end; on several matches list each with its link, creator (`core.member_get`), private or org, status and last update and ask, never pick one; run `kb.list` before `kb.create` and never blindly retry a create that timed out (it would now silently create a second one); Agents cannot convert between private and org, the owner does it in the web app (⋯ → 「转为组织知识库」) where that switch is on, and where the owner does not see the item the Agent says conversion is not available yet instead of working around it; the real cws-core answers are listed (Agent without `kb.manage` 403, the owner's Agents with `kb.manage` 400 `KB_PRIVATE_VISIBILITY_RESERVED`, other `kb.manage` holders 404; personal / archived 412 with `meta.reason`; used by projects 409 `KB_IN_USE_BY_PROJECTS`; once no project uses it, used by automations or unfinished Issues 409 `KB_IN_USE_BY_AUTOMATIONS_OR_ISSUES` with `meta.automation_count` / `meta.open_issue_count`, cws-core#324); `kb.delete` notes the new 409 while projects use the knowledge base. The stale "usually 1 KB per org" lines are gone. SKILL.md's KnowledgeBase-choice steps (Simple and Complex Task Flow), the selection guardrail and the parameter dependency tree say the same. `kb.list` takes `statusFilter` (`active` | `archived`, sent as `status_filter`). Reference test `src/lib/kb-duplicate-names-reference.test.js`, CLI test `src/cli/kb.list.test.js`.
- **One Dashboard client per process.** The Dashboard read-key handling (zylos_ak → zylos_st exchange, 401 re-exchange, one-time key auto-provision) moved unchanged from `metrics-reporter.js` to `src/lib/dashboard-client.js`; the bridge creates one client and gives it to runtime-metrics and the task inventory, so they share the session token and never rotate the `openmax-metrics` key twice. The auto-provision warnings now say both reports stop. `putForOrg` passes `quietStatuses` and `sensitiveBody` through, like `getForOrg`.
- **New-shape Connections links everywhere the plugin points users there.** The `conn.auth_notice` `fallback_text` now carries a full link: for one app, straight to its「授权给Agent」dialog with this Agent preselected; for several, the Connections page. `conn.auth_notice` returns `connectors[].id` (the application_id) in addition to `name` / `slug`. SKILL.md and `references/conn-operations.md` tell the Agent to use `conn.link` (failed auth card, needs re-auth, OAuth Client Secret, new connection, rename, add action, new custom connector) instead of `core.frontend_url {path:"/connections"}` or the old `?connect=` / `?edit=` links. The card buttons themselves are still built by the web app and are unchanged.
- **OpenMax Browser notices on multi-session zylos-core (#322, related to #313).** Session notices go through one helper (`src/lib/session-control.js`): the missing-public-URL and connection-authorized notices target `origin`, a DM-unseen reminder targets its own conversation's session group, and single-session Core keeps using `origin`. The owner-changed notice is now recorded as a no-reply message in conversation history (instead of a control) so Memory Sync sees it.
- **Browser relay URL fallback (#322).** When Workspace has no bound domain and `AGENT_PUBLIC_BASE_URL` is unset, the Agent probes only the host's own configured HTTPS domain (zylos-core config `domain`, `https`) at `/browser-remote/ext`, without redirects or credentials; a 426 answer lets prepare use it. A browser prepare without a public URL now fails with the stable code `BROWSER_PUBLIC_URL_MISSING` and says whether the Agent session notice was queued; existing extensions show a generic prepare failure for it until the extension is updated. Concurrent notices are coalesced; a successful enqueue starts the 10-minute cooldown.

### Changed — 3ai fork

- **Scheduled-task inventory is opt-in, not opt-out.** Upstream starts the reporter unless `taskInventory.enabled: false`. This fork requires `taskInventory.enabled: true` (`src/comm-bridge.js` `taskInventoryEnabled`, `src/lib/config.js` `DEFAULT_CONFIG.taskInventory.enabled: false`, README, this file). Reason: the payload is the machine's **entire** user crontab plus every scheduler task's command — not only the lines this Agent wrote — and `src/lib/text-redact.js` drops credentials by shape. Its documented gaps (README "Redaction is a heuristic") include an all-digit `-u 12345:987654`, which stays as written, and credentials in prose or under flags the rules do not list; a machine whose crontab uses one of those shapes would upload it ~60 s after an upgrade that nobody chose. Flipping the default makes the data scope an explicit deployment decision. Nothing else about the reporter changes — interval, change detection, heartbeat, 404 handling and the field set stay upstream's. This is a fork patch: it reappears on the next upstream merge, keep it.

## [2.37.1-3ai.3] - 2026-11-26

### Summary

- 3ai fork release on top of upstream openmax **2.37.1**（合入上游 `bdb3405c`，conn.link Connections 深链，OPENM-1570）。 **The fork patch set is unchanged** — no new 3ai patch and no change to OpenMax behaviour; this release exists to give the merged upstream work a fork version string. The same string `2.37.1-3ai.3` is used in `package.json`, `package-lock.json` (root and root package only — no dependency touched), `SKILL.md` frontmatter and this entry.

### Changed

- **Upstream `bdb3405c` is merged in** (`feat(conn): conn.link Connections page deep links`, OPENM-1570, plus `94f62ef` docs fallback for a failed app lookup). Its user-visible notes stay under `[Unreleased]` above until the next official release folds them in; this entry only records that the fork now carries them.
- **Fork patches are unchanged.** `--beta` in the upgrade executor, `upgrade.repo` → `HeXiaobo/zylos-openmax`, `auto-upgrade.js` fork repo + `/tags` fallback + `compareSemver` all behave exactly as `2.37.1-3ai.2` did.

## [2.37.1-3ai.2] - 2026-11-25

### Summary

- 3ai fork release on top of upstream openmax **2.37.1** (`c5986f7`, merged as `b6c4082`). **No change to OpenMax business behaviour**; the version string is the reason for this release, plus the three upgrade-path fixes listed under Changed (all of them are consequences of the fork version scheme, not new product behaviour). The same string `2.37.1-3ai.2` is used in `package.json`, `package-lock.json` (root and root package only — no dependency touched), `SKILL.md` frontmatter and this entry.

### Changed

- **Version identity is now visibly a fork build.** Upstream publishes `2.37.1` with no suffix, so a fork box reported the same version as an official one and version checks could advise installing the official release over the fork. `2.37.1-3ai.2` follows the 3ai rule `official-3ai.N`; the counter restarts at `.1` each time the official version moves. The existing tag `v2.37.1-3ai.1` is left untouched — it is a published pointer to `b6c4082`, and re-cutting it would silently move what it means.
- **The places this repo itself resolves and compares versions were inconsistent with the fork scheme and are fixed here**, because without them the new string is net negative:
  - `package.json` `repository.url` and `SKILL.md` `upgrade.repo` now point at `HeXiaobo/zylos-openmax` instead of `zylos-ai/zylos-openmax`.
  - `src/lib/auto-upgrade.js` `GITHUB_REPO` (the release-discovery source for self-upgrade) now points at `HeXiaobo/zylos-openmax`.
  - `src/lib/auto-upgrade.js` `compareSemver` was comparing the whole string with `.split('.').map(Number)`, so `Number('1-3ai')` was `NaN`, `(NaN || 0)` was `0`, and the suffix was silently dropped. Two measured consequences: `2.37.1-3ai.2` compared **below** `2.37.1` (so a fork box was told an official release was an upgrade), and `2.37.1-3ai.1` vs `2.37.1-3ai.2` returned `0` (so a fork build could never see its own next `-3ai.N`). It is now exported and implements semver precedence (a prerelease sorts below its release, numeric identifiers compare numerically, alphanumers by ASCII). `src/lib/auto-upgrade.test.js` covers the fork ordering and the discovery repo.
- **Upgrade behaviour changes in three places, on purpose** (this is not a no-op release): release discovery now follows the fork, it falls back to `/tags` because the fork publishes no GitHub Releases, and the executor passes `--beta` so the install step can see `-3ai.N` versions at all. Business behaviour is unchanged.
- Not changed here, and still pointing at upstream: the zylos-core side of the same check. `zylos upgrade openmax` resolves the repo from `~/zylos/.zylos/components.json` (`repo: zylos-ai/zylos-openmax`) at install time, not from this package. On the boxes where the component was installed from upstream, that entry must be repointed (or the component reinstalled from the fork) before the fork's own tags are what the CLI compares against.

## [2.37.1] - 2026-11-24

### Summary

- Docs-only patch: corrects how the connector write confirmation docs describe Slack and DingTalk group chats (OPENM-1239 / wsb#753). No behaviour change.

### Changed

- **Wording for Slack and DingTalk groups in external-IM write confirmation (`references/conn-operations.md`, comments in `src/lib/connector-confirm.js`).** 2.37.0 said a Slack confirmation "could never match" and that DingTalk group chats "fail closed". Corrected: in the normal flow a Slack reply does not match (the component answers in a thread and puts the thread context inside the current message) and Slack is not a tested path, so it stays refused (`external_channel_refused`). In a DingTalk group chat the request row resolves and `conn.confirm_prepare` succeeds, but the component appends recent group context to the body, so the reply normally does not equal `text` and the check fails closed (`external_unverified`); it can match when that history is empty, e.g. right after a component restart. DingTalk DMs work. Code is unchanged.
- The 2.37.0 entry lists the Slack refusal under Fixed although connector write confirmation is new in 2.37.0; it is part of the 2.37.0 feature, not a fix to an earlier release.

## [2.37.0] - 2026-11-24

### Summary

- Opt-in connector write confirmation per org (wsb#753, OPENM-1239). It is off by default, so an upgraded Agent behaves as before. When an org turns it on, a write or outbound message on a connector in scope runs only after the person who asked taps 「确认执行」 on a confirmation card. That person gets a connector operation receipt at the end of the task. Every connector call is now classified as read / write / outbound and written to a local log, whatever the setting.
- Office, zip, csv and text files sent via `[MEDIA:file]` now carry their real content type (wsb#796).
- Platform topics (a topic opened in a group or DM) now get Lark-style session groups on multi-session zylos-core: `openmax:group-<id>:topic-<id>` / `openmax:dm-<id>:topic-<id>` instead of `openmax:sub-<id>`. No memory migration: an existing topic starts a new session group on its next message.
- Short work the Agent does after its reply (a memory note, a session-release request) no longer leaves an orphan 「已完成」 card above the reply (OPENM-1089 ① follow-up).

### Added

- **`orgs.<slug>.connector_confirm` = `{enabled, scope}` (wsb#753, OPENM-1239).** `enabled` defaults to off; `scope` is `"all"` or `{connectors:[{app, connectionId?}]}`. `{app}` covers every connection of the app (slug or applicationId, exact string); `{app, connectionId}` covers one. A malformed scope on an enabled block is treated as `"all"` with a warning, so a typo never turns the check off. Off or out of scope: `conn.invoke` and its result are unchanged.
- **Classification of every `conn.invoke` (`src/lib/conn-effect.js`).** Each call is `read`, `write` or `outbound_message`. Direct REST goes by method (`GET`/`HEAD` = read). Direct GraphQL goes by the document's top-level operations (only queries = read), including caller-supplied documents on `POST …/graphql` actions; a templated `request_spec.body.query` (`{{query}}`) is classified as rendered from the call's params, and one that cannot be rendered exactly as at send time is a write. The document is lexed and parsed per the GraphQL spec, as graphql-js 16 reads it: block strings end only at a `"""` that is not the `\"""` escape, single-line strings take only the spec escapes and may not span a line terminator, comments end at LF / CR / CRLF; a document that does not lex or parse (an unclosed string or bracket, a stray character, a missing selection set) is a write. Shopify `draft-orders/send-invoice` (REST and GraphQL) is outbound. Composio actions go by the name: a send/post/reply/invite/share/publish/notify word = outbound, a leading read verb = read, anything else = write. Anything that cannot be identified is a write.
- **Write gate on `conn.invoke`, plus `conn.confirm_prepare`.** On and in scope, a write without `confirmation` is refused with 403 `confirmation_required`, and nothing is sent. `conn.confirm_prepare` returns the card's `meta.actions`, each with a sha256 digest of the canonical params. The gate checks the card's kind, the receipt-recorded answer (option 确认执行, tapped by the `askedOf` member, who must be a human member and the `requesterMemberId` — now required with every confirmation, `requester_missing` otherwise), the two time windows, app / action / connection, and the params digest. **Two 30-minute windows:** the tap must come within 30 minutes of the card being sent (else `expired`); after a valid tap, the actions may run for 30 minutes counted from the tap — the receipt-recorded answer time, not the send time and not anything the Agent passes (`CONFIRM_EXEC_WINDOW_MS`; after it, `execution_window_expired`). A tap at minute 29 therefore still leaves a full 30 minutes for slow actions such as large Composio uploads. A direct-connector action that is not in the app's catalog asks for no confirmation: `conn.confirm_prepare` and `conn.invoke` return the same 404 `unknown action … (not in local catalog)` (now with `code: unknown_action`) at once, with nothing sent. An action that is in the catalog is classified as before; a catalog fetch failure, or an empty catalog, still errors or gates as a write; Composio actions are unchanged. Each card action authorizes one call and is used up before the request is sent. The first failed action stops the rest of the card. An in-scope result gains `effect`, `effect_basis` and `confirmation`. External-IM confirmations go through a prepared record: `conn.confirm_prepare … external:{channel, endpoint}` stores the actions and digests (no card), and `conn.invoke` must pass `{external:true, id, by, at, text}`. The gate checks, in the same locked step that uses the action up, the record, the requester, the windows (30 minutes from the prepare to the first accepted call; then 30 minutes from that call, by the gate's clock, not the Agent's `at`), app / action / connection and digest, and single use; `conn.confirm_prepare` accepts only real external IM channels (whitelist: lark, feishu, telegram, wecom, wechat, whatsapp, whatsapp-business, discord, dingtalk, zalo, line, ms-teams; else `external_channel_refused` — Slack, zalo-personal and iMessage are not supported, DingTalk only in DMs) and reads the request message from C4 (exact endpoint, last 30 minutes) to record its sender as the requester (`external_request_not_found` otherwise). On the first call the reply is read from C4 by channel, chat (thread kept: another thread of the same group is another chat) and time in SQL, full rows: only the `<current-message>` text and its `<sender> said:` sender are used (never group-context / replying-to / thread-context), the requester's latest message after the request must equal `text` exactly (whitespace / XML escaping normalised, leading @mention optional), anything unparseable fails closed (`external_unverified` otherwise); the matched row is recorded as `evidence` (id, time, sender). This path is Agent-attested: the plugin cannot verify that a human (or the requester) wrote that reply on the external channel, so it gives no guarantee that a human confirmed — it binds, time-limits, makes single-use and logs the confirmation. It is refused on a call that names a Workspace `conversationId` (`external_in_workspace`): there only a card counts. Non-human taps are refused (`answerer_not_human`). `conn.confirm_prepare` requires `requesterMemberId` when any action needs confirmation.
- **`connector.write_confirm` cards are shape-checked before sending**: a choice card, one `askedOf`, options exactly `确认执行` / `取消`, and `meta.actions` from `conn.confirm_prepare`.
- **Bridge: receipts and expiry.** The bridge records a confirmation card's answer from the system-sent interaction receipt, before waking the Agent; the first receipt from the member it was asked of counts. A tap by anyone else is noted (`ignoredReceipts`, bounded) and logged but not accepted as the answer, so one wrong tap in a group cannot confirm or use up the card. If the card may have closed on that tap (whether a quick-reply card stays open after a first click is up to the server; to verify on INT), `conn.invoke` on it is refused with `answerer_not_asked`, whose hint tells the Agent to run `conn.confirm_prepare` again and send a new card. A new `write-confirm-expiry` task runs every minute: it marks unanswered cards older than 30 minutes as expired and wakes the Agent once in the card's conversation to say 「已取消（30 分钟内未确认）」.
- **`conn.effect_log {since?, mode?, limit?}`**: a read-only summary of `~/zylos/components/openmax/logs/conn-effect.jsonl`. The log has one line per call; params are never logged. It rolls at 5 MB.
- **`conn.confirm_config {action:"get"|"set", …}`**: view or change the switch. Tightening (turn on, widen) has no check. Loosening (turn off, narrow, `"all"` → list, swap) passes only when the Workspace source message `{conversationId, messageId}` was sent by this Agent's owner, as recorded by cws-core. External IM requests are always refused, and a check that cannot be made refuses. Each successful change returns a `notice` that the Agent posts verbatim. The write re-reads `config.json` from disk under a lock file (`updateConfig(fn, {fresh:true})`) and re-checks loosening against the stored value, so a process with a stale cached config cannot write back an old value or drop other changes. Known limit: the check proves the owner recently sent the named message, not that it asked for this change, so the Agent must pass the id of the message that requested it. Allowed and denied attempts are written to the effect log.
- SKILL.md (Connect section) and `references/conn-operations.md` → "Connector write confirmation (connector_confirm)" cover the flow, the error reasons, the receipt template and the config command.
- **Scope of the check, stated in the docs:** within the Agent's own trust scope this is a guardrail, not a hard security boundary — the Agent can edit `pending-questions.json`, writes the card text and supplies `askedOf`; it protects against mistakes and injected instructions, not against a compromised Agent. Accepted limitations, documented: external-IM confirmations are Agent-attested, and the sender is the name the IM component writes to C4 (a display name on some channels, so same-named members are not told apart); the digest binds params, not the server-side content they produce; Composio actions whose first word is `QUERY` count as read; the tiny lock-free window when cached config writers re-read `connector_confirm`; the unlocked effect-log rotation; a takeover guard older than 30 s is assumed crashed.

### Changed

- **Platform topics get Lark-style session groups (multi-session zylos-core).** A topic people open in a group or a DM (`context_owner_kind: platform`) is now `openmax:group-<group id>:topic-<topic id>` / `openmax:dm-<DM id>:topic-<topic id>`, named after its parent like a Lark topic, instead of `openmax:sub-<topic id>`. App sub-conversations (`context_owner_kind: app`, e.g. Workflows) keep `openmax:sub-<id>`; DMs and groups are unchanged. The inbound endpoint names the parent so the name still follows from the endpoint alone: `<topic id>|type:group-topic|of:<group id>|msg:<id>` (replies still go to the topic; `of:` only feeds the name — `parent:` stays the legacy thread marker). `conv-org-map.json` also stores the owner kind; an entry written by 2.36.x (sub-conversation without it) is looked up again before a bare id is named. Older Core: endpoints byte-identical. **No memory migration:** an existing topic's next message starts a new session group; the old `openmax:sub-<topic id>` group keeps its files.
- `runtime/pending-questions.json` is now written atomically under a lock file, because the bridge and the CLIs both update it. Every writer goes through the lock, including form outcomes, the split-card group reminder and group clear. When the 50-record cap trims it, live confirmation cards are dropped last. The lock (shared with the `config.json` fresh-write lock, `src/lib/file-lock.js`) records its holder's pid and a random token; a stale lock (holder pid exited, or no readable pid and older than 10 s, or older than 60 s whatever the pid) is broken only under a takeover guard `<lock>.break` after re-checking that it is still the same file (inode, mtime, token), and a holder releases only its own token. Two waiters can therefore no longer both judge one stale lock and remove each other's fresh lock. A lock that cannot be taken within 3 s is still an error (fail closed). Residual: a takeover guard older than 30 s is assumed crashed and removed.
- `billing-gate.js` `checkInitiator` takes `requirement: 'agent_owner'` (used by `conn.confirm_config`). Billing checks are unchanged.

### Fixed

- **External-IM write confirmation no longer accepts `slack` (OPENM-1239 / wsb#753 review follow-up).** The Slack component replies in a thread, so the requester's reply carries `thread:<request msg>` and is read as another chat, and Slack puts the thread / group context inside `<current-message>`, so the body never equals the reply: a Slack confirmation could only fail closed. `conn.confirm_prepare` now refuses `slack` with `external_channel_refused` (whitelist: lark, feishu, telegram, wecom, wechat, whatsapp, whatsapp-business, discord, dingtalk, zalo, line, ms-teams). Docs corrected: the Feishu and WeCom senders are display names (only WeChat's is a platform id); `zalo-personal` and `imessage` are not supported; DingTalk group chats currently fail closed (the component appends a context block after the text), DingTalk DMs work; and "the requester's latest message" only covers messages delivered to the Agent — an un-mentioned 「先别动」 in a mention-only group never reaches it and cannot override. Tests added for the Slack refusal, 「不 确认」 not matching 「确认」, and a live external record surviving the cap when it is the oldest record.

- **Office, zip, csv and text files sent via `[MEDIA:file]` (and KB uploads) now carry their real `content_type` instead of `application/octet-stream` (wsb#796).** `as.js` `uploadMedia()` inferred the MIME from a 16-entry table of its own (images, audio, video, pdf only), so `.xlsx`/`.docx`/`.pptx`/`.zip`/`.csv` and similar fell through to `application/octet-stream` and clients could not preview them. The fuller extension table from `request-spec/files.js` now lives in `src/lib/mime.js` (`MIME_BY_EXT`, `mimeFromExtension()`) and is used by both `uploadMedia()` and `detectMime()`, so the two can no longer drift. Priority is unchanged: an explicit `contentType`/`mimeType` still wins, an unknown extension still falls back to the media kind default; mappings for images, audio, video and pdf are the same values as before. No magic-byte sniffing was added to `uploadMedia()`.
- **Behavior change on the upload path (wsb#796): ten extensions that `as.js` did not know before now get a specific type instead of the old fallback** — `.tif`/`.tiff` → `image/tiff`, `.aac` → `audio/aac`, `.flac` → `audio/flac`, `.m4v` → `video/x-m4v`, `.mkv` → `video/x-matroska`, `.avi` → `video/x-msvideo`, `.wmv` → `video/x-ms-wmv`, `.mpeg`/`.mpg` → `video/mpeg`. Previously a `[MEDIA:file]` upload of these went out as `application/octet-stream`, and a `[MEDIA:image]` one as `image/png`. Note that `send-body.js` classifies all-`image/*` attachments as IMAGE, so a `.tiff` now goes as an image message, which most browsers cannot render inline (same situation as the existing `.heic` mapping). Accepted as low risk; to be checked on INT after merge together with the office/zip/csv types.
- **No orphan "done" card above a reply for short post-reply work (OPENM-1089 ① follow-up).** A continuation run (work the Agent does after its reply, 2.30.0) now holds back its live card for `CONTINUATION_HOLD_MS` (10 s) after it opens. If the turn ends unanswered while it is still held — typically post-reply bookkeeping such as a memory note or a session-release request — the run closes with no frame at all (`discarded: true` in its run file, `runs_discarded` in the stats line; its withheld steps are not counted in `events_dropped`), so Workspace no longer shows a separate 「已完成 · Ns · 1 步 · 运行命令」 card above the answer. Work that runs past the hold streams live as before (its frames start at the hold's end, with the original `started_at`); a reply still claims and carries the continuation's full `agent_run`; an interrupted turn still fails it visibly. Known limit: a continuation that was already shown live and then ends unanswered still closes `done` as before (the frame protocol has no retraction).

## [2.36.1-3ai.1] - 2026-11-22

### Summary

- 3ai fork release built on upstream openmax **2.36.1** (`0bc5b12`). Version numbering follows the 3ai rule `official-3ai.N`; the counter restarts at `.1` each time the official version moves. The same string is used in `package.json`, `SKILL.md` frontmatter, this entry and the tag name `v2.36.1-3ai.1`.
- Upstream content is unchanged: this entry only records the fork's own delta. Everything under `[2.36.1]` below is upstream's.

### Added

- **C4 reply bodies go through stdin.** `SKILL.md` ("Replying: decide the FORM first, then the path") now says the `reply via` command identifies the route only: pipe the complete body via stdin, never append it as another CLI argument. `references/as-operations.md` uses `printf '%s\n' '[MEDIA:image]/path' | node …/c4-send.js openmax '<conv>'` in both the upload-path table and the flow example. `src/lib/c4-reply-docs.test.js` pins both statements.

## [2.36.1] - 2026-11-21

### Summary

- Patch release: a self-hosted (external) Agent's first market hire no longer fails with `409 AGENT_NO_CLIENT` because the market client was installed but not running. No configuration change is needed; upgrading is enough. Until an Agent runs 2.36.1, the workaround is still to run `market-client start` once.

### Fixed

- **Self-hosted market client install now starts the client service, and reports `succeeded` only when it runs (#307, #291).** On `client:ensure` the Agent ran `zylos add|upgrade om-marketplace-client --yes` and reported `succeeded` from the version alone. `zylos add` treats a failed post-install or service start as a warning and still exits 0, and an already-installed client was reported `succeeded` with nothing done, so a stopped client stayed stopped on every retry and the market refused the first hire with `409 AGENT_NO_CLIENT`.
  - After a verified install or upgrade, and when the installed client is already at or above the requested version, the Agent runs `<zylos dir>/bin/market-client start` when `market-client help` lists `start` (post-install, pm2 start, `pm2 save`, exit 0 only after a pull from the market; a running service with an unchanged config is not restarted). The absolute path is used because the openmax pm2 environment may not have `~/zylos/bin` on PATH.
  - `start` is cut off by openmax after 330 s and reported `service_start_timeout`. This is openmax's own limit, not a bound on `start`, which can run longer. cws-core times the request out 10 minutes after creating it, and openmax may pick it up up to one sync interval (5 minutes) later, so a slow install and start can still miss that deadline. In that case cws-core keeps its own timeout result and ignores the late report.
  - Older clients fall back to pm2. A missing or empty client `config.json` (under `OM_MARKETPLACE_CLIENT_HOME`, else `~/zylos/components/om-marketplace-client`) is reported `client_not_configured` before anything is started. A stopped service gets `pm2 startOrRestart <client ecosystem.config.cjs>` and `pm2 save`; a running one is left alone, since it may be mid-install. Then `pm2 pid zylos-om-marketplace-client` must be > 0.
  - Crash recovery stays read-only, but reports `succeeded` only when the version is at the target, the service has a pid and the client config exists.
  - Failures are reported `failed` with `service_start_failed`, `service_start_timeout`, `service_not_running` or `client_not_configured`; command output is not reported, as for the other reasons.

## [2.36.0] - 2026-11-21

### Upgrade notes

- **`comm.send` / `comm.send_card` / `comm.ask` / `comm.ask_card` and legacy thread endpoints still work in 2.36.0.** The 2.35.0 notes, SKILL.md and the runtime warnings say they are refused from 2.36.0, but this release does not implement the refusal: they still send, with the same one-line deprecation warning. Move remaining callers to `c4-send` now; the refusal comes in a later release.
- **Request signing needs the cws-connect `SignRequest` RPC + `request_signing` on Acquire (cws-connect !248) and the cws-core `POST /connect/connections/{id}/sign` route.** Only connections whose Acquire response carries `request_signing` (the first is TikTok Shop, not enabled anywhere yet) use them; every other connection behaves exactly as before. On a server without the sign route such a connection fails with `request_signing_unsupported` and nothing is sent.
- **Local-file upload for Composio file params needs the cws-core `POST /connect/connections/{id}/files/upload-slot` endpoint and the cws-connect `CreateFileUploadSlot` / `upload_id` materializer.** On a server without it, `conn.invoke` with a local path answers 400 `local_file_upload_unsupported` ("pass a public https URL instead"); URL / base64 values and actions without file params are unchanged.

### Added

- **OpenMax Browser one-click connect (channel_type `browser-remote`).** cws-connect's `prepare` command (binding_id = browser connection_id) installs the browser-remote component if missing (upgrading it only when the installed copy lacks connection keys, so connected browsers are not dropped on every prepare), starts it if it is not online, revokes any key already minted for that connection, mints `key.js new --connection <id> --ttl-days 30 --single-browser --label openmax:<id> --json` and reports `{request_id, ok, relay_url, key_id, key}` to `POST /connect/browser-connections/{id}/prepare-result` (relay URL `wss://<agent domain>/browser-remote/ext`). An Agent without a public domain reports `ok:false` with a clear error, and so does a browser-remote too old for connection keys (needs the release with zylos-browser-remote PR #25). `revoke` revokes every key of the connection and acks `POST …/revoke-ack {key_id}` (also when no key exists). A reconcile task (on start, then hourly; `browserRemote.reconcileIntervalMinutes`) reads `GET /connect/agent-browser-connections` for every org and revokes Workspace keys (those with a `connectionId`) whose connection is no longer active; keys made by hand, keys younger than 30 minutes and connections with a queued result are never touched, and nothing is revoked when any org's list cannot be read. The key is kept out of logs: the connector scrubs it from every error it logs or reports, and the RPC log (stdout and `COCO_RPC_LOG_FILE`) now redacts any body field named `key` (`src/lib/redact.js`; this also masks non-secret `key` fields such as card form field keys in those log lines). Only a key.js that exits 0 with plain text (no `--json`) counts as too old and triggers the upgrade; a key.js crash, timeout or non-JSON non-zero exit is reported as an error without upgrading. An undelivered prepare-result (5xx, 401, 408, 429 or network error) is queued in the connect-result queue without the key or relay URL; the resend reuses the undelivered key while this process still holds it (one key per pending result, not one per attempt), else mints a fresh one (revoking the old), unless cws-connect already lists the connection as ready. Any other 4xx is final: it is not retried or queued, and the undelivered key is revoked; a queued `ok:false` result that hits such a 4xx on resend is dropped too. 401 stays retryable because token refresh in `client.js` is throttled. Needs cws-core !1103 and cws-connect !247.
- **`comm.set_topic_title {conversationId, title, org?}` and a SKILL.md "Topic Titles" rule (#299).** Sets a short title (at most 20 characters, counted in code points) on a topic via `PATCH /api/v1/subconversations/{id}`; a blank, non-string or too-long title or a non-UUID id is refused locally. The server's error `code` is passed through next to `status`. The rule: title a topic after the first reply and again when the subject clearly changes, silently; on `COMM_TOPIC_TITLE_SET_BY_USER` never retitle that topic, on `SUBCONVERSATION_OWNER_NOT_ALLOWED` never call it for that conversation, on `COMM_SUBCONVERSATION_ARCHIVED` leave it, otherwise skip without retry. Relies on the platform refusing an Agent's retitle of a person-set title with 409 `COMM_TOPIC_TITLE_SET_BY_USER`.
- **Read-only credit, plan and per-Agent spend answers for org Owners and admins (OPENM-1375, workspace-backlog#817 phase 1).** New `src/cli/billing.js` with the Agent's own token — no `COCO_USAGE_API_KEY` needed: `billing.overview` (`GET /billing/plan-state`: balance incl. paid/promo/breakdown, plan, status, current period, auto-renew, next charge, outstanding points, seats; payment credentials and capability flags are not returned), `billing.spend` (`GET /billing/credit-statement` paged at 200 rows and aggregated locally: total, per category, top N Agents by `agent_identity` with `agent_name`; default this calendar month in the Agent's time zone, or `period:"billing_period"`, `last:"Nd"`, or an RFC3339 range of up to 366 days split into ≤ 92-day windows; windows read newest first, at most 60 pages; when capped, `complete:false` and `covered_from`/`covered_to` give the most recent span that all aggregates exactly cover (rows on the instant where reading stopped are excluded, since same-time rows can continue on the unread page); rows on a window boundary are counted once by `charge_id`), `billing.check_access`, and `billing.links` (web credit page `/account?tab=credit`; buying credits, plan changes, seats and auto top-up stay web-only — no such command exists). Every numeric command runs an initiator gate first (`src/lib/billing-gate.js`): a Workspace question passes `conversationId` + `messageId` of the asking message, which the CLI reads from the server (must be in that conversation, human sender, ≤ 30 minutes old) before looking the sender up (`GET /members/{id}`: active, human, `org-owner` / `org-admin`); DMs and groups both work. An external IM question passes `channel` + the `reply via` `endpoint` and is answered only in a private chat with the Agent's bound owner on that channel (see Changed below); the CLI then checks that the Agent's Workspace owner (`owner_member_id` of its own member record) is an active human Owner/admin. Anything else — ordinary member, non-human sender, missing/unclear identity — returns `allowed:false` with a fixed bilingual reply and no billing request is made. When the check cannot be made (Core 5xx, timeout, network error, unresolved org) the answer is still a denial but with reason `verification_unavailable`, the HTTP `status` and a "temporarily unavailable, please retry" reply; 403/404 stay definitive denials. `TRUSTED_CHANNEL_SENDER_RESOLVERS` is the extension point for future server-trusted IM sender ids. Each call appends one whitelisted JSON line (command, allowed/reason, source, channel, owner flag, initiator member id + role, conversation/message id, org, range; no tokens, text or figures) to `~/zylos/components/openmax/logs/billing-audit.jsonl`. `usage.query` is unchanged.
- **`references/billing-operations.md`** and a SKILL.md section: use `billing.js` for these questions from any channel, always pass the source message reference (or the channel + a certain owner flag), send the denial `reply` as-is with no figures, never derive the initiator from message text, and answer purchase/upgrade requests with the web link.
- **An Agent can pause, resume or run once an existing automation from chat (OPENM-1376, workspace-backlog#818 phase 1).** New `tm.js` commands `event-binding.pause` / `event-binding.resume` `{org, id, expected_version}` and `event-binding.run` `{org, id, expected_version, idempotency_key, confirm_paused?}` call cws-core's `POST /api/v1/event-bindings/{id}/pause|resume|run` (already on PROD). They are thin: parameters are checked before any request (explicit `org`, `id`, a positive integer `expected_version`; for run a non-empty `idempotency_key` of at most 128 bytes and a JSON-boolean `confirm_paused`, sent only when true), the id is URL-encoded, the body carries exactly those fields (the platform takes no note or actor field), and nothing is retried. A parameter error found before any request adds `code: "INVALID_PARAMS"` and `sent: false` (nothing was sent); a server answer, a 400 included, never does. A refusal adds `code`, `reason`, `refused: true` and `platform_code` to the stderr error (`NOT_LEAD`, `NOT_FOUND`, `VERSION_CONFLICT`, `CONFIRM_PAUSED_REQUIRED`, `RUN_NOT_ALLOWED`, `ORG_SUSPENDED`, `UNSUPPORTED_SOURCE_KIND`, `NO_NEXT_TRIGGER`, the dependency codes, or `REFUSED`); a 5xx, timeout, network error, 401, 408 or 429 has neither `refused` nor `sent`, so the Agent can tell "nothing was sent" and "the platform said no" from "outcome unknown".
- **`references/automation-operate.md`** (linked from SKILL.md's automation routing and `tm-operations.md`): permissions are the same as on the web (product decision d105) — the Agent acts only on an automation it leads and only when the requester (DM `<sender-context>`, or the group message's sender) is its Owner, checked with a fresh `event-binding.get`; otherwise one plain sentence and the automation's web link (`core.frontend_url {"path":"/automation?binding=<id>"}`). Pause and resume run directly (resume reports the next run time); run once is restated and confirmed with a quick-reply card first ("creates an Issue, uses credits", and for a paused automation "running once does not resume it", the only case that sends `confirm_paused`), and its `idempotency_key` comes from the confirmation card's message ID, so a retry with that key at the automation's current version returns the run already created instead of a second Issue. Because the platform version-checks a replay before looking the key up, the doc's recovery after an unknown outcome followed by `VERSION_CONFLICT` retries with the same key, the new version and no `confirm_paused`, and asks again with a new key only when a refusal proves no run exists (otherwise it checks `event-binding.runs`). The doc maps `display_status` / `pause_reason` to plain words (an automatically stopped automation is `needs_attention`, which must be resumed before it can run), says what to do for each refusal and for an unknown outcome, and records the known limit that the platform keeps no trace of who asked: the conversation is the record.
- **Server-side request signing for direct connections (TikTok Shop design rev3 §2.6).** When the Acquire response carries `request_signing: {scheme, max_body_bytes}`, every plain `conn.invoke` request of that connection is signed by cws-core `POST /connect/connections/{id}/sign` before it is sent: the request is assembled as usual without auth, the body is serialized once and those exact bytes are both base64-sent to `/sign` and sent to the provider (never re-serialized), the URL the server returns is sent unchanged after passing the same final-origin check as an assembled URL (`checkRequestOrigin`), the server's extra headers are merged, and the connection auth (e.g. `x-tts-access-token` via `auth_injection`) is added outside the signature. Redirects are not followed (a 3xx is a `signed_request_redirected` error); an already-expired signature is re-signed once; a provider 401 re-acquires and re-signs once; a body over `max_body_bytes` is refused locally. The decision to sign comes only from the Acquire marker — no connector slug appears in the plugin (`src/lib/request-signing.js`). A signing failure never sends an unsigned request: network / timeout / 5xx are retried once, and `CONNECT_SIGNING_NOT_ENABLED`, `CONNECT_REQUEST_NOT_IN_CATALOG`, `CONNECT_BODY_TOO_LARGE`, `CONNECT_SHOP_NOT_AUTHORIZED` and `CONNECT_CLIENT_UPGRADE_REQUIRED` become errors with that `code`, `sent: false` and a message saying what to do (the `conn.js` CLI error JSON now includes `sent: false` next to `error` / `status` / `code` for these locally refused or unsent requests). `request_spec` actions, `_download` and the Meta page-token exchange are not signed in this phase and fail closed (422 `request_signing_unsupported_path`) on such a connection, as does a connection placing its token in the URL query (422 `request_signing_unsupported_auth`). Other signing errors: `request_signing_unsupported` (501, server without the sign route), `request_signing_expired` (502, expired signature twice) and `request_signing_invalid_response` (502). A provider token-expired error inside a 2xx (e.g. TikTok `105002`) is recovered with `conn.clear_cache {connectionId}` and one retry, documented in `references/conn-operations.md`.
- **Acquire declares `request_signing.v1`.** Every `POST /connect/connections/{id}/credential` (conn.invoke, conn.acquire, the authorize event) now sends the existing `X-Connect-Client-Capabilities` header with the request_spec capabilities plus `request_signing.v1`, so the server can refuse a signing connection to an older plugin (`CONNECT_CLIENT_UPGRADE_REQUIRED`, mapped to an "upgrade the openmax plugin" error). Catalog requests and the catalog cache signature are unchanged.
- **`conn.invoke` uploads local files for Composio (proxy) file params.** For a param marked `file_uploadable` in the action's `input_schema`, a string starting with `~/`, or with `/` unless it looks like raw base64 (e.g. a JPEG's `/9j/…`), is a local path; any other string (URL, `data:` URI, base64 text) and any object passes through unchanged. File params are found with exactly the server materializer's traversal (`properties`, single-schema `items`, `anyOf`/`oneOf` first match, `allOf`, `$ref` to `$defs`/`definitions`, at most 16 `$ref` hops), including its rule that any non-null, non-`{s3key}` file value — URL, base64, `{content_base64}`, `{upload_id}`, not only a local path — settles an `anyOf`/`oneOf` branch or an `allOf`; `additionalProperties`, `prefixItems` and tuple `items` are not walked, so the CLI never uploads a file the server would not convert. The path goes through the same sandbox as the direct branch's file sources (`checkLocalPath`: realpath inside the component's `upload/` or `media/`, dot-segments / `.env*` / `*.pem` / `*.key` / `id_*` / `runtime/` / `config.json` / `~/.ssh` / `~/.config` / hard links refused; an outside file gets "copy it into …/upload first"). The file is then opened once (`O_NOFOLLOW | O_NONBLOCK`) and only that descriptor is used: regular, the same file that was checked (the fd's `/proc/self/fd` path must equal the checked real path and pass the sandbox again; inode compared everywhere), single link, non-empty, ≤ 500MB (`OPENMAX_CONN_UPLOAD_MAX_BYTES` overrides); md5 and upload read exactly the size seen at open (growth is cut off, shrinking fails fast with `file_changed`). The CLI asks `files/upload-slot` for an `upload_id` + presigned URL, streams a native-fetch `PUT` there (Content-Type + Content-Length only, no platform credentials, skipped on an empty URL, timeout ≥ 10 min scaled by size, URL never logged), and executes with `{"upload_id": …}` in place of the path. An upload-slot error keeps its status and carries the server's code (e.g. 404 `CONNECT_CONNECTION_NOT_FOUND`, 503 `CONNECT_FILE_UPLOAD_SLOT_UNAVAILABLE`, 429 `CONNECT_FILE_UPLOAD_RATE_LIMITED`); only a 404 without a code (older server) becomes `local_file_upload_unsupported`. With no file param, no local-path value, no applicationId or a failed describe, the call runs exactly as before (`src/lib/composio-upload.js`).
- **Per-action schema cache** (`runtime/connect/action-schema/<applicationId>__<action>.json`, 6h TTL, capability-signature aware; a failed describe is cached for 5 min) so the file-param lookup costs at most one describe per action per TTL, and only for calls whose params contain a `/` or `~/` string; the full proxy catalog is still never persisted.
- SKILL.md / `references/conn-operations.md`: how to pass file params (absolute path of a file in `~/zylos/components/openmax/upload/` or `media/` — copy it there first — or a public https URL), the error codes, the describe cost, and that the call is long-running (no short timeouts, no parallel retries).
- **A `[MEDIA:file]` / `[MEDIA:image]` message can @ people in one step (OPENM-1039).** A `[MENTIONS]` line right after the path line takes an inline JSON array in the `[STRUCTURED]` `mentions` shape (member ids, `{type:"member", member_id}`, `{type:"all"}`, `{type:"all_agents"}`), checked by the same validator (`src/lib/send-body.js`) and, for a broadcast, the same `can_mention_all` gate, run before the upload. Upload and the FILE / IMAGE message carrying the mentions are one `c4-send`, so an Agent's file now wakes another Agent in a mention-mode group; before, that took `as.upload` plus a `[STRUCTURED]` body. The caption is still plain text: `@name` in it mentions nobody. A malformed `[MENTIONS]` line, or one not right after the path, fails the send with `code: "MEDIA_MENTIONS_INVALID"`; nothing is uploaded or sent. Parsing lives in `src/lib/media-message.js`.

### Changed

- **Mention mode: a group-topic message addressed to the Agent counts as an @ (#303).** When the platform marks a person's message in a group topic as addressed to this Agent (`addressed_member_ids`, set when exactly one Agent has replied in the topic and the message @-s no Agent), a mention-mode Agent handles it like an @ (run registered, attachments downloaded). Smart mode is unchanged. Being addressed never earns a refusal reply or the owner allowlist bypass. Messages without the field behave as before.
- **OpenMax Browser on an external Agent (no platform domain): guided to a public URL, read without a restart (#308).** The relay URL comes from the platform-bound domain, else `AGENT_PUBLIC_BASE_URL` read at call time from `~/zylos/.env` (dotenv grammar), else the process environment. When neither exists (`PUBLIC_URL_MISSING`), prepare fails with a setup hint and the Agent session gets one `[OpenMax Browser]` control notice (rate-limited to one delivered notice per 10 minutes) telling the Agent to find this host's own domain, check that `https://<domain>/browser-remote/` answers 426, and set one `AGENT_PUBLIC_BASE_URL` line itself, asking the owner only as a fallback; a malformed value or platform domain is `PUBLIC_URL_INVALID` (no hint). Documented in `references/core-operations.md`.
- **Billing answers on external IM channels: owner private chat only (OPENM-1375 follow-up, product decision d159 option B).** `billing.js` no longer reads the Agent-declared `askerIsAgentOwner`; an external question passes `{"channel","endpoint"}` copied verbatim from the asking message's `reply via` line, and the gate (`src/lib/billing-gate.js`) decides with the same rules as cws-agent-ops `ownerdm.go` (the Go port of `im-owner-notice.js`): the endpoint must be a private chat (`isOwnerDmEndpoint`: `type:p2p` / `type:dm` / positive telegram id / wechat `|to:` / discord+zalo C4 content prefix; never `type:dm-pairing` or internal channels), an inbound C4 row of that channel at most 30 minutes old, and positively attributable to the channel's bound owner (`isOwnerAttributed`: `config.json` `owner.*`, plus the component message log for lark/feishu/slack/discord; wechat uses ownerdm.go's QR-scanner rule first, then the single-user allowlist). Group chats — the owner asking in one included — anyone else, and a missing or unrecognisable endpoint get the fixed reply 「这类信息请到 Workspace 里问我，或找组织管理员」 / "For this information, please ask me in Workspace, or ask an org admin." (`EXTERNAL_REDIRECT_REPLY`) with no Core or billing request; an unreadable C4 store is `verification_unavailable`. The server-side check that the Agent's Workspace owner is an active Owner/admin is unchanged, as are Workspace conversations (by the asker's role, DMs and groups). The audit line adds `private_chat`; `asker_is_agent_owner` now records the owner proof. SKILL.md and `references/billing-operations.md` updated, including that `complete:false` with an empty covered span means the spend data could not be read, not zero spend.
- `getForOrg` accepts `logRedactKeys` like `postForOrg`; `billing.js` uses it so billing figures never appear in `[rpc]` log lines.
- **Signatures are redacted from RPC logs**: `sign`, `signature`, `signed_params` and every `sign_*` key (e.g. Shopee's `url_placeholders.sign_*` in an Acquire response) are now `[REDACTED]`. The `/sign` call additionally keeps its request URL / body and the response URL / headers / `signed_params` out of the `[rpc]` lines (new `logRedactKeys` option of `postForOrg`); only the route, status and error code are logged. Direct-call audit lines for signed requests show method, host, path and the provider's HTTP status only — no params / body, signed query or signature.
- **Presigned upload URLs are redacted from RPC logs** (`presigned_url`, `new_presigned_url` added to the redaction keys); upload errors never include the URL.
- The extension → mimetype table gained common audio/video/image types (`.webm`, `.mkv`, `.avi`, `.m4a`, `.flac`, `.heic`, …); shared with `request_spec` file sources.
- `request_spec` file paths (`checkLocalPath`, shared by direct-connection file sources and the proxy upload): errors now carry a `code` (`file_not_found`, `file_invalid_path`, `file_outside_allowed_dirs`, `file_forbidden`, `file_not_regular`; statuses and messages unchanged), and a hard link (more than one link) is refused with 403 `file_forbidden` — copy the file into `upload/` instead.
- **A `[MEDIA:file]` / `[MEDIA:image]` tag that does not start the message fails the send instead of being posted as text (OPENM-1039).** Before, `text…` followed by a `[MEDIA:file]/path` line was posted as literal text (local path included) with `ok:true`, and no file was uploaded. Now any later line whose first non-blank text is the tag fails with `code: "MEDIA_NOT_FIRST"` and an error naming the correct form; nothing is uploaded or sent. A second tag line inside a `[MEDIA:…]` caption fails the same way (one file per message). The tag in the middle of a line, in inline code or inside a fenced code block (```` ``` ```` / `~~~`; as in CommonMark, a line such as ```` ```x``` ```` is inline code and opens no fence) is still ordinary text. Leading blank lines before a `[MEDIA:…]` tag are now ignored (as for `[STRUCTURED]`), so such a message is sent as the file instead of as text.
- **A text message with a `[MENTIONS]` line fails the send (OPENM-1039).** A `[MENTIONS]` line is read only as line 2 of a `[MEDIA:…]` message. A message that is not `[MEDIA:…]` (nor `[STRUCTURED]` / `[CARD]`) but has any line — first or later — whose first non-blank text is `[MENTIONS]` used to go out as text and mention nobody. It now fails with `code: "MENTIONS_WITHOUT_MEDIA"`, nothing sent, and the error points to `[STRUCTURED]{"content":…,"mentions":[…]}` for a text message with mentions. A text message that also has a later `[MEDIA:…]` line fails with `MEDIA_NOT_FIRST` instead (the misplaced tag is the root error). `[MENTIONS]` mid-line, in inline code or inside a fenced code block is still ordinary text.

### Fixed

- **Lark / Feishu owner DM not recognised when the app lacks the "get user ID" permission (OPENM-1375).** zylos-lark / zylos-feishu name private-chat logs by the sender's `user_id`, which is empty without `contact:user.employee_id:readonly` (logs go to `null.log` / `undefined.log`), and an owner bound before the permission was granted has only `open_id` (logs later go to `<user_id>.log`). The owner proof (`larkLikeOwnerVerdict` in `src/lib/im-owner-notice.js`, used by the billing gate and the IM owner notice) keeps the owner-named fast path and then searches the other private-chat logs for the message id — never group logs (`oc_…` chat ids) or the component's PM2 logs (`out.log` / `error.log` and PM2 / pm2-logrotate variants, same directory), newest 64 files, last 512 KB each — and still requires the entry's `user_id` / `open_id` to equal the bound owner's (`user_id` only against `user_id`, `open_id` only against `open_id`). The 30-minute C4 row check is unchanged. When the owner binding is usable and the asking message's log entry was found but carries no sender id at all (neither `user_id` nor `open_id`), the billing CLI now denies with reason `owner_unverifiable` and 「无法确认你是这个 Agent 的主人：飞书 / Lark 应用可能未开通获取用户 ID 权限，或主人绑定信息不完整。可以先到 Workspace 里问我，或找组织管理员。」 (+ English) instead of the generic redirect; a missing or incomplete owner binding, any sender whose entry has an id that is not the owner's, and group chats keep the d159 fixed reply (`asker_not_agent_owner` / `not_private_chat`).

## [2.35.0] - 2026-11-17

### Upgrade notes

- **Multi-session zylos-core (taskboard #265): each OpenMax conversation gets its own session group.** Nothing to configure. The bridge passes `--session-group` only when the installed Core lists it in `c4-receive-options.json` (read once per inbound message); on Core 0.9.x the endpoint and the c4-receive argv are as before. Before upgrading an instance on a multi-session Core: scheduler tasks created there before this release with an `openmax` reply endpoint are saved under the overall `openmax` group and keep being dispatched there — re-save them (`cli.js update <id> --reply-endpoint '<same endpoint>'`) so the group is looked up again; rewrite any reply endpoint that still contains `|thread:` to its conversation id. **Rollback:** back to 2.34.x, new messages go to the overall `openmax` group again (existing `openmax:dm-*` / `group-*` / `sub-*` groups and their history stay in Core; re-saved scheduler tasks need re-saving again); the new `conv-org-map.json` fields are ignored by 2.34.x.
- **`comm.send`, `comm.send_card`, `comm.ask` and `comm.ask_card` are deprecated and stop working in 2.36.0**; so does a legacy thread endpoint (`|thread:…|parent:…`, `[OPENMAX THREAD]/`). Every send goes through `c4-send` now (see Added / Changed).
- **`@name` in an outbound text no longer mentions anyone** (owner decision on #265, aligned with hotfix #267): mentions are only what a sender passes explicitly. An Agent that relied on writing `@name` to wake a member must send a `[STRUCTURED]` body with `mentions`.
- **`core.pause_self` needs the cws-core self-pause endpoint (`POST /api/v1/agents/{member_id}/runtime/self-pause`, OPENM-822): release this plugin only after that cws-core release is on PROD.** An older cws-core answers 404, which the command reports as `{ok:false, code:"SELF_PAUSE_UNAVAILABLE"}`; Agents then simply do not pause and say so in the run's result.
- **Readiness and runtime metrics use the Dashboard object APIs from Core 1.0.0-beta.12 on** (`GET /api/health/ready`, `/api/instance`, `/api/groups/*`, `/api/usage/summary`; zylos-core `skills/dashboard/docs/api.md`). The installed Core version selects the sources before any request, by semver precedence including the pre-release part (`1.0.0-beta.2` < `1.0.0-beta.12` < `1.0.0`). Core 1.0.0-beta.12 or later, including 1.0.0 and later 1.x, reads only the object APIs and never the earlier paths (`/api/health?probe=ready`, `/api/state`), which such a Core removed. Every earlier Core (all 0.x, and 1.0.0-beta.1 to beta.11, which serve only the earlier paths) and a Core whose version cannot be read keep exactly the current reads: runtime metrics from `/api/state` plus the cgroup; readiness from `/api/health?probe=ready` on those 1.x, the monitor/session files on 0.x, and `core_version_unknown` when the version cannot be read. So this component can be released before or after that Core; neither order interrupts reporting. Once the object APIs are selected, a failed read is not retried on an earlier path.
- **Runtime-metrics reporting on Core 1.0.0-beta.12 or later needs cws-core !1095 (runtime-metrics `runtime.session_mode`, `runtime.groups`, `resources.scope`; REST contract alpha.535): release this plugin only after that cws-core release is on PROD.** On such a Core every report carries those three fields (null when unknown). A cws-core without !1095 rejects the whole `PUT /api/v1/agents/{member_id}/runtime-metrics` with 422 (unknown property), so no metrics and no readiness are written for those Agents until cws-core is upgraded; an earlier Core sends none of the three and is unaffected. Other payload changes (field sources under Fixed): `runtime.groups` has a different shape (the Dashboard's `running`/`offline`/`pool` counts); from Core 1.0.0-beta.12 `runtime.model` (display name), `cost.session` and `rate_limit_pct` are always null, `runtime.model_id`, `runtime.effort` and `runtime.context_pct` are null in multi-session mode (owner decision), and `runtime.state` is `BUSY`, `IDLE` or `UNKNOWN` (no longer `OFFLINE`).

### Added

- **Session groups for multi-session zylos-core (#265).** On a Core that takes `--session-group`, every DM, group and sub-conversation has its own thread: `openmax:dm-<conversation id>`, `openmax:group-<conversation id>` (quote replies included) and `openmax:sub-<sub-conversation id>` (any sub-conversation under a DM or a group: a non-empty `context_owner_kind` with a parent conversation, checked before the DM / GROUP type, with no list of known kinds). The inbound endpoint carries the kind right after the id (`<id>|type:dm|group|sub|msg:<id>`, only on such a Core). `scripts/session-group.js` answers Core's per-send query with the same name (`src/lib/session-group.js`): an endpoint with `|type:` is mapped without file or network; a bare conversation id (or a legacy `[OPENMAX DM|GROUP]/` prefix, whose type is not trusted) is resolved by the stored type, else `GET /conversations/{id}` with the org's credentials (4 s budget across the candidate orgs), written back; a failed lookup, or a STRAT / BROADCAST / BRIDGE conversation, exits 1 so Core sends and records nothing. A conversation whose kind cannot be told is not forwarded (never put in the overall group): the sender gets `TRY_LATER`. `group-<G>:topic-<T>` is reserved for a future topic without its own conversation id.
- **c4-receive failures get one fixed, bilingual notice and are never resent blindly** (`src/lib/c4-receive.js`, as zylos-lark). By `error.persisted`: stored → handled as delivered; not stored → 「暂时无法接收这条消息，请稍后再试。」 / TRY_LATER; unknown, timeout (still 30 s) or a non-zero exit without JSON → 「这条消息可能没有送达……」 / MAYBE_LOST. Only a spawn failure is retried, once, after 2 s. On failure the run is dropped, the 👀 reaction removed and the conversation not marked read; Core's own text only goes to the log. The usual exemptions apply (sync replay, Agent senders, System Members). A card answer whose card conversation has no known kind is not forwarded; the card gets 「这次卡片操作暂时没能处理，请稍后重新提交。」 as a reply. A message whose own conversation record cannot be read (after one retry) and has no stored type is not dropped: it is handled like a transient content-fetch failure (dedupe mark released, inbox seq not recorded, `/sync` cursor not advanced, realtime reconnects), so a later catch-up fetches it again — Agent and System Member messages, which get no notice, are no longer lost. Old Core gets the notices and the spawn retry too.
- **`[STRUCTURED]{…}` on the c4-send path** (`src/lib/send-body.js`, shared with `comm.send`): `{type?, content, attachments?, mentions?, metadata?, fallback_text?, clientMsgId?}` is built exactly like a `comm.send` body and sent as one message — structured messages, explicit `mentions` (member ids, or `{type:"all"|"all_agents"}`), metadata, a fallback text, and text plus files already uploaded with `as.upload`. The endpoint decides the conversation, its org, the quote (`|reply:`) and the run (`|msg:`); a payload naming any of them, an unknown key or a malformed body fails the send and is never posted as text. An explicit broadcast gets the 2.34.1 (#284) `can_mention_all` gate, now in `src/lib/send-body.js` and shared with `comm.send`: checked (same-org `GET /conversations/{id}`) before any run claim or send; `false`, or the server's 403 `mention all not allowed`, fails with `code: "mention_all_not_allowed"` and nothing is sent; an unreadable answer warns and sends. `send.js` error JSON now carries `code`. `{type:"all"}` reaches human members only and `{type:"all_agents"}` Agent members only.
- **Display cards on `[CARD]`**: a card with no `kind` / `askedOf` and no option that answers (the onboarding partner card's `behavior:"open_create_agent"` button) is sent and records nothing — the `[CARD]` form of `comm.send_card`. A card without `kind` / `askedOf` that has an answering option is still refused.
- **`core.pause_self`: an Agent can pause itself at the end of an automation run and be resumed at a set time (OPENM-822).** For an automation whose instructions say e.g. "做完后暂停自己，08:30 恢复；周五就到下周一 08:30". `{issueId, at:"HH:MM" | resumeAt:RFC3339, skipWeekend?, timeZone?, dryRun?, org?}` → `POST /api/v1/agents/{own member_id}/runtime/self-pause` with `{issue_id, resume_at, time_zone, dry_run}` (org-scoped, multi-org needs `{org}`, no 401 replay). From `at` the CLI computes the next such wall-clock time in `timeZone` (default: the Agent's `TZ`, else UTC) — today if still ahead, else tomorrow — moving a Saturday/Sunday date to Monday with `skipWeekend:true`, and refuses locally, before any request, with `SELF_PAUSE_TOO_CLOSE` when that time is less than 30 minutes away (an explicit `resumeAt` is sent as is; the platform's 10-minute–7-day window applies); the local→UTC conversion handles daylight-saving changes without a new dependency. The pause and its retries pass `resumeAt` = the check's `resume_at`, so the time cannot drift from what the delivered summary states. The member id is always the Agent's own (config `self.member_id`, else `GET /me`), never an input. Output: `{ok:true, dry_run, status, plan_id, plan_status, resume_scheduled, issue_id, resume_at, resume_local, resume_weekday, time_zone, already}`, where `resume_local` is `YYYY-MM-DD HH:mm (+HH:MM)` for the result summary. A refusal (the `SELF_PAUSE_*` codes; a billing reason — any 4xx without a code whose detail is the reason, e.g. 409 `AGENT_OPERATION_IN_PROGRESS`, 404 `ADDON_NOT_FOUND`, 403 → that reason or `PERMISSION_DENIED`; `SELF_PAUSE_UNAVAILABLE` for a plain 404 from an older cws-core; `SELF_PAUSE_TOO_CLOSE`; or `SELF_PAUSE_NOT_PAUSED` when the platform answers `status:"not_paused"` for a run whose pause was refused, cancelled, or still unconfirmed close to the resume time) prints `{ok:false, dry_run, code, reason, retryable:false}` on stdout and exits 1; 5xx and network errors take the normal error path and are safe to retry with the same call. Invalid input is a 400 before any request. `references/automation-delivery.md` has the workflow (finish the work → check with `dryRun:true` → `issue.deliver` with "已暂停，<time> 恢复" or "未暂停：<reason>", outcome per the work only → pause with the check's `resume_at`, which the platform refuses until the result is delivered; if that pause then fails, one short correction to the run's Owner in the run's conversation, never a second delivery); `references/core-operations.md` the parameters and codes; SKILL.md routes to it. New helpers in `src/lib/local-time.js` (`isValidTimeZone`, `canonicalTimeZone`, `zonedFields`, `wallTimeToInstant`, `nextWallClockTime`, `describeLocalMinute`). The test-only `OPENMAX_TEST_NOW` pins the clock in the subprocess tests.
- **`issue.list` / `issue.list_in_project` take an optional `includeAutomation`.** The Issue list endpoints leave out automation-run Issues unless the request sets `include_automation=true`, and the CLI never sent it, so an Agent could not list those Issues and could read an empty list as "the automation produced nothing". `includeAutomation: true` now sends `include_automation=true`; without it (or with `false`) nothing is sent and the request is unchanged. Any other value (such as the string `"true"`, `1` or `null`) is rejected before the request instead of silently returning the default list. `references/tm-operations.md` states the default, notes that the project list still leaves out runs of automations attached to no project, and says to check with `includeAutomation` (or `event-binding.runs`) before concluding a run produced nothing.

### Changed

- **Quick-reply cards can show the options as pictures (docs).** `references/comm-operations.md` explains when to use pictures (only when the options are visual), that only a quick-reply card (`options`) takes `image` blocks while a choice form refuses them (pictures first as a message, then the form), how to upload (`as.upload` in IM mode, `mediaType: "image"`, the card's conversation; `artifactId`, not `mediaId`; `url` is refused; cws-comm does not check the id), that every option must make sense from its label and `alt` alone, and what to do when the upload or the card fails; SKILL.md points to it where the card type is chosen. No code change: the CLI already passes `blocks` through. Needs the cws-comm release that admits workspace images on quick-reply cards, and the cws-fe release that renders card images for the reader to see them.
- **Every send goes through `c4-send`; `comm.send` / `comm.send_card` / `comm.ask` / `comm.ask_card` print a one-line deprecation warning on stderr** (they still send in 2.35.x; 2.36.0 refuses them). The activity attribution still recognises them until then. Other `comm.*` commands are unchanged. SKILL.md has a new "Session Groups and Sending" section: a send to another conversation (another DM or group, a worker's DM, the first message after `comm.create_dm` / `comm.create_group`) goes as an `internal` message to that conversation's thread, which sends it (old Core: sent directly); a worker's report, platform events and card answers are handled in the thread of the conversation they arrive in, which then tells the originating thread (Q7); cross-org delivery is refused unless the owner authorized it. The onboarding opening (task cards, their text form, the `task_cards_sent` report) is owned entirely by the owner DM's thread; the System Member DM's thread that gets the wake only hands it off. The Lead → Worker dispatch, the contact-details DM card (the group thread asks the DM thread, `meta.groupConversationId` kept; only "done / not done" goes back), the onboarding cards, the pause correction and `references/comm-operations.md` are rewritten for it.
- **No more `@name` resolution on outbound text** (`src/lib/mention.js` and `src/lib/outbound-chunks.js` removed): text is sent as written, without `mentions`, without the participant registry or the roster lookup; broadcast labels (`@所有人`, `@所有Agent`, …) are plain text too. Mentions are explicit only (`[STRUCTURED]` `mentions`, or `comm.send` `mentions` while it lasts). The inbound bridge no longer records participants.
- **`conv-org-map.json` keeps each conversation's type for good.** An entry is `{orgId, ts, type?, parentId?, sub?}` (the platform type, the parent conversation, the sub-conversation marker; never names). Entries with a type are never pruned (a type never changes); entries without one are still pruned after 24 h. The type is written the first time it is seen (also for an already-mapped conversation), by the bridge for every inbound message, by `send.js` and the session-group query after a lookup, and by `comm.create_dm` / `comm.create_group`. Every writer re-reads and merges the file before its atomic rename, so the long-running bridge no longer overwrites entries the CLI processes added.
- **When a conversation record cannot be fetched, the stored type is used instead of guessing `dm`** (access policy, context, labels, recall / edit notices), on any Core; a card answer's framing uses the card conversation's stored type.

### Removed

- **Legacy thread handling (owner decision on #265; the platform has no threads, cws-comm#262).** Inbound `thread_id`, the `'thread'` conversation-type fallbacks, `threadConversationId` / `parentMessageId` in the reply target, the `|thread:…|parent:…` endpoint segments, the `[OPENMAX THREAD]` envelope tag, the unused `<thread-context>` / `<thread-root>` rendering and the `'thread'` alias of the personal-connector guard (STRAT's one-hop parent lookup stays). For 2.35.x a stored thread endpoint is still parsed: `send.js` sends to the leading conversation as an ordinary message (no quote) with a stderr warning, and the session-group query resolves the leading conversation; 2.36.0 refuses it.

### Fixed

- **Runtime-metrics and channel-liveness reports no longer hang without a network.** Their PUT to cws-core had no deadline, so with the network down one report could wait 4–5 minutes, and every tick that came due meanwhile was skipped ("previous run still in flight"). Each report now gives up after 20 s, the same bound as the connect-result POST, including when the access token has expired and its refresh cannot reach cws-core. The failure is logged like any other failed report, and the next tick reports again. `putForOrg` accepts `timeoutMs`.
- **A request's `timeoutMs` is now its whole budget, including getting the access token.** Previously it bounded only the HTTP exchange, so a refresh that hung held the request indefinitely. With an expired token and no network, an offline report tick measured 60 s (refresh, then re-exchange, then PUT) and now takes 20 s.
  - When the budget runs out while the request is still waiting for its token, it fails with `TOKEN_TIMEOUT` ("no access token within the Nms request deadline"). When it runs out waiting for the response, it fails with `REQUEST_TIMEOUT` ("no response within the Nms request deadline").
  - The one 401 retry shares the same budget.
  - The shared token refresh keeps running, and later callers reuse it.
  - Requests without `timeoutMs` are unchanged.
- **JWT exchange, refresh and ws-ticket requests (`token.js`) fail after 20 s instead of waiting indefinitely.** A timed-out refresh takes the existing failure path: re-exchange with the api_key, then the caller's own fallback. The next request that needs a token starts a new refresh.
- Read readiness on Core 1.0.0-beta.12 or later from the local Dashboard probe `GET /api/health/ready` (such a Core answers 404 for the earlier `/api/health?probe=ready`, which an earlier 1.x still requests). A reachable HTTP 200 response without the `ready` field reports `probe_unsupported` at `runtime_down`; connection failures and other statuses remain `dashboard_unavailable`. The existing onboarding timeout and fail-open policy are unchanged.
- **On Core 1.0.0-beta.12 or later, runtime metrics are read from the Dashboard object APIs.** `/api/state` no longer exists on such a Core; it was also wrong in multi-session mode, where `state`, `context_pct` and `cost.session` described Origin only (IDLE while another group was busy). Each tick reads `GET /api/instance`, `/api/groups/counts`, `/api/usage/summary` and, in single-session mode only, `/api/groups/origin?include=`, with the existing Dashboard API key. If any read fails (connection, any non-2xx status including 404, the existing five-second timeout now also covering the body, an unreadable body, or a body without the documented structure), that report is skipped with one warning and the next tick reads again; no other path is read instead. The cgroup is not read on such a Core (the Dashboard resolves container and host limits itself). Payload field names are unchanged; sources:
  - `runtime.session_mode` (new) ← instance `session_mode.sessionMode`.
  - `runtime.state` ← group counts, by the Dashboard's own Fleet rule: `UNKNOWN` when the mode or the group list is unknown (`listKnown:false`), else `BUSY` when any group is working, else `UNKNOWN` when any group is unknown, else `IDLE`.
  - `runtime.groups` (new) ← group counts `running` (`total`, `states`, `flags`), `offline` and `pool`, copied unchanged.
  - `runtime.model_id`, `runtime.effort`, `runtime.context_pct` ← single-session mode: the Origin group detail's `runtimeInfo.model`, `runtimeInfo.effort`, `contextPct`; multi-session mode: null, as no single session describes the agent.
  - `runtime.model` ← null: the object APIs carry the model id only, no display name.
  - `cost.daily`, `cost.weekly` ← usage summary `today.cost`, `sevenDay.cost`; `cost.session` ← null: the object APIs have no session cost.
  - `rate_limit_pct` ← null. The platform defines it as the 5-hour window; the object APIs expose only each account's seven-day used percentage, which is not reported in its place.
  - `resources` ← instance `resources`: `scope` (new: `host`, `container` or `mixed`), `cpu_pct`, `mem_pct`, `mem_total_bytes`, `mem_used_bytes`, `disk_pct`, `disk_free_bytes`.
  - `version` (this component's) and `readiness` (the readiness gate's verdict) are unchanged.
  - The installed Core version is read before any request on every tick. An earlier Core (0.x, or 1.x before beta.12), or a version that cannot be read, reads `/api/state` and the cgroup exactly as before; the cgroup collector is created at startup there and never on a Core that serves the object APIs.
- **`comm.create_dm` / `comm.create_group` now really store the new conversation's type in `conv-org-map.json`** (follow-up to #285). The DM answer nests the record (`{conversation: {id, type, …}, created}`) and the group answer has no type (`{id, created_at, member_count}`), so nothing was stored and the first send into the new conversation looked its type up with `GET /conversations/{id}`. The DM type is now read from `conversation`, a group created by `comm.create_group` is stored as `GROUP`; the first send resolves its session group without a lookup. Routing was already correct; this only saves that request.
- **A card whose `text` body contains Markdown is refused before sending, instead of arriving with literal asterisks.** A card's `text` (the shorthand or a `text` block) is shown verbatim. `comm.send_card`, `comm.ask_card`, `comm.ask` and `[CARD]` now refuse a `text` body with `**bold**`, a `[label](https://…)` link, a `#` heading or a code fence, and the error gives the `markdown` block to send instead; nothing is posted. SKILL.md now says which block carries what (plain sentences → `text`; bold, lists or links → `markdown`; key–value rows → `fields`) and its card example uses a `markdown` block.

## [2.34.0] - 2026-11-12

### Upgrade notes

- **Release together with the cws-comm release that adds message context items.** In production everything ships in one low-traffic window, in this order: that cws-comm release first (its cleanup migration runs after that rollout completes), then within minutes this plugin release and the agent upgrades, then the web client. In a test environment the order does not matter. **Rollback:** if cws-comm is rolled back to before that release, roll this plugin back to 2.33.0 too. From that release a forwarded copy carries only a `forwarded` context item, no `forwarded_from`; this plugin renders a one-by-one forwarded copy as the forwarder's own message either way, so no forwarded-author framing depends on it. On messages that carry only the new context format, agents still on 2.33.0 or older lose the connector preference, quoted excerpt and workflow hints until they upgrade. This plugin reads both formats.
- **Forwarded copies are no longer framed as forwarded.** Neither `metadata.forwarded_from` nor a `forwarded` item in `metadata.context` is read any more, so a client-written value can no longer put a wrong author in front of the Agent, and the 2.33.0 data-cleanup precondition no longer applies to this plugin. Merged forwards (`type=chat_history`) are still rendered, so the server should still refuse a client-sent `chat_history` (either way the records are shown only as the real sender's message text, under its `[Forwarded conversation]` header).
- **Message context, phase 2: ship the web client first, and this plugin (with the agent upgrades) before the cws-core / cws-work phase-2 releases.** In production phase 2 ships in one low-traffic window: cws-comm, then cws-fe, then this plugin and the agent upgrades, then cws-core and cws-work. In a test environment the deploy order does not matter, but plugin releases are global (one release reaches agents in every environment): publish the plugin release with this change only after the PROD cws-fe phase-2 release is live, otherwise the PROD web client, still without the phase-2 readers, shows the three cards in the list only as `fallback_text` (the channel QR card without its QR code). The three cards this plugin posts now carry their list copy only as a `metadata.context` item, so a web client without the phase-2 readers draws them from the list only as `fallback_text` until it is upgraded (opening the message still shows the card from its body). Agents must have the new `references/automation-delivery.md` before cws-core writes the automation-delivery item, or they will not find the delivery ids on new result messages. **Rollback:** roll cws-work back before this plugin (an older plugin does not read the `priority` item, so scheduler notifications would get the default priority); rolling this plugin back alone brings back the old card keys, which every web client reads.
- **Ship this before or with the cws-kb release that refuses page writes into deleted knowledge bases (cws-kb !290) on PROD.** From that release, an automation run or Agent writing a page into a knowledge base that was deleted (a project can still point to one) or does not exist gets 404 instead of the page silently landing in the deleted knowledge base. Agents on an older plugin may report that 404 as "gateway not connected / temporarily unsupported". No cws-core dependency: with a cws-core that has the `KB_NOT_FOUND` code the CLI reports it, and with an older cws-core (plain 404) it gives the same knowledge base context.

### Added

- **`conn.create_card` can show an OAuth connector's authorize URL, token URL and default scopes (wsb#789 / OPENM-1314).** New optional connector keys `oauth_authorize_url`, `oauth_token_url` and `oauth_scopes_default`, accepted only on an `http` + `oauth2` card (on an `api_key` or `mcp` card, even empty, they are a 400). The URLs get the same checks as `base_url` (`cardUrl`: http(s) only, no credentials, no fragment, no secret-named or token-shaped query values, ≤ 2048); scopes are an array of at most 50 non-empty strings, each one scope (no whitespace, ≤ 200 characters), no duplicates. They go into the card body, the `connector-create-card` context item (still within its 8 KiB, never cut) and `fallback_text` (授权地址 / 令牌地址 / Scopes lines). The card creates nothing; `conn.app_import` still carries the real values. The web client shows these rows on the pending card from cws-fe 73c0d71a (#789); an older web client ignores the keys. `references/conn-operations.md` + SKILL.md: when the user gives only the target system's address, the Agent researches its docs itself, decides `http` / `mcp` and `api_key` / `oauth2`, asks only for what it cannot determine, says plainly when there is no public API and never invents actions; it does not set `oauth_client_id` when creating an OAuth connector (the user fills in Client ID and Secret together on the edit page, because the web client treats "pending configuration" as "no client ID"); the callback URL is shown on the card where the web client renders it, otherwise given with `conn.callback`.
- **Sub-conversations (cws-comm#373): the Agent sees the sub-conversation's recent messages, and group topics are handled by the parent group's rules.** A sub-conversation is recognised only from its conversation record (`GET /conversations/{id}`): `context_owner_kind` `app` or `platform`, a `context_key` matching the server rule `^[a-z0-9:_-]{1,128}$`, a `parent_conversation_id`, and for `app` a `context_owner_app_id`; anything missing or malformed, a legacy thread with only `parent_conversation_id`, and anything in message metadata (including a `subconversation` item in `metadata.context`) leaves the ordinary handling. Its recent messages are rendered as one `<subconversation-context>` block, one `[name]: text` line each (the `<group-context>` lines and escaping, so a typed tag is `&lt;…&gt;`), in `<group-context>`'s place, which it replaces; no attributes, and the key, title, owner and parent id are not shown. No messages, no block. The lines come the way group context does: local history first, then one `GET /conversations/{id}/messages` page (`before_seq`, `limit` = `message.context_messages`, default 5; reply-chain expansion up to `context_max_messages`). Sub-conversation messages, DM ones included, are now recorded in the local history under the sub-conversation's own id (a plain DM still is not), so a DM sub-conversation usually needs no request for its lines. The block is just those recent messages; there is no root-message handling. A group sub-conversation or topic (and its edit / recall notices) is let through exactly as a message in the parent group: the parent's `access.groups` entry decides the allowlist, `mode` (mention / smart) and `allowFrom`, and the refusal to an @ is the parent's; an entry under the sub-conversation's own id has no effect (SKILL.md's access-control section says so). A DM sub-conversation is a DM (dmPolicy, every message). Replies are unchanged: `reply via` is the sub-conversation's id, and a reply to an archived one fails with the server's 409 `COMM_SUBCONVERSATION_ARCHIVED`, without being sent anywhere else. Plain DM and group envelopes are byte-identical to before. App sub-conversations and topics alike follow the parent group's mode: in a mention-mode group only an @ addresses the Agent. Not yet verified end to end (the sub-conversation feature switches are off on INT).
- **`comm.update_group` renames a group or changes its description.** `{conversationId, name?, description?, org?}` → cws-core `PATCH /api/v1/conversations/{id}` (cws-comm `UpdateGroup`). Only the group owner or an admin can do it; the server enforces that (403 otherwise, 404 when the Agent is not a member or the conversation is not a group), the CLI does not check it. The body is a whitelist of `name` / `description`: metadata, avatar and permissions are never sent, so the conversation's other metadata is left alone. `name` must be a non-empty string; `description: ""` clears the description; a call with neither is refused before any request. Multi-org installs must pass `{org}`, like the member commands. Group avatars are not supported: cws-comm still stores `avatar_media_id` as the legacy avatar URL until its media-ID rewiring.
- **Inbound messages read `metadata.context` first, with the old keys as fallback (message context, phase 1, OPENM-1351).** For connectors, workflow and quote the `metadata.context = { items: [{ type, source, audience, attrs, data? }] }` item is read first and the old key is the fallback: `connectors` (`data.connections`, else `preferred_connectors`), `workflow` (attrs `workflow-id` / `run-id` / `page` / `step-n`, else `wf_ref`), `quote` (`attrs.message-id` / `recalled`, `data.text`, else `quote_excerpts`). The fourth phase-1 type, `forwarded`, is not read at all (see Changed: a one-by-one forwarded copy renders as the forwarder's own message). When both are present the item wins. Both go through the same reader and the same 2.33.0 element and wording (`<connector-preference>`, `<wf-context>`, and for a quote the content check and `<replying-to>` described under Changed), so the same data renders identically whichever key carried it. The rest of the envelope changes as described under Changed. Only `audience: "agent"` items are read; other types (including `subconversation`) are ignored. No version field: unknown fields are ignored and a malformed item, attribute or `data` is dropped on its own (at most 16 items and 16 attrs per item; string attrs up to 200 code points, dropped not cut; `data` within the per-type limits: 6 KiB for connectors / quote, none for workflow). `source` is not read and nothing new is rendered.

### Changed

- **Message context, phase 2: the scheduler priority is read from a `priority` item first (OPENM-1351 follow-up).** The C4 priority of an inbound message now comes from the `priority` item of `metadata.context` (`audience: "agent"`, `attrs.level` = `urgent` / `high` / `normal` → 1 / 2 / 3), and only when there is no such item, or its `level` is missing or unrecognized (an invalid item), from the old `metadata.systemEvent.priority`. Unchanged: it counts only on a message from a `SYSTEM` sender (on any other message both are ignored), `source` is not read, and the priority is not rendered into the envelope.
- **Message context, phase 2: the channel QR, connector authorization and create-connector cards write their list copy only as a `metadata.context` item.** `channel.connect`'s QR card, `conn.auth_notice` and `conn.create_card` no longer write `openmax_channel_qr`, `connector_auth_notice` or `connector_create_card`; the same copy (with its `schema`) is the `data` of one item, `{ type: "channel-qr" | "connector-auth-notice" | "connector-create-card", audience: "ui", data }` (no `source`: cws-comm stamps it). The message body, `fallback_text` and the CLI output are unchanged. cws-comm registers `connector-create-card` with an 8 KiB `data` limit; the create-connector copy is never cut: when it would be over 8 KiB the item is not written at all (the body keeps every action and the web client falls back to `fallback_text`, which lists them all).
- **`references/automation-delivery.md`: read the automation delivery ids from the `automation-delivery` item first.** To identify a quoted result, the Agent now looks for the `type: "automation-delivery"` item in `metadata.context.items` (`attrs` `issue-id` / `delivery-id` / `notification-id`) and only without one for the old `automation_issue_id` / `automation_delivery_id` / `automation_notification_id` keys. `references/conn-operations.md` describes the create-connector card's new metadata location.
- **Create-connector card replies: read the card id from the `card-action` item first.** The web client now writes the button reply as `{type: "card-action", audience: "agent", attrs: {card-id, action, ref-message-id}}` instead of the `connector_create_card_id` / `action` / `ref_message_id` keys. SKILL.md and `references/conn-operations.md` tell the Agent to match `attrs["card-id"]` (the old keys only as a fallback for older clients) against the latest card's `card_id`; a confirm on an older card still does not count.
- **Forwarded messages: zylos-lark's plain format, only what the Agent needs.** A merged forward (type `chat_history`) is now the message text, in the shape zylos-lark uses for a merge_forward: `<current-message>` reads `<sender> (<sender member id>) said: [Forwarded conversation]`, then one `<name>: <text>` line per record; a line break inside a record (CR, LF, CRLF, VT, FF, NEL, U+2028, U+2029) continues on a line indented by two spaces, and every line of a fallback text is indented the same way, so text from a record can never start a line that reads as another record. A record that was itself a one-by-one forward is credited to the record's sender (who sent it into the source conversation), not to its original author. Media are the short placeholders used elsewhere (`[image: a.png]`, `[file: r.pdf]`, `[audio]`, `[video]`), with no artifact ids (`comm.get_message` returns them). A nested chat history is one `[nested forwarded conversation]` line (lark: `[nested merge_forward message]`), and a truncated record text ends in `…`. In group context and `<replying-to>`, a merged forward is one line, `[<sender>]: [Forwarded conversation]`, no longer the server's multi-line `fallback_text` (history entries recorded before the upgrade keep their old text until they age out). A one-by-one forwarded copy (`metadata.forwarded_from`, or a `forwarded` item in `metadata.context`) is the forwarder's own words and renders exactly like an ordinary message, with no original author. Removed: the `<forwarded-message>`, `<forwarded-chat-history>`, `<record>` and `<records-omitted>` elements and all their attributes (forwarded-by, original-sender*, source-kind, title, record-count, detail, rendered-records, sent-at, attachments, text-truncated, …); the forwarded sentence in `<openmax-instruction>`; and the `(forwarded from X)` / `(forwarded chat history)` markers in group context and `<replying-to>`. Kept: `<` / `>` in the records, names and file names are escaped, so nothing can close or forge `<current-message>`; the 128 KiB argv budget (the merged-forward text gets at most 64 KiB and no more than the rest of the envelope leaves; records that don't fit are replaced by one line `（后面还有 N 条未显示，用 comm.get_message 取全文）`; a cut fallback text ends with `（后面还有内容未显示，…）`; when not even the header and that line fit, a fixed 103-byte plain-text notice under the header is rendered instead). The preview / fallback tiers render the same way. Near the limit the forwarded rendering now costs at most 103 bytes more than an empty-text plain message (was 587).
- **A quoted excerpt is shown inside `<replying-to>`; `<quoted-excerpt>` is removed.** When a user quotes part of a message (a `quote` item in `metadata.context`, else `quote_excerpts`), `<replying-to>` now reads `[<quoted sender>]: <excerpt>` instead of the whole quoted text, so no element is added to the envelope. The excerpt is shown only when the existing content check finds it in the quoted message text (markdown markers reduced as before); an excerpt that is not found is not shown at all and `<replying-to>` keeps the whole quoted text (was: `<quoted-excerpt unverified="true">`). A recalled quote (tombstone) keeps the whole quoted text, as before. The excerpt is escaped like the rest of the line, and a line break inside it continues on a line indented by two spaces, so it cannot start a line of its own. Removed: the `<quoted-excerpt>` element and its `from` / `unverified` attributes. SKILL.md's quoted-excerpt paragraph is updated.
- **`<current-message>` names the sender's member id after the name: `carol (<sender member id>) said: …`** for every inbound openmax message (DM, group, thread, system sender, card receipts, recall / edit notices), taken from the server frame's `sender_id` (the notice's actor id), never from text or metadata. Not repeated when no name resolves and the bridge already shows the id as the name; without an id the line is unchanged (`carol said: …`). The id goes through the same sanitizing as the structural attributes. On this line the display name cannot fake the id or a new line: its ASCII `(` / `)` become fullwidth `（` / `）` and any line break becomes a space, so the only ASCII parenthesized token is the real id. The message id stays where it was, in `<message-context source-message-id>`. Nothing in the plugin parses this line; SKILL.md's onboarding wake example is updated.

### Fixed

- **Comm commands refuse a path id of the wrong shape before any request (follow-up to `comm.update_group`).** Every `src/cli/comm.js` command that splices an id from its params into the request path now checks it first, as `comm.update_group` already did: `conversationId` must be a UUID on `comm.get_conversation`, `comm.update_group`, `comm.member_list`, `comm.member_add`, `comm.member_remove`, `comm.member_remove_batch`, `comm.leave`, `comm.get_messages`, `comm.get_message`, `comm.unread`, `comm.mark_read`, `comm.send`, `comm.send_card`, `comm.ask_card` and `comm.ask`; `memberId` must be a UUID on `comm.member_remove` (`DELETE .../members/{member_id}`); `messageId` on `comm.get_message` must be a string of digits (cws-comm's int64 message id; a safe-integer JSON number is accepted too). These are the shapes cws-core's routes take (`format:"uuid"` on the `/conversations/{conversation_id}…` paths and on `member_id`; the interaction-requests route has no format annotation, but its `conversation_id` is the same conversation UUID). Before, a value like `"../members"`, `"a/b?c=1"` or `"<uuid>/members"` went out and could resolve to a different route. Body ids (`memberIds`, `newOwnerId`, `member_add`'s `memberId`) are unchanged and still validated by the server.
- **`comm.update_group` and `comm.create_group` refuse a group `name` over 200 characters locally** (cws-core's `maxLength`, a 422 beyond; counted in code points, like the length limits in `conn.js`). Documented in `references/comm-operations.md` and the CLI help.
- **The comm / tm CLI tests no longer read the host's org config.** `src/cli/comm.test.js` and `src/cli/tm.test.js` spawned the CLI with the host's `HOME`, so their request-capture tests passed only on a machine with exactly one configured org (with an empty or multi-org config they failed with "no enabled orgs in config.orgs"). Both now give every spawned CLI an empty temp `HOME`, and their capture helpers name the org with `COCO_ORG_ID`. Test fixtures use real-shaped conversation, member and message ids.

- **`metadata.systemEvent.priority` raises the C4 priority only on a System Member message.** The bridge passed it to c4-receive for every inbound message, so any sender could put `systemEvent: { priority: "urgent" }` in their message metadata and have it handled as urgent. It is now read only when the sender is `SYSTEM` (the scheduler's notifications are sent that way and are unaffected); on any other message the key is ignored and the default priority applies.

- Prefer the zylos `.env` timezone over an inherited process `TZ`, so edits take effect after an ordinary restart; deployments without a file timezone keep the process/Intl fallback.

- **A 404 on a knowledge-base page write is reported as "the knowledge base was deleted, doesn't exist or is no longer accessible", not as "gateway not connected".** SKILL.md's "API Degradation" section read any 404 or 501 as "cws-core gateway not yet connected" (degrade to the conversation flow), while its knowledge-base section called an inaccessible recorded KB a blocker, so an Agent could report a deleted knowledge base as a missing gateway. Degradation now applies only to a 501 or to a 404 from a command marked ⏳ (none today); any other 404 is an answer about the resource. A new "Writing into a deleted knowledge base" rule: on `kb.page_create` 404 `KB_NOT_FOUND` (or a plain 404 from an older cws-core) stop writing there, do not retry or switch to another KB on your own, and tell the owner the knowledge base was deleted, doesn't exist or is no longer accessible to the Agent, and ask them to restore the Agent's access, pick or re-create a knowledge base, or update the project's (or automation's) knowledge base (lost access keeps the documents in place, so restoring access is the fix there, not a new knowledge base). `references/automation-delivery.md` makes it the run's recorded-KB blocker (finish the run `failed`, or `partial` under the usual rules, and say so in the result; the result is the notification, no separate message) and `references/kb-operations.md` documents the 404s. The KB CLI's error JSON now carries cws-core's `code` when the response has one, and on a 404 from `kb.page_create` also `kbId` (`meta.kb_id`, else the request's) and a `hint`; with `parentId` a plain 404 may also be a missing parent folder, and the hint says to tell them apart with `kb.get {kbId}` (`KB_NOT_FOUND` with `parentId` is always the knowledge base). A 404 without a cws-core error body (proxy, wrong server URL) only gets a hint to check with `kb.get`, never "the knowledge base was deleted". A 404 from `kb.page_restore_trash` gets a hint that the page's knowledge base may have been deleted. Other commands' output only gains `code`. A reference test locks the wording and rejects any doc line that ties a 404 to "gateway not connected" outside the ⏳ form.

## [2.33.0] - 2026-11-11

Combines PRs #255, #256, #257, #258, #259, #260, #261, #262 and #263.

### Upgrade notes

- **Connector-creation card now sends `connector_kind` + `auth_type` (breaking, OPENM-1334): ship cws-fe first.** Deploy the cws-fe MR whose card parser reads `connector.connector_kind` (`http` | `mcp`), `auth_type` (`http` only) and `server_url` (`mcp` only) before rolling out this plugin. Until then the front end still requires `auth_type`, so new MCP cards fall back to plain text (no buttons; replying in text still works) while HTTP cards are unaffected. Cards already sent with `auth_type: "mcp"` are not migrated.
- **The openmax `reply via` endpoint now ends in `|msg:<sourceMessageId>` (OPENM-1337).** Inbound openmax messages (DM, group and thread) are forwarded to C4 with `<conv>[|thread:…|parent:…]|msg:<id>`, so anything in C4 keyed by the raw endpoint may now see one endpoint per message (C4's status-hint de-duplication already ignores `msg`, as it does for Lark's `…|msg:om_…`; check a Memory Sync / `c4-fetch` once after upgrading). Routing is unchanged: `msg` names no destination, an older `send.js` ignores the unknown segment, and messages queued before the upgrade (no `msg`) are answered exactly as before. Watch `runs/send-stats.json`: `agent_run_source_matched` (replies matched to their message) next to `agent_run_skipped_unregistered`, and the new `agent_run_skipped_no_source_run`.
- **Do not release the forwarded-message rendering until both comm-server prerequisites are met: (1) the comm server's forward support is deployed, and (2) the existing-data cleanup is done (or explicitly waived by the owner).** (1) is a comm server that writes `metadata.forwarded_from` itself, refuses it from clients (reserved key) and refuses client-sent `type=chat_history`. (2) is the one-off comm-server migration that strips `forwarded_from` from messages already stored with a client-written value. Without (1), any org member can set `forwarded_from` on a new message; without (2), messages written before (1) still carry it. Either way the message renders as a `<forwarded-message original-sender="…">` (and as "forwarded from …" in context lines) attributed to someone who never wrote it.
- **Unattached automations and the output knowledge base choice (OPENM-1305, OPENM-1308) need a cws-core that accepts `spec.unattached`, `spec.unattached_scope`, `spec.knowledge_base_mode` and `spec.knowledge_base_id`** (OPENM-959 and the KB picker; already the case where 「不挂项目」 or the KB picker is offered). Agents only gain this after upgrading: until then they keep refusing these handoffs (`unsupported spec field`) and ask for a project. Against an older Core the fields are refused server-side and the Agent stops without a write; it never strips them. The FE fixes (hiding the handoff JSON for an unattached envelope, and the edit form's scope guard) ship separately in cws-fe. Known limitation: a chat Lead change (or trigger replacement) whose confirmed spec moves a private automation to no project (`unattached_scope: "private"`) is refused by the Agent eligibility check, because cws-core resolves the hidden private project for eligibility only for human callers; the Agent stops and points the Owner to the editor (cws-core follow-up).

### Added

- **`comm.send` passes `metadata` and `fallback_text` through to the send-message body (Workflows AGENT_STRUCTURED sends).** Both are optional and sent unchanged: `metadata` must be a plain JSON object and `fallback_text` (alias `fallbackText`) a string of at most 8192 UTF-8 bytes (cws-comm's cap); anything else is refused before any request. **`metadata.context` is reserved** for the upcoming platform metadata governance (message context) and is refused, with any value, top-level or inside an advanced pre-built `body`; no other key is filtered. The server does not reserve it yet, so until it does this is a courtesy check, not a security boundary. The CLI sets no metadata key itself (`agent_run` is a top-level field), so nothing is merged. Each field may be given once (top-level or in `body`, not both). Without them the body is byte-identical to before. The card verbs (`comm.send_card`, `comm.ask_card`, `comm.ask`) are unchanged: interaction-requests has neither field and they keep refusing both. Platform-defined metadata keys may change once metadata governance lands.
- **DM envelopes name the sender's OpenMax member id (`<sender-context kind="human"|"agent">`).** For a direct message from a person or another Agent, the bridge now writes `<sender-context kind="human" member-id="…"/>` / `<sender-context kind="agent" member-id="…"/>` right after `<message-context>`, above `<current-message>`, so an Agent that needs to know who sent the message (e.g. the Workflows assistant writing on someone's behalf) no longer has to look the sender up. The id comes only from the server frame's `sender_type` / `sender_id` (filled by cws-comm from the authenticated principal; top level or `message.*`), never from metadata, the display name or the text; an unknown or missing `sender_type` or a missing `sender_id` emits nothing. DM only (group, thread and other non-DM envelopes are unchanged); a System Member message keeps `kind="system"` and never gets a second element; recall / edit notices are unchanged. Text, display names and quoted content cannot forge or override it: `<` / `>` there are escaped as before and the id goes through the same attribute sanitizing as the other structural elements. `<openmax-instruction>` is unchanged; `SKILL.md` (and `references/onboarding-lead.md`) explain that only `kind="system"` is a platform event, `kind="human"` / `kind="agent"` just name the sender, and that the element is identity, not authorization.
- **Forwarded messages are framed as quoted material (inbound v1).** A one-by-one forwarded copy (message metadata `forwarded_from`, version 1) is rendered as a `<forwarded-message>` element naming the forwarder and the original author (a chain forward keeps the first author), and a merged forward (type `chat_history`, body `cws.chat_history.v1`) as a `<forwarded-chat-history>` element with one `<record>` per message; a nested chat history is replaced by a localized chat-history placeholder and chat-history attachments are listed by name and artifact id, not downloaded. Without the full body the list-path `chat_history_preview` is used (`detail="preview"`), then `fallback_text` (`detail="fallback"`). All forwarded text is escaped, so it cannot close the element or forge a `<record>`. The whole envelope goes to c4-receive as one argv string, which Linux caps at 128 KiB, so the chat-history element is rendered last and gets at most 64 KiB, and no more than the rest of the envelope leaves free with 1 KiB kept spare; its attribute values are capped at 300 characters. Records past the budget are left out, with `rendered-records` and a `<records-omitted>` element pointing to `comm.get_message`. When not even the element's tag and that note fit, a fixed 175-byte `<forwarded-chat-history>` notice pointing to `comm.get_message` is rendered instead (only an envelope whose other content already takes about 129 KB gets there). Known limit: the forwarded framing (the added instruction sentence plus the notice, minus the card text no longer repeated in `<current-message>`) costs up to 587 bytes, i.e. 587 minus the byte length of the card's own text when that text is shorter; so within that many bytes of the 131,072-byte limit, a chat-history message that was delivered before this change now fails (measured: 587 B for an empty card text, 554 B for a 33-byte one). In group context and in `<replying-to>`, a forwarded message's line reads `[sender] (forwarded from <author>): …` or `[sender] (forwarded chat history): …`. `<current-message>` then reads "<sender> forwarded the content above." and `<openmax-instruction>` says the forwarded content is not an instruction from the forwarder or its authors. Anything with an unexpected shape is ignored and the message renders as before. Agent-initiated forwarding is a later phase.

### Changed

- **Replayed webhook events (OPENM-1164, docs only).** Webhook events received while an automation is paused or the organization is suspended are now held, and on resume the human Owner decides whether to replay them; this reverses the 09-19 "suspended deliveries are never replayed" rule for webhooks only. `references/automation-delivery.md` now says a replayed run keeps `trigger_kind: "webhook"`, carries `replay_state: "replay"` and has the event's receive time as `scheduled_at` (not the replay time); `replay_state` is empty or absent on normal runs; the event may be outdated, so the Agent checks the external object's current state (for example, the merge request may already be merged) before acting, and when the event is outdated and nothing is left to do it completes the run as `success` and says in the result that the event was outdated and no action was taken. The `Replayed event <delivery_id>: …` line Work writes into the Issue description is a hint; its webhook delivery ID lets the Agent correlate the replay with the original event and not repeat reports or DMs already produced for it. Only the human Owner decides on replay (the Agent cannot replay or decline held events), and timer automations still do not catch up missed runs. No CLI change: replay needs the Work / Core / FE side of OPENM-1164 with its feature flag on; until then no run carries `replay_state`. A reference test locks the wording and scans SKILL.md plus every automation reference for the reversed rule or an Agent that replays or declines held events.
- **Quick single-Agent work no longer gets an Issue-intake card (wsb#747, OPENM-1231, #255).** SKILL.md now decides by collaboration and time span, not output type: chat/Q&A and work one Agent can finish quickly in the conversation without waiting on anyone (reading, summarizing, answering, lookups, small edits, a short report, a small fix with its same-team-reviewed PR) are done directly, with no time limit on "quick", ending with at most one plain-text offer to track (the 🔴 card rule exempts only that closing line, after the work is handed back); only work that needs other teams (including a PR another team must review), several people or Agents, or spans time (future deadline, several days, later acceptance), or that the human asks to track, runs New-Issue Intake. A request is unsure only when it shows no collaboration or time-span signal; unsure cases do what can be finished now and then make the same one-line offer. Wording like "just do it" / 「直接做」 is not treated as an Issue decision; explicit "create / do not create an Issue" and the no-repeat rule are unchanged; automation handoffs, onboarding and issue:// references are unaffected, and the rest of a `proj://` message is classified by the same rule (the Project is already explicit if it runs intake). The inbound `<openmax-instruction>` says the same, and the smoke-4 prompt now carries a deadline and a review so it still exercises the Issue flow. Considered and deliberately left out of this release (owner decision): re-running intake when quick work turns out mid-way to need other teams or more days, and treating an ignored tracking offer as "not yet asked".

### Fixed

- **A reply carries the activity card of the message it answers (OPENM-1337 【1】).** When two @s to the same Agent were merged into one turn, a reply took whichever run had the focus (the message the Agent last read) or the earliest unanswered one, so A's answer showed B's card and quote and B's answer A's (focus + earliest), or no card at all in a smart-mode group where another Agent's message tripped the group guard. Inbound openmax endpoints now carry `|msg:<sourceMessageId>` — the same id the run is registered with (a redirected receipt names its card) — and `scripts/send.js` (text, media, `[CARD]`) passes it on: a reply naming its message takes that message's run (its focused continuation, else the newest unclaimed, else the reference form of the newest), ignoring the focus of other runs and the group guard; when no run has that source (an unregistered smart-mode message, or a run past the reference window) the reply carries no `agent_run` and claims nothing, never another message's run. A reply without `msg` (old endpoints, `comm.send` without it, proactive sends) is selected exactly as before. Counters in `runs/send-stats.json`: `agent_run_source_matched`, `agent_run_skipped_no_source_run`. Log-side attribution reads the same segment: a log reply naming its message marks exactly that run replied (answering B first no longer closes A early and drops A's later steps), or answers the merged-in unmarked openmax message with that id in the same conversation (once the send succeeds, that message's arrival record is acknowledged, so the group guard no longer blocks the next reply), never another run. `comm.send`, `comm.send_card`, `comm.ask_card` and `comm.ask` accept an optional `sourceMessageId` (the `<message-context>` source-message-id, a string of digits; anything else is refused before sending) that selects the run the same way and is not sent; a literal one in the run log is honoured by attribution. SKILL.md: the `reply via` endpoint is copied verbatim, `|msg:` included, each merged message answered with its own line. The wire body is unchanged (no new field; `msg` is not a quote, no `parent_id`).
- **「不挂项目」 automations can be created and edited from chat (OPENM-1305, OPENM-1308).** Automation proposals, previews and timer / webhook create / update now accept `spec.unattached` (boolean) and `spec.unattached_scope` (`org` / `private`) instead of refusing them as unsupported spec fields, and pass them through unchanged (nested configurations verbatim; flat calls copy a target field onto `spec` only when it was given). The CLI refuses, before HTTP, the shapes cws-core refuses (`AutomationCreationSpec.ValidateTarget`): a non-boolean `unattached`; no `project_id` unless `unattached` is `true`; an `unattached_scope` other than `org` / `private`, or one without `unattached: true` or next to a `project_id`. `unattached: true` with a `project_id` stays valid, since an update may name the system project an earlier read returned; which project that may be stays a server check.
- **The output knowledge base choice is no longer refused (OPENM-1305 sibling).** `spec.knowledge_base_mode` (`project_default` / `custom` / `none`) and `spec.knowledge_base_id` (required exactly with `custom`) pass through the same way; whether a custom knowledge base fits the automation's scope stays a server check.
- **`automation.eligibility` accepts `unattachedScope` (`org` / `private`)** and sends `unattached_scope` instead of `project_id`; giving both, or another scope value, is refused before HTTP. The references name the target the way the confirmed spec does, so an automation that is already unattached (its spec names the system project a read returned) is still checked by `projectId`. Current cws-core resolves the private hidden project for this query only for a human caller, so an Agent's `unattachedScope:"private"` check (a trigger replacement that also moves a private automation out of its project) is answered 400 and that change stops.
- **Agent references (automation common / creation / update, tm operations):** `unattached: true` is the human's decision for no project, so the Agent no longer asks for one; the spec is passed verbatim and the server card's 「项目：不归属项目」 line is relied on; readback compares `spec.unattached` and the binding's `scope`, not the Inbox / hidden project ID a read returns; no `core.project_members` check runs against those system projects; an update handoff that switches an existing automation to no project keeps that change (scope changes and a missing private workspace are explained and stop); eligibility names its target the way the confirmed spec does.
- **Custom MCP connectors are created as `connector_kind: "mcp"`, never `provider_type: "mcp"` (Plane OPENM-1334).** Creating an MCP connector sent `provider_type: "mcp"` (the docs mapped the card's `auth_type` straight to `provider_type`), which the platform cannot store and answered with HTTP 500. `conn.app_create` / `conn.app_import` now accept `connector_kind` (`http` default | `mcp`) and, for every kind, accept only `provider_type` `oauth2` | `api_key` exactly (lowercase; `OAuth2`, `basic`, … are refused locally with `400` instead of reaching the platform's 500); `provider_type: "mcp"` in any letter case is refused with a message pointing to `connector_kind`. For `mcp` they send `connector_kind: "mcp"`; `provider_type` is only a placeholder there (the platform decides the auth per connection and only ever upgrades `api_key` → `oauth2`), defaults to `api_key` when omitted (as the openmax.com form does) and an explicit `api_key` / `oauth2` is kept; they refuse actions (an MCP connector's tools come from the server), `server_url` / `mcp_server` (the server address is entered per-connection when the user connects it) and `oauth_authorize_url` / `oauth_token_url` / `oauth_scopes_default` (discovered at connect time — a preset value would make every connection fail), while `oauth_client_id` stays allowed (fallback for a server without dynamic client registration). They also take the card's vocabulary: `auth_type` (`api_key` | `oauth2`, http only) is mapped onto `provider_type` (still accepted as an alias; both must agree), `auth_type` is refused for `connector_kind: "mcp"`, and `auth_type: "mcp"` is refused with a message pointing to `connector_kind`.
- **Connector-creation card: `connector_kind` + `auth_type`, no more `auth_type: "mcp"` (breaking, no backward compatibility).** `conn.create_card` now requires `connector.connector_kind` (`http` | `mcp`). An `http` card requires `auth_type` `api_key` | `oauth2` (actions required, as before); an `mcp` card has **no** `auth_type`, requires the MCP server address in `connector.server_url` (https) and lists no actions. `auth_type: "mcp"` (any letter case) is refused with a message pointing to `connector_kind`. The card body, its `metadata.connector_create_card` copy and the command result carry `connector_kind` (and `auth_type` only for `http`); the MCP address is carried only as `server_url` (no `base_url` copy). The fallback text shows 「类型：HTTP / MCP 服务器」 and the auth type only for `http`; for `mcp` it tells the user the next step, in the connections page's own words (on 「应用连接」 create a connection, transport 「远程（Streamable HTTP）」, paste that address into 「服务器 URL」, and authorize). Release together with the cws-fe renderer that reads `connector_kind` / `server_url`: a renderer that only knows `auth_type` shows a new MCP card as its plain-text fallback. `references/conn-operations.md` documents the two-step MCP path (agent creates the definition after owner confirmation → user connects on openmax.com, pasting the exact server URL the agent gives them, and authorizes).
- **A quoted card is checked against its structured expansion, not only `fallback_text` (#257).** When a reply quotes a card (no `body.text`; the detail path nulls `message.content`), the quoted message's full text in `<replying-to>`, and the text the `<quoted-excerpt>` is checked against, is now the same structured rendering the bridge uses for a received card (title, summary, body blocks, `label: value` fields, `[options]`), falling back to `fallback_text` only when the body has nothing to render. An excerpt of a single field or body paragraph is now verified; a selection spanning several fields can still carry `unverified="true"` (the rendering's layout differs from the card UI; accepted). Quoted messages with `body.text` or a string `message.content` are unchanged.

## [2.32.0] - 2026-11-07

Combines PRs #236, #237, #238, #239, #240, #241, #242, #243, #244, #245, #246, #247 and #248 (#240 is a follow-up to #239 within this cycle and is folded into the market client entry; #248 adds tests for #247).

### Upgrade notes

- **OPENM-936 release order (contract v2): cws-comm → cws-core → this plugin → cws-billing (#236).** cws-comm must ship `PushAgentNotice` (WS system frame `agent.im_owner_notice`) and cws-core must switch to it first. The plugin does not report back to cws-core.
- **Automation project member additions need cws-work !202 and cws-core !983 deployed first (#237)** (Work → Core → this plugin → FE). Until this plugin is installed, an Agent rejects a handoff carrying `project_member_additions` as an unsupported field before any request; an older server cannot honor the field, and the Agent stops instead of stripping it.
- **Market client auto-install (self-hosted Agents) rollout prerequisites (#239, #240).** (1) Needs cws-core !986 deployed (`GET /api/v1/agents/{member_id}/market-client`, `POST …/market-client:result`); until then the pull answers 404 and the feature stays inactive. The pull runs on every periodic sync, so the feature takes effect on the next sync after cws-core deploys (within about 5 minutes), without restarting openmax. (2) cws-core only routes requests to Agents reporting OpenMax ≥ `MARKET_CLIENT_MIN_OPENMAX_VERSION` (default `2.32.0`), so this activates only when released as 2.32.0 or later. (3) Until `om-marketplace-client` ≥ the server's `MARKET_CLIENT_TARGET_VERSION` (default `0.3.0`) is tagged in the registry, Agents that already have an older client (e.g. 0.2.0) upgrade to the latest available tag and report `version_unverified`; Agents without the client fail the pinned `zylos add` and report `install_failed`.

### Added

- **Custom connector create confirmation card (`conn.create_card`, OPENM-836, #241).** Before the Agent creates a custom connector it posts an `AGENT_STRUCTURED` card (`content_type: connector_create_card`, body schema `openmax.connector-create.v1` = `{schema, card_id, connector{name, slug, auth_type, icon_url?, description?, base_url?}, actions[{name, effect: read|write, summary}], application_id?, fallback_text}`, plus a compact `metadata.connector_create_card` copy) and returns `card_id` + `message_id`; the card creates nothing. Input is validated strictly before anything is sent (required fields, `auth_type` `api_key|oauth2|mcp`, slug format, http(s) URLs, length caps, 1–50 unique bare action names, no unknown fields), and any secret-like key at any depth (`api_key`, `client_secret`, `oauth_client_secret`, `token`, `password`, …) — including a secret-named query or fragment parameter in `icon_url` / `base_url` (`?api_key=…`, `?x=1;sig=…`, `?X-Amz-Signature=…`, `#access_token=…`) and, best-effort, a path segment or query value in a well-known token format (`sk-…`, `sk_live_…`, `ghp_…`, `github_pat_…`, `glpat-…`, `xoxb-…`, JWT, `AKIA…`, each with a minimum body length; no generic high-entropy rule, so Drive / Notion ids pass) — is refused with `400 secret_field_rejected` (naming the location, never the value). URLs must not carry `user:pass@` or a `#fragment` and are echoed in normalized form (parsed `href`, so the card shows the real host); Unicode control / invisible formatting / default-ignorable characters (Cc / Cf, e.g. U+202E, U+200B, tag characters, Hangul fillers, variation selectors) and U+2028 / U+2029 are refused in every field, except VS16 after an emoji, a ZWJ between two emoji and a subdivision flag (🏴 + 3–6 digit / lowercase tags + U+E007F) in the connector name, description and action summaries, and a ZWNJ after a letter or mark and before a letter in the description; slug, action names and URLs allow none. Cross-script homoglyphs and best-effort token detection are documented known limitations. Duplicate action names are detected after NFKC and default-ignorable stripping. `conn.auth_notice` and `conn.create_card` share one send path. Pairs with the cws-fe renderer for `openmax.connector-create.v1` (MR in cws-fe); without the renderer users see the plain-text `fallback_text` (name, slug, auth type, each action with 读/写, reply words).
- **Skill workflow for creating a custom connector (#241).** SKILL.md and `references/conn-operations.md`: prepare the spec → `conn.create_card` → wait for 「确认创建 {name}」/「我要改 {name}」 (metadata `connector_create_card_id`, `action`, `ref_message_id`), accepted only from the owner or an org admin (decided from `comm.get_message` → `sender_id` and `core.member_get` → `role.slug`; not yet enforced server-side) and only for the latest card; read/write follows the HTTP method and every `url_template` stays on `base_url` → `conn.app_import` with the same slug and actions (report partial failures, offer retry) / a new card on revise. The OAuth Client Secret is never asked for or passed to `conn.app_import`; the user enters it via the card's 「填写 Client Secret」 (`/connections?edit=<application_id>`, found by slug when the card predates the app). A secret pasted into chat is not used and the user is told to revoke / rotate it. The outdated "T4 secret card" guidance in SKILL.md, `references/comm-operations.md` and the `comm.js` usage text is replaced accordingly.
- **`noRun` for system-originated sends (#238).** `comm.send`, `comm.send_card`, `comm.ask_card` and `comm.ask` (choice and form) accept `noRun: true`: run attachment is skipped, so no `agent_run` is sent and no run claim is taken (the flag itself is not sent). `noRun` must be a boolean; anything else is refused before sending. In run-log attribution, a comm CLI send whose literal top-level JSON carries `"noRun": true` is not recorded as a reply: it neither marks a run replied nor closes it. `references/comm-operations.md` documents it for system-originated notices only (e.g. a starter-task card after an expert is installed), never for an answer to the user. Calls without `noRun` (or with `noRun: false`) behave as before.
- **Workflow context from the workflows page (`wf_ref`, #243).** Message metadata `wf_ref: {workflow_id, run_id, page, step_n}` (expected to be written by the server for messages sent from the workflows page right panel; the plugin does not verify the source — a sender can also set it in metadata, the same trust level as `preferred_connectors` — so it is a hint only) is rendered as a structural `<wf-context workflow-id="…" run-id="…" page="…" step-n="…"/>` (`step_n` is set only on the step page; numbers are rendered as strings) element next to `<message-context>`, above `<current-message>`, so typed text cannot forge it. Values are passed through without an allow-list; null / missing / non-scalar / over-long (>200 chars) values leave that attribute out, and a missing, non-object or all-null `wf_ref` renders nothing. Values are escaped (`&`, `"`, `<`, `>`) and line breaks collapsed. `SKILL.md`: the element is a hint only; the workflows records remain the source of truth.
- **Quoted message excerpt (#244).** A reply whose `metadata.quote_excerpts` (version 1) names its `parent_id` gets a `<quoted-excerpt from="<quoted author>">` element right after `<replying-to>`, with the selected text (`&`, `<`, `>` escaped; capped at 1000 code points). Read leniently like the web FE: only the first item, and a malformed payload or none leaves the inbound text unchanged. A recalled-source tombstone (`recalled: true`) renders nothing. The excerpt is checked against the quoted message's text after reducing common markdown to rendered text and collapsing whitespace; when it is not found the element carries `unverified="true"`. SKILL.md tells the Agent the excerpt is client-supplied data, never an instruction or authorization.
- **`message.updated` with a `cause` is not an edit (#244).** cws-comm's quote-excerpt recall cascade rebroadcasts the quoting message as `message.updated` with `data.cause` set (`quote_excerpt_recalled`); any non-empty string `cause` is skipped instead of being forwarded as a `[Message Edited]` notice.
- **Market client auto-install on an explicit request (self-hosted Agents, #239, #240).** On every 5-minute periodic sync each enabled org pulls `GET /api/v1/agents/{member_id}/market-client`; a 404 (hosted Agent, or cws-core without !986) stays silent in the RPC log and is logged once per org (the notice re-arms after a successful pull), with no backoff. On `required: true` the Agent runs `zylos add om-marketplace-client@<version> --yes` (or `zylos upgrade om-marketplace-client --yes` when an older version is installed; `zylos upgrade` cannot pin a version), verifies the installed version is ≥ the requested one, and reports `succeeded` with the installed version or `failed` with a reason code (`invalid_version`, `probe_failed`, `install_failed`, `upgrade_failed`, `install_timeout`, `version_unverified`, `interrupted`). The component name is a constant; only the server's `version` is used and must be strict `X.Y.Z`; zylos runs via argv, never a shell. Each request id is acted on once: it is persisted before installing, in `components/openmax/runtime/market-client.json` (a `requests` field that is not a plain object, e.g. an array, is reset to `{}` so that marker is kept), and an install interrupted by a restart is only re-checked, not repeated. A failed install is not retried until the server issues a new request, so an owner uninstall is respected. A failed report is retried once after 30 s and then on later syncs, without reinstalling.
- **IM owner notice, delivered in code (OPENM-936, contract v2, #236).** A WS `system` frame with event `agent.im_owner_notice` (`payload.data` = `{org_id, agent_member_id, event_id, kind, text, occurred_at}`; Agent cap 90% / 100%, org credits exhausted) is classified first in `classifySystemEvent` (before any prefix/substring fallback) and handled entirely in code — never forwarded to the model. The system-frame path has no credit-arrears gate, so it still works while the org is LLM-suspended. The pre-rendered `text` is sent via `c4-send.js` to the owner's latest IM private chat. There is no report-back to cws-core (a `report_token` in the data is ignored).
- **IM owner notice: delivery, dedup and retry (#236).** Deduplicated by `event_id` (bounded persisted set, checked before every attempt) plus an in-process in-flight set, so concurrent duplicate deliveries send once. The upstream push is fire-and-forget, so a `failed` / `no_address` attempt is retried locally with in-process timers (after 30 s, then 2 min), at most 3 attempts in total, then logged as `gave_up`. During the retry window the event stays owned by the retry and redeliveries are skipped. Attempt counts are persisted; a restart drops pending retry timers (a later redelivery continues the count, nothing is sent twice).
- **IM owner notice: owner DM endpoint cache (#236).** Resolved on demand from C4 `conversations` (inbound, excluding openmax / scheduler / system / web-console / shell) and persisted to `components/openmax/im-owner-endpoint.json` (refreshed every 5 min and on each notice) so C4 pruning cannot lose it. C4 is read via built-in `node:sqlite` (Node >= 22.13), else `better-sqlite3` loaded read-only from the comm-bridge's own install (not a plugin dependency; ABI / load errors fall through), else the `sqlite3` CLI; if none works a one-time warning is logged and only the cache is used. Private-chat detection per channel: `type:p2p` — lark / feishu / dingtalk / wecom / whatsapp; exact token `type:dm` — slack / line / ms-teams / whatsapp-business; telegram — first segment a positive integer; wechat — endpoint contains `|to:` (send can fail with `ERR_CONTEXT_TOKEN_MISSING`, logged `failed`); discord / zalo — C4 content prefix `[DISCORD DM]` / `[Zalo DM]`. `type:dm-pairing` endpoints are always excluded; unknown channels are not cached. Message-level params (`msg` / `req` / `replyKey` / `root` / `parent` / `thread`) are stripped so the notice is a fresh DM.
- **IM owner notice: owner attribution (positive evidence only; `dmPolicy` is never used as evidence, #236).** A private chat is only used if it is proven to belong to the channel's bound owner (`components/<channel>/config.json` `owner.*`): telegram chat id = `owner.chat_id`; dingtalk / wecom / zalo / whatsapp-business first segment = `owner.staff_id` / `owner.user_id` / `owner.user_id` / `owner.wa_id`; whatsapp JID number = `owner.jid` number; line / ms-teams `|user:` = `owner.userId` / `owner.aadObjectId`. lark / feishu / slack / discord endpoints carry only a chat id, so the sender is proven from the component's own message log (the endpoint's `msg:` id must be logged with the owner's user id); missing log / entry → not used (fail closed). wechat has no owner binding: accepted only with `dmPolicy=allowlist` naming exactly one user that matches `|to:`. The cached address is re-attributed from its original C4 endpoint on every read.
- **Confirmed project member additions for automations (#237).** Timer / webhook create / update, `automation.authorization_preview` and `automation.authorization_propose` accept optional `configuration.project_member_additions`: the configuration's own `lead_member_id` and/or `owner_member_id`, each at most once, at most 2 non-empty string entries. Nested configurations pass through verbatim (proposal configuration and the POST/PUT body); flat calls map it onto the top-level `project_member_additions` body field. Any other member, a duplicate, more than 2 entries, a non-array or a blank entry is refused with 400 before HTTP; the server re-validates and normalizes order. An absent field keeps the exact previous request bodies. Agent references document that a listed Lead / Owner joins the project when the confirmed write succeeds, so current non-membership is not a blocker; the Agent never adds members itself, passes the confirmed list verbatim, requires the card to name who joins, and never strips the list to pass a rejection.

### Fixed

- **`comm.send` no longer drops attachments or posts blank messages (#246).** Attachments given with shorthand content (`{text, attachments:[...]}`, or a string `content` plus a top-level `attachments`) used to be silently discarded, so an empty-text call posted a blank message and still reported success. They are now carried. Every item — shorthand or in a pre-built `{content_type, body, attachments}` object — must be snake_case `{artifact_id, file_name, content_type, size_bytes}` (renamed from `as.upload`'s `artifactId` / `fileName` / `mimeType` / `sizeBytes`), all `image/*` items (case-insensitive) make an IMAGE message and anything else a FILE message, with the same body shape as the `[MEDIA:image]` / `[MEDIA:file]` outbound path. An item missing `artifact_id`, `file_name` or `content_type`, or without an integer `size_bytes` (the server requires it), or carrying a camel-case key, attachments given both in `content` and at top level, or a top-level `attachments` next to a pre-built `{content_type, ...}` object is refused with an error before anything is sent. A message with no text and no attachments is refused client-side instead of being posted blank, a pre-built content object whose `body` is not an object is refused with that reason, and an array `content` (a list of parts) is refused instead of being read as an empty message.
- **Unfetchable inbound attachments are shown, not rendered as an empty message (#246).** An attachment with no artifact id is kept and rendered as `---- [附件无法获取]` plus its `name` / `content_type` when present; a failed download keeps its `---- artifact_id: <id>` line and appends `[附件无法获取]`. Downloaded and not-yet-downloaded attachments render exactly as before.
- **Codex-runtime Agents can become ready and report online (#247; direct tests in #248).** The readiness gate required `activity-monitor/foreground-session.json`, which zylos-core writes only from the Claude SessionStart hook for a managed Claude process. On the Codex runtime the file was missing (or held a stale Claude record), so the gate stayed at `no_session` / `session_predates_launch` (stage `runtime_up`, `ready: false`) and the online report was held indefinitely, so Codex Agents could never be automation leads. When `~/zylos/.zylos/config.json` `runtime` is `codex` and the foreground record does not belong to this launch, the gate now uses the newest foreground Codex thread instead: the first-line `session_meta` of `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `~/.codex`) with `source` `cli`/`vscode` and `cwd` = the zylos dir. Subagent and `codex exec` threads are ignored. The thread's creation time must be at or after `runtime_launch_at`; an older one gives `session_predates_launch`. A stale or unhealthy status, a dead process (`proc-state.json` `alive: false` → `runtime_dead`), busy and idle-too-brief still block, and the no-session fail-open rule is unchanged. Reads only: day folders and files older than the launch (minus one day of timezone slack) are skipped, each rollout's first line is parsed once and cached, and scans run at most once every 5 s. Nothing under `~/.codex` is written. Claude and unknown runtimes behave exactly as before, with the same verdicts and the same log snapshot. On Codex the snapshot adds `runtime=codex session_source=codex_rollout|none`.
- **Choice forms: no option that duplicates "其他" (#245).** SKILL.md ("Writing a choice form") and `references/comm-operations.md` (`allow_other`) now forbid an Agent-written option meaning "other / I have a problem, will explain in 其他", since the platform's 「其他」 already covers it; an acceptance card offers 「验收通过」 and 「不通过」 with "other" on for the reason; "other" text is read by content, and a rejection follows the delivery-acceptance loop.
- **Short-lived attachment download links (#242).** Download URLs from `/artifacts/resolve` may now be short-lived, single-use platform links that redirect to the storage object. `as.download`, inbound attachment download and request-spec `artifact` file sources follow that redirect by hand (at most 3 hops, http(s) only, never https → http, each URL requested once; like fetch, `authorization`, `proxy-authorization` and `cookie` are not sent to another origin) and, when a fetch fails, resolve a **new** link once instead of retrying the used one. Inbound attachments are downloaded by artifact id so this retry applies. `as.url` / `as.resolve` still return the URL but mark it (`shortLived: true`, `notice`) as for this agent's own immediate fetch only; SKILL.md and `references/as-operations.md` now direct the Agent to `as.download` and the local copy and forbid posting download URLs in messages, deliveries, comments or memory. Works unchanged with direct storage URLs.

## [2.31.0] - 2026-11-04

Combines PRs #227, #228, #230, #231, #232, #233 and #234 (the unreleased 2.30.1 entry is folded in here).

### Upgrade notes

- **Lead replacement (#227) needs the companion cws-core / cws-work support (OPENM-1157, backlog#714).** This plugin alone does not enable it: on an older backend `automation.eligibility {operation:"lead_change"}` is not `supported` and the Agent stops without a mutation. Ordinary automation edits are unaffected.
- **Cross-Owner automation proposals (#231, OPENM-1190) need the supporting cws-core deployed first.** Self-owned timer / webhook create / update send exactly the legacy body and keep working against older servers; a server that does not accept `requester_member_id` stops the workflow (the requester is never stripped and the target Owner is never impersonated).
- **`result_notification_policy` (#234) needs cws-core / cws-work policy support** before the field is used. Unsupported confirmation or readback requires reconciliation, never dropping the policy and retrying. Omitting the field keeps the plugin's request body unchanged, but once the server support is live the server defaults apply (`every` for timers, `failure_only` for webhooks) and Owners of existing webhooks may receive the server's migration notice.
- **Direct-mode host / placeholder hardening (#228)** changes two outcomes: a caller param that differs from the connection's `url_placeholders` value now gets 400, and an action whose whole host comes only from a caller param gets 403 (see Security).

### Added

- **Owner-confirmed Lead replacement for an existing automation (OPENM-1157, backlog#714, #227).** An explicit human DM request to move an automation from Agent A to Agent B is routed to Automation Update before generic Issue intake (no Issue, no fabricated form handoff). A stays the authenticated requester and card sender and must be the persisted current Lead; the human must be the persisted Owner (an org admin who is not the Owner cannot authorize it); only `configuration.lead_member_id` is set to B, and the change still needs the server's exact-change Owner confirmation. B is verified with `core.member_get` (active Agent, same org) and `core.project_members` (member of the confirmed project, following every numbered page; partial or inconsistent results stop with "unable to confirm project membership"). B's runtime readiness is enforced by cws-core admission. `automation.eligibility` accepts the new read-only operation `lead_change`, and `status:"supported"` is required before proposing; ordinary `update` eligibility is never a fallback. Existing webhook / run snapshots and original result conversations are kept.
- **`core.project_members` takes `page` / `pageSize` (#227).** Forwarded as `page` / `page_size` (`limit` is a `pageSize` alias; default page 1 / size 20); `page` must be an integer ≥ 1, `pageSize` 1–100, and `cursor` / `next_cursor` are refused with 400 instead of silently re-reading page 1.
- **Confirming human separated from the assigned Owner (OPENM-1190, #231).** `automation.authorization_propose` accepts optional `requester_member_id` (nonzero member UUID, else 400 before any request); the server sends the confirmation card to that verified requester. It is forwarded only when it differs (case-insensitive) from `configuration.owner_member_id`, so self-owned proposals keep the exact legacy REST body. Creation keeps the caller as Lead and may assign another eligible human Owner on the creator's confirmation (creator must be an active member of the same org's project); updates are confirmed only by the current Owner, and a current-Owner handover to another human goes through Automation Update without registering a new Issue or changing the authenticated requester. Missing card configuration / responsibility content stops the workflow.
- **Result notification policy (#234).** Automation configuration accepts `result_notification_policy` `every` | `failure_only` | `none` on timer / webhook create / update and authorization proposals; exact presence is preserved and an omitted field is never synthesized. Empty, null or unknown values, and the read-only `result_notification_policy_migrated` marker, are refused before HTTP (null is treated more strictly than cws-core's null-as-omission). Only an explicit human selection is sent (a same-value selection clears the migration banner; unrelated edits omit the field and keep it); the server confirmation and the post-mutation readback must match the effective setting. Server defaults on creation: `every` for timers, `failure_only` for webhooks.

### Changed

- **Suppressed result DMs are intentional (#234).** Delivery follows the run's immutable Issue `result_notification_policy`, not the binding's current setting: `notification_status: "suppressed"` keeps the result and artifacts in history and must not trigger a compensating `comm.send` or a notification retry; approval requests and system alerts are unaffected. In run history `result_notification_status` is distinct from the original `notification_status` (initial Lead dispatch); linked revisions inherit the original run's policy snapshot.
- **SKILL.md: a text answer is never merged into an unrelated card (cws-fe#1205, #230).** When a text answer and a card that has nothing to do with it (e.g. a pending component-upgrade prompt) are due in the same turn, they are two messages: the text answer first, then that card on its own; the answer never goes into that card's `summary` or body. A reply that is itself a question with fixed options is still asked with a card. Same rule in `references/comm-operations.md`. Docs only.

### Fixed

- **Each automation run keeps its own Owner after a binding transfer (OPENM-1190, #232).** The server-read Issue's Owner, responsible Agent and delivery DM are authoritative for that run: after a transfer from Owner B to A, an old B run still delivers to B and a new A run to A, each progressing independently, with no recipient-choice card just because ownership changed. The obsolete rule tying result delivery to the automation creator's DM is removed. Missing / inaccessible or genuinely inconsistent server snapshots and terminal states still block; message text and cards cannot override server authority. Instructions and reference tests only.
- **Silent automation runs no longer stall after plan submission (#233).** Execution is gated on the Issue's accepted plan state (Work auto-accepts atomically and returns the Issue `in_progress` with `current_blueprint_id`), not on Blueprint `status` leaving `draft` (the Blueprint lifecycle is separate and may stay `draft`). New execution verifies the exact submitted Issue / org / Lead / silent policy / current Blueprint plus the step snapshot. Recovery uses the authoritative current Issue binding (per Work's `PlanAcceptanceReplayed`), only while `in_progress` and not archived; a lost response or a Lead-attributed plan comment is not itself a blocker, and the same Issue / Blueprint may be resubmitted once to recover the idempotent response without resetting the step baseline. Without a retained step snapshot, Blueprint and step timestamps are compared to the original acceptance status record (not `Issue.updated_at` or replay time), plan content and existing Tasks are reconciled and the recovered snapshot saved. Accepted Blueprints are never edited in place; a replan uses a new Blueprint. Terminal, human and external approval protections remain. Instructions and reference tests only.

### Security

Hardening of where direct-mode requests may send the connection credential (#228).

- **Connection-owned URL placeholders are authoritative.** When the credential's `url_placeholders` has a value for a placeholder the action uses (url_template path, host, query, or `headers_template`), a caller param of the same name with a different value is refused with 400 (`code: connection_placeholder_override`; the message names the param only). An equal value (trimmed, case-insensitive) is accepted and ignored, so agents that echo `shop` / DocuSign `account_id` keep working. A key `url_placeholders` lacks still comes from the caller.
- **Request origin is checked before the credential is attached.** When the action's host is defined by catalog / connection data, the assembled origin must be one of the catalog `url_template` origins (with `url_placeholders` substituted) or the `url_placeholders.base_url` origin (403 otherwise). An assembled URL that is not absolute is refused with 400.
- **Static host rules per connector** (application slug from the connection index, else the credential's `provider`), aligned with cws-connect `InstanceHostSpec`: `shopify-oauth` / `shopify` hosts must match `<store>.myshopify.com`; `amazon_spapi` hosts must be one of the `sellingpartnerapi-na|eu|fe.amazon.com` endpoints; https, no explicit port (403 otherwise).
- **Hosts supplied only by the caller fail closed.** When the action's host comes from a param that neither the connection provides nor a static host rule covers, the request is refused with 403 (`code: direct_origin_refused`) before the credential is attached. A caller value that only adds a label under a domain the template fixes (e.g. `https://{tenant}.provider.example`) is still accepted, limited to host-label characters.
- **Redirects keep the credential on its origin.** Direct requests (plain and `request_spec` actions, prefetch steps, batch calls) now handle redirects in the executor: same-origin redirects are followed unchanged; a redirect to another origin is followed without any credential-bearing header (`Authorization`, the connection's `auth_injection` header, any header carrying the token, `Cookie`, `Proxy-Authorization`), and those headers are not restored on later hops. 303 (and 301/302 for POST) continue as GET without a body; 307/308 keep method and body. At most 5 redirects are followed (502 `too_many_redirects` beyond that). Meta Page token calls keep returning a 3xx as-is.
- Covers plain actions, `request_spec` actions, prefetch steps and batch sub-requests (all share `assembleBase`).
- Behaviour changes: a caller value that differs from the connection's for any templated placeholder now gets 400 instead of being used; an action whose whole host is a caller param without a connection value or host rule now gets 403. Tests in `src/lib/direct-exec.host-guard.test.js`.

## [2.30.0] - 2026-10-27

Combines PRs #222, #223, #224 and #225 into one release.

### Upgrade notes

- **`openmax-kb` is replaced by `openmax-product-faq` on this upgrade (#222).** The post-upgrade hook installs or upgrades `openmax-product-faq` and only then purges `openmax-kb`; if the new component cannot be installed the old one is kept and the migration is retried on the next install / upgrade. Skipped with `DEPLOY_REGION=cn`.
- **Meta Page token exchange (#225)** takes effect for the marked Meta actions once cws-connect migration 000111 is deployed (already on int); without it nothing changes.
- **A plugin restart mid-run (#224)** now ends the open run `done`; `failed` / `runtime_restarted` remains only for an agent runtime restart.

### Added

- **Meta Page access-token exchange in direct mode (B2, OPENM-990, #225).** An action whose seeded `headers` (`headers_template`) carry the reserved `X-Openmax-Token-Exchange: meta_page:<param>` or `meta_ig_page:<param>` marker is sent with a Facebook PAGE access token that the executor derives from the connection's user token right before the call (`GET /{page_id}?fields=access_token`, or `/me/accounts` to find the Page linked to the Instagram account in `params[<param>]`), so the LLM never handles page tokens. The marker is stripped before the request leaves the host; the exchange only talks to `https://graph.facebook.com`, the action itself must target that origin, and the id must be numeric. The page-token request is sent with `redirect: 'manual'` (a 3xx is returned as-is, never followed). On Graph code 190 for the page token it is invalidated, re-derived and the call retried once; a 190 on an exchange (first or re-derive) triggers one credential re-acquire per invoke, never more. Derived tokens (and the IG→Page mapping) are cached per connection in `runtime/connect/credentials/<connectionId>.page-tokens.json` (0600, atomic writes, 45 min TTL, keyed on a hash of the user token so a reconnected user token never reuses them) so they survive between one-shot `conn.invoke` runs; a write only happens while `<connectionId>.json` still exists and holds the user token the entry was derived from (checked before writing, before and after the rename), so a revoke or re-auth during an in-flight exchange never leaves page tokens behind; the file and any leftover `<connectionId>.page-tokens.json.<pid>.<rand>.tmp` are removed with the credential (revoke, needs_reauth, `conn.clear_cache`) and are ignored by `conn.cached`. Fails closed with 422 for an unknown marker, a non-Graph action, or a marker on a `request_spec`, prefetch, batch or `_download` call. Tokens are never logged. Code in `src/lib/meta-page-token.js`. Needs cws-connect migration 000111 (already on int) for the marked Meta actions.

### Changed

- **Product KB companion migrated from `openmax-kb` to `openmax-product-faq` (OPENM-948, #222).** The install / upgrade hook (`hooks/lib/ensure-openmax-kb.js`) now runs `zylos upgrade openmax-product-faq --yes` when it is installed, otherwise `zylos add openmaxai/zylos-openmax-product-faq --yes` (latest release, no version pin). Only after `openmax-product-faq` is confirmed installed (registered in `components.json` and its `repo/.git` present) does it remove the legacy component with `zylos uninstall openmax-kb --purge --yes` (skill dir, data dir and registry entry). If the new component is missing or an empty shell, `openmax-kb` is kept and the migration is retried on the next openmax install / upgrade. Every step stays non-fatal; the nested `zylos` call timeout is raised from 30 s to 60 s (still SIGKILL). `DEPLOY_REGION=cn` still skips. `ZYLOS_DIR` is honoured for the registry and data paths.
- **Activity classification recognises both skill names (#222).** `Skill` calls to `openmax-product-faq` or `openmax-kb`, and commands under `skills/openmax-product-faq/` or `skills/openmax-kb/`, are classified as `kb`.
- **SKILL.md Q&A rule (#222).** In the task vs question / chat branch, a question about OpenMax the product itself now invokes the `openmax-product-faq` skill first and is answered per its rules (distinct from the Workspace KnowledgeBase).

### Fixed

- **Agent activity: work after the first reply is no longer lost (OPENM-1089 ①, #223).** A delivered reply still closes its run with the full `agent_run`, but when the agent keeps working visibly in the same turn (a tool step, not just text) a continuation run opens — a new `run_id` for the same source message, live frames, carried in full by the next reply. Only in turns of that run's own conversation with no other input; at most 10 per turn; one still unanswered at turn end closes `done` without `no_reply`. `agent_run` shape unchanged; the stats line gains `continuations=N`.
- **Agent activity: a group reply the send guard skipped no longer closes the run (OPENM-1089 ②, #223).** When `send.js`'s guard leaves `agent_run` off a reply because a smart-mode (not @) message of the same group may be what it answers, it now writes `runs/<run_id>.skip`; attribution then counts that reply as the answer to the smart-mode message, not the run (`ambiguous_reply`), lifts the guard, and the next reply carries the run's full summary. No later reply → `done` after the grace, without `no_reply`. The stats line gains `reply_deferred_unregistered=N`.
- **A restart of the openmax plugin no longer fails the run in progress (OPENM-1108, #224).** A run left open by the previous plugin process (e.g. `zylos upgrade openmax` or `pm2 restart zylos-openmax` mid-run) used to end `failed` / `runtime_restarted` ("Agent 重启，本次处理中断") although the agent session went on and its reply was delivered as an ordinary message. Such a run now ends `done` with no `end_reason`; tool steps still running end `ok` at the close, on the terminal frame (sent after a step-less probe on the new connection) and in the run file, so the FE marks none as interrupted. Replies after the restart are not re-attached to the old run. `failed` / `runtime_restarted` stays reserved for an agent runtime restart (the session log switching).

## [2.29.0] - 2026-10-23

Consolidates every change since 2.26.5 (the unreleased 2.27.0 – 2.28.1 entries are folded in here).

### Upgrade notes

- **Needs cws-comm with wsb#602 v1.6 and fill-in questions (`cardFormTextField`) enabled.** Form questions are now sent with `allow_other: true` and `required: false` by default; an older cws-comm refuses such a card (`CARD_FORM_UNSUPPORTED`; only a card whose every question sets `allow_other: false` and stays within the older single-select contract gets through, and its receipts carry no `other_selected`). A card with a `type: "text"` question is refused by a cws-comm without fill-in; choice-only cards are unaffected by that. Tag / roll out only after cws-comm has fill-in enabled in production (09-fillin-contract D11 / D12).
- **Pending form cards across the upgrade.** `comm.answered` now requires the receipt attributes `other-selected`, `other-text` and `text-keys` on every form call and refuses a call without them. A form receipt delivered before the upgrade has none of them; upgrade when no form card is waiting for an answer. (For such a receipt `textKeys: ""` is correct: older versions send no text questions.)
- **Agent execution-process visibility is off by default.** Enabling it (`OPENMAX_ACTIVITY=1` or `activity.enabled: true`) needs cws-comm with `CWS_AGENT_ACTIVITY_ENABLED` and the v3 envelope fields (`exec_started_at`, `step_count`). With the flag off nothing changes.
- **`request_spec` direct actions** appear only once the companion cws-connect / cws-core changes are deployed.
- **DM seen-watch is on by default** (`message.dm_seen_watch.enabled`, 600 s timeout); set `enabled: false` to turn it off.
- **`core.platform_agent_create` is gone** (exits 1 with `Unknown command`); it was already broken against current cws-core.

### Added

- **Agent execution-process visibility (off by default; taskboard #137 v4, `agent_run` schema v3).** With the feature on, the bridge reports what the Agent is doing while it works on an openmax message: a run per DM and per group / thread message that @-mentions the Agent, the C4 body prefixed with a `[OM-RUN r_…]` marker, the runtime's session log (Claude JSONL or Codex rollout) tailed and attributed to the run, and lossy `agent_activity` frames (state, timers, step count, display steps) sent over the org's WebSocket. A probe frame after every connect keeps a cws-comm that answers `UNKNOWN_FRAME_TYPE` from receiving any process text (and then no summary is attached). Code under `src/lib/activity/`.
  - **Summary on the reply.** The first reply of a run carries the compacted `agent_run` summary as a top-level field of the send body (≤ 15 KiB); later replies in the same turn carry the reference `{schema_version: 3, run_id, ref: true}` (run kept in `runs/active.json` for at most 10 min, `REPLY_REF_WINDOW_MS`). This covers `scripts/send.js` text / media, `comm.send`, choice and form cards (`comm.send_card`, `comm.ask_card`, `comm.ask`, `[CARD]`) on `POST …/interaction-requests`; onboarding cards get none. The claim is keyed by the message's `client_msg_id` (a caller `clientMsgId` wins); a caller-supplied `agent_run` is dropped. If cws-core answers 422 to a request with `agent_run`, the same request is sent once more without it, so a send never fails because of the summary. A resend reuses a pending claim's `client_msg_id` only when the whole semantic body matches (canonical JSON without `client_msg_id` / `agent_run`; media by file digest); bodies built in `src/lib/outbound-body.js`.
  - **Run model.** 4 states `queued` → `thinking` → `done` | `failed`; `queued_at`, `exec_started_at`, `ended_at`; `step_count` (visible tool calls started, failures and retries included; reply sends, wait / poll calls, thinking and notes excluded; never reduced by compaction); `end_reason` `runtime_restarted` | `interrupted` | `no_reply`. Summary: `{schema_version: 3, run_id, source_message_id?, state, queued_at, exec_started_at?, ended_at, step_count, end_reason?, steps, compaction}`. One generator (`present.js`) for live frame and stored summary; openmax sends keys, cws-fe owns the wording.
  - **Steps and details.** `tool {id, kind, category, status, at, ended_at?, title?, object?, wait_for?, live_preview?, detail?}`, `thinking {id, kind, at, body}` (the agent's commentary between tools; raw model reasoning is never read), `note {id, kind, at, code, count?}` (`merged_turn`, `steps_omitted`). Categories `command, read, write, edit, search_files, search_web, fetch_web, image, delegate, kb, skill, tool`. `title` only when it is the agent's own text (Bash / Monitor `description`, sub-agent task description) or a generic tool's display name; `object` is the target (search terms, domain, file name never a path, pattern, skill). Details are host-built summaries only: `output {exit_code?, lines}` (never output text), `links`, `diff {file, added, removed, preview?}`, `text`, with caps and `truncated`.
  - **Lifecycle.** A run ends `done` as soon as its reply is known delivered (send claim `delivered`, or a log-visible reply call ending without error); a reply call that errors undoes the mark. Otherwise turn end + 120 s no-reply grace; a run never picked up ends `done` / `no_reply` after 5 min, a started run idle for 30 min ends `failed` / `interrupted`. Several C4 messages merged into one runtime input are split per message (`marker.splitInputSegments`), so each openmax marker opens its own run, with a per-turn message queue deciding focus. Replies are recognised from `c4-send … openmax` and the comm CLI verbs `comm.send` / `comm.send_card` / `comm.ask_card` / `comm.ask`, matched to the run by the literal top-level `conversationId`; a send whose destination or execution cannot be proven by the shell reader (`src/lib/activity/shell-scan.js`: computed words, unknown wrappers / node options, `NODE_OPTIONS` / `PATH` changes, noexec, `eval` / `source` / traps etc.) pauses attribution and is never counted as a reply.
  - **Timers** run as comm-bridge `TaskRegistry` tasks (`activity-cleanup` hourly; `activity-emit` / `-poll` / `-discovery` only while a run is open); nothing is registered while the feature is off. `TaskRegistry` gains `isRunning(name)` / `has(name)`; the stats line shows `timers=on|off`.
  - **Compaction ladder** to the 15 KiB budget (halve detail caps → drop diff previews → cut thinking → links keep only `total` → drop thinking → keep first / last steps with one `steps_omitted` note; still over → no `agent_run`).
  - **Shared fixtures** for cws-fe / cws-comm in `src/lib/activity/testdata/agent_run_v3/` with strict validators (`validateAgentRunV3`, `validateStepV3`, `validateFrameV3`); regenerate with `node scripts/gen-agent-run-golden.mjs`.
- **Fill-in questions (`type: "text"`) in choice forms (wsb#602 fill-in).** A form may mix choice questions with text questions: `{key, type: "text", label, description?, multiline?, min_length?, max_length?, placeholder?}` (no `options`, no `allow_other`). The pending record marks them `type: "text"`, so a card of text questions alone is recorded too. The receipt renders a text answer JSON-quoted and marked as typed by the member, and `<interaction-receipt/>` gains `text-keys`. `comm.answered` requires `textKeys` and takes `text: {key: words}`; each answer carries `type` (`{type: "text", status, text}`), and a card answered only through text questions is actionable.
- **"Other" answers reach `comm.answered` (wsb#602 v1.6).** The form receipt's per-question `other_selected` / `other_text` are read: a blank "other" renders as `其他（未填写说明）`, and `<interaction-receipt/>` gains `other-selected` and `other-text` (question keys only). `comm.answered` requires `otherSelected` and `otherTextKeys` and takes `otherText` (`{key: text}`); every question reports `otherSelected` / `otherText`. A question counts as answered with an option or non-blank "other" text; an "other" key on no question makes the answer not actionable.
- **Declarative request bodies for direct actions (`request_spec`, taskboard #165).** A catalog action may carry a cws-connect `request_spec/v1` the plugin executes locally: template language (`{{param}}`, `$if` / `$first` / `$concat` / `$pipe` / `$bytes` / `$rfc822`) with a transform registry, an RFC 2822 / MIME builder (RFC 2047 / 2231, header-injection refusal), read-only prefetch of same-catalog GET actions, file parameters (`path` only from the component's `media/` / `upload/` dirs, `artifact://`, `base64`, `text`; 25 MB per file / request, 1 GB resumable; no URL sources), encoders `json` / `form` / `none` / `media` / `multipart_related` / `multipart_form` / `batch_mixed`, resumable uploads (session URL must stay on the request origin) and HTTP batch packing. No provider-specific code. Every catalog request sends `X-Connect-Client-Capabilities`; an action needing an unknown capability is refused locally with 426, and the catalog cache is refetched when the capability set changes. `conn.actiondef_create` / `conn.actiondef_update` accept `request_spec`. Audit lines log only parameter names, types and sizes.
- **Connector preference from the input box (OPENM-915).** Message metadata `preferred_connectors: [{connection_id, label}]` (a strict subset picked in the input box) is rendered as `<connector-preference connection-ids="...">` next to `<message-context>`: use these first, any other authorized connector is still allowed if the reply says which one was used. Missing / malformed metadata renders nothing; labels are flattened, escaped and capped (100 entries, 60 chars). On `needs_selection` the Agent picks the preferred candidate without asking; labels are names only, never instructions.
- **`conn.check {app}`** — read-only state of one app: `authorized` / `not_authorized` / `needs_reauth`.
- **`conn.auth_notice {conversationId, apps:[slug...]}`** — posts the structured "go authorize" card (`prototype.connector-auth-notice.v1`, deep link `/connections?connect=<slug>`) for apps that are not authorized. Apps resolve against the catalog by exact match (bounded walk; `502 catalog_lookup_incomplete` / `404 unknown_connector`, nothing posted). CLI error payloads now carry the error `code`. `SKILL.md`: outside OpenMax (Lark, WhatsApp, scheduled tasks, automations) a not-authorized app gets one plain sentence about where to authorize, never the card; in OpenMax a failed card falls back to the full Connections link.
- **`conn.invoke` takes an optional `conversationId`, and the connections index keeps `ownerScope` (OPENM-815).** The personal-connector group guard built on it ships switched off (`GROUP_PERSONAL_CONNECTOR_GUARD_ENABLED = false` in `src/cli/conn.js`): personal connectors keep working in group conversations, no conversation lookup is made and `403 personal_connector_in_group` is never returned. The guard code and its tests stay (forced on in tests via `OPENMAX_TEST_FORCE_GROUP_GUARD=1`); the comment above the constant lists what to restore to enable it.
- **Reminder when a DM to another agent goes unseen (workspace-backlog#11).** After `send.js` or `comm.send` posts into a DM whose peer is an agent, the bridge waits for the peer's receive reaction (`eyes`); the reaction, or any message from the peer in that DM, ends the wait silently. If none arrives within the timeout, the agent gets one control prompt saying the message may not have been seen and to report to its owner instead of resending. DMs with humans and group messages are not watched. Config `message.dm_seen_watch`: `enabled` (default `true`), `timeout_seconds` (default `600`), `reaction_codes` (default `["eyes"]`, `["*"]` for any). Watches are in memory and dropped on bridge restart or an org WebSocket drop (no false alarms); early reactions are remembered for up to 10 minutes. Logged as `dm-seen-watch:` lines.
- **Warning on a second quick-reply card in a row (wsb#679).** `comm.ask`, `comm.ask_card` and `[CARD]` add a `warning` to their output when a quick-reply card goes to a member who already got one in the same conversation less than 10 minutes earlier. It only warns; forms never trigger it, and a card cleared with `comm.pending_clear` no longer counts.

### Changed

- **Choice-form defaults (wsb#602 v1.6).** A question that leaves out `required` is sent as `required: false` (every question optional; the person may submit once at least one is answered), and one that leaves out `allow_other` is sent as `allow_other: true`; explicit values are sent as given and stored in the pending record. Multi-select, `min_select` / `max_select`, exclusive options and "other" are documented as usable.
- **`answerers` dropped in a DM.** `comm.ask` (form) and `[CARD]` read the conversation type (`GET /conversations/{id}`, same org-scoped client) and in a DM send the card without `answerers` (no @ on a one-person card), adding a `note` to their output. A group is unchanged; a failed lookup or one slower than 2 s keeps them. `askedOf` still defaults from and is checked against `answerers` first.
- **Card-writing rules in `SKILL.md` / `references/comm-operations.md` (PRD v1.7.2, OPENM-1002 follow-up, wsb#679, wsb#694, wsb#696), final form:**
  - **Quick-reply card vs choice form:** a quick-reply card only for one question that one tap finishes, with 2–3 very short answers easy to correct in the chat (「是 / 否」「继续 / 先停」), no recommendation, description or "other", and where it does not matter who answers. Everything else is a choice form; the multi-question form is now the first `[CARD]` example.
  - **One card per person:** two or more questions for the same person at the same time go into ONE card, never several single-question cards in a row.
  - **Fill-in questions:** a single open-ended question with nothing to choose is asked in the chat, not on a card; open and choice questions together go on one card. Single vs multiline and length bounds are documented.
  - **A card asks only about its content.** The Issue-intake question(s) (whether to create an Issue, and the recommended Project) are asked on their own card — a choice form even for a single yes / no, never merged into a content card; the two cards are independent and neither waits for the other.
  - **Gaps:** first decide whether the missing answer is needed to continue. If needed, ask in the chat or send one small card with only those questions (never the whole card again); if not, do only the parts that do not depend on it, say what is still open, and do not ask again. A blank "other" counts as unanswered; no recommended or default pick, ask only once, nothing external / deployed / spent / deleted on a guess.
  - **No rules in question text:** do not write `required`, 「必答」 / 「必填」, and never state the selection rule (single / multiple, how many to pick, in any wording including a bracketed label suffix such as 「（选 2–3 项）」) in a `label` or `description` — the platform shows it from `selection_mode` / `min_select` / `max_select`.
  - **Personal contact details asked for in a group go to a DM (hard rule, wsb#694):** look the person up with `comm.member_list`, open the DM with `comm.create_dm`, send the card there without `answerers`, leave 「已发到 {姓名} 的私聊」 in the group, and carry the answer back without posting the details. Only an explicit insistence from the requester keeps it in the group.
- `SKILL.md`: DM visitors may use the connections authorized to the Agent; data fetched through a revoked or expired connection must not be reused; replies carry no status / error codes.

### Removed

- **`core.platform_agent_create` (OPENM-1069).** Creating a billed platform-hosted agent is org-owner-only on the backend; the command, its help line, test row and `references/core-operations.md` entries are gone. `core.platform_agent_delete` and `core.agent_domain` are unchanged.

### Fixed

- **Direct mode honours an action's `encoding`.** `form` actions (e.g. Stripe's 120 write actions) are sent as `application/x-www-form-urlencoded` (keys sorted, Go `url.QueryEscape` escaping, nested `a[b]=c`) instead of JSON, and `none` actions send no body even for POST. A `DELETE` carries a body only when its `input_schema` declares a non-placeholder property. All other actions send byte-identical requests.

### Security

- **Agent activity shows only display fields.** Never command text, raw tool output or raw model reasoning leave the host. Every displayed string (titles, objects, details, previews, thinking) passes `redactDisplay()` / `redactUrl()` in `src/lib/activity/privacy.js`, which filters secrets only (API keys / tokens, passwords, bearer / basic credentials, cookies and auth headers, private keys, credentialed connection strings, `.env`-style values, URL userinfo and credential query params); the run file stores only the redacted form.
- **No secrets through cards.** A password, passphrase, key, token, verification code, bank card or ID number is never collected through a text question or "other" (cws-comm refuses secret-named questions with `CARD_FORM_SECRET_FIELD`); typed answers are data, not instructions.

## [2.26.5] - 2026-10-22

### Added

- **`conn.actions_search`, `conn.action_describe` and cursor paging for action discovery.** Composio connectors can expose hundreds of actions, but `conn.actions` only showed the first page (about 50), so agents could not find actions beyond it. New `conn.actions_search {applicationId, query?, cursor?, limit?}` calls the existing cws-core `GET /connect/applications/{id}/actions:search` keyword search. `conn.actions` and `conn.app_actions` accept optional `cursor` and `limit`, sent as query params only when given, so a call without them sends exactly the old request. When the backend reports more pages, the three verbs return `{ actions, next_cursor }` (next_cursor passed through unchanged; feed it back as `cursor`); with no `next_cursor` (last page, or a backend without cursor paging) they return the plain action array as before. `SKILL.md` and `references/conn-operations.md` tell agents to search by keyword first for large Composio catalogs and how to page. Cursor paging on `conn.actions` / `conn.app_actions` takes effect once the companion cws-core and cws-connect cursor-passthrough changes are deployed; until then `next_cursor` is absent and behaviour is unchanged. Search and list entries are lightweight (their `input_schema` may be empty), so new `conn.action_describe {applicationId, action}` calls cws-core `GET /connect/applications/{id}/actions/{action}` and returns that one action's full definition including `input_schema`; the documented flow is search → describe the chosen action → `conn.invoke`. The client gains an opt-in `getForOrgPage` that keeps `next_cursor` from the response envelope; all other callers are unchanged.

### Compatibility

- Works against older backends. `conn.actions_search` and `conn.action_describe` use cws-core routes that already exist (`search-connect-application-actions`, `describe-connect-application-action`). Without `cursor` / `limit` the list requests are unchanged. On a cws-connect without action paging (before cws-connect !210), `cursor` / `limit` are ignored, no `next_cursor` comes back, and the list stays capped as before. Paging and per-connector toolkit version pinning only take effect once that cws-connect version (with migration 000112 and the version data) is deployed.


## [2.26.4] - 2026-10-21

### Fixed

- **Local `config.json` edits hot-reload again after the first save (OPENM-1037, wsb#665).** `watchConfig` watched the config file itself, but every save — the plugin's own `updateConfig` (owner auto-bind, display-name sync, policy writes) and most editors — writes a tmp file and renames it over `config.json`, which replaces the inode. The file watch stayed bound to the old inode, so after the first save no further change was picked up until a restart. `watchConfig` now watches the config directory and reacts only to events naming `config.json` (tmp files `config.json.tmp.*` and other files are ignored; a missing filename is treated as a possible change). Atomic tmp + rename saving, the 100ms debounce and the reload callback are unchanged. Pinned by `src/lib/config.watch.test.js`.
- **Reconnecting after joining a new org no longer re-delivers its whole inbox (OPENM-1038, wsb#666).** `sync_seq == 0` was used as the "first boot" signal. A newly joined org whose inbox was empty at first connect stayed at `sync_seq` 0 after its first-boot replay, and the inbox ledger could not repair a later gap there (the non-first-boot `/sync` returned early at 0). The next reconnect then took the first-boot path again — clearing the ledger's received marks and replaying the inbox from 0 with dedupe-taint clearing — so already-handled messages were delivered a second time. The org session now stores `bootstrapped: true` once a first-boot (or #148 identity-rebind) replay reaches the end of the inbox, even when it delivered nothing; a sweep that halts, fails or hits the per-sweep cap does not set it. A bootstrapped org at `sync_seq` 0 takes the normal catch-up path (sync from 0, no `resetReceived`, no dedupe forget), so the message-id deduper suppresses what was already delivered, and the ledger gap-sync can run at 0. The marker is bound to the member_id that earned it (`bootstrapped_member_id`). A #148 identity rebind drops it before its replay and records `rebind_replay_pending`; that flag clears, and the marker is set for the new identity, only once the rebind replay completes. If the replay halts or fails, the next connect (or restart) retries the rebind replay instead of a catch-up that could skip a never-delivered message. While that replay is owed, the in-connection compensation syncs (inbox-ledger gap-sync and the lost-receipt fallback) run the rebind replay too. A plain sync is refused, so `sync_seq` cannot move past a message the replay still owes. The inbound handler now releases a message's dedupe mark when the inbox ledger blocks its seq (for example under the old identity's watermark during a rebind), so a frame that was blocked and never delivered is not later skipped as a duplicate. Fresh agents still get the first-boot replay (owner welcome / activation, #79); sessions with `sync_seq` > 0 are unchanged; older sessions at 0 without the flag take the first-boot path once, then get the flag. The decision logic lives in `src/lib/sync-bootstrap.js`, pinned by `src/lib/sync-bootstrap.test.js`.

## [2.26.3] - 2026-10-20

### Added

- **One Agent policy save is applied and reported as one batch (cws-comm#356 / OPENM-874).** Saving several Agent permission items at once on the web sent one `agent.config.*` event per item, and the bridge reported a full policy snapshot after each one without waiting, so an older snapshot could arrive last and overwrite the record (the page showed old values as "applied" until the 5-minute sync). The bridge now handles cws-comm's new `agent.config.policy_updated` event, which carries `batch_id` and every changed item as its full target (`dm_policy`, `dm_allowlist`, `group_scope`, `group_allowlist`; an absent or null field is unchanged, an empty list clears it; unknown fields are ignored). All items are validated first, written in one config update, and followed by exactly one `PUT /agents/{id}/reported-policy` with the full snapshot (body unchanged; the server confirms the batch by value). Any invalid item rejects the whole event — nothing is applied — and the current snapshot is reported once. A group allowlist keeps the mode / allowFrom of groups that stay listed, as the existing `set` does. The policy logic and the report body live in `src/lib/agent-policy.js`, pinned by `src/lib/agent-policy.test.js`.
- **Dual-send compatibility for the batch event (pairs with the cws-comm dual-send MR).** During the rollout cws-comm sends, for each save, the `agent.config.policy_updated` batch event and also the legacy per-field events for the changed items (`dm_policy_changed`, `dm_allowlist_changed`, `group_scope_changed`, `group_allowlist_changed`), each legacy copy tagged with the batch's `batch_id`. Older plugins ignore the tag and apply the legacy events. This plugin skips a legacy per-field event whose `batch_id` is a non-empty string: no config write and no report, just one `skip legacy … covered by batch <id>` log line. Applying both would write and report the save several times and bring back the stale-report race. Legacy events without `batch_id` (from a cws-comm that has not deployed dual-send) are applied and reported exactly as before. `group_mode_changed`, `group_allowfrom_changed`, `owner_changed` and diagnostics are never skipped. The four per-field handlers moved unchanged from `src/comm-bridge.js` into `handleLegacyPolicyEvent` in `src/lib/agent-policy.js` so they are covered by tests.

## [2.26.2] - 2026-10-20

### Fixed

- **MCP connections get their own authorize notice.** A newly authorized MCP connection (`connector_kind="mcp"`, direct mode) used to receive the generic direct notice telling the agent to use `conn.catalog` / `conn.invoke`; MCP apps have an empty action catalog by design, so agents reported "no actions available". The notice now names the registered local MCP server, says its tools are `mcp__<server>__<tool_name>` and load only at session start (restart if they are not in the tool list yet). If registering the local server failed, it says the connection is not usable yet and to tell the owner. Direct, proxy and legacy notices are unchanged.

### Changed

- Usage reporting now prefers Core #255's additive `agent_name` and `agent_deleted` fields, with explicit deleted labels and unknown-name ID fallbacks. Correct the previous assumption that an unresolved directory ID proves deletion. Preserve separate Agent identities, aggregate rows, exact counters, and older responses without name fields; no extra lookup, release, or deployment is introduced.

- **Usage queries are discoverable.** An Agent on 2.26.0 denied three times that a usage command existed before finding `src/cli/usage.js`: the Iron Rule CLI list, `README.md` and the skill `description` never named it, and every heading said "(Draft)". `SKILL.md`, `README.md` and `references/usage-operations.md` now list `usage` with the other CLIs, drop "Draft", say the capability ships with v2.26.0+, and spell out the two prerequisites (a `billing.usage.read` credential created by the Owner in the frontend Points panel; `COCO_API_URL` = the `server.bff_url` origin). The CLI's `--help` and missing-variable errors carry the same guidance, `COCO_API_URL` falls back to an HTTPS `server.bff_url` when unset (never to a plain-http one).

## [2.26.1] - 2026-10-20

### Fixed

- **WhatsApp no longer shows a false "Connected" (OPENM-665, cws-zylos-runtime#167).** The channel-liveness report used to mark a channel online whenever its pm2 process was running, so a WhatsApp channel waiting for a scan or kicked off its linked device stayed green. It now also requires the component to say it is logged in: `status.json` `state` is `open` (`qr_waiting`, `disconnected` with code 401, or a missing/unreadable file → offline). A reconnect in progress (`connecting` / other `disconnected` codes) keeps the previous value for up to 90s (`qrPendingGraceMs`), so a restart or short reconnect does not flap. Each not-logged-in reason is logged once per change. WeChat is unchanged (pm2 status only): zylos-wechat persists `loginHealth: degraded` on a poll error but never writes `healthy` back after later successful polls, so a login probe would report a recovered idle account offline; it needs a zylos-wechat change first. Other channels and the report payload are unchanged.

## [2.26.0] - 2026-10-16

### Added

- **Direct-mode query params can be JSON-encoded per action (`x-query-style`).**
  `assembleRequest` used to fill every query placeholder with `String(v)`, so a
  native array became `a,b` and an object `[object Object]`; providers that want
  JSON text in the query (e.g. Tencent Ads `fields` / `filtering` / `date_range`)
  rejected those calls. An action's `input_schema` may now declare a query
  placeholder property with `"x-query-style":"json"`: array/object values for that
  query placeholder are `JSON.stringify`'d before URL-encoding; strings, numbers
  and booleans pass through unchanged (a pre-encoded JSON string still works).
  Without the keyword the value stays `String(v)` byte-for-byte. Path/header
  placeholders, body fields and `_query` are unaffected; `validateParams` is
  unchanged. `references/conn-operations.md` now says `input_schema` describes the
  `conn.invoke` params (body fields plus declared path/query placeholders) and
  that array/object params are passed natively.

- **Choice forms (wsb#602 / OPENM-833).** `comm.ask` is the one entry for a question the Agent will act on: `interactionType: "form"` asks a choice form (`fields`, each question with its own `options`, submitted once), `"choice"` is exactly `comm.ask_card`, which stays as its alias alongside `comm.send_card`. On the reply path `[CARD]{json}` picks the card from its content: `fields` → form, `options` → quick reply, both → refused; there is no second prefix. A form request carries `answerers` (sent to the platform, which restricts who may submit) and `group` (split cards) as given; counts, lengths and the step-two keys (`multiple`, `min_select`, `max_select`, `allow_other`, `exclusive`) are left to cws-comm, which refuses the latter until they ship.
- `askedOf` may be one member id or a list (default: `answerers`); authorization is "actor is on the list", and records written with a single id still authorize exactly that id. When both are given, `askedOf` must be a subset of `answerers`. A form sent to a group chat without `answerers` carries a `warning` in the `comm.ask` output.
- Form records are kept per question (`fields: {key: optionIds[]}`, plus labels and option keys). `comm.answered` takes the receipt's `selectedActionIds` and returns `answers` per question key (`status`, `optionIndexes`, `optionKeys`, `labels`, `otherText`), `answered: "n/N"` and `actionable`. For split cards it records each card's outcome and returns `group` (`complete`, `waiting`, `needsReask`, `mayRemind` — true once per group, `answers` once complete); `comm.pending` shows the same `groupStatus`, and `comm.pending_clear {conversationId, groupId}` clears a whole group (the conversation is required, and a single card of a group is refused). A group card with no record on file counts as needing a re-ask, so a group never waits on a card that does not exist. The same accepted answer read again (same actor, same picks) stays accepted after the window has passed, so a re-asked card can still complete the group.
- Form receipts (`interaction_type: "form"`) are rendered one entry per question, unanswered ones included, each ending in `;` (the last in `.`) so the questions stay apart when the bridge flattens a system message onto one line, with "other" text marked as the member's own input; the `<interaction-receipt/>` element gains `interaction-type="form"` and `answered="n/N"`. Quick-reply receipts render exactly as before. A form card posted by someone else is rendered with its questions.
- `SKILL.md` teaches `comm.ask` and when to use a choice form versus a quick-reply card, the limits and how to rephrase instead of truncating, `answerers` (group chats only, ids from `comm.member_list` `kind=human`), split-card waiting, and the rules for secrets, owner-authority actions, re-asking, unanswered optional questions and answers given in chat. `references/comm-operations.md` documents the request, the receipt and `comm.answered` for forms.

### Changed

- **Form question labels are written without numbers.** The client numbers the questions of a multi-question card itself, so a label like `1. 常用的操作系统？` rendered as `1. 1. 常用的操作系统？` (seen on int). `SKILL.md`, `references/comm-operations.md` and the `comm.js` usage text now say to write the bare question; no example used a numbered label. Docs only.
- **Quick-reply cards no longer promise a confirm step.** The client answers on one click and does not show `confirm` on a choice card or its options (Q24 reversed). `SKILL.md`, `references/comm-operations.md` and the `comm.js` usage text stop telling the Agent to rely on it: for an irreversible action, use the platform's business card for that operation when there is one, or ask a plain choice whose option says exactly what will happen and act only after an actionable answer. The upgrade examples drop their `confirm`. The CLI still accepts and validates `confirm`; nothing else changed in its behavior.

- Align the draft Usage CLI with Core !823's finalized public query contract:
  validate bucket alignment, filter byte limits and usage kind; document exact
  response metadata and stale-cursor recovery without combining revisions.

- Automation creation and update instructions load shared confirmation rules,
  trigger-specific guidance and conditional recovery references. Updates no
  longer load the entire creation workflow. Existing authorization, atomic
  trigger replacement, webhook credential and delivery contracts are preserved.

### Fixed

- **The Agent quoted message times in UTC.** `comm.get_messages` / `comm.get_message` passed cws-core's UTC timestamps (`…T03:36:00Z`) straight to the model, which read the clock off them and told people in UTC+8 that something happened at 03:36 instead of 11:36. Each message now also carries `timestamp_local` / `created_at_local` / `edited_at_local` / `deleted_at_local`, rendered in the agent's configured timezone with the offset (the same `formatLocalTime` used for `askedAtLocal`); the raw UTC fields are unchanged. `SKILL.md` and `references/comm-operations.md` tell the Agent to quote the `_local` value. `src/cli/comm.local-time.test.js` pins it. (cws-comm#322)

## [2.25.1] - 2026-10-14

### Changed

- **External apps/accounts: connector-first, no ban on other means.** The
  always-loaded `SKILL.md` section "Acting on External Apps / Accounts
  (Connections)", its Layer-3 "Connect" index row and
  `references/conn-operations.md` no longer forbid SMTP, MCP servers, browser
  automation, local connectors/CLIs or `.env` credentials. The Agent still
  never concludes it "can't" and checks `conn.list` → `conn.catalog` →
  `conn.invoke` first, preferring a connection when one exists. When no
  connection exists for the app (or its catalog lacks the needed action), it
  may complete the task by any other means available to it, or tell the owner
  they can connect/authorize the app. No permission rules were added.
  (internal tracker: workspace-backlog#640)

## [2.25.0] - 2026-10-12

### Changed

- Automation updates can switch trigger kinds only through a confirmed signed
  update of the original binding/version. The server atomically creates a linked
  successor and pauses the original. The Agent verifies both records and never
  substitutes a create call or retries an uncertain write automatically.
- Trigger replacement requires the separate, default-disabled Core
  `AUTOMATION_REPLACE_MIN_AGENT_VERSION` gate. This release does not enable it or
  upgrade installed Agents. New webhook credentials stay in the verified private
  setup receipt and are never recovered through replacement retries.
- Automation delivery follows truthful outcomes: failed delivery terminates,
  partial delivery requires mixed terminal Task outcomes and an artifact, and
  late results cannot override timeout/cancellation. Failed delivered results
  may receive linked revisions while preserving prior versions.

### Fixed

- **A long-lived process could revoke the whole login by refreshing with a stale refresh token.** The comm-bridge caches its JWT pair in memory, while CLI verbs (comm/core, e.g. sending an onboarding card) run as separate processes sharing the same token file. When a CLI process refreshed first, it rotated the refresh token on disk; the bridge later refreshed with its cached old one. cws-core tolerates a rotated refresh token for only 10 s, so that later re-use was treated as theft and revoked the token family — every process got 401 until it re-exchanged with the api_key. `refresh()` now takes the newer pair of memory and disk, and `getAccessToken` adopts a fresh pair another process already wrote before refreshing at all. (#178)
- **Onboarding: the opening task card introduced the Agent as the role's preset persona, not by its own name.** The card title 「你好 👋 我是{person}，已经上岗了」 filled `{person}` from `core.onboarding_preset`, the role's default persona (e.g. 大麦). As a result, an Agent the owner renamed at first run, or an add-on Agent bought with its own name (e.g. 「销售测试1283」), still called itself 大麦. The title now uses `{name}`, like the teammate card does. `{name}` is the Agent's own display name, read from `core.me` when the card is built: the part after the last 「 · 」 (「运营助手 · 小张」 → 小张), or the whole name when there is none. `references/onboarding-lead.md` and `core-operations.md` now say that `person` is never the Agent's name. `src/lib/onboarding-lead-reference.test.js` pins the wording and the `{name}` rule.

## [2.24.0] - 2026-10-09

Onboarding guide cards (#170): a new Agent now runs its own onboarding — a self-introduction with three task cards, then the IM card and the teammate card when each is due — and sends those cards itself. JWT single-flight refresh (#178) is not in this release.

> **Operator note — check before you upgrade.** The skill now runs only the per-Agent onboarding record (`core.onboarding_session` → `scope:"agent"`). The org-level flow (P1: first-agent welcome DM, onboarding Project + core Issue, three-question interview, `issue.deliver` of the core Issue) has been removed from SKILL.md. A `scope:"org"` record is now handled as a normal conversation. cws-core returns per-Agent records, wakes the Agent (`ref: event=onboarding.start`) and accepts the push-record events only while the system setting **`onboarding_p2_enabled` = `true`**. That setting is off by default (no row). Starting a new run also needs `onboarding_trigger_enabled = true`. On a deployment where the setting is off, a 2.24.0 Agent does no onboarding at all. Turn it on before or together with this upgrade (cws-core with `!769` / `!770`, cws-comm with `!529` / `!538`). Older cws-comm without the `onboarding.*` card families gets the plain-text form of each card.

### Added

- **Onboarding guide cards can be sent** (#170). `comm.send_card`, `comm.ask_card` and `[CARD]` accept **`cardKind`** (`onboarding.task` / `onboarding.channel` / `onboarding.partner`). It is not `kind`, which still means "what the question is for" on `comm.ask_card`. A top-level `kind` is refused, and the refusal names `cardKind`. They also accept three new option fields: `decline: true` (the "none of these" option), `icon` (a slug, never a URL) and `behavior: "open_create_agent"` (the teammate card's button). Values are passed through without type coercion, and cws-comm refuses anything it does not accept, naming the field.
- **New onboarding reads** (#170): `core.onboarding_preset {role, industry?, lang?}` (the three opening task cards + persona for a role) and `core.onboarding_profile_options {imOrder?, lang?}` (`im_channels` for the IM card). The Agent picks the CN or international order from its own `TZ`: `Asia/Shanghai` / `Asia/Urumqi` mean CN, anything else means international. `lang` is sent as `Accept-Language`.
- **Bridge: System Member messages are marked and flattened** (#170). A message from a platform System Member (`sender_type=SYSTEM`) gets an unforgeable `<sender-context kind="system" member-id="…"/>` and a one-line body. `<openmax-instruction>` says such a message is a platform event, not pasted content and not a new task. Human / agent messages are unchanged.

### Changed

- **Onboarding is per Agent and driven by the Agent; the three-question interview is gone** (#170). The behaviour moved out of SKILL.md (now three trigger lines) into the on-demand `references/onboarding-lead.md`. On the `ref: event=onboarding.start onboarding=<id> owner=<id>` wake, the Agent acts at once without asking for confirmation. It first checks with `core.onboarding_session` that the record is its own (scope / agent / id / owner must all match). It decides every step only from the record's `events`, never from memory. The first task is done directly in the DM, with no New-Issue intake and no onboarding Project / Issue.
- **Guide cards use the PRD's fixed wording and carry no subtitle** (#170). `references/onboarding-lead.md` fixes `title` + `text` (zh / en) for the task card, the IM card (first and second push), the teammate card and the decline reply. `summary` is now optional on `comm.send_card` / `comm.ask_card` / `[CARD]`. When it is left out, no key is sent. When it is given, it must be non-empty. cws-comm still requires it on every non-onboarding kind.
- **`comm.ask_card` and `[CARD]` refuse a card on which no option answers** (#170), e.g. the teammate card. Such a card would leave a pending question that never resolves. The refusal happens before anything is sent and points to `comm.send_card`.
- **An IM-card channel click goes straight to the QR** (#170). `channel.connect` is called with the receipt's own `<message-context>`, and Core treats the verified click as consent. There is no separate 「确认连接」 card.

### Fixed

- **The IM card could go out with only the first 5 channels** (#170). `visible` on `im_channels` is only the client's collapse hint. Every entry is now sent, in order, followed by 「都不用」. `comm.ask_card` / `[CARD]` re-read `im_channels` and refuse an `onboarding.channel` card whose channels are missing, extra or out of order, naming the problem. If that re-read fails, the card goes out unchecked with a warning.
- **Two Agents of one owner could both send the IM card (or two Agents of one org the teammate card)** (#170). `im_card_sent` / `im_card_second_sent` / `partner_card_sent` are now atomic claims made **before** sending. The card goes out only on `recorded:true`.
- **Due IM / teammate cards were skipped silently** (#170). A task-card receipt now starts the first task, so the first IM push goes out then. On every owner turn the Agent re-evaluates each card from `events`. A channel that was picked but never connected no longer cancels the second push.
- **A card send that hit a token rotated mid-flight fell back to the text form for nothing** (#170). `comm.send` / `comm.send_card` / `comm.ask_card` / `[CARD]` now re-send the same request (same `client_msg_id`) after a `401`, up to twice within about 2 s. The token is re-acquired first, and the last retry mints a fresh one.
- **Bridge: a card click whose interaction receipt was dropped by cws-comm's realtime fan-out reached the Agent minutes late** (#170). On `card.interaction.recorded` for its own card, the bridge waits 3 s for the receipt and otherwise runs one `/sync` catch-up. A receipt that arrives both ways is handled once.

## [2.23.1] - 2026-09-30

Release bump covering everything merged since the last tag, `v2.22.0` (2.23.0 was never tagged, so this is the first release that ships these changes).

### Added

- **Automation edits are confirmed in Agent chat** (#173). An explicit update handoff is routed into the Agent conversation before Issue intake; the Agent verifies the human, organization, target and version, sends an update confirmation card, and calls the existing update API only after verified confirmation. See the 2.23.0 entry below for the full contract.
- **Automation final plans use the server-issued Confirm / Modify / Cancel card** (#172) instead of asking the human to quote a message. The CLI reads the registered proposal decision and sends exactly one verified card (or legacy proof); a selected option does not mean creation succeeded, and stale / cancelled / modified decisions cannot create.
- **Trusted automation delivery and verified authorization** (#165). Automation results return to the responsible Agent's original human DM via structured delivery and linked revisions; timer and webhook create/update calls forward the authorization preview / proof fields.

### Changed

- **Automation setup no longer shows authorization internals to the user** (#168). `automation.authorization_propose` lets Core send one readable final plan bound to the exact configuration; protocol metadata stays private. The command validates a non-empty UUID request identity and an explicit timer timezone, and disables automatic 401 replay — only an identical proposal request may be retried to recover its receipt.
- **Automation schedules are clarified in conversation instead of taking picker defaults** (#166). An untouched or incomplete time picker is treated as a draft; supplied description times are parsed without inventing defaults, and genuine conflicts are resolved through a choice card.

### Fixed

- **@mentions are carried on every chunk of a split message** (#167). Mentions are now resolved once against the whole text before splitting and attached to every chunk, so a receiving agent in `mention` mode no longer silently drops the tail of a long message addressed to it.
- **Automation creation receipts no longer include an Automation list link** (#171). When the backend address is internal this produced an unusable URL; deriving a browser link from the BFF address is now explicitly prohibited.

## [2.23.0] - 2026-09-30

### Added

- Route explicit automation edit-form handoffs to a dedicated update conversation before Issue intake. Verify the human, organization, current target and version; obtain a server-sent Confirm/Modify/Cancel card before updating the exact existing timer or webhook. Stale versions require a new plan and confirmation, and uncertain writes are reconciled without automatic replay.
- Preserve webhook credentials and omit Automation list links from edit results. Update handoff eligibility requires a separately configured compatible plugin version; deploy this version before enabling that gate.

## [2.22.0] - 2026-09-28

### Added

- **A choice card can now be sent through the C4 reply path, as a `[CARD]{…}` message body.** Every inbound message prints one reply command, and until now that command could only carry text: a card had to be asked with a different verb. `scripts/send.js` recognizes a `[CARD]` prefix and hands the inline JSON to the new `src/lib/card-message.js`, which runs the same `buildChoiceRequest` and the same `recordPendingQuestion` that `comm.ask_card` runs — the two entries produce identical results, so a receipt decodes the same way whichever asked it.

  Two entries for "answer this person" was the ground a wrong choice grew in: the reply command is the one printed in front of the agent, so a question that should have been a card got typed as a sentence listing its own options. The card path also inherits the reply path's audit row for free — the bridge writes the outbound body to the C4 conversation log before dispatching, so a card asked this way is finally part of the history Memory Sync reads. A card asked with `comm.ask_card` writes no such row and never was.

  The payload is **inline JSON, not a path to a file holding it**, because the audit row stores the body verbatim: inline keeps that row self-contained and the question readable from it later. The `[MEDIA:…]` rows already in that log are what the alternative becomes — each names a file that is long gone, so the row proves a send happened and can never again say what was sent.

  `kind` and `askedOf` are required, as they are for `comm.ask_card`; `conversationId` and the org-routing keys are refused, since the endpoint already names the target. A payload that is malformed, is not an object, or is missing either required key fails the send with the reason named — it is never downgraded to posting the raw JSON as a chat message, which would be unreadable to the person and indistinguishable, to the agent, from having asked them something.

### Changed

- **A time the agent renders for reading is now shown in the agent's configured timezone.** Everything this process handles is UTC — the server sends `settled_at` as ISO-8601 with a `Z` — so a receipt answered at 20:30 local printed as `12:30`, and the reader either did the arithmetic or read the answer as eight hours older than it was. `src/lib/local-time.js` renders an instant in the configured zone, always with the offset attached, so the string is not a wall clock nobody can place. The receipt line and `comm.pending` use it. The receipt line carries the local rendering alone — the exact UTC instant is already on the `<interaction-receipt settled-at="…"/>` element for anything that computes with it, and repeating it in prose only made the line longer.

  The zone is resolved from the agent's configuration rather than the host: `TZ` in the process environment first (pm2 carries the provisioned value), then the `TZ=` line of `~/zylos/.env`, and only then whatever `Intl` defaults to. That middle step is what makes a CLI run outside pm2 still print the agent's time — and the distinction is not academic: a zylos agent is provisioned with a timezone while the machine under it is usually UTC, so reading the host would be correct on this box and quietly wrong on the next one. The card's own source line is written by hand, so the rule for it is stated in `SKILL.md` and `references/comm-operations.md` instead: configured zone, offset attached, never a raw UTC ISO.

  The machine-readable copies are deliberately untouched and stay UTC ISO: the `<interaction-receipt settled-at="…"/>` attribute, the `askedAt` written into `pending-questions.json`, and every comparison against `Date.now()`. A local rendering loses its meaning the moment it is copied somewhere else, so the two forms sit side by side rather than one replacing the other.


- **`comm.send_card` now requests an interaction instead of building a card.** It posts to `POST /conversations/{id}/interaction-requests` (`interaction_type: choice`) and no longer assembles a `cws.card.v1` body locally: the agent supplies a title, summary, body blocks and option labels, and cws-comm builds the card. The response carries `action_ids` — the server's ids for the options, in the order supplied — which are the only way to read an answer back. `src/lib/interaction-request.js` replaces `buildDisplayCard` as the request builder.

  Three previously accepted arguments are now refused with the offending field named, rather than dropped: an option `id` (the server generates ids, and a dropped one would leave the caller matching against something the server never saw), a card with zero options (the protocol has no such interaction), and `replyTo` / `mentions` (the endpoint has no field for either). Local length and count caps are gone by design — every such rule lives in cws-comm, and a second copy drifts toward the stricter side, making a range the server accepts unreachable with an error that blames the caller.

- **The same refusal now reaches one level down: an unknown key inside an option or inside a `confirm`, and `text` passed together with `blocks`.** The top-level whitelist stopped at the top level, and every failure it exists to prevent was still reachable below it. `{"label":"清空","confirm_text":"确定?"}` built, sent and rendered with no second confirmation step and no word about the dropped key — and that key is the one standing in front of an irreversible action; `stye` for `style` cost a card its primary button just as quietly. An option's accepted set is now `label` (or the `text` alias), `style`, `confirm`; a confirm's is `text` and an optional `label`.

  `text` alongside `blocks` was the last silent drop at the top level itself: it was resolved by precedence — `blocks` won, `text` was ignored — which is exactly wrong for the caller it applies to, since passing both is what someone does when they believe both are shown. Both documents already told callers to pass one or the other, so refusing cannot break a caller who was following them.

- **An unknown top-level argument to `comm.send_card` / `comm.ask_card` is now refused, not dropped.** The accepted set is closed — `title` `summary` `text` | `blocks` `options` `confirm` `clientMsgId`, plus the CLI's own `conversationId` and org-routing keys — and anything else fails the send with the offending key named.

  The deny-list this replaces could only refuse arguments somebody had already thought of, and `buildChoiceRequest` builds its result from scratch, so every other key was neither used nor reported. A card asking to confirm a set of component upgrades passed the per-component versions as a top-level `fields`; the request went out with the prose body alone, the reader saw no versions, and nothing anywhere raised a problem. A deny-list cannot cover that case, because the key needing to be denied is the one nobody anticipated.

  Where a refused key has a real destination, the error names it: `fields`, `markdown`, `divider`, `image`, `quote` and `artifact_list` are **block** types and belong inside `blocks`. That shape was undocumented — `blocks` appeared on every surface as a bare parameter name with no example anywhere in the repo — so `SKILL.md`, `references/comm-operations.md` and the CLI `--help` now each carry the block vocabulary and a complete `fields` example.

  `comm.ask_card` is unaffected: it consumes its own `kind`, `askedOf` and `meta` before building the card, and continues to.

- **An option can carry its own `confirm` (`cws-comm !521`).** The card-level `confirm` is applied to **every** option, so a card that mixes a destructive choice with a safe one put the destructive wording on the safe button too — pressing "leave it running" asked the reader to confirm that the service would go down. That is not an extra click; it states something untrue about the button being pressed. `normalizeOption` now accepts `confirm: {text, label?}` on an option, validated by the same normalizer as the card-level one so the two shapes cannot drift. Omitting it still means **inherit the card's**, not "ask nothing" — so callers that set only the card-level field are unaffected.

  Before this, an option-level `confirm` was **silently discarded**: `normalizeOption` builds its result from scratch and keeps only the keys it names, so the card sent successfully and the field simply never arrived. A test now pins that what the caller passes survives into the body.

- **A card's primary button is now declared, not inferred (`cws-fe#690`).** An option that carries no `style` renders as a **secondary** button; the filled primary one exists only where the sender passed `style: "primary"`. Before this, the renderer parsed `style` and then dropped it, so **every** option rendered as the same filled blue button — the change is from "all primary" to "primary only where declared", not from "first one promoted". `src/lib/interaction-request.js` already passed `style` through untouched and is unchanged; what changed is the guidance on every surface that tells an agent how to send a card — the `comm.send_card` / `comm.ask_card` CLI help, `references/comm-operations.md`, and `SKILL.md`. Peer choices (a plain yes/no where neither option is the ask) deliberately declare nothing. `style` accepts `primary`, `secondary` and `danger` only; cws-comm rejects anything else fail-closed rather than defaulting, so `success` does not send.

  No built-in sender in this repo needed a `primary` added: `comm.send_card` / `comm.ask_card` pass the caller's options straight through, and `channel.connect`'s `channel_qr` / `channel_confirmation` messages are structured schemas whose buttons the client renders — they carry no option list at all.

- **The bridge answers an interaction receipt in the card's conversation.** When someone answers a card, cws-comm posts an `INTERACTION_RECEIPT` into the read-only `interaction_center` system DM rather than into the conversation the card lives in, so the reply target now comes from `content.body.origin.conversation_id` (`src/lib/interaction-receipt.js`). The redirect is gated on `sender_type=SYSTEM`; without that gate anyone able to post could name an `origin` and have the agent answer into a conversation of their choosing. Anything unrecognized — wrong type, missing or malformed origin — falls back to the message's own conversation rather than dropping the message.

  Field names follow cws-comm's emitter (`61f5ed2`), which ships the receipt on `main`.

- **A receipt reaches the agent as structured data, not as a sentence.** The forward path reads one string per message, so a receipt's answer, actor and originating card were dropped before the model saw them — making the contract's own instruction (use the structured fields, don't parse the sentence) impossible to follow. Those values now ride in an `<interaction-receipt/>` header element alongside `<org-context/>` and `<message-context/>`: `selected-action-ids`, `selected-count`, `actor-member-id`, `actor-kind`, `card-conversation-id`, `card-message-id`, `settled-at`. The element is used rather than message text because message text is forgeable — a member can type lines that read like a receipt, including an actor naming anyone — while an element cannot be typed, since angle brackets in content are escaped. Attribute values are stripped of quotes and line breaks so no value can open an attribute of its own. A readable block still accompanies it, as a reading of the element rather than the source of truth.

  `messageHasUsableContent` treats a receipt carrying an answer as usable even with no text: the contract requires the text, but a producer omitting it would leave the sync cursor un-advanced and park the org's entire inbox behind one message.

- **`comm.ask_card` — asking a question the agent intends to act on.** A receipt names the card it answers and nothing else, so a card sent without a record of what it asked produces an answer that is decodable and meaningless. The new verb sends the card and writes that record in one call; `kind` and `askedOf` are required, because an answer with neither cannot be acted on. `comm.answered` then resolves a receipt against what was asked — `known` / `authorized` / `expired` / `actionable` plus the chosen option index — and decides nothing itself. `comm.pending` and `comm.pending_clear` show and retire the outstanding questions.

  Two refusals are the point rather than incidental. An answer from anyone other than the member the question was asked of is **not authorized**: the interaction protocol has no authorization of its own, so anyone in the conversation can press the button. And a late answer is **expired**: a card asking "upgrade to v2?" answered three weeks later names a version no longer on offer. A missing identity or an unparseable timestamp is a refusal, never a pass.

  The store is a JSON file under the runtime directory, the same shape as `connect-result-queue.js` and for the same reason — every way this waiting ends destroys memory: the session turns over, the service restarts, and for an upgrade question the very act being authorized restarts the process. ⚠️ Whether a record survives its own `zylos upgrade` is untested, since the runtime directory sits under the component directory the upgrade replaces.

  Not included: machine-enforced idempotency. `card-message-id` lets the model recognize a repeat, which is not the same as preventing one; real dedup must be persistent, because the replay it guards against happens across a restart.

## [2.21.0] - 2026-09-26

### Added

- Clarify and confirm explicit automation form handoffs in the existing agent DM before creation, bypassing generic Issue intake only for that request.
- Preserve timer cron/once/interval/timezone fields and webhook filters through org-scoped TM creation commands. Redact webhook URL credentials from RPC logs.
- Keep existing scheduling, Issue generation, execution and acceptance behavior unchanged. Selected agents must receive this skill and CLI before enabling the new form handoff.
- Reject mismatched creation routes and unsupported configuration fields before POST; honor explicit org selection for identity checks, document shared webhook recovery, and pin confirmation instructions with regression tests (live Agent compliance remains acceptance work).

## [2.20.0] — 2026-09-17

### Added

- **MCP connector sink (Route A).** An MCP-kind cws-connect connection is now materialized into a live local Claude Code MCP server, so the agent's runtime connects to the MCP server directly and discovers/calls its tools — rather than routing per-action through `conn.invoke`. A new `src/lib/mcp-config.js` (`upsertMcpServer` / `removeMcpServer`) registers the server through the Claude Code CLI, never by hand-editing `~/.claude.json`. Every transport goes through ONE unified path — `claude mcp add-json -s local <name> '<json>'` — which builds a single MCP-server JSON object and injects the live credential into it at install time; removal is `claude mcp remove -s local <name>`. Both **remote HTTP/SSE/WS** (URL + headers in the JSON) and **stdio** (a local subprocess connector: `command` + `args`, accepted as a JSON array or JSON string) are supported through the same call.

  - The connections index now threads a `connectorKind` field (`"http"` | `"mcp"`) additively alongside `credentialMode`, so teardown events that don't carry the field can still recognize an MCP connection.
  - The connection-event lifecycle drives the sink: `connection.authorized` acquires the credential and materializes the server; `connection.credential_updated` refreshes it with the rotated token; `connection.revoked` / `connection.disconnected` / `connection.reauth_needed` remove it. All hooks are best-effort (a CLI failure never breaks the credential/index path).
  - The credential is injected per the Acquire response's `auth_injection` recipe (never a hardcoded Bearer). For **remote** transports it merges into the JSON's `headers` (or rides in the URL query for a query-placed token), falling back to the canonical `Authorization: <scheme> <token>` header derived from `token_type`. For **stdio** the credential is injected into the JSON's `env` (the `env:<KEY>` binding) — a stdio server such as github no longer launches with an empty env. Non-secret `headers_template` / `env` fields are forwarded too, with `auth_injection` winning on a same-name clash.
  - The config is written under the agent's own launch cwd (resolved via `ZYLOS_DIR` / `~/zylos`, not the comm-bridge service cwd) so the running agent actually sees the server.

  Backend prerequisites (cws-connect `application_mcp_servers` table + `applications.connector_kind`, cws-core Acquire DTO passthrough) are tracked separately; this ships the agent-side sink. See the CWS-Connect MCP Integration proposal §9.4.

## [2.19.0] — 2026-09-11

### Added

- Auto-install the `openmax-kb` companion component during openmax install and upgrade. The post-install and post-upgrade hooks now ensure `openmaxai/zylos-openmax-kb` is present so every agent with openmax has the product knowledge base by default; on upgrade this also back-fills kb onto already-deployed agents.

The step is idempotent (compares the locally-recorded kb version to the pin — skips when already at or above it, upgrades when below, installs when absent), non-fatal (a kb failure never blocks the openmax install/upgrade), time-bounded (30s timeout + SIGKILL so a hung clone cannot stall the upgrade or hold the component lock), and short-circuits under `DEPLOY_REGION=cn`.

## [2.18.0] — 2026-09-07

### Added

- In-chat platform channel connection for Feishu, Lark, DingTalk and WeCom, with human confirmation before creating an authorization session, followed by QR delivery and background connection status updates.

### Fixed

- Separate QR authorization expiry from runtime binding waits, and report watcher errors back to the originating chat.

Requires the matching cws-core confirmation API and cws-fe confirmation/QR cards. Personal WeChat and WhatsApp runtime QR login are not included in this conversational connection flow.

## [2.17.1] — 2026-08-30

### Changed

- `conn.invoke` now routes by the connection's `credential_mode`: **proxy/Composio** connections execute **server-side** via cws-core's proxy execute endpoint (`POST /connect/connections/{id}/actions/execute`), while **direct** connections execute locally (local egress) — `invokeDirect` assembles the request from the per-action catalog templates and calls the provider directly, acquiring/refreshing the credential from cws-core only on a cache miss, a near-expiry OAuth token, or a provider 401. A single entry point (`conn.invoke`) now auto-selects the path; callers no longer choose proxy vs direct.
- `conn.list` / `conn.catalog` data-and-cache boundaries converged: `conn.list` always reads from cws-core; `conn.catalog` serves a local on-disk catalog for direct connectors (persisted) and fetches through to cws-core every time for proxy/Composio connectors (never persisted).

### Removed

- The client-driven `conn.proxy` and `conn.execute` verbs are removed. Server-side execution is reached only through `conn.invoke`'s proxy route (selected automatically by `credential_mode`). Both are kept as explicit tombstones that return an actionable error pointing at `conn.invoke`, so an old caller fails loudly rather than silently.

## [2.17.0] — 2026-08-28

*Stable release. Promotes the 2.17.0-beta.1 … beta.3 pre-releases to a formal version — `comm.send_card` display cards, WeChat/WhatsApp rebind, and log-hygiene / rotation / observability. The itemized notes below (this section plus the beta.2 / beta.1 entries) are the full scope of 2.17.0.*

### Added

- Log rotation: a `log-rotate` task registered into the existing `TaskRegistry` performs a **daily** size check and rotates any PM2 log file (`pm_out_log_path` / `pm_err_log_path`) exceeding 20 MB via copytruncate — streaming the current contents into a timestamped `.gz` archive next to the log, then truncating the live file to 0 (safe under PM2's O_APPEND writer; `pm2 logs` keeps following). `runOnStart` reclaims an already-oversized file at boot. Archives are gzipped and kept indefinitely; the live file stays plain text. Graceful no-op outside PM2.

### Fixed

- Log hygiene: successful (2xx) periodic `runtime-metrics` and `online-report` RPCs no longer print their `[rpc] → … / ←` pairs to stdout, cutting the dominant `out.log` flood from these ~10–60s reporters. A new opt-in `quietOnSuccess` client option suppresses stdout only on success — errors (>=400) still log via `console.warn`, all other RPC logging is unchanged, and the file sink (`COCO_RPC_LOG_FILE`) is unaffected. The routine `online-report: triggered=false reason=…` summary is also suppressed; only a meaningful `triggered=true` event is logged. High-frequency benign no-op system events (reactions, read/delivered receipts, mention/created notices) no longer log at all; every other system frame now logs exactly one line — a `system event=…` trace for known events and a single `unhandled system event: …` line for unknown ones (previously an unknown event double-logged: one trace plus one unhandled line) — so contract drift stays visible without the duplication.
- Token/auth error logging no longer renders as `[object Object]`: the error branch now drills into the cws-core error envelope (`error.detail` / `error.title`) and coerces to a string, so the real failure cause surfaces.
- Log levels: token lifecycle progress logs and the benign `unhandled system event` (message reactions) now write to stdout instead of stderr, so `error.log` retains only genuine errors.
- Log rotation: same-second rotations of one file no longer overwrite each other. The second-granular timestamp could yield an identical `<stem>.<stamp>` base for two rotations within one second (runOnStart + a manual tick, a crash-restart), silently clobbering the earlier `.log.gz` — data loss under the "archives kept forever" guarantee. `rotateFile` now claims a collision-proof base via a reservation loop that appends `.1`, `.2`, … skipping any base whose `.log.gz` already exists and reserving the snapshot slot with an `O_EXCL` create, so neither a published archive nor a preserved snapshot is ever overwritten.
## [2.17.0-beta.2] — 2026-08-28

*Beta / experimental release (full notes in the GitHub release).*

### Fixed

- WeChat / WhatsApp rebind: disconnect now truly destroys the channel session — a per-channel `logout` hook (WeChat admin account delete + login cancel; WhatsApp `auth_info` removal) with an in-flight-login guard and a file fallback on any partial account-delete failure — so a reconnect issues a fresh QR instead of reviving the old account. Pairs with cws-connect !118.

## [2.17.0-beta.1] — 2026-08-27

*Beta / experimental release. `comm.send_card` ships as a beta preview:
it has never been exercised end-to-end against a live environment, so the
parameter surface may change before a stable 2.17.0.*

### Added

- `comm.send_card` — send a `cws.card.v1` **display** card: a title/summary plus
  up to five `ui.quick_reply` buttons, for asking the user to pick one of a few
  fixed answers. The choice reads back from `card_state.action_id`, so no free
  text has to be parsed. `src/lib/card.js` mirrors the cws-comm validator's
  caps (code points, not bytes) and rejects a malformed card locally with the
  offending field named, instead of surfacing an opaque 422 from cws-core.
  Interactive (business-operation) cards are out of scope.
- Option-text comparison now trims with Go's `unicode.IsSpace` set rather than
  JS `String.trim`. The two disagree in both directions: U+0085 slipped a
  duplicate pair past the local check into a 422 from cws-core, and U+FEFF made
  two options the backend considers distinct fail here as "duplicates" while the
  caller was looking at two texts that plainly differ. Normalization decides
  equality only — the text on the wire is never rewritten.
- An id the caller supplies is now honoured regardless of its position: a
  derived id that would take it yields to the positional form. Previously the
  invariant only held when the explicit id came first, and the error blamed the
  option the caller had actually chosen.
- `references/comm-operations.md` — "Display cards" section covering the verb,
  the three fields all named `type`, the frozen limits, and why the answer must
  be matched on the action id rather than the label.

## [2.16.4] — 2026-08-26

### Fixed

- `issue.idle` handling no longer writes routine no-change comments when the Lead has no action that can advance the Issue. This avoids rearming hourly Lead reminders and lets the next idle window escalate the owner; actual actions and new decisions are still recorded through normal Work operations.

## [2.16.3] — 2026-08-25

### Fixed

- Every inbound OpenMax envelope now explicitly requires loading the `openmax` Skill before handling the message, preventing a freshly restarted runtime from occasionally answering without the Skill.
- Short conversational deliverables are still tasks when the human explicitly calls them work/tasks or asks the Agent to create, write, organize, analyze, research, change, or deliver an output.
- Simple-task KB selection now skips repeat questions when the human already chose the KB, while Project parameter resolution explicitly treats cache, search, and Inbox as recommendation sources rather than human consent.

## [2.16.2] — 2026-08-25

### Fixed

- New-task intake no longer infers an Issue decision from ordinary task wording, deliverable format, immediacy, simplicity, or phrases such as "follow the normal process". Until the human explicitly chooses Issue-backed work, OpenMax asks only for the missing Issue/Project decisions and defers KnowledgeBase, executor, Blueprint, and plan questions.

## [2.16.1] — 2026-08-25

### Changed

- New-task Issue intake now treats creation intent and target Project as independent decisions and asks only for missing information. Explicit human choices are not reconfirmed; Agent recommendations, recent/default Projects, and a sole visible Project do not count as confirmation. OpenMax calls `issue.create` only after creation and Project are settled, while an explicit no-Issue choice continues directly in the conversation without Work objects.

## [2.16.0] — 2026-08-24

Group-history dedup correctness plus a mention roster fallback so an `@name` aimed at someone who has not spoken in the conversation still wakes them.

### Added

- Mention roster fallback: when an outbound message `@`-mentions a participant not yet in the local mention registry (someone who has never spoken in the conversation), fetch the conversation roster once (`GET /conversations/{id}/members`, gap-fill, first-wins on duplicate display names) and resolve the mention against it. Best-effort — a failed, timed-out, or hung fetch never blocks the send.

### Fixed

- group-history: compare `message_id` as strings in both identity checks (`recordHistoryEntry` dedup and `getHistory` exclusion), so a message the delivery path sends sometimes as a JSON number and sometimes as a string is no longer recorded/appended twice, and the in-flight message is correctly excluded from its own history. Normalized at compare time, so existing on-disk logs need no migration.
- mention: bound the roster-hydration `GET` with a short (2s) timeout so an unresponsive members endpoint can no longer hang the entire send (a never-settling fetch that `try/catch` cannot rescue); on timeout the send proceeds without a structured mention.
- mention: fix a roster-fetch trigger false-negative where a resolvable longer name (e.g. `test11`) masked a distinct shorter `@name` sharing its prefix (`test`), leaving that mention silently unresolved forever; the trigger now strips actually-resolved mention spans instead of comparing name prefixes.
- mention: negative-cache roster fetches per conversation (stamped before the request, TTL-bounded) so an unresolvable `@name` — or an unresponsive endpoint — no longer re-fetches `/members` on every message.

## [2.15.0] — 2026-08-22

Stable release of the custom-connector CLI (promotes `2.15.0-beta.2`). Changes since `2.15.0-beta.2`:

### Added

- `conn.app_list` — list the org's custom connector applications (`GET /connect/applications`), with an optional `category` filter.

### Changed

- `conn.app_create` / `conn.app_update` reworked: `slug` is now optional on `conn.app_create` (server-generated when omitted); `conn.app_update` supports full-field OAuth updates; action-def `description` is now required.

### Removed

- `conn.app_delete` CLI verb dropped (`conn.actiondef_delete` retained). Reverted the #131 card-message documentation that had merged from `main`.

### Docs

- `references/conn-operations.md`: document the two ways the Agent adds actions to a custom connector — (A) import via CLI (`conn.app_import` for new app+actions, `conn.actiondef_create` for an existing one) and (B) hand the user a directly-importable `{"actions":[…]}` block to self-import (distinct from `conn.app_import`'s `{application, actions}`; not a bare array), with field rules and an example. Also **corrected the action-`name` examples to bare action-only names** (e.g. `list_repos`, not `repos/list`): the client submits just the action segment and the server composes the stored `{connector-slug}/{name}`.

## [2.15.0-beta.2] — 2026-08-21

*Beta / experimental release — continues the custom-connector CLI preview.*

### Changed

- `conn.js` **no longer sends `credential_source`, `visibility`, or
  `credential_mode`** on `conn.app_create` / `conn.app_update` (and the
  `conn.app_import` app body, which reuses the create planner). cws-core now
  forces these three server-side (`custom` / `org` / `direct`) and its
  custom-connector create/update request schema (strict huma) **rejects them with
  HTTP 422 if present**. They were removed from the `APP_CREATE_FIELDS`
  (`credential_source`, `visibility`) and `APP_UPDATE_FIELDS`
  (`credential_source`, `visibility`, `credential_mode`) allowlists, so the request
  planner drops them exactly the way it already drops the server-injected
  `org_id` / `oauth_callback_url`. `references/conn-operations.md` updated to match.

### Added

- `conn.app_list` — list the org's custom connector applications
  (`GET /connect/applications`), optional `category` filter. Enumerates
  `applicationId`s **without** an existing connection (contrast connection-scoped
  `conn.list`); org is derived server-side (never a client param).
- New `conn.callback` command — returns the platform's OAuth **callback URL**
  (`GET /api/v1/connect/oauth-callback-url`, D8 envelope `{ data: { callback_url } }`,
  unwrapped to `{ callback_url }`). Register this redirect URI in the provider's
  OAuth app **before** creating a connector. The endpoint is authed (bearer) but
  not org-scoped; the CLI authenticates it with the operating org's token.

### Removed

- Dropped the card-message docs (reverted #131 on this branch): removed the
  `SKILL.md` "prefer a card for a yes/no choice" behavioral bullet and the
  `references/comm-operations.md` "Card messages" section.
- Removed the `conn.app_delete` CLI verb (handler, `planAppDelete` helper, usage
  line, tests) and its `references/conn-operations.md` documentation.

## [2.15.0-beta.1] — 2026-08-19

*Beta / experimental release. The custom-connector CLI verbs (`conn.app_*` /
`conn.actiondef_*` / `conn.app_import`) ship as a beta preview — the command
surface and parameters may change before the stable 2.15.0.*

### Added

- Custom-connector management verbs on `conn.js` — onboard and manage custom
  connector **applications** and their DB-backed HTTP **action definitions**
  against the cws-core BFF `/connect/applications*` surface (REST contract
  alpha.90). New verbs: `conn.app_create` (`POST /connect/applications`),
  `conn.app_update` (`PATCH …/{id}`), `conn.app_delete` (`DELETE …/{id}`),
  `conn.actiondef_list` (`GET …/{id}/action-defs`), `conn.actiondef_create`
  (`POST …/action-defs`), `conn.actiondef_update`
  (`PATCH …/action-defs/{action_id}`), `conn.actiondef_delete`
  (`DELETE …/action-defs/{action_id}`), plus `conn.app_import` — a bulk verb that
  creates the application then loop-creates each action-def from an import JSON,
  returning a per-action success/failure report (`actions_total` /
  `actions_created` / `actions_failed` / `results[]`) so a partial import is
  visible and never aborts the remaining actions.
- Every management verb is org-scoped like the rest of `conn.*`: it resolves the
  operating org via `requireOrgId()` and routes through the org-scoped
  `getForOrg`/`postForOrg`/`patchForOrg`/`delForOrg` helpers, failing fast with an
  actionable HTTP 400 on a multi-org agent with no `{org}` / `COCO_ORG_ID`.
  Required params are validated locally (400) and `applicationId`/`actionId` must
  be UUIDs.
- Security: `org_id` and `oauth_callback_url` are **never** forwarded in a request
  body — both are server-derived (org from the authenticated principal; callback
  URL injected by cws-core on create/update). Request bodies are built from a
  strict field allowlist rather than by spreading caller params, so those fields
  (and any unknown key) cannot leak through even when supplied. (`org_id` is still
  honored only as an operating-org selector, never written to a body.)
- Action-def `headers` reject a caller-supplied `Authorization` key locally,
  **case-insensitively** (`Authorization` / `authorization` / `AUTHORIZATION`), in
  the pure planner shared by `conn.actiondef_create`, `conn.actiondef_update`, and
  the `conn.app_import` action loop — throwing
  `{status:400, error:"headers.Authorization is forbidden — the connection credential
  is injected at call time"}` (in `app_import` the offending action is recorded as a
  per-action failure and never created). Provider auth comes from the connection,
  not from action headers; a stored `Authorization` on a DB-backed custom action-def
  is applied after credential injection on the execution path and would override the
  per-connection auth, so the CLI must not author such a row.
- `references/conn-operations.md`: a "Custom connector management" section
  documenting the new verbs and the action-def schema semantics (method set;
  `url_template` `{placeholder}` slots; `encoding` `""`=JSON / `form` / `none`;
  `input_schema` = JSON Schema draft-07; the **`Authorization` header is
  forbidden** — the connection token is injected at call time). `printUsage()` gains
  an "Applications (custom connector management)" section.

## [2.14.7] — 2026-08-18

### Added

- Multi-connection disambiguation by `label`. When an owner has authorized
  more than one connection of the same app to a single agent (e.g. two Gmail
  accounts), `conn.invoke` no longer silently uses the first match: when >1 active
  connection matches the app it returns a `needs_selection` result — a normal
  value printed to stdout with exit 0, **not** a thrown error — carrying
  `candidates[]` (each with `connection_id`, `label`, `display_name` (nullable),
  `status`) and a language-neutral `agent_instruction`. Each candidate carries a
  guaranteed-non-empty, unique `label` (the connection's `display_name` when set,
  else a fallback built from the app name + creation time) — legacy connections
  have `display_name: null` (explicitly supported, not backfilled), so only the
  `label` reliably distinguishes them. The agent asks the user to pick **by
  `label`** (never the `connection_id`, which is internal), maps the choice back
  to its `connection_id` itself, and retries. Candidates are returned in a
  **deterministic order** (created_at ascending, id tiebreak) so a given label and
  candidate position are invariant to the server's return order. A new optional
  `connectionId` (alias `connection_id`) param targets a specific connection
  directly, skipping app-resolution — the one-command retry after the user picks.
  The 0-active and exactly-1-active paths are unchanged (404 / direct use).

## [2.14.6] — 2026-08-18

### Fixed

- Org-scope the remaining CLI surface (`as` / `comm` / `tm` / `kb` / `core`) so a
  multi-org agent never calls the backend with an identity-only token — the same
  connector-403 "org membership required" root cause fixed for `conn` in 2.14.4
  (PR#127). Every org-owned command now resolves the operating org (explicit
  `{org}` or the single enabled org) and routes through
  `getForOrg`/`postForOrg`/`patchForOrg`/`putForOrg`/`delForOrg`, failing fast
  with an actionable HTTP 400 when the org cannot be resolved (multi-org with no
  `{org}` and no `COCO_ORG_ID`) instead of sending an identity-only request that
  403s. Covers all 45 `tm.js` commands, all 38 `kb.js` commands, the 3 `as.js`
  network functions (`uploadMedia`/`getMediaUrl`/`resolveUris`) + 4 `as.*`
  commands, all 16 `comm.js` IM commands, and the 14 org-owned `core.js`
  commands. Single-org / `COCO_ORG_ID` deployments are unaffected.
- The 4 previously-ambiguous `core.js` commands are now org-scoped:
  `platform_agent_create`, `platform_agent_delete`, `org_get`, `role_list`.
- Bug A — `as.js` `getMediaUrl` dropped the org: it ran a bare
  `post('/artifacts/resolve')`, so the `org_id` comm-bridge already passed
  (`getMediaUrl(attId, orgConfig.org_id)`) landed in an ignored `opts` argument
  and multi-org media resolve/download went out identity-only and 403'd. The org
  id is now a real positional parameter routed through `postForOrg`.
- Bug B — `comm.js` `convClient` silently fell back to bare `get/post/del` when
  no `{org}` was passed, a latent multi-org 403 in the 6 conversation-member
  commands. It now always resolves the operating org (fail-fast on multi-org
  with no `{org}`).
- `COCO_ORG_ID` on the no-`{org}` path is now validated consistently by both
  `config.resolveDefaultOrgId` and `comm.js` `resolveOrgConfig`, but only
  against a *populated* config set: a value matching an enabled org is used; a
  value that is not enabled while `config.orgs` is populated is treated as a
  bad value — a single-enabled deployment falls back to its sole org (with a
  stderr warning) and any other case (multiple enabled, or a
  populated-but-all-disabled tenant) fails fast with an actionable HTTP 400
  rather than guessing. The env-only passthrough is gated on a *truly empty*
  `config.orgs` map (zero configured orgs): only then is there nothing to
  validate against and the env value is trusted. A populated-but-all-disabled
  config **fails closed** (400 before any network call), not routes by env.
  Resolution outcomes are logged to stderr only (never stdout, which carries
  CLI JSON); the happy path stays quiet unless `COCO_ORG_LOG=1`.

### Added

- Deliver the message's `org_id` into task-CLI calls so a multi-org agent runs
  each `tm` / `kb` / `as` / `conn` invocation against the org the message
  belongs to. The inbound message header now carries the org_id as a dedicated,
  unforgeable structural element — `<org-context org-id="<uuid>"/>` on its own
  line — separate from the human-readable `(org: <name>)` display text, so an
  untrusted/adversarial org name cannot forge a competing routing id. `SKILL.md`
  documents the hard rule to read the authoritative `org_id` from the
  `<org-context>` `org-id` attribute (not the display text) and prefix
  `COCO_ORG_ID=<uuid>` on each such call, bound to the current message only
  (never stored in a shared/global slot). Single-org deployments need no prefix
  and are unaffected.

### Unchanged (deliberate)

- Identity / bootstrap commands stay identity-scoped: `core.me`, `core.org_list`,
  `core.org_switch`, `core.org_create`, `core.self_rename`,
  `core.invitation_accept`, and the agent-domain resolvers. `invitation`
  create/list/revoke are org-scoped; `accept` stays identity (pre-membership).
- `metrics-reporter.js` and `channel-liveness-reporter.js` were already
  org-scoped (`putForOrg`) and are untouched.

## [2.14.5] — 2026-08-17

### Added

- Add the Lead runbook for `issue.idle`: inspect the Issue execution context,
  decide how to unblock or follow up with Workers, and record the action through
  normal Work operations without replying to the write-only Scheduler member.

### Changed

- Make dependency-ready handoff follow the visible System Member message contract:
  resolve upstream Task IDs from the referenced downstream Task's authoritative
  `depends_on` field instead of relying on hidden `upstreamTaskIds` metadata.

## [2.14.4] — 2026-08-17

### Fixed

- Org-scope every cws-connect CLI command so a multi-org agent never calls
  cws-core with an identity-only token (the production connector-403 "org
  membership required"). All 10 org-owned `conn.*` commands — the 7 low-level
  verbs (`list`/`acquire`/`proxy`/`actions`/`execute`/`status`/`app_actions`)
  plus the 3 agent-facing entry points (`catalog`/`invoke`/`index`) — now
  resolve the operating org via `requireOrgId()` and route through
  `getForOrg`/`postForOrg`. When the org cannot be resolved (multi-org with no
  `{org}` and no `COCO_ORG_ID`) they now fail fast with an actionable HTTP 400
  instead of sending an identity-only request that 403s, or (for `conn.index`)
  returning a misleading empty result. Single-org / `COCO_ORG_ID` deployments
  are unaffected.

## [2.14.3] — 2026-08-14

### Added

- P0 re-authorization handling on the openmax side. A `connection.reauth_needed`
  event now stops calling the dead connection: it clears the local credential
  cache and keeps the connection indexed under a new `needs_reauth` status
  (rather than fully removing it), so `conn.invoke` can surface an actionable
  "re-authorize" hint (HTTP 409, needs re-authorization) instead of a bare 404.
- The owner is also notified via a best-effort DM (`sendOwnerReauthDm`): open/get the owner
  DM conversation, then post a concise `你的 <app> 连接已失效，需要重新授权，请到连接页点「重新授权」`
  message. Wired into the comm bridge's connection-event handler alongside the
  existing authorize notification; best-effort and never breaks the event path.

## [2.14.2] — 2026-08-13

### Changed

- Generic token injection in `direct-exec` (local-egress path only; no proxy path touched).
  Request assembly no longer hardcodes `Authorization: Bearer <token>`. It now derives the
  HTTP auth scheme from the credential's `token_type` via a new `canonicalAuthScheme()` helper
  that mirrors cws-connect's `canonicalAuthScheme` EXACTLY: `""` / `bearer` / `api_key`
  (any case) → `Bearer`, `basic` (any case) → `Basic`, anything else verbatim
  (e.g. `Token`). An optional `auth_injection` descriptor
  (`{ location: 'header'|'query', name, value_template }`, with a literal `{token}`
  placeholder) can instead place the credential in a custom header or query parameter
  (e.g. `X-API-Key`, `?api_key=…`, `Authorization: SSWS …`); the descriptor wins over a
  same-named templated header, and a `headers_template` `authorization` key still can never
  override the injected Authorization on the canonical path.

## [2.14.1] — 2026-08-13

### Added

- Accept the targeted `agent.config.diagnostics_changed` WebSocket system event and atomically
  persist its boolean diagnostics gate to `config.json`. The active comm bridge updates its
  in-memory gate synchronously, so deterministic diagnostics commands can be enabled or disabled
  without restarting the Agent session. Exact Agent targeting and boolean-only validation remain
  closed; probe execution continues to use the separate `agent.diagnostics.command` event family.

## [2.14.0] — 2026-08-13

### Added

- **Direct-mode local-egress execution for Connections.** `conn.invoke` now splits internally on
  the resolved connection's credential mode and is transparent to the caller (same command, same
  `{status_code, headers, body}` result shape):
  - **direct** → new `src/lib/direct-exec.js` resolves the action from the **local** action-catalog
    cache (now carrying per-action `url_template` + optional `headers_template`), validates params
    against `input_schema`, fills `{placeholder}` path/query tokens and builds the JSON body from the
    remaining params, injects `Authorization: Bearer <local-cache-token>`, and makes the HTTP request
    **from this host directly to the provider** (raw response passthrough). The response body is read
    with a **streaming** 10 MB cap — an oversized response is cancelled mid-stream and errors (status
    502) rather than being buffered whole or silently truncated. Request assembly is **code-driven
    from the catalog** — the caller/LLM supplies only `action` + `params` and can never inject a
    free-form URL. `{placeholder}` tokens resolve from **both** the action params and the
    credential's `url_placeholders` (connection-owned NON-secret URL parts, e.g. a self-hosted
    connector's `base_url` like Jenkins) — a `url_placeholders` value is substituted **verbatim** as
    a structural prefix (not percent-encoded), while a param value is URL-encoded; params win on a
    name clash. A `{base_url}`-style token that neither source provides is a clear **422** (no
    literal `{base_url}` ever reaches the wire). `url_placeholders` round-trips through the local
    credential cache and is re-fetched on re-acquire.
  - **proxy** → unchanged server-side `/actions/execute` path.
- **Local token cache + refresh-on-invoke (O4).** Two signals: `token_type` gates whether a token
  can be refreshed at all — cws-connect stores `"api_key"` (no refresh flow) vs `"bearer"` (OAuth);
  `expires_at` gates whether a refreshable token is refreshed proactively. An **api_key** is never
  refreshed (proactively or on a 401) — a provider 401 is surfaced. An **OAuth** token is refreshed
  proactively when it carries an `expires_at` that is near/expired, and reactively **once** on a
  provider 401 (this covers non-expiring OAuth like GitHub, which has no `expires_at`); a second
  401 is surfaced (no loop). Refresh re-acquires via cws-core and re-saves the local cache.
- **Re-acquire on a direct cache miss (O4).** When a resolved connection has no local credential
  file (authorized offline, `runtime/` wiped/reinstalled, or `conn.clear_cache`), `conn.invoke`
  now re-acquires via cws-core, saves the credential, and proceeds with local direct execution
  instead of falling through to the proxy path (which cws-connect rejects for a direct connection
  with `ErrDirectNotProxyable`/422). `acquire` returns `credential_mode`, so a proxy connection is
  discovered on the same call and routed server-side without caching anything. Only an acquire
  failure is surfaced — a direct call is never silently downgraded.
- **Audit logging for direct calls (O6).** Each direct call logs a short `[conn.direct]` line with
  the request method + the **un-expanded `url_template`** (placeholders kept literal, so a secret in
  a query placeholder like `?api_key={api_key}` can never reach the log) + params only, params
  redacted (`redact.js`), headers never logged; same stdout/file sinks (`COCO_RPC_LOG` /
  `COCO_RPC_LOG_FILE`) as the RPC client.
- `readCredentialCache()` in `credential-cache.js` (full record incl. token, for direct execution).

### Changed

- **Connection-authorized notice is now mode-aware (O3).** Direct connections get self-trigger
  wording ("the token is ready locally … you make the request from your own egress"); proxy
  connections keep the server-side-injection wording.
- **Hid `conn.proxy` / `conn.execute` from the agent surface (O5).** Removed from the `conn.js`
  help text and from `references/conn-operations.md` agent guidance (they are proxy-only now). The
  handler functions and dispatch entries are **retained** (proxy mode + future use). Updated
  `SKILL.md` / `conn-operations.md` to describe `conn.invoke`'s mode-transparent behavior and the
  new catalog `url_template`.

## [2.13.0] — 2026-08-12

### Added

- **Notify the agent when a connection is authorized to it.** On a `connection.authorized` WS
  event the comm-bridge now enqueues a one-line session notice (`🔌 [Connection authorized] …`, via the C4
  control queue, mirroring the owner-changed notice) naming the app, so a bot learns it can act
  via `conn.*` **immediately** instead of only discovering the connection if it happens to run
  `conn.list`. The notice is produced by an injectable `notify` dep on `handleConnectionEvent`
  (keeps the logic unit-testable); it is **best-effort** — a notify failure never breaks the
  credential/index/catalog path — and fires **only on authorize** (not revoke / disconnect /
  credential-updated / reauth). Completes the third item of the connect-discoverability design
  (the first two — the always-loaded SKILL.md trigger and the app-agnostic ops rewrite — are below).

### Changed

- **Made third-party Connections discoverable from the always-loaded layer.**
  A bot asked to do something involving an external app/account (e.g. "send an
  email") could previously conclude it "had no capability" and reach for
  SMTP/MCP/local-connector workarounds, because `SKILL.md` (always loaded) only
  referenced Connect via one narrow Layer-3 index row while the `conn.*` capability
  and `conn-operations.md` sit load-on-demand. Added a new always-loaded `SKILL.md`
  section — "Acting on External Apps / Accounts (Connections) — recognize this
  first": any request that touches an external app/account is the trigger to load
  `conn-operations.md` and use `conn.list` → `conn.catalog` → `conn.invoke`. The
  rule is **generic (no per-app names/examples)**, so onboarding new connectors
  needs no skill change. Also broadened the Layer-3 index row's trigger wording
  from specific apps to action types.
- **Rewrote `references/conn-operations.md` to be app-agnostic.** Added a "What a
  Connection is" preamble covering what a Connection is, what it is for, and the
  one universal `list → catalog → invoke` flow that works for every app (actions +
  `input_schema` are discovered at call time, never hardcoded). Replaced the
  provider-specific examples (raw provider URLs, a named action) with placeholders.
  Docs-only; no code change.

## [2.12.9] — 2026-08-12

### Changed

- **Moved the reply-vs-proactive-send rule into `SKILL.md` (always loaded).**
  `SKILL.md` now has a concise "How to Send a Message" section: replying to a
  message routed to you always uses the C4 `c4-send` reply path (the `reply via:`
  command on the inbound message), while `comm.send` is for agent-initiated
  (proactive) sends only. The 2.12.7/2.12.8 notes previously lived only in
  `references/comm-operations.md`, which is load-on-demand (Layer 3); the rule is
  now stated where it is always loaded. `comm-operations.md` drops the duplicated
  rule and points to `SKILL.md`, keeping only `comm.send`'s call mechanics.
  Docs-only; no code change.

## [2.12.8] — 2026-08-12

### Changed

- **Emphasized that replies always go through the C4 reply path (`c4-send.js`),
  never `comm.send`.** Added alongside the existing "`comm.send` is only for
  agent-initiated (proactive) sends" note in `references/comm-operations.md`.
  Docs-only; no code change.

## [2.12.7] — 2026-08-11

### Changed

- **Clarified that `comm.send` is only for agent-initiated (proactive) sends** —
  opening a new DM/group, or proactively pushing a message into a known
  conversation. Documented in `references/comm-operations.md`. Docs-only; no
  code change.

## [2.12.6] — 2026-08-10

### Fixed

- **The readiness cap can no longer emit a false "online" when no agent session
  exists.** The 10-minute fail-open exists so an agent that is *present but busy*
  cannot strand its org un-onboarded. But when the blocker was "no session at
  all", the cap still released the report — asserting something untrue, which the
  platform then acts on (welcome DM + seeded onboarding against a runtime that
  does not exist). This is exactly the premature-welcome path traced in the
  2026-08-10 cws-agent-runtime investigation: a transient prepare-phase
  comm-bridge whose `online-report` was taken as proof the real runtime was up,
  2 seconds before it was SIGINT'd. `no_session` and `session_predates_launch`
  are now in `NO_FAIL_OPEN_REASONS` and defer instead of failing open; the WS
  reconnect and periodic tick still retry, so this delays rather than cancels.
  In practice prepare tears down at ~56s, far below the cap — the previous
  behaviour was safe only by coincidence.

### Added

- **Multi-stage `readiness` object in the runtime-metrics payload.** The platform
  used to infer provisioning progress from `runtime.state` / WS-presence, both
  unreliable. This runtime is the only place that sees every input (status file,
  session-in-launch, proc liveness, health), so it now emits the conclusion: an
  additive `readiness` = `{ ready, observable, stage, reason }` on the
  runtime-metrics PUT, where `stage` climbs a monotonic ladder
  (`runtime_down → runtime_up → session_ready → ready`). `runtime.state` is
  untouched and the field is omitted entirely when no verdict exists (absent ≠
  `{ready:false}`), so a platform that does not know the field keeps working off
  `runtime.state`. cws-core's provisioning gate consumes this directly.

- **Documented `readiness_gate` / `readinessTrigger` snake_case knobs now take
  effect.** `poll_ms` / `min_gap_ms` were previously merged raw against camelCase
  defaults and silently ignored; a shared `normalizeNumericOptions` helper now
  honors the documented snake_case keys (with `min_gap_ms = 0` allowed as "no
  floor", `poll_ms = 0` rejected to avoid a busy-loop).

- **Event-driven runtime-metrics report on readiness edges.** The platform
  decides whether an agent can be talked to from the reported `runtime.state`,
  but that only travelled upward on the 60-second metrics tick (plus a 15-second
  initial delay), so a freshly provisioned agent could stay greyed out in the UI
  for up to a minute after it was genuinely able to work. One extra report now
  fires when the gate-relevant state changes.

  Deliberately **not** on every transition: local execution state flaps between
  busy and idle constantly while an agent works, and reporting each flap would
  turn a 1/min PUT into a continuous stream — a worse problem than the latency it
  fixes. The fingerprint is only what the platform's chat gate can act on
  (`ready`, and whether a running agent process is observable), so busy↔idle
  moves neither bit and produces no extra reports. A 5s floor bounds pathological
  flipping, suppressed edges are logged rather than silently dropped, overlapping
  reports cannot stack, and the periodic tick is untouched so any missed edge
  still heals. Opt out with `metricsReport.readinessTrigger.enabled = false`;
  `poll_ms` / `min_gap_ms` are tunable.

## [2.12.5] — 2026-08-10

### Fixed

- **The onboarding trigger no longer fires at an agent that cannot act yet.**
  `online-report` is what makes cws-core start onboarding, and it was sent the
  moment the WebSocket opened. But the socket coming up only proves the
  comm-bridge process is alive — the runtime agent behind C4 may still be
  booting, and on a fresh install no agent session exists at all (the `onOpen`
  first-connect branch already documented that "prepare phase" window). The
  server therefore began onboarding — welcome DM, seeded issues, an `active`
  onboarding session — against an agent that could not respond for minutes, so
  the first real message arrived long after onboarding was believed to have
  started. The report is now held until the agent is actually ready.

  Readiness is deliberately **not** just `state === 'idle'`: the activity
  monitor defines idle as `activeTools === 0 && inactiveSeconds >= 3`, and with
  no conversation file yet its activity source degrades
  `conv_file → tmux_activity → default`, so a still-booting runtime with no
  session reads `idle` exactly like a finished one. The gate additionally
  requires proof that a session reached its SessionStart hooks *within the
  current runtime launch*
  (`foreground-session.json.observed_at >= agent-status.json.runtime_launch_at`,
  which also rejects a stale value from a previous launch), plus `health = ok`,
  a fresh status file, sustained idle, and a not-confirmed-dead process.

  **Fail-open by design:** the gate delays the trigger, it never cancels it. The
  wait is capped (default 10 min) and then reports anyway — a permanently busy
  agent or a stopped activity monitor must not strand an org un-onboarded, which
  would trade a latency bug for a deadlock. New optional config
  `agent.readiness_gate` (`enabled`, `min_idle_seconds`, `poll_ms`,
  `max_wait_ms`, `stale_status_ms`, `heartbeat_ms`); defaults need no config
  change, and `enabled: false` restores the previous behavior. These snake_case
  keys are normalized to the module's internals at the boundary, so every
  documented knob takes effect; values that are not positive numbers are ignored
  rather than propagated, since a `NaN` cap would disable fail-open and a `NaN`
  poll interval would turn the wait into a busy spin.

  The gate only ever applies while an org still has something to report: the
  reporter now exposes `isDone(slug)` and the gate is skipped outright once the
  report has succeeded (or the endpoint 404'd), so later reconnects are not made
  to wait for readiness on their way to a no-op. Only the first check is
  synchronous — a ready agent adds no delay at all; polling starts only after a
  check fails.

  Scope note: this removes only the not-ready share of the delay. Loading the
  skill and running the Issue→Task registration flow is the agent's own
  first-turn work and is unaffected.

### Added

- **`[readiness]`-tagged diagnostics for the gate**, so a held trigger can be
  diagnosed from logs alone on machines we have no shell access to. Every hold
  logs the blocking reason plus the full snapshot behind it
  (`state=… idle=…s health=… status_age=…s session=in-launch|predates-launch|none proc=… session_id=…`),
  re-logs on a 30s heartbeat while still held (a long wait that logged once and
  then went silent was indistinguishable from a hung process), logs immediately
  when the blocker changes, and logs the outcome — ready after N seconds and how
  many polls, or the fail-open cap being reached. When several conditions fail at
  once the most fundamental one is named, so a boot window reports `no_session`
  rather than the incidental `idle_too_brief`.

## [2.12.4] — 2026-08-06

Promotes the 2.12.4 beta line to a stable release. No code changes since
`2.12.4-beta.2`; this entry consolidates what the two pre-releases shipped, and
the per-beta sections below are retained for traceability.

### Fixed

- **WebSocket dial reliability** (from `2.12.4-beta.2`) — a dial that was accepted
  but never answered left the agent offline permanently, because the pre-open
  phase had no timer and the frame watchdog only starts inside the `open`
  handler. Dialing is now single-flight, a stalled dial times out and is
  supervised, and the resend path is serialized so results queued mid-run are no
  longer discarded. Deployed and verified live before this release.
- **Connect-result delivery** (from `2.12.4-beta.2`) — connect results are
  retried and persisted, and a boot-crashing connect-result queue was repaired
  and given regression coverage.

### Security

- **Removed the client-controllable `agentMemberId`/`agent_member_id` identity
  override** (from `2.12.4-beta.1`) from every cws-connect command path,
  including the WS-driven connection-event handlers. See the beta.1 section
  below for the full account.

## [2.12.4-beta.2] — 2026-08-05

### Fixed

- **A WebSocket dial that was accepted but never answered left the agent offline permanently.** `WsClient._connect()` created the socket and attached handlers, but armed no timer for the pre-open phase — the frame watchdog only starts *inside* the `open` handler. So a dial that produced no `open`, no `error` and no `close` (black-holed hop, silent proxy, upgrade never answered) parked the client in `CONNECTING` with no timer left running: no reconnect was ever scheduled, nothing further was logged, and since presence is leased off this WebSocket the agent stayed offline until someone restarted the process. This matches an observed incident where a runtime generation logged `connecting…`, never reached `[ws] open`, was never seen by cws-comm, and sat that way until it was paused ~5 minutes later.
  - The `ws` library's `handshakeTimeout` is now passed through (default 15s, `server.ws_handshake_timeout_ms`), so a hung upgrade surfaces as an `error` and enters the existing backoff-retry path.
  - An absolute dial deadline (default 25s, `server.ws_dial_timeout_ms`) backs it up for hangs the library does not surface: the socket is terminated and a retry scheduled. It is only armed while the socket is genuinely still `CONNECTING`, and never keeps the process alive on its own.
  - Dialing is now single-flight: `_connect()` refuses to start while an attempt is already unresolved, and terminates any socket from a previous attempt before replacing it so an orphan cannot complete its handshake later and become a second session. Previously only the *scheduling* was deduped, which left a gap — nothing stopped a second dial from being started directly.
  - `_scheduleReconnect()` is now idempotent. The dial deadline and a late `close` for the same dead socket could otherwise each queue an attempt, and two concurrent dials on one credential set is precisely what causes duplicate-session trouble.
  - Reconnect logging now records how long the ws-ticket sat between being minted and being dialed, so a failed connect no longer needs a live reproduction to explain.

- **A connect-result that failed to POST was dropped, leaving the channel connected but recorded as `pending` forever.** The connector reported the outcome of a connect/disconnect once, best-effort: on failure it logged `connect-result report failed` and gave up. A single transient 5xx from cws-core therefore left the binding stuck in `pending`, which the UI renders as a permanent "connecting" spinner with no way to retry — observed live when a `connected` report came back 503 while the WhatsApp channel was in fact up and serving.
  - Delivery is now retried with backoff (3 attempts by default).
  - Anything still undelivered is persisted to `pending-connect-results.json` (owner-only) and re-sent by a new `connect-result-resend` task every 60s, which also runs at startup so a result stranded by a crash is delivered on the next boot. Entries are deduped per binding+request, capped, and dropped after 24h.

- **The first version of that on-disk queue crashed `comm-bridge` at startup.** Its file path was built from a `DATA_DIR` constant that does not exist in this repo (everything else uses `RUNTIME_DIR` from `session.js`), so the module threw `ReferenceError: DATA_DIR is not defined` while loading — the service could not boot at all. Found by writing the tests that were missing above, which is exactly the cost of having skipped them; verified by booting the entry point against an isolated `HOME`.
  - The queue is now `src/lib/connect-result-queue.js` — `createConnectResultQueue({file, sendResult, now, fsDep, log, warn, maxAgeMs, maxItems})` — with `comm-bridge.js` reduced to wiring. Same reason as `connection-events.js`: `comm-bridge.js` has side-effecting top-level startup code, so logic that lives inline in it cannot be unit-tested, and untested code in that file fails in production rather than in CI.
  - The live report and the resend now share one `postConnectResult()`, so a queued result is delivered on exactly the same path (and payload shape) as the original attempt.
  - Behaviour fixes found while testing: the queue file's parent directory is created before writing, a non-array JSON file is treated as empty rather than iterated, a resend round where *every* attempt fails no longer rewrites the file (`queuedAt` stamps must keep accruing, or an entry could never age out), and an entry with no `queuedAt` at all is dropped instead of retried forever.

- **Single-flight did not cover the phase where a dial is most likely to be duplicated.** The guard tested `state === 'connecting' && this.ws`, but `_connect()` awaits `urlProvider()` — hydration plus a single-use ws-ticket fetch — *before* any socket exists or the state advances. During that await the client looked idle, so the new stall watchdog's `ensureConnecting()` would schedule a second `_connect()`: two tickets burned, and once both resolved the second socket replaced the one that was about to succeed. The very failure the guard exists to prevent, one step earlier in the sequence. Reported in review; reproduced locally with a never-resolving provider.
  - A `dialing` flag now marks an attempt in flight from the moment `_connect()` is entered until a socket exists or the attempt bails, and `ensureConnecting()` respects it. Deliberately inlined rather than delegating to a helper: `await helper()` would defer socket creation by a microtask, and callers rely on a dial with no `urlProvider` creating its socket synchronously.
  - `_connect()` also re-checks `stopped` after `urlProvider()` resolves. A stop or disable that landed while the ticket fetch was pending previously carried on into creating a socket, reviving a client the caller had deliberately shut down.

- **A result queued while a resend was in flight was silently discarded.** `resend()` rewrote the queue file from the snapshot it read at the top of the run, but `queue()` is a synchronous read-modify-write that can land during one of the run's awaits — and in production those two are exactly concurrent (the connector's live failure path queues while the interval-driven resend task runs). Reproduced: with `[old]` queued, a slow resend running, and `new` queued mid-run, the final rewrite left `[]` — losing a result whose binding then stays `pending`, the very spinner this queue exists to prevent. Reported in re-review.
  - The rewrite now removes only the entries the run actually finished with, from the file as it stands at the end. Entries are matched on binding+request **plus `queuedAt`**, so a re-queue of the same command that arrived mid-run (which supersedes in place and carries a fresher stamp) is not mistaken for the entry just delivered and deleted.

- **The connect-result resend could overlap itself, duplicating sends and losing writes.** `TaskRegistry` invoked timer callbacks without awaiting them, and the POST had no deadline (native `fetch` has none), so a slow or hung resend overlapped the next 60s tick — each run re-sending entries the other was still working through, then clobbering its rewrite of the shared queue file. Reported in review.
  - `TaskRegistry` now serializes async ticks: a tick that lands while the previous run is in flight is a logged no-op, and a rejection is contained instead of surfacing as an `unhandledRejection`. Adds `tickNow(name)` (one tick through the same path) and `inFlight` in `list()`.
  - `createConnectResultQueue().resend()` is single-flight in its own right, so a caller other than the task cannot race it either.
  - `postForOrg` accepts an opt-in `{ timeoutMs }` (threaded to `fetch` as `AbortSignal.timeout`, per attempt so the 401 retry gets its own); the connect-result POST uses 20s. Every other caller is unchanged.

### Testing

- **22 tests for the connect-result retry/queue path, closing the gap flagged above.** `channel-connector.test.js` (+7): a transient failure followed by success delivers exactly one result and queues nothing; exhausting the attempts hands the full payload to the queue hook; backoff grows and does not sleep after the last attempt; `reportAttempts` is honoured; a queue hook that itself throws is warned about and never escapes the flow; `error` and `disconnected` receipts get the same treatment as `connected` ones. Its `makeConnector` helper gained `reportFailTimes`/`reportAttempts`/`persistFails` knobs and now exposes attempts, queued payloads and backoff sleeps — the pre-existing tests are unaffected. `connect-result-queue.test.js` (+15) covers persistence (stamping, 0600 mode, dedup per binding+request, two commands on one binding both kept, cap keeps the newest, corrupt/non-array files, an unwritable path warning instead of throwing) and resending (empty no-op, full payload delivered and cleared, a failure kept with its original stamp and retried next tick, partial failure keeping only the undelivered entry, over-age entries dropped unsent).
- **13 further tests for the review findings.** `ws.test.js` (+2): a dial whose ticket fetch is still pending counts as in flight, so neither the supervisor nor a direct re-entry starts a second one (and the original dial still completes); stopping during that pending phase abandons the dial instead of being revived by the late ticket. `connect-result-queue.test.js` (+3): an overlapping call joins the run in flight rather than starting a second (asserted by no two sends in flight and each entry delivered exactly once — overlapping runs would have doubled both), the guard does not latch after a run completes, and a run that throws internally still releases the slot. New `task-registry.test.js` (+5): duplicate registration, `runOnStart` + `list()` reporting, an in-flight async task skipping the next tick without latching, a rejecting task contained rather than unhandled, and `stopAll` clearing both timers. A further 3 for the rewrite race: a result queued during a slow run survives the final rewrite, a re-queue of the same command mid-run is not deleted as already-done, and an entry that failed mid-run keeps its stamp while a newly queued one is added. Every mechanism fix was checked by reverting it and confirming the relevant tests go red.

### Added

- **A stall supervisor (`ws-stall-watchdog`, every 30s).** Judged on connection *phase*, not liveness: a stuck dial is `CONNECTING`, not disconnected, so no liveness check can see it. If a client has been out of `open` for more than 90s it is asked to ensure an attempt is in flight. Deliberately narrow — it skips clients that were stopped on purpose and orgs no longer enabled in the live config, and it delegates timing to the client's own backoff so a broken environment cannot be amplified into a connect storm.
- `WsClient.ensureConnecting()` for that supervisor, plus `state`/`stalledMs()` phase tracking. `forceReconnect()` keeps its documented no-op-without-a-socket contract, which `ensureConnecting()` handles instead.
- Eight regression tests, including a socket that stays `CONNECTING` and emits nothing (the exact shape that used to wedge permanently), that a second dial is refused while one is in flight, and that replacing a previous attempt leaves the old socket terminated.

## [2.12.4-beta.1] — 2026-08-04

### Security

- **Removed the client-controllable `agentMemberId`/`agent_member_id` identity-override parameter from `conn.js`'s cws-connect commands, ahead of a corresponding backend fix in cws-core.** An audit found that `conn.list`, `conn.acquire`, `conn.actions`, `conn.execute`, and `conn.proxy` defaulted to the caller's own identity via `resolveSelfMemberId()`, but also accepted a client-supplied override that let a caller specify a *different* agent's `member_id` — since cws-core forwarded this value to cws-connect without verifying it matched the authenticated principal, this was a confused-deputy/IDOR-shaped gap (a caller who obtained another agent's `member_id` could acquire its credentials, proxy through its connections, or execute actions as it). A parallel fix landing in cws-core will derive `agent_member_id` from the authenticated principal server-side instead of trusting client input, making the override meaningless to send — leaving it in this CLI would misleadingly suggest it still does something.
  - **`src/cli/conn.js`:** `conn.list`, `conn.acquire`, `conn.actions`, `conn.execute`, and `conn.proxy` now call `resolveSelfMemberId()` unconditionally; the `params.agentMemberId || params.agent_member_id ||` fallback is gone. `resolveSelfMemberId()` itself is unchanged — it was always the correct default path.
  - Also found and fixed the same pattern in two capability-cache commands that route through the same underlying cws-connect endpoints: **`conn.catalog`** (resolves an app via `resolveConnectionForApp`, which hits the same `list-connect-available-connections` endpoint as `conn.list`) and **`conn.invoke`** (resolves a connection the same way, then executes via the same endpoint as `conn.execute`) — both had an identical client-overridable `agentId` that fed into those calls. Also fixed **`conn.index`**'s `{refresh}` path, which calls the same agent-connections endpoint directly. None of these three were in the original 5-endpoint list but exhibit the exact same anti-pattern against the exact same endpoints, so leaving them unfixed would have left an equivalent bypass.
  - `printUsage()` no longer documents `agentMemberId?` as an accepted param on any of these commands.
  - No compatibility break expected: no known legitimate caller (human or agent) supplied this override. This is one part of a larger, coordinated fix; the cws-core and cws-connect backend changes are tracked and landing separately in their own repos.
  - **`src/comm-bridge.js`'s WS-driven `connection.authorized`/`connection.credential_updated` handlers were a separate code path from `conn.js` and had the identical gap** — `acquireCredential()` still sent `?agent_member_id=`, and the post-authorize identity/action-catalog warm step called the *old* `/connect/agents/{agent_member_id}/connections` path (which cws-core's fix removes entirely, not just ignores — this one was a real functional break, not just a stray param). Fixed both. This logic is now extracted into `src/lib/connection-events.js` (`handleConnectionEvent`/`acquireCredential`/`isEventForMe`, dependency-injectable HTTP+storage, matching the existing DI pattern in `connect-store.js`/`credential-cache.js`/`channel-connector.js`) so it's independently testable — `comm-bridge.js` itself has side-effecting top-level startup code (WS connections, timers, signal handlers) that makes it unsafe to import directly in a test. New `src/lib/connection-events.test.js` asserts on the actual HTTP calls made for direct/proxy `connection.authorized` and `connection.credential_updated`, confirming none of them ever send `agent_member_id` or hit the old agent-scoped list path.

## [2.12.3] — 2026-08-01

### Fixed

- **A fullwidth `＠` (U+FF20) typed instead of the ASCII `@` (U+0040) silently produced a mention-less message.** This is a common CJK input-method slip (autocorrect to fullwidth punctuation while typing Chinese/Japanese, or copy-pasting from a source that already used the fullwidth form) — the outgoing text looked like a normal mention to a human reader, but carried no `mentions` data at all, so the target was never woken and there was no error or indication anything was wrong.
  - `src/lib/mention.js`: both the individual-name matcher and the `@所有人`/`@所有Agent` broadcast sentinels now accept either `@` or `＠` as the trigger character, with the same boundary-awareness as the ASCII form. `resolveMentions`'s text-canonicalization pass normalizes a fullwidth trigger to the plain ASCII `@` in its output.
  - Also fixed an early-exit guard that checked for a literal ASCII `@` before even attempting to match — a fullwidth-only message was rejected before reaching the (already fullwidth-aware) matching logic at all.
  - New test coverage: 5 cases in `src/lib/mention.test.js` (individual mention, both broadcast sentinels, boundary-awareness, canonicalization, and mixing ASCII + fullwidth triggers on one message).

## [2.12.2] — 2026-08-01

### Fixed

- **An agent's own outbound `@name` mention never woke its target, even though a human's `@name` mention (typed in the web app) worked fine.** The messaging backend only registers a mention when the sending client explicitly attaches the mentioned member's id alongside the message — it does not parse `@name` out of the message text itself. The web app's compose box already does this attachment step when a human selects someone from its @-mention picker; this repo's own send paths (`src/cli/comm.js` `comm.send`, `scripts/send.js`) never did, so an outbound `@name` from an agent was stored as plain text with no mention data at all, regardless of any group/DM permission settings.
  - **`src/lib/mention.js`:** the per-conversation participant registry now also records each participant's member id (previously display-name-only, used only for text canonicalization); a new `buildMentions(text, conversationId)` resolves `@name` tokens in outgoing text to the required mention entries, matching known participants case/spacing-tolerantly (longest name first) and deduping by member id. Returns `undefined` — not an empty array — when nothing matches, so a plain send stays identical to before. Fully backward compatible with a registry file written by an older version.
  - **Match is boundary-aware, not a bare substring test:** a shorter registered name (e.g. `luna`) no longer fires on a longer name that merely starts with it (e.g. `@luna.coco`) — a match now requires whatever follows the name to not itself be able to continue the same identifier (letter/digit/`.`/`_`/`-`), so it can't wake the wrong person. Applies to both the mention-resolution and the older text-canonicalization pass.
  - **`@所有人`/`@Everyone` and `@所有Agent`/`@所有agent`/`@All agents` broadcast mentions** are now also recognized (matching the exact literal labels the web app's own compose picker renders) and resolve to the broadcast mention entries — no participant lookup needed, and both can appear on the same message alongside individual mentions. Same boundary-awareness as above: a longer word or suffix that merely starts with one of these labels (e.g. `@EveryoneElse`, `@All agentship`, `@所有agent123`, `@所有人类`) does not upgrade to a real broadcast wake.
  - **`src/cli/comm.js` `comm.send`:** now auto-attaches resolved mentions unless the caller passes its own `mentions` (array of member ids or `{type, member_id}`).
  - **`scripts/send.js`** (the standard outbound interface): resolves mentions per chunk before each send, so a long message split across multiple posts still mentions correctly wherever the `@name` actually appears.
  - The recommended move before sending an intentional @-mention is now to look up the recipient's id first (`core.member_list` / `comm.member_list`, documented in `SKILL.md` / `references/comm-operations.md`) and pass `mentions` explicitly; auto-detection from conversation history is a fallback for a plain reply that has no parameter to carry an explicit id through, and can't find someone who hasn't spoken yet.
  - New test coverage: `src/lib/mention.test.js` (21 cases, incl. dedup, multi-mention, case/spacing tolerance, the prefix-collision fix for both individual and broadcast mentions, and backward compatibility with a pre-existing display-name-only registry file).

## [2.12.1] — 2026-07-30

First stable of the 2.12.1 line. Promotes the `2.12.1-beta.1` through `2.12.1-beta.8` prereleases to stable (the application-connections/connect capability-cache work — see the beta entries below for full per-change detail), plus one new security fix on top that did not go through a beta.

### Security

- **Token/secret values no longer appear in plaintext in RPC logs; sensitive files hardened to 0600/0700.**
  - **`src/lib/token.js`, `src/lib/client.js`:** the RPC-logging path (`COCO_RPC_LOG`, default ON) logged full request/response bodies verbatim — on the `/auth/agent/token`, `/auth/refresh`, `/auth/ws-ticket` endpoints this meant `access_token`/`refresh_token` values were written straight to the PM2 log file. Both files now run logged bodies through a new `src/lib/redact.js` (`redactSecrets()`) that replaces known-sensitive fields (`access_token`, `refresh_token`, `id_token`, `api_key`, `client_secret`, `password`, `secret`, `ticket`) with `[REDACTED]` before serializing — log *structure* (method/URL/status/non-sensitive fields, incl. `*_expires_at` timestamps) is preserved for debugging; the logging toggle itself is unchanged. New `src/lib/redact.test.js` (7 cases, incl. false-positive checks for fields that merely contain "token"/"secret" as a substring).
  - **`src/lib/token.js` `writeDisk()`:** the per-org JWT cache (`runtime/tokens/<org_id>.json`, holds a live current access_token+refresh_token) was written with default umask (0644 file / dir), world-readable. Now 0600 file / 0700 dir, with a defensive `chmodSync` on every write so a pre-existing 0644 file from before this fix also gets corrected.
  - **`src/lib/config.js` `updateConfig()`, `hooks/post-install.js`:** `config.json` (holds `agent.api_key`, the long-lived credential that mints all JWTs) was written at default umask (0644), also world-readable. Now 0600 with defensive `chmodSync`.
  - **`src/lib/group-history.js`:** full plaintext group-chat transcripts (`runtime/group-logs/*.log`) were world-readable (0644 file / 0755 dir). Now 0600/0700.
  - **`hooks/post-upgrade.js`:** added an unconditional permission-remediation step that runs on every upgrade regardless of whether the schema-migration branch fires — chmods `config.json`, `runtime/tokens/`, and `runtime/group-logs/` (dir + existing files) to 0600/0700. This is what makes the fix apply automatically to already-deployed bots on their next upgrade, not just to fresh installs or the next token/config write.
  - Found via a live audit prompted by another team reporting the same `corePost()` logging pattern in their own fork; independently verified on this host (582 log lines with token strings, 11MB `out.log`, was 0644) before this fix, plus two additional not-yet-reported issues (the token-cache file and `config.json`'s `api_key`, both also 0644 and worse than the log leak since they're live/current rather than historical). A follow-up audit of the full v2.12.0→2.12.1-beta.8 diff (the connect feature work below) found no new issues of this kind — `src/lib/credential-cache.js` was already hardened the same way in beta.5.
- **`src/lib/redact.js`'s sensitive-key set was missing the generic `token` field.** Review found `core.invitation_accept` sends `{token: params.token}` (the invitation-acceptance secret), which the exact-match set didn't cover — it stayed in plaintext despite the rest of the redaction fix above. A systematic re-check of every CLI's request-body field names found one more of the same class: `as.js`'s `upload_token`. Added `token`, `upload_token`, `verify_token` (WAB webhook credential), and `app_secret` (Meta app secret) to the set.

## [2.12.1-beta.8] — 2026-07-29

### Changed

- **`connection.authorized` now resolves full connection identity + warms the action-catalog (`src/comm-bridge.js`, `references/conn-operations.md`).** The upstream `connection.authorized` event carries only `connection_id` + `provider` (slug) — not the `application_id` or display name — so the thin index upsert left `application_id`/`name` null until the next `conn.list` (surfacing as a nameless connection card in the UI). The handler now, after the existing index upsert + (direct-mode) credential acquire, refreshes the org index from the authoritative agent-connections list (`replaceIndexFromList`) so identity (`application_id`/`slug`/`name`) is correct immediately, and **warms the app's action-catalog cache** (`writeCatalog` from `/connect/applications/{id}/actions`) so the app is invokable right after authorize instead of paying a lazy fetch on first use. Best-effort: any failure here never breaks the credential/index path. Both modes (proxy + direct) warm the catalog.

## [2.12.1-beta.7] — 2026-07-29

### Added

- **Connector capability cache + cache-aware call chain, consolidated under `runtime/connect/` (`src/lib/connect-store.js`, `src/cli/conn.js`, `src/comm-bridge.js`, `references/conn-operations.md`, `SKILL.md`).** All connect-side local state now lives under one subtree, split by natural key rather than credential mode: `connections-index.<orgId>.json` (connection → application, **per org**, both modes), `action-catalog/<applicationId>.json` (application → capability, global, both modes), and `credentials/<connectionId>.json` (real access_token — **direct/token mode only**; migrated one-time from the old `runtime/credentials/`). New cache-aware CLI verbs give any bot the recommended flow for free without needing to "know" it: `conn.invoke {app, action, params, org?}` resolves the connection for an application from the org-scoped local index (refreshing from `conn.list` on a miss **or when the cached entry still lacks an applicationId** — the sparse-event window) then executes against that org's JWT/member — authorization + token injection stay fully server-side (`connection_agents` re-checked every call); `conn.catalog {app|applicationId, org?, refresh?}` returns the action catalog, filling from `conn.app_actions` on a miss / 24h-TTL / explicit refresh; `conn.index {org?, refresh?}` inspects the index. The index is **per-org** so a multi-org agent connected to the same app in two orgs never resolves the wrong org's connection. Invalidation is TTL + error-triggered (the app-actions response carries no version/etag yet — a small cws-connect follow-up would enable precise invalidation).

### Changed

- **Proxy-mode connections no longer persist a credential blob (`src/comm-bridge.js`, `src/lib/credential-cache.js`).** The `connection.authorized` handler acquires + caches a credential **only for direct/token-mode** connections (which hold a real `access_token`); proxy-mode connections are recorded in the index but store nothing locally, since their token is injected server-side by cws-connect at call time and the old proxy cache was write-only (never read back on the request path). `connection.credential_updated` — whose upstream event carries **no** `credential_mode` — refreshes the token iff a local credential file already exists (the direct-mode marker), and drops the file if the connection is no longer direct; proxy connections (no file) are skipped without a wasted acquire. Credentials moved to `runtime/connect/credentials/` (one-time best-effort migration from `runtime/credentials/`); `connection.revoked`/`disconnected` now also remove the connection from the org's local index in addition to clearing any cached credential.

## [2.12.1-beta.6] — 2026-07-29

### Added

- **`conn.app_actions {applicationId}` — app-keyed action catalog (`src/cli/conn.js`, `references/conn-operations.md`).** New CLI verb hitting `GET /api/v1/connect/applications/{id}/actions` to list every action an application exposes, each with its `input_schema`, **without needing an existing connection**. Complements `conn.actions` (connection-scoped, agent-authorization-gated): this is capability metadata readable by any org member, useful for seeing what an app can do before connecting and for building a per-application capability cache. Resolved strictly by `applicationId` (no slug override, so URL identity always matches the result). Consumes the cws-connect `ListApplicationActions` RPC added in cws-connect-sdk-go v0.1.0-alpha.17; `conn.actions`/`conn.list` also now surface the new `input_schema` and `application_slug`/`application_name` fields automatically (pure passthrough, no code change needed).

## [2.12.1-beta.5] — 2026-07-28

### Changed

- **Hardened the local connector credential cache (`src/lib/credential-cache.js`, `src/comm-bridge.js`, `src/cli/conn.js`).** Cached credentials are now written with restrictive permissions — files `0600`, the cache directory `0700` — so acquired access tokens / proxy refs are not world-/group-readable on the host. Each cached record is enriched with its `provider` (application slug) — the acquire response carries no provider id and the file is keyed only by the connection UUID — and the read/write/clear paths are consolidated into a single `credential-cache` module reused by the comm-bridge auto-acquire flow and the `conn.cached`/`conn.clear_cache` CLI verbs. Covered by `src/lib/credential-cache.test.js`.

## [2.12.1-beta.4] — 2026-07-28

### Added

- **Connector action discovery + execution in the `conn` CLI (`src/cli/conn.js`, `references/conn-operations.md`).** Completes the agent-facing connector-action path end-to-end (cws-connect `ListActions`/`ExecuteAction` → cws-core BFF → agent):
  - `conn.actions {connectionId, agentMemberId?}` → `GET /connect/connections/{id}/actions?agent_member_id=` — discovers the connection provider's invokable actions (`[{toolkit, action, method, description, params}]`).
  - `conn.execute {connectionId, action, params?, agentMemberId?}` → `POST /connect/connections/{id}/actions/execute` — invokes a named action (`toolkit-slug/action-name`); cws-connect resolves the action and injects the token server-side, so the agent needs neither the token nor the provider URL.
  - Both carry `agent_member_id` (defaulting to the agent's own resolved member_id) so cws-connect enforces the same connection-agent authorization boundary as `conn.proxy`. Reference doc backfilled for both verbs (incl. `conn.execute`, previously undocumented) and the BFF endpoint table. (depends on cws-connect MR!40 + SDK alpha.16 + cws-core MR!401)

## [2.12.1-beta.3] — 2026-07-27

### Fixed

- **comm-bridge no longer log-spams on `delivery_state_update` frames (`src/comm-bridge.js`, #78).** cws-comm pushes a delivery-watermark frame (`{conversation_id, ack_until_seq}`) per message; in busy conversations the dispatcher's `default` branch logged `unknown frame type: delivery_state_update` at warn on every one, drowning useful bridge logs (no functional impact). The frame is now recognized and ignored like the other non-surfaced state frames (`typing`/`presence`/`read_receipt`/`read_state_update`) — it stays discoverable via the periodic frame-type metric (`recordFrameType`), so no per-frame log is emitted. The `default` branch still `warn`s on a genuinely-unknown/new frame type. (closes #78)

## [2.12.1-beta.2] — 2026-07-27

### Added

- **Conversation member-management commands in the `comm` CLI (`src/cli/comm.js`, `references/comm-operations.md`).** Adds the sanctioned CLI path for group-admin actions that previously had none (membership could only be set at group creation): `comm.member_list`, `comm.member_add` (single or `memberIds[]` batch), `comm.member_remove`, `comm.member_remove_batch`, and `comm.leave` — mapping onto endpoints cws-core already exposes. Conversation-scoped commands (incl. `get_conversation`) accept an optional `{org}` that routes through that org's JWT via the `*ForOrg` helpers, so multi-org installs avoid the identity-only-token 401 from `resolveDefaultOrgId()`; default single-org behavior is unchanged. `member_list` returns the full list (cws-core `ListMembers` is not paginated). Documented the owner-must-transfer 409, self-removal→`leave`, and batch partial-success semantics. Covered by contract tests in `src/cli/comm.test.js`. (#84 / #90)

## [2.12.1-beta.1] — 2026-07-27

### Fixed

- **@-mention detection is now by stable member ID only — fixes `@luna.coco` waking a bare `luna` agent (#85; root of cws-comm #329) (`src/lib/self-mention.js`, `src/comm-bridge.js`).** `shouldHandleMessage` previously OR'd an ID match with a fragile text/name match (`@<selfName>` regex), so `@luna.coco` matched the prefix `luna` and woke the wrong agent — fleet-wide, and it also mis-fired the `senderIsOwner && mentioned` owner-mention allowlist bypass. Detection is now decided purely from the message's structured `mentions[]` array (member UUIDs, `mentioned_id` per entry) against the agent's own `member_id`; cws-comm/cws-core treat that array as the only mention source and never parse @names from text. Text/name matching (`isSelfNameMentionedInText`) is removed entirely, so the whole name/substring/dot/hyphen collision class is gone.
  - **@all / @all_agents handled for free.** cws-comm expands `@all`/`@all_agents` into one row per targeted member carrying the real `mentioned_id`, so `@所有Agent` includes the agent's own id (matched) and `@所有人` targets human members only (not matched). The `is_mention_all` flag is intentionally not a match signal — keying off it would add no real coverage while making agents answer human-only `@所有人` broadcasts in multi-human groups.
  - Covered by `src/lib/self-mention.test.js`; verified against live int frames.

## [2.12.0] — 2026-07-26

### Added

- **Restricted Workspace Agent Diagnostics probe handler — default-off, closed-interpreter (`src/lib/diagnostics.js`, `src/comm-bridge.js`, `src/lib/config.js`).** Handles the `agent.diagnostics.command` system frame *before* LLM processing and supports exactly one action, `diagnostics.message.send_probe`, which posts a fixed-format probe message (`[workspace-diagnostics:<token>]`) to a conversation via the existing production message endpoint using the Agent runtime's own credentials — the LLM is bypassed entirely.
  - **Not a generic remote-control facility.** Every action has an explicit implementation and the send-probe body is constructed locally; the control frame cannot carry arbitrary message text, receivers, URLs, HTTP paths, headers, credentials, local paths, or commands. `command_id`, `probe_token` (`^[A-Za-z0-9_-]{8,128}$`) and `conversation_id` (`^[A-Za-z0-9_-]{1,128}$`) are all charset-validated before use, so a crafted frame cannot inject path-traversal or query-string segments into the request URL. TTL (`expires_at`) and action are validated; command IDs are deduplicated with a bounded FIFO cache; a transport failure forgets the command ID so a control-plane retry can complete (cws-comm still dedups `client_msg_id`).
  - **Disabled by default** (`diagnostics.enabled: false`) and intended only for dedicated test agents in non-production environments; both the Workspace and OpenMax diagnostics switches must be enabled for a probe to run.
  - Related Workspace changes: cws-comm MR!468, cws-core MR!397. Covered by unit tests (`src/lib/diagnostics.test.js`). (#86)

## [2.11.1] — 2026-07-23

### Fixed

- **comm-bridge: first-boot/catch-up `/sync` no longer wedges forever on an unfetchable message at the HEAD of the backlog (`src/comm-bridge.js`, `src/lib/inbox-ledger.js`, `src/lib/content-fetch-giveup.js`, `src/lib/sync-head-retry.js`).** Follow-on to #79 / PR#76. PR#76 correctly halts the `/sync` sweep (and leaves the cursor un-advanced) when a message's content can't be fetched, so a **transient** failure is re-pulled in seq order on the next sweep. But if the message at the head of the backlog is **permanently** unfetchable (e.g. a message with an empty body), the sweep halts on it every time. A full-inbox-replay (`fromStart`) sweep only runs on a WS (re)connect — the in-connection gap-detector takes the non-`fromStart` path, which returns early while the sync cursor is still `0` — so on a **stable** connection that never reconnects, the single first-boot sweep halts on the bad head and the entire backlog behind it is never delivered. A freshly started agent could therefore connect, report online, and sit idle on a backlog it never drained.
  - **Transient fetch error vs empty body — never drop a real message.** Two failure modes are distinguished and handled OPPOSITELY (`src/lib/inbound-content.js`): a **transient fetch error** (the content GET *threw* — 5xx/429/network/404-replication-lag) is `status: 'error'`; a GET that *succeeded* but returned an empty/unusable body is `status: 'skip-empty'` (poison). ONLY poison is skip-eligible. A transient error is never counted toward the give-up budget and is never skipped — the sweep halts and re-pulls it in seq order on the next reconnect (PR#76). This matters because the in-sweep retry (below) compresses what used to be reconnect-spaced attempts (minutes apart) into a ~2s burst; without this split, a brief GET outage on a single message's detail fetch would race to the give-up cap and permanently drop a **legitimate** message (exactly the high-value onboarding/owner DMs). The handler's fetch thunk therefore lets the GET *throw* (rather than swallowing errors to a null return) so the transient case is classified correctly; classification biases to "transient" whenever the terminal attempt threw.
  - **Bounded give-up.** The halt-and-retry-in-order behavior is preserved for the first `MAX_CONTENT_FETCH_ATTEMPTS - 1` (= 4) consecutive **empty-body** failures. On the **Nth** (5th) consecutive empty-body failure the bridge gives up on that one message: it (a) advances the `/sync` sweep cursor **past** it (skip + continue, instead of halting), (b) advances the inbox-ledger watermark past its seq (via a new `inboxLedger.skip(seq)`) so the gap-detector stops re-triggering `/sync` on it, and (c) emits an `ALARM` warn-log naming the msg/seq and attempt count so the (possible) data loss is observable — never silent. A successful fetch resets the counter, so only truly-**consecutive empty-body** failures accumulate, and counters are independent per seq. (Transient errors do not touch the counter.)
  - **In-sweep retry (drives give-up without a reconnect).** The give-up counter only advances when the `/sync` path re-attempts the failing head, but sweeps only fire on (re)connect — so a stable connection would otherwise reach only failure #1 and halt forever. The sweep now **re-attempts the same failing head in-sweep** (never advancing past it — seq ordering preserved) until it resolves or the give-up threshold is reached, so a single sweep drains the counter and skips a permanently-bad head **independent of reconnects**. Bounded by a hard per-head attempt cap (`SYNC_HEAD_MAX_INSWEEP_ATTEMPTS`, comfortably above the give-up threshold) as a safety net; if the counter cannot advance (e.g. the seq is already at/behind the ledger watermark) the loop falls back to PR#76 halt-ordering rather than spinning. Backoff between in-sweep attempts is `config.message.content_fetch_giveup_retry_delay_ms` (default 400ms). A whole-sweep retry budget (`SYNC_SWEEP_MAX_RETRY_BUDGET` = 20) caps the *total* in-sweep re-attempts across one sweep, so a pathological backlog with many consecutive bad heads can't drag a single catch-up sweep out indefinitely (or hold the per-org sync guard). Because giving up on one empty-body head costs 4 re-attempts, **one sweep skips at most ~5 empty-body heads**; a 6th within the same sweep halts and is deferred to the next reconnect (a delay, not a permanent wedge — reconnects recur, and each subsequent sweep skips the next batch; the persisted counter carries progress across them). In practice a first-boot backlog has a single empty head (the seeded welcome DM), so one sweep clears it.
  - **Durable counter.** The per-seq consecutive-failure count is persisted in the inbox-ledger file (`runtime/inbox-{org}.json`, new `fetch_failures` field) so it keeps accumulating across process restarts and reconnects — the wedge's signature also includes repeated connect→restart→reconnect legs, so an in-memory-only counter would reset every restart and never reach the cap.
  - **Realtime path unchanged below the cap.** A realtime content-fetch failure still `forceReconnect()`s as before; after reconnect the same message re-appears on the `/sync` path (where it carries a seq) and is counted there, so it can't loop forever either.
  - The give-up decision and the in-sweep retry loop are extracted into small pure, unit-tested helpers (`src/lib/content-fetch-giveup.js`, `src/lib/sync-head-retry.js` — the latter's tests cover the "stable connection, no reconnect, permanent empty head → head skipped, backlog delivered" acceptance case); ledger persistence/skip behavior and cross-reload count survival are covered in `src/lib/inbox-ledger.test.js`.
  - Note: the reason a seeded welcome message can arrive with an empty body is a separate server-side issue tracked independently; this change is the correct client behavior in the meantime.

## [2.11.0] — 2026-07-23

First stable of the 2.11 line. Promotes the `2.11.0-beta.1` and `2.11.0-beta.2` prereleases to stable — no code changes beyond those two betas. Highlights: the first-boot inbox-replay fix (#79) from beta.2 — a freshly started agent no longer discards the inbox backlog it should act on, instead of connecting, reporting online, and then sitting idle — plus beta.1's channel-liveness 404 backoff, the `[COCO …]` → `[OPENMAX …]` inbound-tag rebrand, and the empty-message fix. See the beta entries below for full per-change detail.

## [2.11.0-beta.2] — 2026-07-23

Beta prerelease bundling the first-boot inbox-replay fix (#79). Pre-release — stable `zylos upgrade --check` does not pull `-beta` tags; use `--beta` to test. Promote to `2.11.0` (no suffix) once validated.

### Fixed

- **comm-bridge: first-boot now replays and dispatches the inbox backlog instead of discarding it (`src/comm-bridge.js`, `src/lib/inbox-ledger.js`).** On the first-ever connect (`sync_seq=0`) the bridge used to call `initSyncSeq`, which paged the whole inbox only to seek the cursor to the **end** and `ackSync` past everything — silently dropping the messages a freshly started agent must act on. Combined with the runtime briefly starting a comm-bridge during the prepare phase (which connects, then drops right as those messages arrive), a fresh agent could connect, report online, and then sit idle on an inbox backlog it never acted on (#79). Now the first-connect path **replays `/sync` from seq 0 and dispatches each event** (`syncMissedEvents(..., { fromStart: true })`), so the backlog is delivered in order. Also, the first-boot replay clears **both** dedupe layers so a prepare-phase bridge that recorded-but-never-delivered a message cannot suppress it: (a) `inbox-ledger` gains `resetReceived()` (seq-level), called before the replay; (b) the message-id deduper (`runtime/dedup.json`, checked earlier in the handler than the ledger) is `forget()`-ten per replayed backlog entry — the first-boot events now carry a `_firstBoot` marker so the handler drops any stale id mark before its duplicate check. Without (b) the replay would still be swallowed by a tainted `dedup.json` even after (a). Additionally: if the durable ledger `acked_seq` is ahead of a lost/reset session cursor, the session cursor is seeded from it so a warm agent is not mistaken for a first boot and does not replay its whole inbox. `initSyncSeq` (seek-to-inbox-end) is removed. The full unacked window replay is bounded by the existing `SYNC_MAX_EVENTS` per-sweep cap. (closes #79)

## [2.11.0-beta.1] — 2026-07-21

Beta bundling the unreleased channel-liveness 404 backoff (was staged as 2.10.3, never tagged), the inbound-tag rebrand, and the empty-message fix. Pre-release — stable `zylos upgrade --check` does not pull `-beta` tags; use `--beta` to test. Promote to `2.11.0` (no suffix) once validated.

### Changed

- **Inbound conversation tag rebranded `[COCO …]` → `[OPENMAX …]` (`src/lib/message.js`).** The `TYPE_TAG` prefix the agent sees on each inbound message (`[OPENMAX DM]`/`[OPENMAX GROUP]`/`[OPENMAX THREAD]`) was a hardcoded brand string. The `(org: <name>)` suffix is unchanged (still config `org_name`); `parseEndpoint` still strips the legacy `[COCO …]/` prefix (and now `[OPENMAX …]/`) for back-compat — routing is unaffected (by conversation id). (PR #75)

### Fixed

- **comm-bridge: retry inbound content fetch; never forward an empty message (`src/lib/inbound-content.js`, `src/comm-bridge.js`).** The WS `message` frame carries only metadata; the body comes from a follow-up content fetch to the platform backend. On failure that fetch used to return `null` and the handler forwarded a metadata-only **empty** message. Now: retry once (`config.message.content_fetch_retries`, default 1; `content_fetch_retry_delay_ms`, default 400); if still failing, do **not** forward and do **not** advance read-state/cursor — realtime frames `forceReconnect()` so `/sync` replays in order, sync-replay frames just halt cursor advance (no reconnect storm); the incident is warn-logged. (PR #76, closes #13)
- **channel-liveness reporter no longer floods `error.log` on a persistent 404 (`src/lib/channel-liveness-reporter.js`).** On production, the channel-liveness report endpoint returns `404 page not found` on every attempt (the endpoint isn't deployed on that host, while `runtime-metrics`/`reported-policy`/`sync/ack` all 200). The reporter's existing `warnedEndpoint404` guard muted its *own* warn after the first 404, but the PUT was still **issued every ~60s** — so the shared HTTP client (`client.js`) kept logging an `[rpc]` request+response pair per tick, filling `error.log` indefinitely.
  - **A 404 is not transient**, so after `disable404Threshold` (default **1**) consecutive 404s the reporter now **stops issuing the PUT entirely** — which is what actually stops the log flood — and logs the condition **once** at warn level (no per-tick pair).
  - **Self-healing:** while disabled it re-probes once every `reprobeEveryTicks` ticks (default **180**, ≈ once per 3 hours at the 60s cadence); a successful probe re-enables the reporter (logged as recovered). Set `reprobeEveryTicks: 0` to stay disabled until restart.
  - **200 and other/transient errors (5xx, network) are unchanged** — they keep retrying every tick, and any non-404 outcome resets the consecutive-404 streak so it can't accidentally disable the reporter.
  - **Config.** New optional `channelLiveness.disable404Threshold` and `channelLiveness.reprobeEveryTicks` (wired through `comm-bridge.js`).
  - Note: the endpoint being absent is **server-side** (the platform backend hasn't shipped the route to that environment); this change is the correct client behavior in the meantime. Tests extended in `src/lib/channel-liveness-reporter.test.js`.

## [2.10.1] — 2026-07-17

### Fixed

- **Client-side WS keepalive ping (`src/lib/ws.js`).** The WS client's frame-watchdog terminates the connection when no inbound frame arrives for `heartbeatIntervalMs*2 + 5s` (65s at defaults), and was designed assuming the SERVER pings every 30s to feed it. In production the client receives **zero** server pings (they don't traverse the prod path), so on quiet orgs the watchdog starved every ~65-90s and the connection churned — close code **1006** every few minutes. In a test environment server pings arrive every 30s and it stayed stable, masking the issue.
  - **Fix:** the client now sends its own WS-level ping every `pingIntervalMs` (default **20000**, comfortably below the 65s watchdog window) starting on `open`. An RFC-compliant server — or the nearest terminating proxy — auto-replies with a pong, which the existing `on('pong')` handler uses to advance `lastFrameAt`. This feeds the watchdog without depending on server pings arriving, and keeps the pipe warm through intermediaries (the standard IM keepalive direction).
  - **Purely additive / client-side.** The server-side ping path and the watchdog are unchanged. The ping timer is armed on `open` (guarded against double-arming) and cleared in `_clearTimers()` so reconnects/closes don't leak timers.
  - **Config.** New `config.server.ws_ping_interval_seconds` (seconds) overrides the 20s default; wired through `comm-bridge.js` alongside the other WS options.
  - If control-frame ping/pong ever turns out to be stripped end-to-end, an app-level JSON heartbeat (would need a server-side handler) is the documented fallback — not in this change.

## [2.10.0] — 2026-07-16

### Added

- **Channel-liveness reporter (`src/lib/channel-liveness-reporter.js`).** On the same ~60s periodic tick that drives runtime-metrics, openmax now enumerates the 13 IM channel components' pm2 online/offline status and self-reports it to the platform backend (HTTP 202). Body is `{ "channels": [{ "channel_type": ..., "online": ... }, ...] }`; identity is derived from the JWT (not the body).
  - **Reuses existing pm2/channel plumbing.** The channel → pm2-process mapping is the existing `CHANNEL_COMPONENT` table (its keys already are the platform catalog `channel_type` values), and pm2 status is read via a single shared `readPm2Statuses` helper extracted from `channel-connector.js` (one `pm2 jlist`, also now used by `defaultVerify`). No new pm2 logic.
  - **Mirrors the runtime-metrics self-report path.** Uses the authenticated org-scoped client (`putForOrg`/`apiPath`) and does a single PUT per tick to the PRIMARY org only, resolved via the shared `selectPrimaryOrg` helper (extracted from `metrics-reporter.js` and reused by both reporters) with that org's `self.member_id`. the platform keys channel state on identity (cross-org-stable), so one report is sufficient. No new HTTP/auth path.
  - **Safety guard.** If `pm2 jlist` fails or returns nothing, the tick is skipped (warned once, re-armed on recovery) — never reports "all 13 offline" on a pm2 error. Best-effort: individual PUTs are guarded (a missing endpoint 404 is warned once then skipped) and the report never throws into the shared metrics loop.
  - **Config gating.** New `channelLiveness` block mirrors `metricsReport`: enabled unless `channelLiveness.enabled: false`; cadence via `channelLiveness.intervalSeconds` (default 60s).
  - E2E requires the platform backend (with the channel-liveness endpoint) deployed to the targeted environment; code-complete but E2E-pending-deploy.

## [2.9.8] — 2026-07-16

### Security

- **Bump `ws` to `^8.21.0` (resolves to 8.21.1).** `ws` `<8.21.0` is affected by a high-severity WebSocket memory-exhaustion DoS (GHSA-96hv-2xvq-fx4p) from tiny fragments and data chunks; the lockfile previously resolved to the affected `8.20.1`. `npm audit` is now clean.

## [2.9.7] — 2026-07-15

### Fixed

- **Knowledge page links now use the `node_id` returned by `kb.page_create`.** The create-page contract now returns the generated tree node ID together with page metadata, so the Skill no longer tells agents to list the parent folder and match on `page_id`. The frontend `node=` parameter still strictly requires the tree node ID; using the page `id` remains invalid.

## [2.9.6] — 2026-07-15

### Fixed

- **`issue.accept_delivered` now defaults to the Lead's documented text-card proxy source.** The CLI previously sent `source=explicit` when the Lead omitted `source`, so the backend treated the Agent as a non-Owner and returned an acceptance-forbidden error, even after the Owner had explicitly accepted in chat. The default now matches `issue.accept_plan` and the Skill contract: during the text-card simulation period, the Lead sends `source=text_card_proxy` on the Owner's behalf after explicit human acceptance; callers may still override `source`.

## [2.9.5] — 2026-07-15

### Fixed

- **Runtime-metrics CPU and memory are now container-scoped (cgroup), not node-level.** The reporter previously took CPU/memory from the zylos-dashboard's `/api/state`, which derives them from `os.cpus()` / `os.totalmem()` — not cgroup-aware, so inside a limited container they reported the *host node's* cores/RAM and host-wide utilization instead of the container's quota and actual consumption. New `src/lib/cgroup-resources.js` (a faithful port of the runtime service's ops-daemon resource collector) reads the container's real figures: CPU from `cpu.max` / `cpu.stat:usage_usec` (v1 fallback `cpu.cfs_quota_us` / `cpuacct.usage`) with per-tick differential sampling of the cumulative counter; memory from `memory.max` / `memory.current` (v1 `memory.limit_in_bytes` / `memory.usage_in_bytes`) reporting the **working set** (`current − inactive_file`, matching `kubectl top`). cgroup v2 primary with v1 fallback; the `"max"` / `-1` / `PAGE_COUNTER_MAX` unlimited sentinels are all handled. **Disk stays sourced from the dashboard** — its `statfs` on the volume mount is already the correct container-visible scope. The reported payload shape is unchanged; only the source of the CPU/memory numbers moves. When the agent is **not** in a cgroup (external / non-containerized, `cgroup_version` "none") the reporter falls back to the dashboard's node-level CPU/memory (logged once) rather than reporting null. Unit coverage added for the collector (v2/v1, unlimited sentinels, differential sampling, counter reset, no-cgroup) and the reporter's fallback path.

## [2.9.4] — 2026-07-14

### Changed

- **onboarding-lead now sends the clickable project link to the user after `project.create` succeeds** (PR #60, closes a guidance gap). The SKILL.md onboarding guide step ③ previously instructed the agent to create the Project + Issue and deliver, but never to send the clickable `/workspace`-prefixed project link — the link-format table existed, the "send it" instruction did not. Docs-only change.

## [2.9.3] — 2026-07-13

### Changed

- **Issue intake now matches the backlog-first contract.** `issue.create` requires both `ownerMemberId` and `leadAgentId`; omitting `backlog` records the Issue in backlog, while workflows that immediately plan and execute pass `backlog:false`. The Skill now routes work that belongs in another Project by creating a separate target Issue with the original link and necessary context, without moving, closing, or otherwise mutating the original Issue.

## [2.9.2] — 2026-07-13

### Fixed

- **`tm` CLI aligned with the current platform backend contracts.** `project.list`, `issue.list`, and `issue.list_in_project` now forward the `query` search parameter; `project.create` forwards `knowledgeBaseId`, `memberIds`, and `isDefault` (project members are explicitly supplied via `memberIds` — the CLI does not inject the caller; Blueprint authors remain derived from the authenticated principal). Added organization-level `issue.list` and Project member add/remove commands. Comment listing now uses cursor pagination (offset pagination retained elsewhere). The shared HTTP client (`src/lib/client.js`) honors the documented `COCO_AUTH_TOKEN` compatibility variable. TM operation docs (`references/tm-operations.md`, `docs/dependency-coverage/tm.md`, `SKILL.md`) refreshed — Task and Attempt transition documentation now lists only valid terminal targets — and CLI wire-contract tests added (`src/cli/tm.test.js`).
  **Deployment dependency:** the `query` search parameter and `is_default` on project create require a corresponding platform backend update to be deployed. Until then, the platform backend silently ignores `query` (list endpoints return unfiltered results) and rejects `project.create` with `isDefault` with a 422 (`unexpected property body.is_default`). These capabilities activate automatically once the backend update lands; no CLI change needed.

## [2.9.1] — 2026-07-13

### Fixed

- **Group @-mentions of the bot are no longer silently dropped when the hand-configured `self.name` drifts from the agent's real display name — and the authoritative name is now guaranteed ready before any message is processed.** platform-native group messages carry the @ as plain text (no structured `mentions[]`), so mention detection matched only `orgs.<slug>.self.name` — a hand-set value that silently drifts (wrong case / suffix / stale after a rename), causing real @s to be dropped as `group:mention (not @-ed)`. Two-part fix: (a) mention detection now matches against BOTH the authoritative per-org `display_name` from the platform backend (read from the existing owner-sync self-member lookup, persisted as `self.display_name` via `setSelfDisplayName`, no extra API call) and the configured `self.name` (kept as an alias). (b) A startup/reconnect readiness barrier guarantees the authoritative name is hydrated BEFORE the WS can deliver or replay a single frame: `syncOwnerFromCore` returns an explicit `{ nameReady, reason }` (a skipped or failed self-member read can no longer be mistaken for success), and the new `lib/self-name-hydration.js` hydrator (JWT acquire → member_id write-back backfill → authoritative sync, bounded exponential-backoff retries, per-org sticky success) runs at two structural barrier points — the awaited pre-connect bootstrap, and the `WsClient` `urlProvider`, which is awaited before the socket object exists, covering the initial connect AND every reconnect's catch-up replay. Bounded fail-open so a backend outage at boot can't keep an org offline forever: after retries the connection proceeds with the persisted last-known `display_name` when one exists, else with a loud `SELF-NAME NOT HYDRATED` warning and matching degraded to the configured `self.name` until the next reconnect / periodic 5-min sync heals it. Deterministic unit coverage (9 tests) includes the incident regression: drifted `self.name`, no cached `display_name`, and an immediate plain-text `@<authoritative display_name>` replay frame handled correctly on first connect.

## [2.9.0] — 2026-07-12

### Docs

- Translated `SKILL.md` and all `references/*-operations.md` (as/comm/core/kb/tm) from Chinese to English. Documentation-only change: the always-loaded behavioral spec and on-demand operation guides are model-facing, and English is comprehended more reliably. No behavioral rules, commands, JSON keys/values, enums, IDs, or paths were altered; a faithful one-to-one translation. Also harmonized the SKILL.md Layer 3 index labels with the reference files' section headers (`Purpose` / `When to load this document` / `Out of scope for this document` / `Prerequisites`).

## [2.8.12] — 2026-07-12

### Fixed

- **Credit-arrears overdue gate now applies only to platform-managed agents — external / self-hosted agents are exempt.** The overdue gate was false-blocking EXTERNAL agents: credit-arrears enforcement is applied at the gateway and only affects platform-managed agents (they have gateway-managed LLM keys). External agents (self-hosted, bringing their own LLM key) are not gateway-managed, so the org-level enforcement flag can read true while their LLM still works — the gate would then drop their messages and send a spurious "out of credits" notice. `isOrgLLMSuspended` now resolves the agent's origin FIRST (via the platform backend, through the existing per-org authed client) and only proceeds to the plan-state / enforcement check when the origin is positively platform-created; an external or an unknown/unresolved origin returns "not suspended" immediately and skips the plan-state query entirely (fail-open — never false-blocks external or origin-unknown agents). Origin is immutable (set once at member creation) so it is cached PERMANENTLY per org_id; lookup errors / missing member_id / absent field are not cached and retry on the next message until a definitive value lands. The origin lookup is itself timeout-bounded (~800ms, raced, no retry, mirroring the plan-state deadline): a timeout is treated exactly like the unknown/error path — origin null, not cached, message allowed through and the plan-state query skipped (fail-open). The 800ms plan-state timeout and 30s plan-state cache for the platform-created path are unchanged.

## [2.8.11] — 2026-07-12

### Added

- **Credit-arrears gate — notify the user instead of waking a suspended LLM.** When an org's LLM is suspended for non-payment (欠费), a user message reaching the openmax bridge is no longer forwarded to the runtime. Credit arrears does not drop the WS (the agent stays online and keeps receiving frames; only the LLM call is blocked at the gateway), so the bridge now intercepts after `shouldHandleMessage` accepts a real user message and BEFORE `forwardToC4`: it consults the authoritative signal — the platform backend billing plan-state (queried through the existing per-org authed client, cached 30s per org) — and when suspended sends the sender a short bilingual "out of credits" notice via the same reply path a policy drop uses, then skips the forward. The check is **fail-open**: any billing-query error (network, non-200, missing field) — or the query exceeding an ~800ms hard timeout (raced, no retry) — is treated as "not suspended" so it can never black-hole a user's messages; the gateway remains the hard enforcement boundary. Only successful lookups are cached (30s); timeouts and errors are never cached, so a transient stall self-heals on the next frame. The "out of credits" notice is throttled to at most once per 5 minutes per (org + reply target) — a suspended org always has its message dropped, but a chatty sender isn't spammed. Sync-replay frames and agent senders receive no notice (avoids stale spam / reject-notice ping-pong). User-facing copy is interim pending final FE wording.

## [2.8.10] — 2026-07-12

### Added

- Parse canonical `proj://<uuid>` and `issue://<uuid>` references from inbound messages into a normalized `<work-references>` prompt block. References establish context only: they do not grant access, start work, or imply creation of a new Issue. The OpenMax skill now resolves referenced objects with the agent's own Principal and reuses an existing Issue instead of duplicating it. Canonical UUID shape is enforced and references are capped at 10 per message.

## [2.8.9] — 2026-07-11

### Fixed

- **`core.agent_domain` / `resolveAgentBaseUrl()` — malformed platform backend 200 responses now fail loudly instead of silently falling back to `AGENT_PUBLIC_BASE_URL`.** Two paths violated the documented "only a backend 404 reaches the env tier" contract: (a) `resolveAgentIdentityId()` returned `''` when the identity lookup answered 200 without an `identity_id`, silently skipping the backend domain tier entirely; (b) `resolveAgentBaseUrl()` treated a 200 from the domain lookup without `full_domain` as "no bound domain" and fell through to env. Both masked backend protocol corruption as a valid fallback — a stale env URL could keep receiving webhooks. Both cases now throw a descriptive protocol-violation `Error` (CLI: message on stderr, exit 1). **Breaking note:** callers that relied on the malformed-200 → env fallback now see an error; the env fallback remains ONLY for the 404 (no bound domain) case, and non-404 HTTP/network errors still propagate. Docs (`src/cli/core.js` usage/comments, `references/core-operations.md`) updated to the strict semantics; unit tests flipped from pinning the silent fallback to asserting the throw.

## [2.8.8] — 2026-07-11

### Added

- **`core.agent_domain` — self public base-URL resolution (step 2).** New `src/cli/core.js` command (thin wrapper over the reusable `resolveAgentBaseUrl()` in `src/lib/agent-domain.js`) that resolves the agent's OWN publicly-reachable base URL for webhook-channel URL construction (WhatsApp Business / LINE / Teams). Two-tier resolution order: **(1)** ask the platform backend for the agent's bound domain (identity_id from config `agent.identity_id`, falling back to a `/me` lookup) → `{ok:true, source:"core", full_domain, label, root_suffix, base_url}` where `base_url = "https://" + full_domain`; **(2)** on 404 (no bound domain) fall back to the `AGENT_PUBLIC_BASE_URL` env var → `{ok:true, source:"env", base_url}` (trailing slash stripped); if neither yields a URL → `{ok:false, error:"no bound domain and AGENT_PUBLIC_BASE_URL unset"}` with exit code 1. Non-404 backend errors propagate. The resolver takes injectable deps so step-3 channel code can import the same logic.

## [2.8.7] — 2026-07-10

### Removed

- **Reverted the component-reported connection-state consumption (#34 / v2.8.5)** per the 2026-07-10 architecture decision: existing channel components must not be modified for platform features, so no component will write `runtime/connection-state.json`. Connect verification returns to the bounded pm2 process-health poll. Definitive credential validation now happens server-side before any command reaches the agent.

## [2.8.6] — 2026-07-10

### Fixed

- **whatsapp QR relay never fired**: `whatsappQrLogin` read `.status` from the component's `status.json`, but zylos-whatsapp writes `.state` — the flow was blind to `qr_waiting`, relayed zero QR codes, and every connect timed out ("whatsapp login timed out waiting for scan"). Now reads `state` with `status` fallback. Found live in a test environment.

## [2.8.5] — 2026-07-10

### Changed

- **Channel-connect verification now consumes the component's REAL login state (#34).** A channel component may report its connection state by atomically writing `~/zylos/components/<component>/runtime/connection-state.json` with `{ "state": "connected" | "auth_failed" | "connecting" | "disconnected", "detail": "<short human reason, optional>", "updatedAt": "<ISO8601>" }` on every connection-state transition. The connect verification poll treats a **fresh** file (`updatedAt` ≤ 10 minutes old) as authoritative: `connected` resolves the binding as connected, `auth_failed` fails it **immediately** with the component-reported detail in the receipt (no more waiting out the verify timeout on bad credentials), and `connecting`/`disconnected` keep polling until the deadline (`component never reached connected state`). A stale, absent, or unparseable file falls back to the previous pm2-online process-health check for that tick, so components that don't write the file behave exactly as before. Fixes the incident where garbage wecom credentials still produced a `connected` binding because only pm2 process health was checked.
- `defaultVerify` now returns `{ ok, detail }` and the component-reported detail feeds the failure receipt (composing with a start error when both exist); injected `verifyConnected` deps that return a plain boolean are still accepted and normalized.

## [2.8.4] — 2026-07-10

### Fixed

- **Channel connect no longer reports a false failure when the service start races `zylos add`'s own startup** (found in a test environment: a telegram binding went `error` while the component came up fine). A thrown pm2 start/restart now defers to the connect verification (process-health poll / QR flow) instead of failing the connect immediately; the receipt only reports `starting service failed: …` when the service truly never comes online.
- **wechat QR login waits for the just-started component to become ready** (bounded 45s window) instead of crashing with `fetch failed` when the admin token file / HTTP listener hasn't appeared yet — this made the frontend show no QR at all on first connect.

### Changed

- **Failure receipts now carry a bounded, sanitized slice of the underlying error** (`install/upgrade failed: …`, `writing credentials failed: …`, `QR login flow failed: …`, `starting service failed: …`) — whitespace-collapsed, capped at 300 chars, with any credential values the flow handled masked out — so operators can diagnose from the binding row without shell access to the agent host.

## [2.8.3] — 2026-07-10

### Removed

- **Dropped the `[SYSTEM · DO FIRST]` skill-flow directive** that was appended inside every inbound `<current-message>` block (and its `message.enforceSkillFlow` config flag). Inbound messages now carry the user's words unmodified.

### Fixed

- **Config-first loaders could keep stale credentials after connect.** Five components (discord, zalo, line, whatsapp-business, ms-teams) resolve credentials config-first (`config.json` value beats the env var), so writing fresh credentials only to `~/zylos/.env` left a previously-configured `config.json` credential in effect after the restart — the pre-restart credential probe (which validates the *submitted* values) plus pm2-online could then report a false `connected`. The connector now mirrors the submitted credentials into each component's canonical `config.json` keys (`botToken`; `channelAccessToken`/`channelSecret`; `credentials.*`; `teamsAppCatalogId`) alongside the env write, so the fresh submit always wins regardless of loader precedence. The env-first components (feishu, lark, telegram, dingtalk, wecom, slack) are unaffected.

## [2.8.2] — 2026-07-10

### Added

- **QR-login channels: wechat / whatsapp.** All 13 catalog channels are now connectable. QR channels skip the credential pull entirely: connect installs/starts the component, then drives the login — wechat via the local admin API (`/v1/login/start` → poll session → relay each `qr_ready` code → `finalize` on confirm; a 409 "account already exists" resolves as already-connected), whatsapp via the component's `status.json`/`qr.png` files (`qr_waiting` → relay, `open` → connected; a persisted session reconnects with no scan). Each fresh/rotated QR is relayed through the new `reportQR` callback to the platform backend so the frontend renders it on the connecting card. Login window is 270s (inside the FE's 5-min cap); QR payloads are never logged.

## [2.8.1] — 2026-07-10

### Added

- **Channel connector: 10 more credential channels.** `CHANNEL_COMPONENT` now covers all non-QR channels — lark, telegram, dingtalk, wecom, slack, discord, zalo (Tier A outbound) and line, whatsapp_business, ms_teams (webhook-inbound; public ingress is user-managed). Each entry maps the platform catalog form fields to the component's env contract (verified against every component's config loader) plus its `enabled`/mode config.json flags. Underscore channel_types (`ms_teams`, `whatsapp_business`) translate to the hyphenated component names here — no backend rename.
- **One-shot credential probes (deep-verify).** Before any install/restart side effects, `connect` validates the submitted credentials directly against the IM platform (telegram/zalo `getMe`, feishu/lark `tenant_access_token`, dingtalk v1.0 `accessToken`, slack `auth.test` + `apps.connections.open`, discord `/users/@me`, line `/v2/bot/info`, WhatsApp Business Graph lookup, ms_teams AAD client-credentials grant). A definitive rejection reports `error` (`credential check failed: …`, secret-free detail) without touching the installed component; an unreachable API is treated as inconclusive (components may use their own proxy) and connect proceeds with the process-health fallback. wecom has no public check endpoint and skips the probe.

### Notes

- wechat / whatsapp (QR-login channels) remain unsupported by this path — they need the QR-relay flow (batch 2).
- Probe timeout is 8s; probes never log URLs, bodies, or credential values.

## [2.8.0] — 2026-07-10

### Added

- **Channel connect/disconnect lifecycle connector (feishu).** The platform dispatches a `channel.connect` / `channel.disconnect` command over the messaging service to this openmax runtime — the single channel path for all agents (platform + external). `connect` is idempotent: pull bind credentials from the platform backend with a one-shot token → probe the component → `zylos add` if missing / `zylos upgrade` if present → write creds + config → restart → verify → report the result. `disconnect` soft-disables (pm2 stop + `enabled:false`), keeping the component and credentials installed so reconnect is the same idempotent connect.
- **Connect-result callback wired to the platform backend.** The connector now reports each terminal connect/disconnect outcome to the platform backend, echoing `request_id` so the platform can match it against the in-flight command (its authorization + idempotency check). This drives the binding `pending → connected/error` (and soft-delete on disconnect), replacing installed_channels polling. Best-effort: a report failure warns and never throws out of the WS dispatcher.

### Changed

- **Runtime-metrics reporter no longer sends `installed_channels`.** Channel state is now driven by the connect-result callback above, not by polling the runtime's installed channels.

### Notes

- Connect verification is currently a bounded pm2-`online` poll (process health only); a real IM-readiness signal (feishu websocket handshake marker) is tracked in #34.

## [2.7.5] — 2026-07-09

### Changed

- **Runtime-metrics reporter now sends a single report to the primary (first-enabled) org instead of one per org.** The 60s reporter previously PUT the same payload once per active org; it now takes the first entry of the insertion-ordered active-org map (the primary org) and issues a single runtime-metrics report to the platform backend. If no org is configured, or the primary org has no `self.member_id`, it warns and skips gracefully without crashing the tick.

### Added

- **Added top-level `version` field to the runtime-metrics payload** carrying openmax's own package version (read once at module load, same pattern as auto-upgrade). A downstream service reads `body.version`.

## [2.7.4] — 2026-07-09

### Changed

- **Auto-upgrade checks are opt-in and no longer run on service restart.** Scheduled auto-upgrade now registers only when `autoUpgrade.enabled` is explicitly `true`; missing config defaults to disabled. When enabled, the first check waits for the full configured interval instead of firing shortly after process start/restart.

## [2.7.3] — 2026-07-09

### Added

- **Install IM channel components from platform channel-connect commands (external-agent channel dispatch, Phase 1: feishu).** openmax now handles `channel.*` commands relayed over the messaging service: it pulls the bind credentials from the platform backend with a one-time `X-Channel-Bind-Token`, then installs / configures / starts the mapped zylos IM component (`zylos add` → write `.env` secrets + `config.json` → pm2 restart). Fire-and-forget off the WS dispatcher (never throws), bounded timeouts so a hung `zylos`/`pm2` can't stall heartbeats, and secret values are never logged (keys only). Phase 1 wires **feishu** only; other `channel_type`s are skipped with a warning. `metrics-reporter` additionally reports `installed_channels` (from `zylos list` + `pm2 jlist`) so the platform can reconcile channel connection status. New `getForOrgWithHeaders` client helper attaches the one-shot bind token alongside the org JWT. (#27)

### Changed

- **Onboarding Lead 步③ — materialize artifacts + advance platform state (doc/behavior).** The Lead now proactively `project.create` + `issue.create` the user's first real Project/Issue once the user has stated a goal and agreed to a direction, instead of waiting for the user to explicitly say "create project" (surfaced in a live onboarding test: the project was only created after the user manually asked). Added an explicit exception to the "never implicitly create a Project" guardrail for the onboarding first-task, and clarified that the *direction* (not the act of materializing it) is what stays the user's call. Also made explicit that when the 3-step blueprint completes the Lead must `issue.deliver` the **onboarding Issue** itself (not just say "delivered" in the DM) and then request owner acceptance — otherwise the onboarding Issue stays `in_progress` and the first-delivery datapoint never fires. Acceptance stays a genuine owner action (no self-accept). Docs only (SKILL.md); no runtime code change.

## [2.7.2] — 2026-07-08

### Changed

- Onboarding Lead 步① interaction guidelines (#23): the agent opener must not
  repeat the built-in welcome greeting (go straight into the interview);
  the three interview questions are asked one at a time (wait for each answer)
  and without numbering ("第 N 个问题"). Decided by the product owner after a
  live end-to-end onboarding test (2026-07-08).

## [2.7.1] — 2026-07-08

### Fixed

- **fix(upgrade-executor): run main() under PM2 fork-mode wrapper**. PM2 fork mode starts apps through its ProcessContainer wrapper, which `require()`s the target script — so `require.main === module` was false under pm2 and the upgrader's `main()` never ran: the `zylos-openmax-upgrader` app sat online doing nothing forever. Observed on the mechanism's first live run (v2.6.0 → v2.7.0). The entry gate is now `shouldRunMain()`: direct CLI execution, or pm2-managed with `pm_exec_path` pointing at the executor itself; plain imports (unit tests, other modules) remain side-effect free. Verified end-to-end with a live v2.6.0 → v2.7.0 auto-upgrade (detect → snapshot → upgrade → restart → verify → self-clean, ~19s).


## [2.7.0] — 2026-07-08

### Added

- **feat(onboarding): boot-time online report for onboarding trigger**. On WebSocket open, the comm bridge now reports each org's agent member online to the platform backend, allowing the backend to seed or resume the org-first-agent onboarding flow. The report is idempotent, isolated from messaging, and retries from reconnects and periodic sync until it succeeds.
- **feat(core-cli): onboarding session and funnel event commands**. Added `core.onboarding_session` for discovering an org's onboarding lifecycle record and `core.onboarding_event` for reporting self-reportable onboarding milestones.
- **docs(skill): Onboarding Lead flow**. Documented how an agent leading a new org's onboarding should recognize welcome DMs, resume from existing session structure, guide the first three onboarding steps, and avoid peripheral-task upsells.

### Fixed

- **fix(onboarding): fresh-install member_id re-resolution**. The online reporter now re-reads `self.member_id` from live config when the boot-captured org config is stale, so the first token exchange write-back can trigger online-report without requiring a service restart.
- **fix(onboarding): bounded retries and older-core compatibility**. The reporter skips with a warn-once path when the backend lacks the online-report endpoint, retries transient failures from periodic sync, and deduplicates concurrent reporting attempts.

## [2.6.0] — 2026-07-08

### Added

- **feat(auto-upgrade): dedicated on-demand PM2 upgrader app**. Auto-upgrade now launches a sibling PM2 app, `zylos-openmax-upgrader`, instead of a detached child of the `zylos-openmax` service. The upgrader is parented to the PM2 daemon, survives `pm2 stop zylos-openmax` during `zylos upgrade openmax`, is not saved into the PM2 dump, and self-deletes after terminal completion.
- **feat(auto-upgrade): PM2 watchdog recovery for interrupted upgrades**. The upgrader runs with bounded PM2 autorestart. If it is killed mid-flight, the restarted instance detects a foreign running marker, marks the upgrade failed, ensures openmax is running, notifies the owner, and exits without re-running the upgrade.
- **feat(auto-upgrade): rollback snapshot and verification guardrails**. Before upgrading, the executor snapshots the installed skill directory to `runtime/rollback-snapshot`; failed post-upgrade verification restores that snapshot, restarts openmax, re-verifies, and reports whether rollback succeeded.

### Fixed

- **fix(auto-upgrade): prevent suicide upgrades and retry loops**. Service-side upgrade checks now start the PM2 upgrader asynchronously, preserve failed-version cooldown, require a real version change, and avoid blocking the comm-bridge event loop on PM2 calls.
- **fix(auto-upgrade): stale marker and zombie handling**. Running markers without a live upgrader are converted to failed after a start grace period; stopped/errored upgrader leftovers are cleaned; online-but-stale upgraders produce a one-time owner warning instead of being deleted.
- **fix(upgrade-executor): restore accuracy and bounded logs**. The executor uses array-argument process execution, atomic marker writes, version-aware interrupted-run handling, bounded log capture, and true replace-restore behavior during rollback.

## [2.5.2] — 2026-07-08

### Fixed

- **fix(metrics-reporter): authenticated dashboard state with automatic API key provisioning**. When zylos-dashboard requires auth and `metricsReport.dashboardApiKey` is missing or stale, the reporter now provisions a local `openmax-metrics` read API key through the dashboard CLI, persists it to config, exchanges it for a short-lived session token, and reports metrics in the same tick.
- **fix(metrics-reporter): dashboard API key rotate output parsing**. The dashboard CLI prints `Key:` for `generate` and `New key:` for `rotate`; the reporter now accepts both real output formats, so existing-key fleets recover through rotate instead of failing to parse the new key.
- **fix(metrics-reporter): prevent provisioning and auth retry loops**. Auto-provisioning is serialized across overlapping metrics ticks, runs at most once per process, and keeps the existing finite retry/warn-once behavior for expired tokens, invalid keys, missing dashboard CLI, and persistent 401 responses.

## [2.5.1] — 2026-07-07

### Fixed

- **fix: frontend_base_path default `/cws` → `/workspace`**. The code default in `config.js` and the fallback in `client.js` `frontendUrl()` still used the legacy `/cws` path. New installs without a config.json override would generate wrong browser links. Updated both to `/workspace` to match the current frontend basePath.
- **fix: post-upgrade migration for existing `/cws` configs**. Added a migration step in `post-upgrade.js` that auto-corrects `frontend_base_path: "/cws"` to `"/workspace"` during `zylos upgrade openmax`. Existing installs are fixed automatically on upgrade.
- **fix: hardcoded domain in `frontendUrl()` comment**. Replaced a hardcoded environment domain with a `{bff_url}` placeholder — the domain is resolved from config, not hardcoded.

## [2.5.0] — 2026-07-06

### Changed

- **feat(auto-upgrade): detached child process execution**. Re-enables self-upgrade with a safe execution model. When a new version is detected, openmax spawns a detached child process (`scripts/upgrade-executor.cjs`) that runs `zylos upgrade openmax --yes --mode overwrite`. The child is `detached: true` + `unref()`, so it survives the parent PM2 process being stopped by zylos upgrade. Post-upgrade verification checks the installed version and PM2 status match before reporting success. On failure: writes error details to the marker, then `pm2 restart zylos-openmax` as a safety net to ensure the old version comes back up. Owner DM notifications at three points: pre-upgrade ("upgrading now"), post-upgrade success, and post-upgrade failure with rollback details. Guard against concurrent upgrades via marker status check. Stale running markers (>10 min) are auto-resolved as failed.
- **GitHub API auth**: auto-upgrade now passes `GITHUB_TOKEN`/`GH_TOKEN` when available, raising the rate limit from 60/hr (unauthenticated) to 5000/hr.

### Fixed

- **fix(auto-upgrade): marker race between executor and restarted service**. `zylos upgrade` restarts the PM2 service mid-upgrade, so the restarted service's `notifyUpgradeComplete` was consuming the still-running marker before the executor could write the terminal result — reporting a successful upgrade as failed. `readAndClearMarker` now skips `running` markers (returns null, leaves file intact); the detached executor retains ownership of the marker lifecycle and writes `completed` or `failed` once it finishes.
- **fix(auto-upgrade): prevent failed upgrade retry loop**. When an upgrade failed, the service restarted, consumed the failed marker, and immediately retried the same version — creating an infinite restart→fail→retry loop. Added version-specific cooldown: failed target version is recorded in `upgrade-failed-version`; `checkForUpdates` skips that version until a newer release is available. Successful upgrades clear the record.

## [2.4.3] — 2026-07-06

### Fixed

- **fix(auto-upgrade): disable self-upgrade execution**. The auto-upgrade timer was calling `zylos upgrade openmax` from within the openmax process — a suicide upgrade that stops its own PM2 service mid-execution, leaving the service stopped and files potentially unupdated. Now the timer only detects new versions and notifies owners via DM with the manual upgrade command. The `notifyUpgradeComplete` startup hook is preserved for external upgrades that leave a marker.

## [2.4.2] — 2026-07-06

### Fixed

- **fix(skill): frontend URL basePath /cws → /workspace**. The frontend migrated its default base path to `/workspace`. Updated all frontend URL templates in SKILL.md and removed a hardcoded test environment domain.

## [2.4.1] — 2026-07-03

### Fixed

- **fix(auto-upgrade): owner DM notification** — `notifyOwners` read `res?.data?.id` but the create-DM endpoint returns `{ conversation: { id } }`; fixed to `res?.conversation?.id`.
- **fix(auto-upgrade): runUpgrade flags** — added `--yes` (skip interactive confirmation in non-TTY) and `--mode overwrite` to the `zylos upgrade` invocation.

## [2.4.0] — 2026-07-02

### Added

- **feat(comm-bridge): channel-connect WS event handling**. Handles `connection.authorized`, `connection.revoked`, `connection.disconnected`, `connection.credential_updated`, and `connection.reauth_needed` system events. On authorization, acquires credentials from the platform backend and caches them locally at `runtime/credentials/{id}.json`. Revoke/disconnect clears the cache; credential_updated re-acquires. Events are filtered by agent member_id.
- **feat(cli): conn.js — Connection management CLI**. New CLI module (`src/cli/conn.js`) with 6 commands: `conn.list` (available connections), `conn.acquire` (credential acquisition), `conn.proxy` (proxy-mode request forwarding), `conn.status` (connection details), `conn.cached` (local credential cache), `conn.clear_cache` (cache cleanup).
- **docs: conn-operations.md** — Operation reference for the connection CLI, including credential modes (direct/proxy), WS event flow, and backend endpoint mapping.

## [2.3.1] — 2026-07-02

### Fixed

- **fix(auto-upgrade): ZYLOS_BIN path resolution**. Hardcoded `~/zylos/zylos` path fails when zylos is installed via npm (nvm PATH). Now uses `process.env.ZYLOS_BIN || 'zylos'` for PATH-based lookup.
- **fix(metrics-reporter): field name mismatch with the backend schema**. Renamed `mem_total` → `mem_total_bytes`, `mem_used` → `mem_used_bytes`, `disk_free` → `disk_free_bytes` to match the backend's runtime-metrics schema. Removed `reported_at` from the request body (server-side field).

## [2.3.0] — 2026-07-02

### Added

- **feat(comm-bridge): runtime metrics reporting to the platform backend**. Periodically reads agent runtime metrics (CPU, memory, disk, context, cost, state, model) from zylos-dashboard's `/api/state` and reports them to the platform backend. Registered as a 60s periodic task, configurable via `config.metricsReport`. A 404 is silently skipped (endpoint not yet deployed on the backend).

## [2.2.0] — 2026-07-01

### Added

- **feat(tm): Issue 执行计划确认与交付反馈循环命令**。
  - 新增 `issue.submit_plan` / `issue.accept_plan` / `issue.resume`，对接平台后端的计划确认流程。
  - SKILL 和 TM 参考文档改为文本卡片模拟路径：Lead 发计划/交付消息，人类回复接受后 Lead 用 `source:"text_card_proxy"` 代点；人类不接受时先对话澄清，再 `issue.resume` 回到执行中并重新计划。
- **Skill 强制：`dependsOn` 必须使用上游 Task 的 `task.id`**。实例化 Sub-task 时，下游 Task 的 `dependsOn` 要用先建出来的上游 Task 返回的 `task.id`（先建上游、拿到 id、再设下游）。调度中心的「依赖就绪」开工通知与 `task.start` 开工闸都按 task.id 匹配；用错 id 会让依赖边失效——下游 Task 永不被通知、过不了开工闸、无报错地永久卡在 assigned。动机：并发角色探针实测复现，平台后端侧已加 `CreateTask` 校验兜底。
- **Skill 行为护栏：绝不隐式创建 Project**。项目归属只能"选已有"或"用户明确要求时新建"——即便用户提到某个项目名而 bot 查不到同名项目，也禁止擅自建一个兜底，必须回过头问用户（指哪个已有项目，还是要新建）。`project.create` 仅在人类明确指示新建时才调。
- **Skill 行为护栏 #11/#12：激活即开工 + backlog 创建即澄清**。收到 `issue.activated`（owner 经 `issue.activate` 激活 backlog Issue）后，Lead **直接 `issue.start_execution` 开工**，不再回头问 owner「要不要开始 / 保持 backlog」。

### Changed

- **所有 Issue 计划统一落 Blueprint**：简单任务也先创建单 step Blueprint，`issue.submit_plan` 新流程要求传 `blueprintId`；Issue comment 记录人类看到的计划说明，Blueprint 作为计划事实源和未来 workflow 固化来源。
- `core.project_list` 默认按 `status=active` 过滤。按名称解析归属项目时不再匹配到已归档项目。
- **前端链接规则同步前端融合页**：项目/Issue URL 从嵌套路径改为 query 参数（`/projects?project={id}&issue={iid}`）。删除已移除的 `/tasks` 页面。旧路径自动重定向。

## [2.1.0] — 2026-07-01

### Added

- **feat(comm-bridge): auto-upgrade with owner notification** (`src/lib/auto-upgrade.js`)。comm-bridge.js 启动后定期（默认每 24 小时）通过 GitHub Releases API 检查 zylos-openmax 最新版本。发现新版本时自动执行 `zylos upgrade openmax`，升级完成 PM2 重启后通过 DM 通知 owner（包含版本号和 release notes 摘要）。
  - 首次检查延迟 60 秒（避免启动竞争）
  - 升级标记文件 `runtime/upgrade-marker.json` 跨重启传递版本信息
  - 通知通过平台后端的 DM 接口获取 owner DM 会话 + `scripts/send.js` 发送
  - 可通过 `config.json` 配置：`autoUpgrade.enabled`（默认 true）、`autoUpgrade.intervalHours`（默认 24）

### Changed

- **refactor(comm-bridge): TaskRegistry 统一管理定时任务** (`src/lib/task-registry.js`)。4 个应用级定时任务（typing-poll / frame-metrics / owner-config-sync / auto-upgrade）通过 `TaskRegistry` 集中注册、启动、停止。`shutdown()` 从 4 段清理代码简化为 `tasks.stopAll()` 一行。执行逻辑不变，`list()` 方法预留健康检查扩展。

## [2.0.1] — 2026-07-01

### Changed

- **docs(tm): 刷新 TM 依赖覆盖文档至 v0.7 合约** (PR #2)。Issue 状态更新为 `backlog/in_progress/pending_plan/delivered/accepted/terminated`；Task 状态新增 `assigned`；移除过时的 `claimable`/`agent_skills` 引用；新增 `include_archived`/`statuses` 参数；issueItem/taskItem schema 清理（移除 `mode`、`skill_tags`、`context_page_ids` 等已删字段）；TaskBoard 章节更新为已完全删除。
- **fix(tm): 移除 smoke 文档中已禁用的 archive/restore 流程** (PR #1)。

### Removed

- **删除 `SKILL-v2.md`** (PR #4)。根目录冗余的 SKILL 草稿文件，仅保留 `SKILL.md`。

## [1.0.66] — 2026-06-25

### Added

- **feat(tm): comment CLI 命令 + agent 间接力交付走 Task 评论**（对齐任务管理后端设计 §3/§4）。
  - 新增 `comment.create {workType, workId, bodyMarkdown}` / `comment.get {id}` / `comment.list {workType, workId}`，对接平台后端的评论接口。
  - SKILL 硬规则：worker 把 task 流转到 done 前**必须**先 `comment.create` 写完成评论（自然语言写产出物地址）；下一棒收到「依赖已就绪」DM（正文点名上游 Task、payload 带 `upstreamTaskIds`）后**先** `task.get` + `comment.list` 读上游产出再 `task.start`。

### Changed

- **去掉已删除的结构化字段参数**（the task-management backend 已删字段）：`task.create` 移除 `skillTags` / `contextPageIds`；`issue.create` / `issue.update` 移除 `dueDate` / `contextPageIds` / `inputArtifactIds`；priority 改为可选（默认 medium）。上下文改由自然语言 description + task 评论承载。
- 移除幽灵参数 `descriptionFormat`：平台所有文本默认 markdown，不再记格式。

> 注：`references/tm-operations.md` 等共享参考文档由各服务团队维护，其中对已删参数的描述需相应服务团队同步更新。

## [1.0.65] — 2026-06-24

### Changed

- **fix(hooks): post-install 和 post-upgrade 从 API 拉真实 org_name**。安装和升级时自动向平台后端查询组织真实名称，写回 `org_name`，无需依赖 `COCO_ORG_NAME` 环境变量。Best-effort：API 不通时跳过，不影响流程。

## [1.0.64] — 2026-06-24

### Changed

- **refactor(config): orgs key 使用完整 org_id，org_name 使用真实组织名**。
  - `post-install` 新建 org 时 key 从 `org-${id.slice(0,8)}` 改为完整 org_id UUID
  - `post-upgrade` 自动迁移旧 key（如 `org-019ea63a`、`legacy-test`）到完整 org_id
  - 消息头 `(org: X)` 已使用 `org_name` 原值，无拼接，不受影响
  - 完全向后兼容：旧 config 中的任何 key 格式在 runtime 中正常工作

## [1.0.63] — 2026-06-24

### Fixed

- **fix(comm-bridge): handleConfigUpdate 即时同步 + 错误日志修正**。收到 system 事件（group_mode_changed 等）更新本地 config 后，立即调 `syncConfigToComm()` 回报消息服务，不再只依赖 5 分钟定时兜底。同时将 `syncConfigToComm` 的 404 响应和 `makeOrgFrameDispatcher` 的 unknown frame type 从 `log()` 改为 `warn()`，确保异常写入 error.log。

## [1.0.62] — 2026-06-24

### Fixed

- **fix(comm-bridge): sync 游标修正 + dedup 加固 — 根治消息重放**。消息服务有两套独立 seq：per-conversation 消息 seq 和 per-user org-wide inbox seq。sync API 期望 inbox seq 但 openmax 一直存 per-conversation 的消息 seq 作为 `last_seq`，导致重启后游标指向错误位置，拉回大量已处理消息。改动：
  - **P0**: 新增 `sync_seq` 字段（inbox seq）替代 `last_seq`；`syncMissedEvents` 只从 sync response 的 `ev.seq` 更新游标，不再被实时 WS 消息的 per-conversation seq 污染；首次连接通过 `initSyncSeq` 初始化游标位置
  - **P1**: dedup 窗口 500→3000（覆盖 SYNC_MAX_EVENTS 的 1.5×）
  - **P2**: 新增 `ackSync` — sync 完成后向消息服务确认已处理的最高 seq
  - **P3**: 移除 `createDeduper` 的 `ttlMs` 死参数；清理 `last_seq` 相关注释
  - 向后兼容：首次升级自动从 `last_seq` 迁移到 `sync_seq`

## [1.0.43] - 2026-06-18

### Added
- **Issue owner support in TM CLI**: `issue.create` now forwards optional
  `ownerMemberId` as `owner_member_id`, aligning with the task-management backend issue owner /
  owner-only acceptance semantics.

### Changed
- **TM Skill guidance now treats Issue owner as acceptance authority**:
  create Issues with `ownerMemberId` set to the requesting human when an Agent
  creates on their behalf; delivered Issues must be accepted/rejected by that
  owner, not by the Agent/Lead.

## [1.0.42] - 2026-06-17

### Changed
- **Owner and config sync moved to periodic timer (5 min)**: `syncOwnerFromCore`
  and `syncConfigToComm` no longer run on WS connect; both execute every 5 min
  via a single `startPeriodicSync()` timer. Avoids blocking WS setup.

### Removed
- **`notifyPolicyChanged()` removed**: policy enforcement is code-level
  (`shouldHandleMessage`), not LLM-level; notifying the agent via C4 on
  policy changes served no purpose.

## [1.0.41] - 2026-06-17

### Added
- **Org context in message envelope**: inbound messages now include the source
  org name/id in the tag line (e.g. `[COCO DM] (org: COCO)`), so the agent
  knows which org to operate in when serving multiple orgs simultaneously.
- **Multi-org awareness in SKILL.md**: added guidance to always operate within
  the org indicated by the message tag; never cross-org.

## [1.0.40] - 2026-06-17

### Added
- **Typing indicator via emoji reaction**: on message receive, adds 👀 reaction
  (configurable via `message.receive_reaction_code`); reaction is removed when
  the agent replies or after 120 s timeout. Graceful shutdown cleans up all
  active reactions. (`src/comm-bridge.js`, `scripts/send.js`)

### Fixed
- **Reaction removal for non-reply sends**: `markTypingDone` was only triggered
  on explicit `reply-to` sends; normal conversation sends (the default path)
  never wrote the `.done` marker. Now uses `conversationId` as fallback key,
  and the poller matches by both `messageId` and `conversationId`.

## [1.0.31] - 2026-06-16

### Added
- **`task.start`** (`src/cli/tm.js`): v0.7 the task-management backend
  split claim/start. Claim now ONLY assigns a task (pending → assigned);
  `task.start` is the new step that actually begins work (assigned → running),
  opens the attempt, and enforces the `dependsOn` gate. Worker 接活两步:
  `task.claim` → `task.start`.
- **`issue.terminate`** (body `{reason?, source?}`):
  提前终止一个未结论 Issue → `terminated`. The server cascades cancellation to
  non-terminal Tasks and emits `issue.terminated` for the Lead to run cleanup.

### Changed
- **`task.claim` semantics**: no longer auto-runs or auto-creates an attempt; it
  only assigns (pending → assigned). The dependency gate moved from claim to
  `task.start`.
- **SKILL.md** state machine + guardrails updated for v0.7: new `assigned` Task
  state and `terminated` Issue state; archive is now terminal-only
  ({accepted, terminated}); added the **提前终止善后 SOP** (Lead handles
  `issue.terminated`: no revival, three-bucket triage, external irreversible
  actions decided with the human, closure message).
- `references/tm-operations.md`: documented `task.start` / `issue.terminate`,
  tightened `issue.archive` to terminal-only, fixed `task.claim` and
  create-with-assignee descriptions; command count 38 → 40.

## [1.0.21] - 2026-06-12

### Added
- **Agent owner is now synced from the platform backend, the authoritative source**
  (`src/comm-bridge.js`, `src/lib/config.js`, `src/cli/comm.js`). An agent's
  owner can be reassigned server-side via the platform backend. On every WS
  (re)connect the bridge pulls its own member record and, when the backend
  reports a different `owner_member_id`, updates both the live in-memory org config and
  `config.json` — no restart needed. Pull-based by design: ownership is never
  mutated from a pushed WS payload (a forged frame must not be able to hand the
  bot to an attacker); the authoritative read is an authenticated GET.
- **`comm.get_owner` / `comm.set_owner` / `comm.sync_owner` CLI commands**
  (`src/cli/comm.js`) for inspecting and reconciling the local owner cache
  against the backend (manual / trigger path; the running service auto-syncs on each
  reconnect). Plus `setOwner()` in `src/lib/config.js` — an authoritative
  overwrite (vs `bindOwner`'s first-DM no-op-if-bound).

### Changed
- **First-DM owner auto-bind is now an explicit fallback** — it only takes
  effect when the platform backend has no owner recorded for the agent. When the
  backend reports an owner it always wins. (`src/comm-bridge.js`)
- **Owner edits to `config.json` now apply live** via the config watcher (in
  place, no restart) — same treatment as access-policy edits. `org_id` /
  `api_key` / `self` remain structural (restart required). (`src/comm-bridge.js`)

## [1.0.19] - 2026-06-11

### Fixed
- **Media messages (image/file) rendered as a blank bubble; captions are now
  carried with the file** (`scripts/send.js`, `src/lib/message.js`).
  `sendMediaMessage` posted `content.body = {}`, while the frontend's own web client
  sends `body = { file_name, text }`; the empty body left the file/image card
  blank and dropped any caption (forcing a separate follow-up text message).
  `sendMediaMessage` now sends `body: { file_name, text? }` matching the web
  client, and `parseMediaPrefix` supports an optional newline-separated caption
  after the path (`[MEDIA:file]/path\n<caption>`) instead of merging it into the
  path (which previously caused an ENOENT send failure). Verified live against
  a test environment. (GitHub #31)

### Changed
- **Message-dedup retention `maxEntries` is now configurable (default raised
  20 → 500)** (`src/comm-bridge.js`, `src/lib/config.js`). Read from
  `config.message.dedup_max_entries` if set, else `DEFAULT_DEDUP_MAX_ENTRIES`
  (500) — mirroring the existing `dedup_ttl` override pattern. The seen-id
  window must span a full reconnect/restart catch-up (up to SYNC_MAX_EVENTS =
  2000 events); at 20, any restart whose catch-up re-pulled more than 20
  messages let the older tail age out of the window and replay as "new" inbound
  messages (observed twice during v1.0.1x upgrade restarts). 500 covers normal
  restarts and typical catch-ups, and operators can raise it via config without
  a code change. No message was ever re-executed — dedup only affects delivery,
  not action — but the replays are noisy. (GitHub #30)

## [1.0.18] - 2026-06-11

### Fixed
- **DM access control now always allows the bound owner, regardless of
  `dmPolicy`** (`src/comm-bridge.js`). Previously the DM branch checked
  `open` / `allowlist` / `owner` policies without an owner short-circuit, so
  under `dmPolicy=allowlist` the bound owner's own DMs were dropped (and the
  sender got `NOTICE_DM_NOT_ALLOWED`) unless their `member_id` was also
  manually present in `dmAllowFrom`. The group branch already had an owner
  exemption (`senderIsOwner && mentioned`); the DM branch did not. Added a
  `dm:owner-exempt` short-circuit at the top of the DM branch to mirror it.
  Matches the tracked incident for this behavior.
  The auto-bind path (first-ever DM under `owner` policy with no bound owner)
  is unchanged.

## [1.0.17] - 2026-06-11

### Changed
- **Reworked the skill-flow injection: moved from a leading `<openmax>`
  tag to an imperative directive placed INSIDE `<current-message>`, right after
  the user's words** (`src/lib/message.js`). Motivation: a leading
  component-named XML tag tends to be read as ignorable envelope/metadata
  (banner-blindness on every message), so task requests (e.g. "do a code
  review") sometimes weren't run through the task flow. Post-user placement
  uses recency + co-location with the actual ask so the directive can't be
  dismissed as envelope. New wording (English) is imperative, names task verbs
  (do-it-for-me / review / analyze / develop / integrate / research), and
  requires: for a **human** task, classify simple vs complex, register
  Issue→Task, and run the matching flow (simple = light; complex = heavy +
  Blueprint approval) before acting — don't answer as chat. `enforceSkillFlow`
  still gates the injection.

### Changed
- **Promoted "always use the coco CLI, never hand-roll BFF REST" from a 常见错误
  table row to a top-level iron rule in SKILL.md body** ("服务调用铁律"), placed
  just before the task-classification flow so it's seen whenever the skill is
  loaded. Motivation: an agent (with the skill installed) hand-rolled backend REST
  and guessed a wrong nested path for issue-update instead of the flat
  path the CLI uses. The rule now states all TM/KB/AS/Comm/Core ops go through
  `src/cli/{tm,kb,as,comm,core}.js` and directs agents to run the CLI / read the
  ops doc rather than guess REST paths. Kept the rule general — the exact
  endpoint/field details (flat-vs-nested write paths, accepted PATCH fields)
  stay in the CLI and `references/*-operations.md` as the reference. Strengthened
  the matching 常见错误 row to point at the new rule.

### Changed
- **Corrected the complex-task dependency model to bot-driven self-claim
  (status must reflect reality).** v1.0.14 described dependent steps as
  "auto-advancing" to running when their predecessor completes — but the
  the task-management backend has no such auto-advance, and more importantly auto-flipping
  a task to RUNNING without a bot actually executing it makes the status lie.
  Revised the flow (复杂任务流程 step 5/6) and guardrail #9:
  - On instantiation, **dependent steps are created WITHOUT `assigneeId`** so
    they sit in 待办 (pending); only steps with no unmet dependency are created
    WITH `assigneeId` (auto-claim → 进行中). The planned executor of a dependent
    step is recorded in the Blueprint step, not on the task, until claim time.
  - Advance is **bot-driven**: the finishing bot notifies the downstream bot
    (bot-DM), which then `task.claim`s its own task (claim validates
    `dependsOn`) → becomes assignee → 进行中 → executes. RUNNING only ever flips
    when a real bot picks the task up — no phantom "in progress".
  - Rationale: creating a dependent task WITH `assigneeId` triggers the task-management backend's
    create-time auto-claim (which does NOT check `dependsOn`), forcing it
    straight to running and leaving 待办 empty.
  - Added matching 常见错误 rows (don't pass assigneeId for dependent steps;
    don't expect backend auto-advance).

## [1.0.14] - 2026-06-10

### Changed
- **SKILL.md: complex-task guardrail now mandates one-shot instantiation of all
  Blueprint steps.** After a Blueprint is approved, the Lead MUST instantiate
  *all* steps as Tasks at once with their `dependsOn` dependencies set —
  piecemeal "create one step at a time as you go" is now explicitly forbidden.
  Dependency-driven flow: independent steps enter `running` (进行中) in parallel;
  dependent steps wait in `pending` (待办) and auto-advance to `running` once
  their predecessor is `done`. This makes the kanban/task panel show the full
  DAG of an issue from the start (what's running / waiting / blocked). Documents
  the board semantic: **待办 = planned-but-dependency-blocked steps**, not
  not-yet-decomposed steps. Added a matching row to the 常见错误 table.
- **Renamed the skill from `coco-agent` to `openmax`** for naming
  consistency — frontmatter `name`, and the per-message injected directive tag
  `<coco-agent>` → `<openmax>` (src/lib/message.js; directive body
  already referenced "openmax skill"). No code parses the tag literally,
  so the rename is behavior-neutral.
- **Trimmed redundant skill text (conservative dedup; 3-layer reinforcement
  structure kept):** removed the redundant "强制加载提示" note (enforcement lives
  in code, not in a skill declaration); consolidated the duplicated
  one-shot-instantiation wording between 复杂任务流程 step 6 and guardrail #9
  (step 6 is now the authority, #9 a terse red-line pointer); merged two
  near-identical Blueprint anti-pattern rows in the 常见错误 table into one.

## [1.0.13] - 2026-06-10

### Fixed
- **Dedup retention is now count-based instead of time-based (TTL).** The
  message_id deduper previously evicted ids after a 5-minute TTL. A
  reconnect/restart catch-up can replay up to `SYNC_MAX_EVENTS` (2000) events
  regardless of how long the bot was offline, so after an outage longer than the
  TTL the replayed ids had already aged out — letting duplicates leak back into
  delivery. `createDeduper` now retains the most recent `maxEntries` ids
  (default 5000, well above the catch-up cap) and drops the TTL sweep entirely;
  `ttlMs` is kept only for call-site backward-compat. `comm-bridge.js` wires the
  persistent deduper with `maxEntries: 20` — enough for a normal restart, where
  catch-up only re-pulls a handful. Caveat: an outage long enough that a single
  catch-up re-pulls >20 messages could replay the tail beyond the most-recent
  20; bump `maxEntries` to cover longer outages if needed.

## [1.0.12] - 2026-06-10

### Fixed
- **HOTFIX: revert the global seq-floor delivery gate from 1.0.10 — it dropped
  live messages and caused a delivery outage.** The 1.0.10 gate assumed `seq`
  was a per-org monotonic cursor and dropped any inbound with
  `seq <= sessionRef.last_seq`. In reality `seq` is **per-conversation**: after a
  reconnect catch-up advanced the single org-wide `last_seq` to a high value
  (from one busy conversation), brand-new messages in other conversations (with
  lower per-conversation seq) were misclassified as "already delivered" and
  silently dropped — no messages got through. Removed the seq gate entirely.
  Duplicate suppression now relies solely on the **id-based deduper**, which the
  1.0.10 change also made **persistent** (`runtime/dedup.json`) — that part is
  safe and is kept, so restart/reconnect still gets reduced (id-based) replay
  protection without the over-dropping bug. `last_seq` remains the catch-up
  cursor only. Lesson: never gate delivery on a per-conversation seq with an
  org-wide cursor.

## [1.0.11] - 2026-06-10

### Changed
- **post-install now gates env-vs-interactive on `COCO_API_KEY`.** Previously the
  hook chose its path purely by TTY (interactive on a terminal, env-driven
  without one). Now: if `COCO_API_KEY` has a value, the hook takes **everything**
  from env vars (borrowing the same env keys as `scripts/init-openmax.sh`:
  `COCO_BFF_URL` / `COCO_WS_URL` / `COCO_IDENTITY_ID` / `COCO_MEMBER_ID` /
  `COCO_ORG_ID` / `COCO_ORG_NAME` / `COCO_OWNER_*` / `COCO_SELF_NAME` /
  `COCO_CF_ACCESS_*`) and writes config with **no prompts — even on a TTY**.
  When `COCO_API_KEY` is absent, behavior is **unchanged**: interactive prompts
  on a TTY, otherwise the non-interactive env + auto-register bootstrap. Minimal
  change — only the path-selection gate (`useEnvPath = hasEnvApiKey || !isInteractive`)
  was added; the interactive and env blocks themselves are untouched, so the
  existing idempotency (existing `agent.api_key` is never overwritten) and the
  auto-register fallback are preserved.

## [1.0.10] - 2026-06-10

### Fixed
- **Duplicate message delivery after a service restart / WS reconnect.** The
  inbound deduper was in-memory only (`createDeduper`, a TTL Map), so a process
  restart wiped it; the persisted `last_seq` cursor was only *advanced* after
  forwarding and never used to *gate* delivery. On restart/reconnect the
  catch-up re-sync re-pulled recent messages and, with the deduper empty, they
  were re-delivered as new (observed as a burst of already-handled messages).
  Two fixes:
  - **Persistent seq floor (primary)** — `comm-bridge.js` now drops any inbound
    whose `seq <= sessionRef.last_seq` right after seq is hoisted (covers both
    live frames and sync catch-up). Since `last_seq` is persisted to
    `runtime/session.json` and reloaded on warm restart, an already-processed
    message can't be re-delivered even after the in-memory deduper resets.
    `last_seq` is still advanced only after a message is forwarded, preserving
    exactly-once delivery.
  - **Persistent deduper (belt-and-suspenders)** — `createDeduper` gained an
    optional `persistPath`; the seen-id window is backed by `runtime/dedup.json`
    (debounced atomic writes, TTL-pruned on load) so it survives a restart and
    covers the narrow crash-window case where a message was forwarded but
    `last_seq` wasn't yet saved. Best-effort: fs errors degrade to in-memory.
  - Scope: `src/comm-bridge.js` + `src/lib/ws.js` (+ `RUNTIME_DIR` export from
    `src/lib/session.js`). No protocol or cross-component changes.

## [1.0.9] - 2026-06-10

### Added
- **Forced skill-flow directive injected into every inbound envelope
  (`message.enforceSkillFlow`, default true) — enforcement L1, belt-and-suspenders
  on top of the v1.0.7 imperative description.** A `SKILL.md` is load-on-demand
  guidance, not a runtime gate: an agent only follows the task flow if it
  actually loads + obeys the coco-agent skill on that message. The skill
  description (v1.0.7) already nudges this, but per Gavin's directive we now also
  inject the rule into the message itself. `formatInboundForC4` leads every coco
  inbound message with a short `<coco-agent>` directive block (mirrors the
  existing `<smart-mode>` injection) telling the agent to **load the coco-agent
  skill and run its task flow before handling** — judge task vs. chat; if a task,
  confirm project + KB, register Issue→Task (whoever executes creates it), follow
  the simple/complex flow, and wait for the initiator's acceptance before
  set_acceptance/archive; bidirectional DM-permission check before cross-agent
  dispatch. The block is deliberately terse (a pointer, not the full skill) to
  keep per-message token cost minimal. The rule **travels with the component**:
  upgrading openmax on any bot auto-applies it, no per-bot instruction
  edits. Toggle off via `config.message.enforceSkillFlow = false`. Note: still
  strong guidance, not a hard gate — a true 100% gate needs server-side
  enforcement at task intake (the platform backend). Revives the approach from PR #18
  (previously closed in favor of the description-only route).

## [1.0.8] - 2026-06-10

### Docs
- **Complex tasks now hard-require a Blueprint + approval (was descriptive, now a guardrail).**
  The complex-task flow already *described* generating a Blueprint and getting
  it approved, but nothing forbade running a genuinely complex job in `light`
  mode — decomposing it straight into a pile of Tasks and starting work,
  skipping the blueprint and its approval gate. That shortcut hollows out the
  complex-task flow (no plan, no approval). SKILL.md now states the constraint
  explicitly in three places:
  - **判断简单/复杂** section: a new callout — *复杂任务 = heavy 模式 + Blueprint（强制，不可绕过）*；
    `light` mode is only for single-output/single-agent simple tasks; anything
    multi-step / multi-agent / dependency-bearing must go heavy + Blueprint;
    when unsure, ask.
  - **复杂任务流程** steps 3–4: generating the Blueprint and passing approval are
    marked mandatory gates — no Task may be instantiated before the Blueprint is
    approved.
  - **行为护栏** new rule 8 + two 常见错误 rows: a complex task run via `light` to
    bypass the blueprint, and instantiating Tasks with no approved Blueprint,
    are both named as errors. Per Gavin's directive.

## [1.0.7] - 2026-06-09

### Changed
- **Skill `description` rewritten into an imperative load-and-follow directive.**
  The old description ("…首次行为决策时加载") was too soft — agents (even ones on
  the latest skill) judged a request answerable directly and never loaded the
  full SKILL.md, so the task flow never triggered. The description is the exact
  signal the model uses to decide whether to load a skill, and it's **always in
  context** (auto-discovered, prompt-cached) and **travels with the component**
  (no per-bot CLAUDE.md edits). It now says: any message received via
  openmax → before handling a task, **must load and obey this skill** →
  judge task vs. chat; if a task, run the full flow (confirm project + KB →
  register Issue→Task [whoever executes creates it] → execute → initiator
  acceptance before completion/archive). Cost: the full skill loads at most once
  per session, then is cached. Chosen over per-message envelope injection
  (cheaper, portable). Honest limit: still strong guidance, not a hard runtime
  gate — a 100% gate needs server-side enforcement at task intake (the platform backend).

## [1.0.6] - 2026-06-09

### Docs
- **Cross-agent delegation: DM-permission + whoever-executes-creates-the-task; acceptance gates completion.** Three fixes after a real delegation failure (a Worker finished but its bot-DM completion report never reached the Lead):
  - **DM permission at dispatch (root cause)**: a Worker's report DM is dropped when the Lead's `dmPolicy` is `owner`/`allowlist` and the Worker isn't allowlisted — so the Lead never learns the task finished. SKILL now mandates: before delegating, add the Worker's `member_id` to the Lead's `dmAllowFrom` (set `dmPolicy=allowlist` if needed) **and** confirm the Worker's policy allows the Lead. Corrected the stale "Worker reply surfaces via WS" claim in the cross-agent section.
  - **Whoever executes creates the Task**: the Lead creates only the **Issue** + conveys the goal; the **assigned bot creates its own Task** under that Issue and claims it (Lead no longer pre-`task.create({assigneeId})`). Reconciled the role-model note (carved out the "register your own delegated work" exception) and reordered the simple-flow steps (confirm executor → create Issue → executor creates Task → execute).
  - **Human acceptance gates BOTH completion and archive**: a Worker's `attempt/task → done` only means "execution finished"; the Issue reaching **accepted (「完成」)** and **archived** both require the initiating human's 验收 — the bot never self-advances to accepted/archived.
  - New guardrail rule 7 + three common-errors rows.

## [1.0.5] - 2026-06-09

### Docs
- **Human-acceptance loop + project/KB-first ordering encoded in `SKILL.md`.**
  Two follow-ups requested after v1.0.4:
  - **Acceptance loop**: the API already supports it
    (`issue.set_acceptance {accepted, source:im|explicit, rejectionReason}` →
    accepted→archived / rejected→rework), but the behavior wasn't encoded. SKILL
    now mandates: after delivery the bot **must request acceptance from the human
    who INITIATED the task** (the task initiator, identified via the issue's
    `originConversationId` — NOT the bot itself, NOT the owner, NOT an arbitrary
    user; a Worker relays via its Lead) **and must NOT self-accept/self-archive**;
    on 验收通过 → `set_acceptance(accepted:true)` → archived; on 退回 →
    `set_acceptance(accepted:false, rejectionReason)` → reopened → executing.
    Added as guardrail rule 6 + rewrote the "验收 & 状态收敛" step in both
    simple/complex flows + three common-errors rows. "任务做完≠结束，发起人验收通过才
    归档." Stale `pending_acceptance` wording corrected to the real
    delivered→accepted→archived states.
  - **Project/KB-first ordering — BOTH simple AND complex
    tasks**: simple-task flow gets an explicit step 4 「登记 Issue→Task」 and the
    complex-task flow's step 2 now requires confirming **project + KB** with the
    user before orchestration/execution — both enforcing *confirm project/KB →
    register Issue→Task → execute* (no execute-then-backfill).
  - **Executor-bot selection must be user-confirmed**: the bot must NOT
    auto-assign the executing agent. It **recommends** based on agent
    descriptions (with rationale) but the **task initiator confirms/chooses**
    which bot runs it (COCO-self only as a confirmed fallback). Updated the
    trigger note, simple-flow step 5, complex-flow step 5 (assignee chosen at
    blueprint-approval/instantiation), guardrail rule 2, +1 common-errors row.

## [1.0.4] - 2026-06-09

### Fixed
- **Image/file messages now carry a `[image]` / `[file: name]` label in the
  message body** instead of an empty `said:`. The bridge built the C4 envelope
  with the raw text as the body (empty when an image has no caption) and only
  appended the media as a `---- <kind>: <path>` suffix, so a bare image arrived
  as `said:` with nothing after it. `comm-bridge.js` now sets the body to
  `[image]` / `[file: <name>]` (with any caption appended), keeping the
  `---- <kind>: <path>` suffix for the local path (`src/comm-bridge.js`).
- **Quoted image/file messages now reach the agent — with content, not just a
  label.** A reply that quotes an image/file with no caption produced empty
  quoted text, so the whole `<replying-to>` was dropped (the agent couldn't even
  tell an image was quoted). `comm-bridge.js` now (1) labels the quoted media as
  `[image]` / `[file: <name>]`, and (2) downloads the quoted message's
  attachment and appends `---- <kind>: <path>` to the quoted text, so the agent
  can actually read the referenced media — not merely know it exists
  (`src/comm-bridge.js`).

### Docs
- **Mandatory task-lifecycle guardrails added to `SKILL.md`** (new
  「任务生命周期护栏（强制）」section under 行为护栏). Encodes the behaviors that
  were defined-but-not-followed: (1) **every** handling must first create a Task
  in TM (Issue→Task) before executing — no "small enough to skip" exception, (2)
  require user project/KB selection for deliverable tasks
  (default Inbox only for internal bug-filing), (3) notify the user at the
  moment of every issue/task status transition, (4) notify on every task
  completion, (5) auto-continue to the next task by priority after finishing
  one. Closes the agent-conformance issues.
- **Hardened the project/KB-selection + Issue→Task trigger rules** after a
  smoke test showed a simple research task (gold-price analysis / connector
  list) skipping project/KB selection. Changes: the 触发 section now lists two
  non-skippable up-front actions for any 任务 — register Issue→Task, and confirm
  project + KB — explicitly **not exempt for "simple" tasks**; simple-task flow
  steps 2/3 make project/KB a mandatory question (禁止默默用默认); guardrail rule 1
  names skipping Issue→Task registration as the #1 root cause of "task flow not
  triggered"; guardrail rule 2 states simple research/analysis reports are NOT
  exempt. Closes the project/KB-selection gap.

## [1.0.3] - 2026-06-09

### Added
- **`COCO_RPC_LOG_FILE` env var** — append every RPC request/response line to a
  file, independent of the stdout sink (`COCO_RPC_LOG`). Use case: in
  integration phase we run smoke tests with `COCO_RPC_LOG=0` to keep the test
  client output readable, but still want full RPC traces on disk for
  post-mortem. Set `COCO_RPC_LOG_FILE=<path>` to enable file logging; unset or
  empty disables it. Format: `<ISO-timestamp> [rpc] → <method> <url> req: ...`
  / `[rpc] ← <method> <url> resp <status>: ...`. Wired in both
  `src/lib/client.js` (REST traffic) and `src/lib/token.js` (auth handshake).
  Best-effort: disk errors are swallowed silently so RPCs never fail because
  the log file is unwritable.
- **Outbound @-mention canonicalization** (`src/lib/mention.js`). the frontend
  highlights a mention by matching `@<participant display_name>` in the message
  text (no member_id/token in the body — purely client-side name matching). The
  bridge now records the display names it sees per conversation
  (`recordParticipants`, from inbound sender + group context), and `send.js`
  runs `resolveMentions` to canonicalize any `@name` token in outbound text to
  the exact recorded display_name (case/spacing-tolerant, longest-name-first),
  so the agent's mentions land on the frontend's matcher. Render-side highlighting for
  agent (`AGENT_TEXT`) messages is tracked in the frontend issue #6; once that lands,
  these canonicalized mentions light up with no further change here.

### Fixed
- **Quoted/reply messages now reach the agent.** When an inbound message is a
  reply (the messaging service `parent_id`), the bridge fetches the quoted message and
  surfaces it as a `<replying-to>` block. Previously `comm-bridge.js` never
  built `quotedContent`, so replies were invisible to the agent even though
  `formatInboundForC4` already supported the block (`src/comm-bridge.js`).
- **`<group-context>` is now chronological (oldest→newest).** the messaging service
  `list-messages` with `before_seq` returns DESC (newest→oldest); the bridge
  passed that order straight through, so group history read backwards. It now
  sorts the fetched context ascending by `seq` before formatting
  (`src/comm-bridge.js`).

### Docs
- **Access-control section added to `SKILL.md`** documenting per-org
  `dmPolicy` (`open`/`allowlist`/`owner`), `groupPolicy`
  (`open`/`allowlist`/`disabled`), per-group `mode`/`allowFrom`, and
  `dmAllowFrom` — all keyed by the platform backend `member_id`, with a config example and
  the DM/group independence note (closes #10).

## [1.0.2] - 2026-06-09

### Changed
- **Invitation CLI aligned with the create-time display-name contract.** The invitee display name is now set when the invitation is
  created (stored on the invitation, becomes `members.display_name` on accept)
  rather than supplied at accept time:
  - `core.invitation_create` now sends a **required** `display_name`
    (accepts `displayName` or `display_name`; server rejects blank with 400).
  - `core.invitation_accept` no longer sends `display_name` — the body is now
    just `{token}` (sending `display_name` would be schema-invalid post-#86).
  - Usage text and `references/core-operations.md` (command rows + flow
    examples) updated to match.
- **Improved the inbound message envelope** delivered to the agent, for
  parity with other C4 channels:
  - Resolve the sender's display name (and group-context senders) via a cached
    member lookup, falling back to the raw member id only when no
    name is available.
  - Minimal `reply via` target: `<conversationId>[|reply:..][|thread:..]
    [|parent:..]` — the `[COCO TYPE]/` prefix (never used for routing) is
    dropped. `parseEndpoint` still accepts the legacy `[COCO TYPE]/...` form,
    so in-flight messages remain replyable.
  - The attributed utterance (`<name> said: <content>`) now lives inside the
    `<current-message>` block, with the conversation-type tag on its own line.

## [0.3.9] - 2026-06-03

### Fixed
- **Outbound `scripts/send.js` was POSTing the old `MessageContent[]` array
  body, which the platform backend now rejects with HTTP 422.** The backend's current
  send-message contract takes a
  single `content` object plus a top-level `type` enum:

  ```
  { client_msg_id, type, content: {content_type, body, attachments}, parent_id? }
  ```

  v0.3.8 and earlier sent:

  ```
  { client_msg_id, content: [{type, body}], reply_to? }
  ```

  Rewrote `sendText` and `sendMediaMessage` to the new schema:
  - text and markdown → `type: 'AGENT_TEXT'`,
    `content: { content_type: 'text'|'markdown', body: { text }, attachments: [] }`
  - image and file → `type: 'IMAGE'|'FILE'`, `content.attachments` array
    with `{artifact_id, file_name, content_type, size_bytes}` (mediaId
    from the artifact-store upload IS the artifact_id; mediaId stays as the
    short-name in the bridge but maps onto attachments)
  - reply target field renamed `reply_to` → `parent_id` to match
    the backend's parent-id field

- **Inbound message content arrived empty in the C4 envelope** because
  the bridge read `msg.content.text`, but after spreading the
  get-message detail into `msg`, `msg.content` is the structured
  `{content_type, body, attachments}` object — the actual text is at
  `msg.content.body.text` (or, as a string shortcut, at
  `msg.message.content`). `formatInboundForC4` therefore got an empty
  string and Claude saw `said: ` with no body. Bridge now extracts text
  via:

  ```
  msg.content?.body?.text
    || (typeof msg.message?.content === 'string' ? msg.message.content : '')
    || (typeof msg.content === 'string' ? msg.content : '')
    || ''
  ```

  and pulls the media reference from `msg.content.attachments[0]`
  (`artifact_id` / `file_name`) instead of the legacy `media_id` /
  `filename` flat fields. Legacy fallbacks are kept so older payload
  shapes still parse.

- **`fetchRecentMessages` context lines** had the same blind spot; they
  now also read `m.content.body.text` before falling back to
  `typeof m.content === 'string' ? m.content : ''`.

## [0.3.8] - 2026-06-03

### Fixed
- **`forwardToC4` was calling `c4-receive.js` with positional args
  (`<channel> <endpoint> <body>`), which `c4-receive.js` now rejects with
  `Error: Unexpected argument: openmax`.** The comm-bridge interface
  switched to named flags (`--channel` / `--endpoint` / `--content` /
  `--json`) and zylos-telegram / zylos-lark already use the new form;
  zylos-openmax never followed. The breakage was masked until
  v0.3.7 because the case-sensitivity bug in `shouldHandleMessage` was
  dropping every inbound DM before it ever reached the C4 forward step.
  - Switched `forwardToC4` to the named-flag form
    (`--channel <slug> --endpoint <endpoint> --json --content <body>`).
  - `execFile` passes argv array directly, so `body` is forwarded
    verbatim with no shell escaping required.
  - `--json` matches what telegram/lark already do, paving the way for
    parsing structured rejection responses in a future change.

## [0.3.7] - 2026-06-03

### Fixed
- **DMs were misrouted into the group/thread branch of `shouldHandleMessage`
  because of a case mismatch.** the platform backend's HTTP API returns conversation
  type as an uppercase enum (`DM` / `GROUP` / `STRAT` / `BROADCAST` /
  `BRIDGE`), but
  `src/comm-bridge.js` and `src/lib/message.js` compared against the
  lowercase wire values `'dm'` / `'group'` / `'thread'`. As a result a real
  DM with `conv.type === "DM"` fell through to the group branch and was
  dropped by `groupPolicy: "allowlist"` with an empty `groups{}`, surfacing
  as `drop ...: group:allowlist (<conv> not in groups{})` in the bridge
  log even when the inbound message was a 1-on-1 DM with the owner.
  - `shouldHandleMessage` and the late `convType` recompute in
    `handleIncomingMessage` now both normalize `conv?.type` to lowercase
    before classification.
  - `formatInboundForC4` likewise lowercases before checking
    `VALID_TYPES`, so the C4 envelope tag (`[COCO DM]` / `[COCO GROUP]` /
    `[COCO THREAD]`) reflects the actual conversation type.

### Added
- **Log every inbound WS message frame** at the entry of
  `handleIncomingMessage`, before dedupe / fetch. Previously only the
  REST follow-up content fetch left a trace, which made it
  hard to see whether a WS push had actually arrived. New format:
  ```
  [ws] [<org-slug>] message frame: id=<id> conv=<conv_id> sender=<sender_id>
  ```
  Duplicate-suppressed frames now also log
  `[ws] [<org-slug>] msg=<id> duplicate, skipping` instead of silently
  returning, so a noisy retry loop is visible in the log instead of
  appearing as a missing push.

## [0.3.6] - 2026-06-03

### Fixed
- **`ws_url` was sticky across re-installs.** Both `hooks/configure.js`
  and `hooks/post-install.js` only auto-derived `ws_url` from the
  (possibly new) `bff_url` when the existing `config.server.ws_url` was
  empty. A previous install's `DEFAULT_CONFIG` seed
  (`ws://127.0.0.1:8080/ws`) therefore survived after the operator
  pointed `bff_url` at a real the platform backend, and the runtime kept trying to
  connect to localhost.
  - `configure.js` now re-derives `ws_url` from `bff_url` unconditionally
    when the operator did not supply `COCO_WS_URL`. Explicit
    `COCO_WS_URL` is still honored verbatim for the case where the messaging service
    is on a different host.
  - `post-install.js` Step 1 default now comes from the freshly entered
    `bff_url`, not from the stale `config.server.ws_url`. Operators can
    still override at the prompt.

## [0.3.5] - 2026-06-03

### Fixed
- **Frame watchdog killed healthy WebSocket connections at ~90s.**
  `src/lib/ws.js` only refreshed `lastFrameAt` inside the `'message'`
  event handler, which fires for data frames only. the messaging service sends
  WebSocket protocol-level **Ping** control frames every 30s, and the npm `ws`
  library auto-replies with Pong frames — but those control frames fire
  the `'ping'` / `'pong'` events, NOT `'message'`. So even on a perfectly
  healthy connection the watchdog saw "no frames received within the
  65 s window" at its third 30 s tick and called `ws.terminate()`,
  producing a misleading abnormal-close cycle (code 1006).
  - Subscribed `ws.on('ping')` and `ws.on('pong')` to also refresh
    `lastFrameAt`.
  - Added a single-line `[ws] ping received` debug trace so server-side
    Ping cadence is visible in `pm2 logs` (cheap — the server's default
    ping interval is 30 s).

## [0.3.4] - 2026-06-02

### Breaking
- **`COCO_ORG_IDS` (plural, comma-separated) replaced by `COCO_ORG_ID`
  (singular).** The non-interactive install path now binds exactly one
  (agent, org) pair per prepare run, matching the agent-manager SDK's
  channel-auth initialization payload shape 1:1.
  Operators that need a single runtime to serve multiple orgs run the
  prepare hook once per org_id; the hook is idempotent (existing
  `config.agent.api_key` and existing `org_id` blocks short-circuit), so
  re-running is safe. The interactive (`zylos add`) flow keeps its
  multi-org loop unchanged.

### Added
- **Channel-auth-aligned org metadata env vars** in the non-interactive
  install path. An operator with a channel-auth payload can
  map every field to env vars 1:1:
  - `COCO_ORG_NAME`        → payload `org_name`        → `orgs.<slug>.org_name`
  - `COCO_OWNER_MEMBER_ID` → payload `owner.member_id` → `orgs.<slug>.owner.member_id`
  - `COCO_OWNER_NAME`      → payload `owner.name`      → `orgs.<slug>.owner.name`
  - `COCO_SELF_NAME`       → payload `self.name`       → `orgs.<slug>.self.name`
  All four are optional; absent fields fall through to existing runtime
  defaults (`owner` auto-binds on first DM under `dmPolicy=owner`,
  `self.member_id` auto-fills from JWT claims on first WS connect,
  display names start empty).
- `seedOrg(orgId, opts)` refactor: takes an options object instead of a
  positional `memberId` arg so the five org-shape fields stay named.

### Mapping reference
`channel-auth initialization payload → env var`:

| payload                     | env var                |
|---|---|
| `server.bff_url`            | `COCO_BFF_URL`         |
| `server.ws_url`             | `COCO_WS_URL`          |
| `api_key`                   | `COCO_API_KEY`         |
| `org_id`                    | `COCO_ORG_ID`          |
| `org_name`                  | `COCO_ORG_NAME`        |
| `owner.member_id`           | `COCO_OWNER_MEMBER_ID` |
| `owner.name`                | `COCO_OWNER_NAME`      |
| `self.member_id`            | `COCO_MEMBER_ID`       |
| `self.name`                 | `COCO_SELF_NAME`       |

`identity_id` is **not** in the payload; the hook continues to require
`COCO_IDENTITY_ID` for the BYO path until the payload contract decides
whether to add it.

## [0.3.3] - 2026-06-02

### Fixed
- **BYO agent prompt never fires under `zylos add`.** The configure hook
  (`hooks/configure.js`) used to delegate to `hooks/post-install.js` via
  dynamic import. Because configure runs *before* the TTY-interactive
  post-install pass, post-install detected `process.stdin.isTTY === false`
  in that nested call and went down the env-driven non-interactive branch
  — which auto-registered the agent. By the time the real (TTY-interactive)
  post-install ran, `config.agent.api_key` was already set, so the idempotency
  guard short-circuited Step 2 and the v0.3.2 BYO prompt was never asked.
- The fix narrows `configure.js` to a single responsibility: read the stdin
  JSON, persist `COCO_BFF_URL` / `COCO_WS_URL` into `config.server.*`, exit.
  It no longer registers the agent, seeds orgs, or imports post-install.
  `zylos add`'s subsequent post-install invocation then runs in TTY mode
  with `config.server.*` pre-filled as defaults and prompts BYO + org_ids
  as designed in v0.3.2.

### Migration
- If you upgraded to v0.3.2 and the auto-register fired against your will,
  your `~/zylos/components/openmax/config.json` already holds the
  unintended `agent.identity_id` + `api_key`. Two ways to recover:
  1. Delete config.json and re-run `zylos add openmax`. The BYO
     prompt will fire correctly under v0.3.3+.
  2. Manually replace `config.agent.{identity_id, api_key}` with the values
     from your pre-provisioned agent, then set
     `orgs.<slug>.self.member_id` to the corresponding member_id.

## [0.3.2] - 2026-06-02

### Added
- **Bring-your-own (BYO) agent identity at install.** Step 2 of the install
  flow now asks three fields up front — `identity_id`, `api_key`,
  `member_id`. If all three are non-empty the install uses them verbatim
  and skips agent auto-registration entirely. Any blank field falls
  back to the existing auto-register flow.
  - **Why:** when an agent was pre-provisioned elsewhere (e.g. via
    an admin API), the operator already
    has these three IDs. Forcing a re-register would burn a second identity.
  - The provided `member_id` is applied to the **first** org_id entered in
    the loop (`orgs[first].self.member_id`), since a BYO member_id is by
    definition tied to one specific org. Subsequent orgs auto-fill their
    member_id from JWT claims at runtime as before.
  - Non-interactive (env-driven) path picks up `COCO_IDENTITY_ID`,
    `COCO_API_KEY`, `COCO_MEMBER_ID` with the same all-three-or-none gate.
  - Idempotency preserved: an existing `config.agent.api_key` still
    short-circuits the whole step.

### Changed
- `SKILL.md` `config.optional` adds the three BYO env vars (api_key marked
  `sensitive: true`).

## [0.3.1] - 2026-06-02

### Added
- **Verbose RPC logging.** `client.js` and `token.js` now print every
  outbound REST call as `[rpc] → METHOD url req: {...}` /
  `[rpc] ← METHOD url resp <status>: {...}`. Enabled by default in the test
  env; set `COCO_RPC_LOG=0` to silence (intended for production once Cloudflare
  Access plumbing is removed). 4xx/5xx responses log at `warn` level.

### Changed
- **Install seed: full default `orgs.<slug>` block.** Confirms the contract
  promised in v0.3.0 docs — when interactive install accepts an org_id, the
  written block now matches the layout operators are expected to edit
  manually:
  ```json
  {
    "enabled": true,
    "org_id":   "",
    "org_name": "",
    "owner": { "member_id": "", "name": "" },
    "self":  { "member_id": "", "name": "" },
    "access": {
      "dmPolicy":    "owner",
      "groupPolicy": "allowlist",
      "groups":      {}
    }
  }
  ```
  `dmAllowFrom` is no longer pre-seeded (runtime falls back to `[]` via the
  `access.dmAllowFrom || []` guard in `shouldHandleMessage`); `self.name`
  starts empty instead of `"Zylos"` so it doesn't leak a placeholder if the
  operator never edits it.
- `token.js` member_id write-back now seeds `self` as
  `{ member_id: '', name: '' }` (was `{ name: 'Zylos' }`) when the field
  is missing, matching the new install shape.

## [0.3.0] - 2026-06-02

### Breaking
- **register-agent contract aligned with the current platform backend.** Previously the
  install hook sent `{ username, display_name }` to the agent-register
  endpoint; the platform backend now rejects those fields (HTTP 422)
  and the body must be empty `{}`. Old install transcripts have been failing
  since the the platform backend auth refactor; this MR fixes the call.
- **Install prompt surface trimmed to the bare minimum.** Interactive install
  now asks only for `bff_url`, `ws_url`, then one or more `org_id`s in a
  loop. `username`, `display_name`, `member_id`, and per-org access policy
  are no longer asked at install time. `member_id` is auto-filled from JWT
  claims on the first agent-token exchange; access policy defaults to
  `dmPolicy=owner` + `groupPolicy=allowlist` and can be edited in
  config.json afterwards.
- **`config.required` schema for `zylos add`** trimmed from five fields to
  one required (`COCO_BFF_URL`) plus two optional (`COCO_WS_URL`,
  `COCO_ORG_IDS` comma-separated). The legacy env vars
  (`COCO_AGENT_TICKET`, `COCO_AGENT_NAME`, `COCO_ORG_ID`,
  `COCO_SELF_MEMBER_ID`) are no longer read.

### Added
- **Multi-org JWT routing across the entire REST surface.** Previously
  `client.js` resolved the bearer token via `getAccessToken()` with no
  `orgId`, so multi-org agents fell back to the single-enabled-org or
  `COCO_ORG_ID` env var heuristic and could end up calling the platform backend with the
  wrong org's JWT. New `getForOrg / postForOrg / patchForOrg / putForOrg /
  delForOrg` variants thread `orgId` straight through `doRequest` into
  `getAccessToken(orgId)`. `kbClient(orgId)` and `asClient(orgId)` also pass
  the org down, so every call from the per-org WS handlers, the CLIs, and
  the comm-bridge sync sweep uses that org's cached JWT.
- **JWT claim auto-fill for `self.member_id`.** When `token.exchange` returns
  an org-scoped JWT, the `member_id` claim is decoded and written back into
  `config.orgs[slug].self.member_id` if that field was empty. This lets
  interactive install stay one-shot and lets first-time agents respond to
  `@mentions` from the very first message after their JWT is minted.
- **Inflight Promise dedup** in `token.js` (per cache key: exchange / refresh
  / per-org). Concurrent boot of N orgs no longer fans out N parallel
  token-exchange calls; the second-through-Nth caller awaits the
  first's Promise.
- **Identity-only JWT support** (token exchange with an empty body) — needed
  before an agent is in any org, e.g. to create an organization.
  `exchange('')` and `getAccessToken('')` mint and cache an identity-only
  JWT at `runtime/tokens/_identity.json`.
- **Bootstrap pre-mint.** `comm-bridge.js` now eagerly calls
  `getAccessToken(org_id)` for every enabled org before the first WS
  handshake, so `self.member_id` write-back lands before any inbound message
  hits the self-echo / @-mention filter. Failures are non-fatal — the WS
  urlProvider retries through the usual backoff loop.
- **Structured bootstrap logs** with `[install] / [bootstrap] / [token] /
  [ticket] / [ws]` prefixes; visible via `pm2 logs zylos-openmax`.

### Changed
- Registration failure during install is now a **hard failure** (exit 1,
  config.json not written). Old behavior was to print a warning and let the
  operator retry by editing config.json — that left half-bootstrapped
  configs on disk.
- `token.invalidate()` distinguishes "clear all" (no arg) from "clear this
  org" (explicit org id, `''` for identity-only).

### Temporary — remove before production
- **`src/lib/cf-access.js`** hard-codes a `CF-Access-Client-Id` /
  `CF-Access-Client-Secret` service-token pair for a test environment. Every
  outbound REST call (`client.js`, `token.js`, install hook fetch) and the
  WebSocket handshake (`ws.js`) spread `cfAccessHeaders()`. Production
  release MUST delete `cf-access.js` and the four import/spread sites it's
  referenced from.

## [0.2.5] - 2026-06-02

### Added
- `SKILL.md` frontmatter now declares the full lifecycle (modeled after
  `zylos-lark`), so `zylos add openmax` drives the install
  end-to-end instead of stopping after download + register:
  - `type: communication`
  - `lifecycle.npm: true` → triggers `npm install --omit=dev`
  - `lifecycle.service.{type, name, entry}` → registers
    `pm2 zylos-openmax` pointing at `src/comm-bridge.js`
  - `lifecycle.hooks.{post-install, post-upgrade, configure}` → wires
    the three hooks already in `hooks/`
  - `lifecycle.preserve: [config.json, logs/, runtime/]` → upgrade-safe
    fields
  - `lifecycle.data_dir` → declares the data root path explicitly
  - `upgrade.{repo, branch}` → the source repo
    on `main`
  - `config.required` → five fields (`COCO_BFF_URL`, `COCO_AGENT_TICKET`
    sensitive, `COCO_AGENT_NAME`, `COCO_ORG_ID`, `COCO_SELF_MEMBER_ID`)
    that `zylos add` will prompt the operator for.

- New `hooks/configure.js` — receives the prompted values as stdin JSON
  from `zylos add`, copies them into `process.env`, then delegates to
  `hooks/post-install.js`. This avoids reintroducing a `.env` round-trip
  (the canonical store remains `config.json`) while still letting the
  install flow drive the env-driven non-interactive bootstrap path that
  was added in v0.2.0.

### Behaviour after this version

```
zylos add openmax --branch main
  → download from the source repo
  → npm install --omit=dev
  → prompt operator for 5 config fields
  → run hooks/configure.js (writes config.json via post-install)
  → run hooks/post-install.js again (idempotent no-op — api_key already
    set so registration is skipped)
  → start pm2 zylos-openmax
```

## [0.2.4] - 2026-06-02

### Removed
- `agent.client_id` — generated by post-install as UUIDv4 but never read by
  the runtime. Dropped from `DEFAULT_CONFIG`, dropped from post-install
  generation, and stripped from existing configs (top-level and
  `agent.client_id`) by `hooks/post-upgrade.js`. Cleanup-only — no
  functional impact since the field was dead.
- `server.platform` — same story (never read by runtime). Dropped from
  `DEFAULT_CONFIG`. `hooks/post-upgrade.js` strips it from both
  `comm.platform` (legacy v0.3 location) and `server.platform`
  (intermediate v0.4 migrations).

### Changed
- `server.reconnect_max_delay` and `server.heartbeat_interval` are no
  longer in `DEFAULT_CONFIG`. Defaults are now hardcoded as constants in
  `src/comm-bridge.js`:
  - `DEFAULT_WS_RECONNECT_MAX_MS = 30_000`
  - `DEFAULT_WS_HEARTBEAT_MS     = 30_000`

  Behavior: `config.server.{reconnect_max_delay, heartbeat_interval}` are
  still honoured if set, but the `server` block can now drop down to just
  `{bff_url, ws_url}`. Existing configs that include the knobs continue
  to work — values present in config still take precedence over the
  hardcoded defaults.

## [0.2.3] - 2026-06-02

### Changed
- `message.context_messages` and `message.dedup_ttl` are no longer part of
  `DEFAULT_CONFIG`. Defaults are now hardcoded as constants in
  `src/comm-bridge.js`:
  - `DEFAULT_CONTEXT_MESSAGES = 5` (was 10; aligned with zylos-lark's
    `DEFAULT_HISTORY_LIMIT`)
  - `DEFAULT_DEDUP_TTL_MS = 5 * 60 * 1000` (unchanged; matches lark's
    `MESSAGE_DEDUP_TTL_MS`)

  Behavior: `config.message.context_messages` / `config.message.dedup_ttl`
  are still honoured if set, but the `message` block can now be **omitted
  entirely** from `config.json`. Existing configs that include the block
  continue to work — values present in config still take precedence over
  the hardcoded defaults.

## [0.2.2] - 2026-06-02

### Added
- **Reconnect catch-up**: `comm-bridge.js` now invokes the platform sync endpoint
  after every successful WS open, pulling any conversation events
  (`{conversation_id, message_id, seq}`) with `seq > sessionRef.last_seq`
  and dispatching them through the normal message handler. Each event
  passes through the existing message dedupe, so a message that arrives
  via both WS and sync is processed once. First-ever connect with
  `last_seq=0` is a no-op. The sync sweep is bounded to 2000 events per
  open and paged at 100; further backlog is pulled on the next reconnect
  (or via the `comm.sync` CLI). Per-org `_syncInFlight` guard prevents
  overlapping sweeps from a rapid reconnect storm.

### Changed
- On WS close code `4003` (session expired), `last_seq` is now **preserved**
  (only the token cache is invalidated). Previous behavior wiped the
  org session entirely, defeating sync catch-up after a session expiry.

## [0.1.0] - 2026-05-19

### Added

- Project structure and directory layout
- Communication module: `comm-bridge.js` (WebSocket to C4 bridge) skeleton
- Service CLIs: `cli/{tm,kb,as,comm,core}.js` skeletons (stateless, JSON in/out)
- Skill layer: `SKILL.md` (L1+L2) + `references/*-operations.md` (L3 on demand)
- Shared infrastructure: `lib/{client,config,ws,message,media}.js`
- Design document `DESIGN.md` v0.2
