# 检查与提交

## 命令

市场命令：`node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-skill '<JSON>'`。参数只能是一个 JSON 对象，不接受 `--dry-run`、`--personal` 这类写法；多了不认识的字段会被拒（错误 `usage`），什么都不会运行。

| 用途 | 命令 |
|---|---|
| 本地检查（不提交） | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-skill '{"dir":"<技能目录绝对路径>","dryRun":true}'` |
| 提交到组织货架（需组织管理员审核） | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-skill '{"dir":"<技能目录绝对路径>","name":"<显示名>","description":"<简介>","examples":"<examples.json 绝对路径>"}'` |
| 提交到个人货架 | 同上，JSON 里加 `"personal":true` |
| 看提交记录 | `node ~/zylos/.claude/skills/openmax/src/cli/market.js submissions '{}'` |

`dryRun` 只做本地检查，市场那边的检查在正式提交时才做，所以提交仍可能被拒。成功时 stdout 是 JSON（`ok: true`，带建议回复 `owner_reply`）；失败时 stderr 一行 JSON `{"ok":false,"error":"<错误码>","message":"…"}`。

## 提交前对用户说清

- 个人：只有自己能用。
- 组织：全组织可见，进入「待审核」，组织管理员手动批准后才上架，负责人是组织管理员时也可手动批准。
- 修改已有技能时，先确认请求来自负责人本人。用 `my-created '{"kind":"skill"}'` 找到他创建的技能，然后用 `fetch-version '{"skillVersion":"<version_id>","out":"<空目录或新目录>"}'` 取回最新版。仅改负责人要求的内容，保留 slug，升高版本号。预检和提交都带上 `skillId`（列表的 `id`）和 `baseVersionId`（取回结果的 `base_version_id`）。

## 常见错误怎么改

| 错误码 / 原因 | 意思 | 改法 |
|---|---|---|
| `PACKAGE_UNSAFE` `skill_md_missing` | 最外层没有 SKILL.md | 确认文件名大写、在技能目录最外层；压缩时压内容不压外层文件夹 |
| `PACKAGE_UNSAFE` `skill_md_invalid` | 头部格式不对，或 .md 不是 UTF-8 | 按 skill-format.md 检查头部：首行 `---`、一键一行、name 规则、description ≤500 字、版本格式 |
| `SKILL_FRONTMATTER_KEY_NOT_ALLOWED` | 头部有不允许或重复的键 | 删掉报错里列出的键（会列出所有违规的文件和行） |
| `SKILL_COMMAND_INJECTION` | 正文里有内联命令写法 | 按报错的文件和行改写，见 skill-format.md「正文禁止的写法」 |
| `PACKAGE_UNSAFE` `too_large` / `too_many_files` | 超过 20 MiB 或 200 个文件 | 删掉用不到的文件 |
| `PACKAGE_UNSAFE` `path_traversal` / `absolute_path` / `invalid_path` / `link` | 路径或链接不合规 | 改成普通相对路径、去掉软链接、改文件名 |
| `PACKAGE_UNSAFE` `install_hook` / `npm_dependencies` | 有安装脚本、依赖或锁文件 | 删掉，需要的东西直接放进包里 |
| `PACKAGE_UNSAFE` `forbidden_path` | 有 `.claude` 目录 | 删掉 |
| `PACKAGE_UNSAFE` `archive_invalid` | 压缩包格式不支持 | 用 package_skill.py 重新打包 |
| `SKILL_NAME_RESERVED` | 名称是保留名 | 换一个 `name`（目录名一起改） |
| `NOT_SKILL_OWNER`（更新，带 `skillId`） | 技能不是负责人创建的 | 告诉负责人只能更新他自己创建的技能 |
| `BASE_VERSION_STALE` | 负责人有更新的版本 | 重新列出、取回最新版，重新修改、预检与提交 |
| `NEW_VERSION_UNSUPPORTED` | 市场暂不支持在对话中更新 | 请负责人去市场网页上传新版本 |
| `SKILL_VERSION_INVALID`（带 previous_version） | 版本号不够高；或这个技能已存在 | 新建就换名称；更新已有技能时升高版本号 |
| 「市场尚不支持语言块」 | 旧版市场不收语言块，什么都没提交 | 告诉作者；作者同意后去掉 `i18n` 只交原文，提交一次，不要反复重试 |
| `VALIDATION_FAILED` | 显示名、简介、分类等字段不合规；`field` 以 `i18n.` 开头时是语言块（如 `i18n.en.examples[1].title`） | 按报错的字段改上架信息（显示名 ≤64、简介 ≤500，各一行）；语言块见 i18n.md |
| `EXAMPLE_SECRET_DETECTED` | 第 N 条示例（或译文示例）像含密钥 | 改写那条示例 |
| `AGENT_UPLOAD_DISABLED` | 当前不允许 Agent 代为提交 | 打包后把 zip 和上架信息交给用户，请他本人在市场网页上传 |
| `RATE_LIMITED` | 频率或组织额度到上限 | 告诉用户稍后再试或联系组织管理员 |
| `usage` | JSON 写错、字段名不对或值的类型不对，什么都没运行 | 按 message 改 JSON 后重跑 |
| `secret_file` | 目录里有可能存凭据的文件（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`credentials*` 等） | 把报错列出的文件移出技能目录 |
| `config` | 本 Agent 的市场配置不可用 | 把打好的 zip 和上架信息交给用户，请管理员检查 openmax 配置 |
| 其他 / 看不懂 | — | 把错误码和 request_id 原样告诉用户，不要反复重试 |

修好后：重跑 `validate_skill.py` 和 `dryRun` → 有实质改动时重新给用户看预览并确认 → 再提交。

## 字段

- `dir`（必填）：技能目录的绝对路径；slug = SKILL.md 头部的 `name`（小写字母 / 数字 / 连字符）。
- `name`、`description`：显示名和简介。这两个是**原文**（作者写的那种语言），都从 `<slug>.meta.json` 取，不要用 slug 或 SKILL.md 头部代替。
- `examples`：示例文件的绝对路径，内容是数组，最多 3 条 `{title, prompt}`；用 `validate_skill.py … --write-examples <slug>.examples.json` 从 meta 导出。
- `i18n`（可选）：作者同意加另一种语言时，用 `validate_skill.py … --write-i18n <slug>.i18n.json` 导出，提交时给这个文件的绝对路径。文件内容是 `{"en": {name?, description?, examples?}}`：`name` 对应 `name`、`description` 对应 `description`、`examples` 与 `examples` 等长按顺序对应。语言块不改 SKILL.md，也不进技能包。
- `personal`：`true` = 只放进负责人的个人货架；不写 = 提交到组织货架。
- `changelog`（可选）：版本说明。
- `dryRun`：`true` = 只做本地检查，不提交。

完整示例：`node ~/zylos/.claude/skills/openmax/src/cli/market.js submit-skill '{"dir":"/abs/skill-drafts/weekly-report","name":"周报汇总","description":"…","examples":"/abs/skill-drafts/weekly-report.examples.json","i18n":"/abs/skill-drafts/weekly-report.i18n.json","personal":true}'`。

## 分类

本技能不选分类：市场命令没有查询分类的功能，`categoryId` 要填市场内部的分类 ID，猜不出来。提交时不带 `categoryId`；提前告诉用户分类由组织管理员在市场里调整。
