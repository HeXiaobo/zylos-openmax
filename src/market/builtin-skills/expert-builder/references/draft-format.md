# 模板草稿格式

草稿文件是一个 JSON 对象，只能有下面这些顶层字段：

| 字段 | 说明 |
|---|---|
| `template_id` | 与 `manifest.id` 相同 |
| `name` | 与 `manifest.role.name` 相同 |
| `suggested_skills` | 建议技能 `[{slug, name, reason}]`，来自市场搜索（`scripts/search_skills.py`），建议 6–10 个 |
| `manifest` | 提交给市场的模板内容，见下 |
| `publish_extras` | 只有 `avatar` |

提交时只提交 `manifest`（自检脚本用 `--write-manifest` 导出；语言块 `manifest.i18n` 随 manifest 一起提交）。分类不写进草稿（本技能不选分类，见 submit.md「分类」）。`publish_extras.avatar` 在预检和提交时作为 `iconPreset` 传给市场，并用于预览。

## manifest 字段（市场 schema_version 1，严格校验）

- 未知字段、`null`、小数、重复键都会被拒；所有字符串不能为空，不能含 tab、CR、零宽等字符。
- 指令类字段（`role.*`、`sop`、`triggers[].prompt`、`starter_tasks[].prompt`）不能含 `{{`：聘用设置不会被代入指令，用文字描述即可，例如「按聘用时填的店铺名称」。
- 注入预算：角色名、人设、指令、职责、边界合计约 2000 token 以内（中文约 2500 字）。超出时把细节移到 `sop`。

| 字段 | 必填 | 规则 |
|---|---|---|
| `schema_version` | 是 | 固定 1 |
| `kind` | 是 | 固定 `expert_template` |
| `id` | 是 | 小写字母、数字、单个连字符，≤64；建好后不能改 |
| `version` | 建议 | x.y.z；新建用 0.1.0，之后只能升高 |
| `role.name` | 是 | ≤100，也是展示名 |
| `role.persona` | 否 | ≤2000，一两句人设 |
| `role.instructions` | 是 | ≤20000，写成 `1. 2. 3.` 编号步骤，每步一行 |
| `role.duty` | 是 | 单行，≤2000 |
| `role.boundary` | 否 | 单行，≤2000（本平台要求写） |
| `skills` | 是 | 0–20 个 `{skill_id, skill_version_id, package_sha256}`；`skill_id`、`skill_version_id` 可用 `search_skills.py --slug` 查到；拿不全这些 ID 时留 `[]`，建议技能写在 `suggested_skills` |
| `connectors` | 否 | 0–10 个 `{app, purpose, required}`；只做提示，不会授权 |
| `triggers` | 否 | 0–10 个 `{key, title(≤40), prompt(≤1000), schedule{cron, timezone}}`；cron 5 段，时区如 `Asia/Shanghai`；装到 Agent 上默认关闭 |
| `sop` | 否 | 0–30 个 `{key, title, steps[1–30]}` |
| `knowledge` | 否 | 目前无法从 Agent 上传知识文件，保持不写 |
| `customizable_fields` | 否 | 0–30 个聘用设置，见下 |
| `starter_tasks` | 否 | 本平台要求正好 3 条 `{title(≤40), prompt(≤1000)}` |
| `first_guide` | 否 | 首次引导（网页欢迎卡和 IM 欢迎语），≤20000；本平台要求写，建议 ≤300 字，写法见下 |
| `card` | 否 | 本平台要求写，见下 |
| `i18n` | 否 | 另一种语言的展示文字，键 `zh` / `en`；作者同意后才写，规则和写法见 `references/i18n.md` |

`key` 类字段（triggers、sop、customizable_fields）：小写字母开头，只含 a-z、0-9、下划线，≤32。

### 聘用设置 customizable_fields

`{key, label, type, required, options?, max_len?, default?}`。`type` 可选：`text`（单行）、`long_text`、`enum`（需 `options`，默认值须在其中）、`boolean`、`integer`、`timezone`、`member`（组织成员，不能有默认值）。不要设计收集密码、密钥类的字段。

## 卡片规则（本平台的写法规则，比市场更严；语言块里的译文用同一标准）

| 字段 | 规则 |
|---|---|
| `card.summary` | 三段「做什么 · 多久一次/什么时候 · 交付什么」，用「 · 」分隔，显示宽度 ≤140（汉字算 2、字母数字算 1，约 70 个汉字） |
| `card.tags` | 正好 3 个，每个显示宽度 ≤16（约 8 个汉字或 16 个字母） |
| `card.capabilities` | 3–5 条，每条是一个具体能力 |
| `card.limitations` | 1–3 条，如实写做不到或需要用户配合的 |
| `card.guardrails` | 2–3 条安全承诺，例如「对外发送前你确认」 |
| `starter_tasks` | 正好 3 条；第一条是开场提问，不依赖用户补材料也能开始 |

## first_guide 和 publish_extras

- `first_guide`（manifest 顶层，唯一的位置）：2–4 行，建议 ≤300 字。第 1 行「你好，我是 XX，帮你……」；第 2 行建议连接什么应用、发给我什么资料；最后一行「可以从下面的示例任务开始。」
- `publish_extras.avatar`：八选一 `expert-service`（客服）、`expert-growth`（营销增长）、`expert-report`（报告办公）、`expert-creative`（内容创意）、`expert-listing`（商品上架）、`expert-select`（选品分析）、`expert-global`（外贸出海）、`expert-compliance`（法务财务合规）
- `publish_extras.name_en`、`summary_en`、`first_guide` 已停用（自检会报错）：英文名和英文介绍写进 `manifest.i18n.en.role.name` / `card.summary`，见 `references/i18n.md`
