# 运行事件上报 — 设计

Spec ID：`SPEC-agent-run-events` · 基线 `6210c45`（v2.47.0）。行号是这个版本的；`act/` 指 `src/lib/activity/`。

## 1. 模式（AC-1、AC-11）

- 每个组织一个模式：`events`（运行事件）或 `activity`（今天的 `agent_activity`）。模式不单独记，由这个组织**最近一次成功声明的过期时间** `capability_expires_at` 算出：`now < capability_expires_at` ⇒ `events`，否则 `activity`。这样模式跟平台是否会建运行保持一致（平台只给声明未过期的 Agent 建运行）。
- `capability_expires_at` = 发出那次声明请求时的本机时间 + 24 小时（不会晚于平台记下的过期时间，本机时钟偏差两边抵消）。记在 `act/index.js` 的组织状态里，并写进 `runs/active.json`（`send.js` 在另一个进程里也要知道，见第 6 节）；插件重启时从文件恢复。所以重启后 `/sync` 补拉（`comm-bridge.js:2854`、`:2983`）和声明请求并发、或声明暂时失败时，补到的消息仍按平台的实际状态登记运行，不会出现平台建了运行却没人上报、30 分钟后在已回复的消息上报失联。
- 声明：`comm-bridge.js` 的 `onOpen`（`:2900` 起，和 online-report、reported-policy 同一处）调 `PUT /api/v1/agent-runs/capability`，用已有的 `client.putForOrg`（`client.js:469`），`quietStatuses: [404]`。2xx ⇒ 更新 `capability_expires_at`；404 ⇒ 清掉它（立即 `activity`）；其他 ⇒ 退避重试（1、2、4…最长 5 分钟），`capability_expires_at` 不动，过期后自然切到 `activity`。之后每 12 小时续一次（定时器随 WsClient 关闭清掉）。
- 续段回 409（`run_capability_not_declared`，平台认为声明已失效）⇒ 清掉 `capability_expires_at` 并立即重新声明；声明 2xx 后用同一个 `client_run_key` 重试这次续段，否则这次运行不上报（第 2 节）。
- 模式变了（例如平台关了开关，续期回 404，或上报整批回 404，见第 4.3 节）：新登记的运行用新模式；已经开始的运行按它开始时的模式走完。
- `activity.enabled` 关 ⇒ 不声明（`act/index.js:172-184` 的空实现，今天的行为）。

## 2. 取 `run_id`（AC-2、AC-3、AC-5）

- 位置：`comm-bridge.js:1612-1621` 登记本地运行之后。`events` 模式下，`registerRun` 返回的本地运行上起一个**异步**的取号任务，不 `await`（这里可能在单聊顺序锁里，`/sync` 补拉也是逐条 `await` 的）：
  - 请求体：`trigger_message_id` 用 `msg.id`（消息本身的，不是卡片回执的 `cardMessageId`）；`conversation_id` 用平台建运行的会话——这条消息同时开了话题（「发成话题」的根消息，`startedTopicOf(msg)` 非空，`interaction-receipt.js:83-96`：帧上的 `topic_conversation_id`，`/sync` 补到的取 `posted_as_topic` + `topic.subconversation_id`）⇒ 用**话题 id**（平台把这种运行挂在话题上，带父会话 id 查不到）；否则用 `msg.conversation_id`。不用改投后的 `replyConvId`。
  - 取到的运行所在的会话记成 `backend_run_conversation_id`（查号用的会话，或续段请求里的会话）。平台按回复所在的会话核对 `metadata.run_id`，所以回复只在回复会话等于它时才带（第 5 节）；发成话题的根消息，回复目标本来就是这个话题（`resolveReplyTarget`），两者一致。
  - 200 ⇒ 本地运行上记 `backend_run_id`（写进运行文件，`run-store.js` 只序列化不带 `_` 的键）。
  - 404 ⇒ 用续段接口新建（请求体的会话用本地运行的 `conversationId`，也就是回复要去的会话），记 `backend_run_id`。
  - 续段请求的 `client_run_key`：本地运行上第一次申请续段时用 `crypto.randomUUID()` 生成，存进运行文件（键 `client_run_key`），**先落盘再发请求**；同一个本地运行之后的重试（包括插件重启后续做）都用这个值。平台按（组织、Agent、键）判重，所以回包丢了（超时、5xx、断连）重试不会多建运行。
  - 取号是**持久化的待办**，和上报器一样可靠：发请求前在运行文件里记 `backend_run_pending`（续段连同 `client_run_key` 一起先落盘）；网络错误、超时、5xx、429 ⇒ 和上报器同样退避（1 s 起翻倍，最长 60 s；429 读 `Retry-After`），一直重试；插件重启、WebSocket 重连后接着取（查号是只读的，续段有幂等键，两种都可以重试）。
  - 只在这些情况放弃，本地运行标 `backend_run_failed`、之后不上报：续段回 422（插件的 bug，记错误）；续段回 409 后重新声明仍不成功（第 1 节）；平台已关（声明回 404，或上报整批 404，第 4.3 节）；运行文件超过 24 小时（同第 4.1 节最后一行）。
  - 回复不等取号：取到号之前发出的回复不带 `metadata.run_id`（第 5 节）。
- 取号完成前产生的事件照常进待发队列（第 4 节），只是不发；取到后开始发。
- **本地 id 不换**：标记 `[OM-RUN r_xxxxxxxx]`、`MARKER_RE`、`RUN_ID_RE`、`RUN_FILE_RE` 都按 `r_` 格式写死（`marker.js:31-54`、`constants.js:49`、`run-store.js:25`），换成 UUID 要改一串地方；平台的 id 只作为运行上的一个字段。
- **登记条件**（`events` 模式）：今天 `shouldRegisterRun`（单聊，或 `decision.mentioned`）为假、但「平台可能建了运行」（下面的判断函数）为真的消息，也登记本地运行。典型是 smart 模式下只被话题点名（`addressed_member_ids` 含自己）、没有显式 @ 的消息：`decideGroupAccess` 只在 `mention` 模式把点名算进 `mentioned`（`group-access.js:72`），smart 模式照常转给 C4 但不登记运行（`comm-bridge.js:1612-1625` 的 `noteUnregisteredInput`），平台那次运行就没人查也没人收尾，最后出现假的失联。登记后它和别的运行一样走完，Agent 不回复就以 `no_reply` 发 `RUN_FINISHED`。`activity` 模式不变。
- **不处理的消息**（AC-5）：今天这些路径不登记运行（`comm-bridge.js:1223-1245` 策略丢弃、`:1255-1270` 欠费、`:1386-1400` 没有会话组、读不了、`:1481,1610` 改投、`:1655` C4 失败）。`events` 模式下，这些路径对**平台可能建了运行的消息**取一次 `run_id`，取到就上报一个收尾（C4 失败 `RUN_ERROR` `delivery_failed`，其余 `RUN_FINISHED`），`run_seq = 1`，走同一个上报器（取号和上报都是第 2 节、第 4 节的持久化、退避通道）。取不到（404）就什么都不做。
  - 「平台可能建了运行」按平台建运行的规则判，**不看插件自己的放行结果**：新加一个判断函数（一处），从消息本身算——单聊且发送者不是自己；群里结构化 @ 了自己（`self-mention.js`，含 @all_agents 展开）；或 `addressed_member_ids` 含自己。同时返回查号用的会话（发成话题的根消息用话题 id，见上）。登记条件和不处理的路径共用这一个函数。不能用 `shouldRegisterRun`：它看的是 `decision.mentioned`，被丢弃的决定里没有这个字段（`group-access.js:58-90`）。拿不准时宁可查一次，404 没有代价。
  - 覆盖 `decideGroupAccess` 的每种丢弃（群不在 allowlist、群 disabled、发送者不在 `allowFrom`、`mention` 模式没点名，`group-access.js:50-90`），以及转投消息（`comm-bridge.js:1481,1610`）。
  - 「发成话题」的根消息平台照建，运行挂在话题上（单聊里发成话题、群里 @ 自己并发成话题都算），判断函数按上面的规则判、查号用话题 id。去重 / seq 跳过的重复投递不处理。

## 3. 续段（AC-4）

- `spawnContinuation`（`act/index.js:322-343`）是同步的，且续段可能在保留期（`CONTINUATION_HOLD_MS` 60 秒）内被丢弃不显示（`attribution.js:424`、`session-events.js:~310`、`emitter.js:333-340`）。
- 做法：续段建出来时不申请；上报器收到这个续段的第一个「要发出去」的调用时（保留期结束、`unsent` / `pushEvent` 真正放行那一刻，和今天 emitter 发第一帧的时机相同）才调续段接口（带 `client_run_key`，生成和重试同第 2 节），取到 `backend_run_id` 后发。被丢弃的续段从未申请，平台上没有它。

## 4. 上报器（AC-6、AC-7、AC-8）

新模块 `act/run-reporter.js`，实现 attribution / session-events 今天调用 emitter 的同一组接口（`hold`、`discard`、`unsent`、`pushEvent`、`setState`、`finish` 等，接入点 `act/index.js:363`），按运行的模式选 emitter 或上报器。**不复用 emitter 的内部**：它的序号每帧加一（含心跳和丢掉的帧，`emitter.js:118`）、500 ms 合并会让结束替换未发出的开始（`:300-307`）、待发队列满了静默丢、收尾时丢掉剩下的（`:148-152`），都和「连续前缀、按运行确认」不兼容。

### 4.1 映射

| 本地 | AG-UI 事件 |
| --- | --- |
| 运行开始（第一次离开 `queued`，即进入 `thinking` 或第一个工具步骤；插件的状态是 `created` → `queued` → `thinking` / 工具，`act/index.js:334,615,670`，没有 `running`；`queued` 不发事件） | `RUN_STARTED` `{threadId: 平台运行的会话, runId: backend_run_id}`，只在 `run_seq = 1` 时发；第一件事就是收尾的，不发 `RUN_STARTED` |
| 步骤开始 | `TOOL_CALL_START` `{toolCallId: 本地步骤 id e<n>, toolCallName: 分类名}` |
| 步骤结束 | `TOOL_CALL_END` `{toolCallId}`；没有对应开始的不发 |
| 收尾 done（含 `no_reply`） | `RUN_FINISHED` `{threadId, runId}` |
| 收尾 failed（`interrupted`、`runtime_restarted`） | `RUN_ERROR` `{message: 简短英文说明, code: end_reason}` |
| 插件重启时还在 `created` 的运行（重启前没确认投递到 C4，结果不明） | 只查号：查到报 `RUN_ERROR` `{code: "delivery_failed"}`；404 不建续段 |
| 插件重启时还没申请平台运行的续段（没有 `client_run_key`） | 丢弃，不申请、不发事件 |
| 插件重启时的其余遗留运行（`closeLeftoverRun`） | 本地按 done 收尾，发 `RUN_FINISHED` |
| 超过 24 小时的遗留运行（今天本地关、不发帧，`index.js:553-567`） | 发收尾；平台多半已失联收尾，回 `run_closed`，按被拒处理 |

- `toolCallId` 用本地步骤 id（`e<n>`，持久化在运行文件里，插件重启后还在），不用提供方的 call id（有的行里没有）。
- 收尾前，还开着的步骤各补一个 `TOOL_CALL_END`（AC-8）。
- 单个事件超 4 KiB 的可能性：只有 `RUN_ERROR.message` 是自由文本，截到 512 字节。

### 4.2 编号和待发队列

- 每个运行：`next_seq`（从 1 起）、`acked`（平台确认水位）、`outbox`（未确认的 `{run_seq, event}`，按序）。三者写进运行文件（新键，不带 `_`），每次变化落盘（已有的 `store.writeRun`）。
- 事件一产生就分配 `run_seq`、进 `outbox`、落盘，然后触发发送。

### 4.3 发送

- 每个组织一个发送循环：凑批（最多等 300 ms，最多 200 个事件、50 个运行、约 900 KiB），`postForOrg(orgId, '/agent-events', body, {timeoutMs: 10000})`。
- 每个运行只发 `outbox` 里**从 `acked + 1` 起连续的**事件；没有 `backend_run_id` 的运行不发。
- 回包：
  - `acked[run_id] = N` ⇒ 删掉 `outbox` 里 `≤ N` 的，更新 `acked`；
  - `rejected` ⇒ 删掉那些事件，记日志。`run_closed` / `event_rejected` ⇒ 这次运行在平台已收尾，清空它的 `outbox`，之后的事件不再发；`run_not_found` 同样处理；
  - 其余留在 `outbox` 的（暂缓）⇒ 下一批再发。
- 整批回 404 ⇒ 平台已关这项能力（正常情况下不会整批 404）：清掉这个组织所有运行的 `outbox`、不再重发，并立即重新调一次能力声明（回 404 ⇒ 组织切到 `activity`，见第 1 节）。已经开始的运行本地照常结束，只是不再上报，不中途改发 `agent_activity`。不保留到平台重新开启：平台关闭期间不收尾运行，重新开启后会把这些运行按失联收尾，旧事件已经没有用。
- 失败：网络错误、5xx、429 ⇒ 退避（1 s 起翻倍，最长 60 s；429 读 `Retry-After`）；401 由客户端现有的刷新处理；400 / 422（批不合规）⇒ 记错误，把这一批拆成单个运行重发一次，仍失败就丢掉这些运行的 `outbox`（插件的 bug，不无限重试）。
- 续传：插件启动、WebSocket 重连时，扫有 `outbox` 的运行文件继续发。运行文件超过 24 小时的照第 4.1 节最后一行处理。
- 本地运行结束后，运行文件保留到 `outbox` 清空。

## 5. 回复（AC-9、AC-10）

- `selectRun`（`act/reply.js:97-124`）今天只选 `active.gate[org] == 'open'` 的运行，而门只由 `agent_activity` 探测打开（`emitter.js:200-204,350-356`）。`selectRun` 按每个运行登记时定下的 `reporting_mode`（写在运行文件里）判断：`events` 模式的运行不看门，`activity` 模式的运行照旧看门。
- `planReplyMetadata` 返回里加 `backendRunId`（来自运行文件）；回复要去的会话不等于运行文件里的 `backend_run_conversation_id` 时不加（平台按回复所在会话核对，不符会去掉；插件自己先不加，免得依赖平台兜底）。
- 加 `metadata.run_id` 的地方：`scripts/send.js` 文本分段 `:154`、媒体 `:224`、附件 `:289`；`reply.js` `attachRunMetadata`（`:247-275`，给 `comm.send` / `[STRUCTURED]`）；`[CARD]` 的 `attachRunToCardRequest`（`:305-318`）——卡片请求接口收不收 `metadata` 先核实，不收就不加，写进 PR。和调用方的 `metadata` 合并，调用方已经给了 `run_id` 的不覆盖。
- `semanticBodyHash`（`reply.js:283-293`）在加 `run_id` **之前**算，或者把 `metadata.run_id` 和 `agent_run` 一起剔掉，保证重发时 `client_msg_id` 不变。422 退回（`:328-353`）照旧只剔 `agent_run`。
- 多段回复：每一段都带同一个 `run_id`。第一段发出后运行可能就收尾了（`send.js:168-170` 第一段后认领变成 delivered），后面的段仍然带 `run_id`；平台不校验，界面按 `run_id` 关联。
- `noRun: true` 的发送什么都不加（今天的行为）。

## 6. 跨进程

- `send.js` 和 `comm.js` 在另一个进程里，读 `runs/active.json` 和运行文件。能力过期时间（每个组织，模式由它算出）写进 `active.json`，`backend_run_id` 写进运行文件，两者都是今天已有的文件加字段。
- 上报只在 comm-bridge 进程里做。

## 7. 其他

- `comm-bridge.js:2220` 忽略列表加 `agent_event`（AC-12）。
- 不改 zylos-core：多会话路径的工具行已带 `tool_use_id` / `call_id`（core 的 hook-activity、sanitizer、importer），本规格用本地步骤 id，不依赖它们。
- CHANGELOG `[Unreleased]`：一句话说明「平台支持时，Agent 进度改为可靠上报，刷新和断线后能补回；不支持时照旧」。

## 8. 测试

`node --test`，测试放在源码旁边。每条都要在被测逻辑去掉后会失败。

- 模式判定：按持久化的 `capability_expires_at` 算（含插件重启后、声明请求还没回来时补拉到的消息按 `events` 登记）；200 更新、404 清掉、500 后重试且不动过期时间、到期切 `activity`；续期；续段 409 后清掉并重新声明、成功后用同一个键重试；模式切换时已开始的运行不受影响（AC-1、AC-3）。
- 取号：用消息本身的 id 和平台建运行的会话（含改投、卡片回执、发成话题的根消息——帧上的 `topic_conversation_id` 和 `/sync` 补到的 `posted_as_topic` 两种形状都用话题 id）、404 走续段、续段带 `client_run_key` 且重试（含超时后、插件重启后）用同一个键；取号持久化，失败按退避一直重试、插件重启后接着取，只在第 2 节列的情况放弃；不阻塞投递（AC-2、AC-3）。
- 续段：保留期内丢弃不申请；放行时申请（AC-4）。
- 登记条件：`events` 模式下 smart 模式只被点名（`addressed_member_ids`）没有 @ 的消息登记运行并走完；`activity` 模式不变。
- 不处理的消息：每条路径上报对应收尾，含 `decideGroupAccess` 的每种丢弃和转投；「平台可能建了运行」的判断覆盖单聊、@ 自己、@all_agents、`addressed_member_ids`，群里没 @ 也没点名的不查；重复投递不动（AC-5）。
- 上报器：映射表每一行（`RUN_STARTED` 在第一次离开 `queued` 时发，`queued` 不发）；连续编号持久化；部分确认、暂缓重发、被拒清空、`run_closed` 后停发；插件重启后续传；429 读 `Retry-After`；整批 404 后清空这个组织的 `outbox`、不再重发并重新声明能力；收尾前补 `TOOL_CALL_END`（AC-6～AC-8）。用假客户端模拟平台的五条判定。
- 回复：各发送路径带 `metadata.run_id`、回复会话和运行会话不同时不带、哈希不变、多段都带、`events` 模式下不看门（AC-9、AC-10）。
- 互斥：`events` 模式不发 `agent_activity`，`activity` 模式不调运行接口（AC-11）。
- 帧：`agent_event` 不警告（AC-12）。
- 真实平台上的验收要等平台接口上测试环境，由维护方在测试环境做，不用任何线上实例。
