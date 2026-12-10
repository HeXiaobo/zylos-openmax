# 技能包格式（市场规则）

## 目录

```
<slug>/
├── SKILL.md          必须，文件名大写，放在最外层
├── references/       可选，参考资料（.md、.json 等）
├── scripts/          可选，脚本（只用标准库）
└── assets/           可选，模板、图片等输出时要用的文件
```

打包时压缩的是目录里的内容：压缩包最外层就是 `SKILL.md`。

## SKILL.md 头部（frontmatter）

```
---
name: weekly-report
description: 一行中文说明……适用于：……
version: 1.0.0
---
```

- 第一行必须正好是 `---`，头部再用一行 `---` 结束；文件用 UTF-8，开头不要有 BOM。
- 只允许这些键：`name`、`description`、`version`、`when_to_use`、`argument-hint`、`arguments`、`disable-model-invocation`、`user-invocable`、`disallowed-tools`、`model`、`effort`、`paths`、`metadata`、`license`、`compatibility`。其他键（例如 `allowed-tools`、`hooks`、`tags`）会被拒；同一个键不能写两次。本平台建议只写 `name`、`description`、`version` 三个。
- 每个键一行，`键: 值`；不要用引号、不要换行、不要注释行、不要用 tab。
- `name`：小写字母、数字、单个连字符，≤64；不能以 `zylos-`、`market-` 开头，不能用保留名（如 `create-skill`、`market`、`openmax`、`scheduler`、`browser` 等）。名称全局先到先得，被占用时换一个。
- `description`：1–500 字（建议 ≤300），一行。不能以 `& * ! % @ | > [ { , ? : - #` 或反引号开头；值里不能出现英文「冒号+空格」，用中文冒号「：」。
- `version`：`x.y.z`，例如 `1.0.0`；不能带 `v`，不能带 `+构建号`。每次提交必须比之前所有版本都高。

## 正文禁止的写法（整包会被拒）

在任何 `.md` 文件的任何一行（包括代码块里）：

- 感叹号紧跟反引号，或感叹号紧跟美元符；
- 代码围栏（三个反引号或三个波浪号）后面紧跟感叹号或美元符。

写命令示例时，代码块第一行不要以美元符开头，直接写命令本身。

## 其他限制

| 项目 | 限制 |
|---|---|
| 文件数 | ≤200 |
| 总大小（压缩包和解压后） | 各 ≤20 MiB |
| SKILL.md 大小 | ≤256 KiB |
| 路径 | 只用相对路径；不能有 `..`、反斜杠、冒号；文件名不能只差大小写 |
| 禁止的文件 | `.claude` 目录、软链接、`package-lock.json`/`yarn.lock`/`pnpm-lock.yaml`/`.npmrc`、`binding.gyp`、带安装脚本或依赖的 `package.json` |

技能安装时不会运行任何东西，也不会安装依赖；需要的内容都放进包里。

## 上架信息（`<slug>.meta.json`）

```json
{
  "slug": "weekly-report",
  "name": "周报月报提炼",
  "description": "一行，≤500 字，说清做什么、输入什么、产出什么",
  "examples": [
    {"title": "帮我写这周的周报", "prompt": "帮我写这周的周报"}
  ]
}
```

- `name` 显示名一行 ≤64 字；`description` 一行 ≤500 字（按 NFC 后的字符数）。提交时用 `--name` / `--description` 原样提交，是市场上显示的原文。
- `examples` 最多 3 条，每条 `title` ≤40 字、`prompt` ≤1000 字，都不能为空，纯文本，不能含任何密钥或密码。
- `i18n`（可选）：另一种语言的显示名、简介、示例，键 `zh` / `en`，形如 `{"en": {"name", "description", "examples": [{title, prompt}]}}`；examples 与原示例等长、按顺序对应，长度上限同原字段。作者同意后才写，见 `references/i18n.md`。不进技能包。
