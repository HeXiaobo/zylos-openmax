# 预检与提交

## 命令

市场命令：`node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-template '<JSON>'`。参数只能是一个 JSON 对象，不接受 `--dry-run`、`--personal` 这类写法；多了不认识的字段会被拒（错误 `usage`），什么都不会运行。

| 字段 | 必填 | 说明 |
|---|---|---|
| `file` | 是 | manifest 文件的绝对路径（`check_template.py --write-manifest` 导出的，不是草稿文件） |
| `dryRun` | 否 | `true` = 只预检：本地按市场 schema 检查，再请市场跑一遍上架检查，不写入 |
| `personal` | 否 | `true` = 只放进负责人的个人货架；不写 = 提交到组织货架（需组织管理员审核） |
| `iconPreset` | 建议 | 专家头像，取草稿里的 `publish_extras.avatar`（如 `expert-report`）；预检和正式提交都带上 |
| `changelog` | 否 | 版本说明 |

| 用途 | 命令 |
|---|---|
| 只预检 | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-template '{"file":"<manifest 绝对路径>","dryRun":true,"iconPreset":"<avatar>"}'` |
| 提交到组织货架 | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-template '{"file":"<manifest 绝对路径>","iconPreset":"<avatar>"}'` |
| 提交到个人货架 | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-template '{"file":"<manifest 绝对路径>","iconPreset":"<avatar>","personal":true}'` |
| 看提交记录 | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submissions '{}'` |

成功时 stdout 是 JSON（`ok: true`，带建议回复 `owner_reply`）；失败时 stderr 一行 JSON `{"ok":false,"error":"<错误码>","message":"…"}`，有 `problems` 时逐条列出出错位置（`pointer` / `field`）。作者同意加另一种语言时，语言块已在 manifest 的 `i18n` 里，随同一次提交，不需要额外字段。

## 提交前对用户说清

- 个人：只有自己能用，提交后即可在自己的 Agent 上使用。
- 组织：全组织可见，进入「待审核」，组织管理员手动批准后才上架，负责人是组织管理员时也可手动批准。
- 修改已有专家时，先确认请求来自负责人本人。用 `my-created '{"kind":"template"}'` 找到他创建的专家，再用 `fetch-version '{"templateVersion":"<version_id>","out":"<新 manifest 文件>"}'` 取回最新版。仅改负责人要求的部分，保留 manifest 的 `id`，升高版本号。预检和提交都带上 `templateId`（列表的 `id`）和 `baseVersionId`（取回结果的 `base_version_id`）。原来引用的知识文件可沿用 manifest 中的 sha。

## 常见错误怎么改

市场一次只报第一个模板错误，改完要重新预检，可能还有下一个。错误里的 `field` 是出错位置（如 `/card/tags`、`/role/duty`）。

| 错误码 / 原因 | 意思 | 改法 |
|---|---|---|
| `TEMPLATE_MANIFEST_INVALID` `unknown_field` | 多了不认识的字段 | 删掉 `field` 指向的字段 |
| `missing_field` | 缺必填字段 | 补上 |
| `bad_value` | 类型、格式、长度或条数不对 | 对照 draft-format.md 改 |
| `duplicate_key` | 数组里 key 或 app 重复 | 改成唯一 |
| `forbidden_char` | 含 tab、CR、零宽字符，或职责/边界换行了 | 删掉该字符；职责、边界写成一行 |
| `not_nfc` | 文本没做规范化 | 重新输入该段文字 |
| `credential_in_manifest` | 像密钥或密码 | 删掉 |
| `slot_render_phase1` | 指令里有 `{{` | 改成文字描述 |
| `role_over_inject_budget` | 指令太长 | 精简，细节移到 `sop` |
| `i18n_language` | 语言块的键不是 `zh` / `en` | 改成 `zh` 或 `en` |
| `i18n_shape` | 语言块为空、多了原文没有的字段、数组条数和原文不一样 | 按 `field`（如 `/i18n/en/card/tags`）对齐原文，见 i18n.md |
| 「市场尚不支持语言块」或 `unknown_field` 指向 `/i18n` | 旧版市场还不收语言块，什么都没提交 | 告诉作者；作者同意后用 `check_template.py … --no-i18n` 重新导出，只交原文提交一次，不要反复重试 |
| `unsafe_instruction` / `data_exfiltration` 等安全原因 | 措辞像索取或外传数据（`field` 可能在 `/i18n/<语言>/…` 里，即译文） | 按 safety-wording.md 改写 |
| `version_not_greater`（带 previous_version） | 版本号不够高；或这个 id 已存在 | 新建换一个 `id`；更新已有模板时升高版本号 |
| `TEMPLATE_REF_INVALID` | 挂的技能版本已不在货架上 | 引用新技能版本时先等该版本审核上架，再提交专家 |
| `NOT_UPLOADER`（新建，无 `templateId`） | 这个 `id` 已被别人占用 | 换一个 `id` |
| `NOT_UPLOADER`（更新，带 `templateId`） | 专家不是负责人创建的；提交到组织时，也可能是组织货架上已有别人创建的同 ID 专家 | 按 CLI 的 `owner_reply` 告诉负责人。不要换 ID 重建，也不要重试 |
| `AGENT_UPLOAD_DISABLED` | 当前不允许 Agent 代为提交 | 告诉用户文件已备好、在哪里，请他本人在市场网页提交 |
| `AGENT_UPLOAD_DISABLED` `existing_template`（带 `templateId`） | 与已有版本的 manifest 一样 | 修改内容并升高版本号 |
| `BASE_VERSION_STALE` | 有更新的版本 | 重新列出、取回最新版，重新修改、预检与提交 |
| `NEW_VERSION_UNSUPPORTED` | 市场暂不支持在对话中更新 | 请负责人去市场网页上传新版本 |
| `RATE_LIMITED` | 组织额度或频率到上限 | 告诉用户稍后再试或联系组织管理员 |
| `usage` | JSON 写错、字段名不对或值的类型不对，什么都没运行 | 按 message 改 JSON 后重跑 |
| `manifest_invalid` | 本地或市场检查发现问题（`problems` 逐条列出） | 全部改完再预检 |
| `market_check_unavailable` | 只完成了本地检查，市场没能检查 | 不算通过；告诉用户市场端暂时检查不了 |
| `icon_invalid` | `iconPreset` 不是预设头像 | 换成 draft-format.md 里的八个之一 |
| `config` | 本 Agent 的市场配置不可用 | 告诉用户文件已备好、在哪里，请管理员检查 openmax 配置 |
| 其他 / 看不懂 | — | 把错误码和 request_id 原样告诉用户，不要反复重试 |

修好后：重跑 `check_template.py` → 预检（`dryRun`）→ 有实质改动时重新给用户看预览并确认 → 再提交。

## 分类

本技能不选分类：市场命令没有查询分类的功能，`categoryId` 要填市场内部的分类 ID，猜不出来。提交时不带 `categoryId`；提前告诉用户分类由组织管理员在市场里调整。
