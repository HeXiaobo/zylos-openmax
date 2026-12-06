# 检查与提交

## 命令

先运行 `submit-skill --help` 确认命令可用，并查看显示名、示例等参数怎么传；以帮助说明为准。

| 用途 | 命令 |
|---|---|
| 本地检查（不提交） | `submit-skill <技能目录> --dry-run` |
| 提交到组织货架（默认，需组织管理员审核） | `submit-skill <技能目录>` |
| 提交到个人货架 | `submit-skill <技能目录> --personal` |

`--dry-run` 只做本地检查，市场那边的检查在正式提交时才做，所以提交仍可能被拒。

## 提交前对用户说清

- 个人：只有自己能用。
- 组织：全组织可见，进入「待审核」，组织管理员批准后才上架；用户本人是组织管理员时可能直接上架。
- 提交后目前不能从这里再发新版本，之后要改需在市场网页对应技能的「修改」里上传新版本。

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
| `NOT_SKILL_OWNER` | 这个名称已被别人用了 | 换一个 `name` |
| `SKILL_VERSION_INVALID`（带 previous_version） | 版本号不够高；或这个技能已存在 | 新建就换名称；要更新已有技能请用户在网页「修改」里上传 |
| 「市场尚不支持语言块」 | 旧版市场不收 `--i18n` | 告诉作者，去掉 `--i18n` 只交原文，提交一次，不要反复重试 |
| `VALIDATION_FAILED` | 显示名、简介、分类等字段不合规；`field` 以 `i18n.` 开头时是语言块（如 `i18n.en.examples[1].title`） | 按报错的字段改上架信息（显示名 ≤64、简介 ≤500，各一行）；语言块见 i18n.md |
| `EXAMPLE_SECRET_DETECTED` | 第 N 条示例（或译文示例）像含密钥 | 改写那条示例 |
| `AGENT_UPLOAD_DISABLED` | 当前不允许 Agent 代为提交 | 打包后把 zip 和上架信息交给用户，请他本人在市场网页上传 |
| `RATE_LIMITED` | 频率或组织额度到上限 | 告诉用户稍后再试或联系组织管理员 |
| 其他 / 看不懂 | — | 把错误码和 request_id 原样告诉用户，不要反复重试 |

修好后：重跑 `validate_skill.py` 和 `--dry-run` → 有实质改动时重新给用户看预览并确认 → 再提交。

## 参数（客户端现状，2026-11-20）

- slug = SKILL.md 头部的 `name`（小写字母 / 数字 / 连字符）。
- 显示名：`--name "<meta 的 name>"`；简介：`--description "<meta 的 description>"`。这两个是**原文**（作者写的那种语言），都从 `<slug>.meta.json` 取，不要用 slug 或 SKILL.md 头部代替。
- 分类：`--category <分类名>`，提交前现查，见下「分类」。
- 示例：`--examples <JSON 文件>`，数组最多 3 条 `{title, prompt}`；用 `validate_skill.py … --write-examples <slug>.examples.json` 从 meta 导出。
- 语言块（可选）：作者同意加另一种语言时，用 `validate_skill.py … --write-i18n <slug>.i18n.json` 导出，提交时加 `--i18n <slug>.i18n.json`。文件内容是 `{"en": {name?, description?, examples?}}`：`name` 对应 `--name`、`description` 对应 `--description`、`examples` 与 `--examples` 等长按顺序对应。语言块不改 SKILL.md，也不进技能包。
- 市场返回「市场尚不支持语言块」（旧版市场）：告诉作者这次先只交原文，去掉 `--i18n` 再提交一次；不要反复重试。

完整命令示例：`submit-skill <技能目录> --name "<显示名>" --description "<简介>" [--category <分类名>] --examples <examples.json> [--i18n <i18n.json>] [--personal] [--dry-run]`。

## 分类

本技能不写死任何分类：分类由市场管理、会调整，各环境也不一样。提交前现查：

1. 运行 `market-client categories --kind skill`，拿到当前环境的分类列表。
2. 按技能的内容从列表里选一个最贴切的，告诉用户选了哪个、可以改。
3. 提交时加 `--category <分类名>`。报「找不到 / 重名」时，按报错列出的可选分类重新选。

客户端还没有 `categories` 命令时（旧版本）：提交时不传分类，提交后会进「其他」；提前告诉用户这一点，请管理员在市场后台调整。
