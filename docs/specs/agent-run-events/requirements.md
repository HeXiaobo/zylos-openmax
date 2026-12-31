# 运行事件上报（agent run events）

状态：定稿（能力声明方式待确认）
Spec ID：`SPEC-agent-run-events`

## 1. 背景与目标

今天插件用过渡版 `agent_activity` 帧报告 Agent 的进度：经 WebSocket 发出、发不出去就丢（`src/lib/activity/emitter.js` 头部注释），平台不存、不回放，`run_id` 由插件自己生成（`r_` + 8 位十六进制）。用户刷新页面或断线后看不到正在进行的运行。

平台新增「运行」：用户给 Agent 发消息时，平台在发送事务里为这个 Agent 建一次运行并分配 `run_id`（UUID）；Agent 经 REST 按序上报 AG-UI 1.0 事件，平台存下来、推给能读这个会话的人，断线后客户端能补回。本规格是插件一侧：

- 向平台声明支持运行事件；
- 处理一条消息时向平台取这次运行的 `run_id`；续段向平台申请新运行；
- 把工具步骤和收尾转成 AG-UI 事件，按连续的 `run_seq` 可靠上报（按运行确认、暂缓的重发、断线和重启后续传）；
- 回复消息带 `metadata.run_id`；
- 平台没开这项能力时，照旧走 `agent_activity`（运行时探测）。

## 2. 平台接口（cws-core 对外，Agent 身份）

| 接口 | 用途 |
| --- | --- |
| `PUT /api/v1/agent-runs/capability` `{protocol_version:"1.0"}` | 声明支持运行事件，有效 24 小时；平台没开时回 404 |
| `POST /api/v1/agent-runs` `{conversation_id, trigger_message_id}` | 取平台为这条消息、这个 Agent 建的运行：`{run_id, created:false}`；没有回 404 |
| `POST /api/v1/agent-runs` `{conversation_id, client_run_key}` | 续段：新建运行，`{run_id, created:true}`。`client_run_key` 必填，是插件为这次续段生成的随机 UUID；同一个键再次请求回原来的运行 `{run_id, created:false}`，不新建；同一个键换了会话回 422；没有有效声明时回 409（`run_capability_not_declared`） |
| `POST /api/v1/agent-events` `{events:[{run_id, run_seq, event}]}` | 上报，回 202 `{acked:{<run_id>:N}, rejected:[{run_id, run_seq, reason}]}` |

平台没开这项能力时，以上四个接口都回 404（上报整批回 404，什么都不落库）。正常情况下上报接口不会整批回 404（运行不属于这个 Agent 是按事件拒收）。

上报规则（平台判定）：每个运行只接连续的前缀。`run_seq ≤ N` 算已确认；`= N+1` 合规就收、不合规平台写 `RUN_ERROR`（`code: "event_rejected"`）收尾；`> N+1` 暂缓（不确认也不拒收，之后重发）；运行收尾后拒收（`run_closed`）。不认识的 `event.type`、重复的 `RUN_STARTED`，平台照常落库推送，不收尾（插件仍只发下面 5 种）。一批最多 200 个事件、50 个运行、1 MiB；单个事件（含包装）不超过 4 KiB。第一步只收 5 种事件：`RUN_STARTED`（只能是 `run_seq = 1`）、`TOOL_CALL_START`、`TOOL_CALL_END`、`RUN_FINISHED`、`RUN_ERROR`。平台在运行排队或进行中 30 分钟没有新事件时代发 `RUN_ERROR`（`code: "agent_unresponsive"`）。

以上以平台发布的接口为准；平台改了形状，本规格跟着改。

## 3. 验收标准

- **AC-1**：WebSocket 每次连上（每个组织），以及之后每 12 小时，插件调一次能力声明。插件记下最近一次成功声明的过期时间（发请求时的本机时间 + 24 小时），持久化，插件重启后恢复；过期时间未到 ⇒ 这个组织是「运行事件模式」，否则用 `agent_activity`（今天的行为）。声明 2xx ⇒ 更新过期时间；404 ⇒ 清掉过期时间；其他错误 ⇒ 按退避重试，过期时间不动。插件重启后、声明请求还没回来时收到或补拉到的消息，按持久化的过期时间判定模式。`activity.enabled` 关时不声明，什么都不上报（今天的行为）。
- **AC-2**：运行事件模式下，插件为一条消息登记运行时（今天 `shouldRegisterRun` 为真的那些，加上平台可能建了运行的消息，例如 smart 模式下只被话题点名、没有 @ 的），用这条消息**本身**的 `id`，和平台建运行的会话（一般是消息的 `conversation_id`；消息同时开了话题时是话题 id）调 `POST /api/v1/agent-runs` 取 `run_id`，记到本地运行上（本地运行 id 和标记 `[OM-RUN r_xxxxxxxx]` 不变）。取 `run_id` 不阻塞消息投递。
- **AC-3**：取 `run_id` 回 404 时（例如卡片回答、平台不建运行的输入），插件用续段接口为它新建一个运行。每次续段申请新生成一个 `client_run_key`（随机 UUID），发请求前写进运行文件，重试同一次申请（包括插件重启后）原样带上。取号持久化在运行文件里，网络错误、超时、5xx、429 和上报一样按退避一直重试，插件重启、WebSocket 重连后接着取。续段回 409 ⇒ 清掉过期时间、立即重新声明，成功后用同一个键重试。只在续段 422、重新声明不成功、平台已关、运行超过 24 小时时放弃：这次运行不上报。取到号之前发出的回复不带 `metadata.run_id`。
- **AC-4**：续段运行只在它第一次要显示时（出了保留期、确定不丢弃）才向平台申请；在保留期内被丢弃的续段不申请。
- **AC-5**：平台可能为插件建了运行（按平台建运行的规则判：单聊；群里 @ 了这个 Agent，含 @all_agents；或消息点名了这个 Agent），但插件自己不处理的消息（群放行规则丢弃——不在 allowlist、群 disabled、发送者不在 `allowFrom`、没点名，欠费拦截、找不到会话组、读不了、改投到别处、投递到 C4 失败），在运行事件模式下要先按触发消息查一次，查到就给平台那次运行上报收尾（「可能建了运行」不看插件自己的放行结果）。收尾用的事件：C4 投递失败报 `RUN_ERROR`（`code: "delivery_failed"`），其余报 `RUN_FINISHED`。重复投递（去重、seq 跳过）不动平台的运行。
- **AC-6**：步骤和收尾按第 4 节映射成 AG-UI 事件，每个运行从 `run_seq = 1` 起连续编号，编号和待发队列持久化在运行文件里。
- **AC-7**：上报按运行确认：`≤ acked` 的从待发队列删掉；被拒的删掉并记日志；其余（暂缓的）留着，等前面的确认后重发。网络错误、5xx、429 退避重试（429 按 `Retry-After`）；插件重启、WebSocket 重连后续传未确认的事件。上报整批回 404 ⇒ 平台已关这项能力：清掉这个组织所有运行的待发队列、不再重发，并立即重新调一次能力声明；已经开始的运行本地照常结束，不再上报，也不中途改发 `agent_activity`。
- **AC-8**：收尾前，还没结束的工具步骤先各补一个 `TOOL_CALL_END`，再发收尾事件。一次运行只发一个收尾。
- **AC-9**：回复消息（文本各分段、媒体、附件、`[CARD]`、`[STRUCTURED]`、`comm.send`）在选中的运行有平台 `run_id`、且回复会话就是这次运行所在的会话时带 `metadata.run_id`，和调用方给的 `metadata` 合并；`metadata.run_id` 不参与重发用的内容哈希（同一条回复重发时 `client_msg_id` 不变）。平台会核对 `metadata.run_id`，不属于这个 Agent 和会话的会被去掉，消息照常发出。
- **AC-10**：运行事件模式下，回复选运行（`selectRun`）不再依赖 `agent_activity` 探测打开的组织门（`active.gate`）。
- **AC-11**：运行事件模式下不发 `agent_activity` 帧；`agent_activity` 模式下不调运行接口。两种模式下，回复照旧带 `agent_run` 摘要（今天的行为不变）。
- **AC-12**：收到 `agent_event` 帧不打「unknown frame type」警告（平台不推给 Agent，防的是以后）。

## 4. 非目标

- 逐字输出、工具参数和结果、子 Agent、按运行停止。
- 原始工具名：`toolCallName` 用今天已经离开本机的分类名（`classify.js` 的 category），不新增发出原始工具名（见 design 4.1）。
- Codex 的 yielded exec（`resumes_cell`）步骤配对：今天两种模式都有的缺口，另开问题处理；本规格里靠 AC-8 在收尾时补结束。
- 移除 `agent_activity`：平台和插件都升级完以后另定。

## 5. 约束

- Node ≥ 20、只依赖 `ws`；测试用 `node --test`。
- 不改 zylos-core。
- 运行文件仍然保留（`skills-used.js` 等也在读）。
