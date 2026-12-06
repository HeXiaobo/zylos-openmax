# 预检与提交

## 命令

先运行 `submit-template --help` 确认命令可用并查看参数；以帮助说明为准。

| 用途 | 命令 |
|---|---|
| 只预检（本地检查 + 市场校验，不写入） | `submit-template <manifest 文件> --dry-run` |
| 提交到组织货架（默认，需组织管理员审核） | `submit-template <manifest 文件>` |
| 提交到个人货架 | `submit-template <manifest 文件> --personal` |

提交的是 `check_template.py --write-manifest` 导出的 manifest 文件，不是草稿文件。作者同意加另一种语言时，语言块已在 manifest 的 `i18n` 里，随同一次提交，不需要额外参数。

## 提交前对用户说清

- 个人：只有自己能用，提交后即可在自己的 Agent 上使用。
- 组织：全组织可见，进入「待审核」，组织管理员批准后才上架；如果用户本人是组织管理员，可能直接上架。
- 提交后同一个 `id` 目前不能从这里再发新版本，之后要改需在市场网页的「修改」里操作。所以提交前请用户把预览看仔细。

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
| 「市场尚不支持语言块」或 `unknown_field` 指向 `/i18n` | 旧版市场还不收语言块 | 告诉作者，用 `--no-i18n` 重新导出，只交原文提交一次，不要反复重试 |
| `unsafe_instruction` / `data_exfiltration` 等安全原因 | 措辞像索取或外传数据（`field` 可能在 `/i18n/<语言>/…` 里，即译文） | 按 safety-wording.md 改写 |
| `version_not_greater`（带 previous_version） | 版本号不够高；或这个 id 已存在 | 新建换一个 `id`；要更新已有模板请用户在网页「修改」 |
| `TEMPLATE_REF_INVALID` | 挂的技能版本已不在货架上 | 去掉该技能或换成在架版本 |
| `NOT_UPLOADER` | 这个 `id` 已被别人占用 | 换一个 `id` |
| `AGENT_UPLOAD_DISABLED` | 当前不允许 Agent 代为提交（原因 existing_template = 这个 id 已存在，Agent 暂不能发新版本） | 告诉用户文件已备好、在哪里，请他本人在市场网页提交 |
| `RATE_LIMITED` | 组织额度或频率到上限 | 告诉用户稍后再试或联系组织管理员 |
| 其他 / 看不懂 | — | 把错误码和 request_id 原样告诉用户，不要反复重试 |

修好后：重跑 `check_template.py` → `--dry-run` → 有实质改动时重新给用户看预览并确认 → 再提交。

## 分类

本技能不写死任何分类：分类由市场管理、会调整，各环境也不一样。提交前现查：

1. 运行 `market-client categories --kind expert`，拿到当前环境的分类列表。
2. 按专家的内容从列表里选一个最贴切的，告诉用户选了哪个、可以改。
3. 提交时加 `--category <分类名>`。报「找不到 / 重名」时，按报错列出的可选分类重新选。

客户端还没有 `categories` 命令时（旧版本）：提交时不传分类，提交后会进「其他」；提前告诉用户这一点，请管理员在市场后台调整。

完整命令示例：`submit-template <manifest 文件> [--category <分类名>] [--personal] [--dry-run]`。
