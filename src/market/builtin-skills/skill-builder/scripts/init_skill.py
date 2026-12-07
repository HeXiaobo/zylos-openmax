#!/usr/bin/env python3
"""Create a skill skeleton (standard library only).

Usage: python3 init_skill.py <slug> [--path skill-drafts] [--refs] [--scripts]
Writes <path>/<slug>/SKILL.md (with [待填] placeholders) and <path>/<slug>.meta.json (listing info).
With --refs / --scripts also creates the references/ and scripts/ directories. Refuses to overwrite existing files.
"""
import json, os, re, sys

SKILL = """---
name: {slug}
description: [待填：一行中文，先说做什么、输入什么、产出什么，再写「适用于：」加 3–4 个用户原话式触发说法，≤300 字]
version: 1.0.0
---

# [待填：中文名称]

[待填：一段概述——解决什么问题、给谁用、产出什么。]

## 什么时候用

典型说法：
- "[待填：用户原话 1]"
- "[待填：用户原话 2]"

不要用于：
- [待填：容易混淆但不该触发的情况]

## 需要的输入

缺什么一次性问清，最多问一次：
1. [待填]

## 工作步骤

1. **[待填]**：[待填]

## 输出格式

[待填：给出固定的输出模板]

## 连接器与降级

[待填：需要连接哪些应用；没连接时请用户粘贴或发文件，并说清做不到什么。不需要连接器就写「不需要连接器，直接使用用户提供的内容」。]

## 边界与注意

- 不编造数据，缺失的标「待核实」。
- 对外发送、写入系统前先给用户确认。
- [待填：本技能特有的边界]

## 示例

**用户**：[待填]
**输出**：[待填：压缩后的示例输出]
"""


def main():
    a = sys.argv[1:]
    if not a or a[0].startswith("-"):
        print(__doc__); sys.exit(2)
    slug = a[0]
    if not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", slug) or len(slug) > 64:
        print("❌ slug 只能用小写字母、数字和单个连字符，≤64"); sys.exit(1)
    if slug.startswith(("zylos-", "market-")):
        print("❌ 不能以 zylos- 或 market- 开头"); sys.exit(1)
    if slug in ("skill-builder", "expert-builder", "skill-creator", "expert-creator", "expert-manager"):
        print(f"❌ {slug} 与平台内置技能重名，换一个"); sys.exit(1)
    base = a[a.index("--path") + 1] if "--path" in a else "skill-drafts"
    d = os.path.join(base, slug)
    if os.path.exists(d):
        print(f"❌ {d} 已存在，不覆盖；修改已有技能请直接编辑"); sys.exit(1)
    os.makedirs(d)
    if "--refs" in a: os.makedirs(os.path.join(d, "references"))
    if "--scripts" in a: os.makedirs(os.path.join(d, "scripts"))
    open(os.path.join(d, "SKILL.md"), "w", encoding="utf-8").write(SKILL.format(slug=slug))
    meta = {"slug": slug, "name": "[待填：显示名，≤64 字]", "description": "[待填：上架简介，一行，≤500 字]",
            "examples": [{"title": "[待填：≤40 字]", "prompt": "[待填：用户原话]"}]}
    mp = os.path.join(base, f"{slug}.meta.json")
    json.dump(meta, open(mp, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"✅ 已生成 {d}/SKILL.md 和 {mp}，把所有 [待填] 换成实际内容")


if __name__ == "__main__":
    main()
