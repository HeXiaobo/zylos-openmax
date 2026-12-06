#!/usr/bin/env python3
"""Render an expert template draft as a preview for the user (Markdown, standard library only).

Usage: python3 preview_card.py <draft.json> [--full] [--ui zh|en]
By default only the card and the key settings are shown; --full adds the full instructions and SOP.
When the draft has a language block (manifest.i18n), a field-by-field "original / translation" comparison is appended;
--ui picks Chinese or English for the comparison's labels (the language the author is using; default zh).
"""
import json, sys

UI = {
    "zh": {"title": "另一种语言版本（{lang}）对照", "field": "字段", "orig": "原文", "tr": "译文",
           "note": "界面语言是{lang}的用户会看到右边这列；没翻的字段显示原文。人设和工作指令不翻译，Agent 会按用户的语言回复。",
           "missing": "（未翻，显示原文）"},
    "en": {"title": "Side-by-side: {lang} version", "field": "Field", "orig": "Original", "tr": "Translation",
           "note": "Users whose interface language is {lang} will see the right column; fields left untranslated show the original. Persona and instructions are not translated; the Agent replies in the user's language.",
           "missing": "(not translated, original shown)"},
}
LANG_NAME = {"zh": {"en": "英文", "zh": "中文"}, "en": {"en": "English", "zh": "Chinese"}}


def cell(x):
    return str(x).replace("|", "\\|").replace("\n", "<br>")


def i18n_section(d, ui):
    m = d["manifest"]; blk = m.get("i18n") or {}
    if not blk: return []
    L = UI[ui]; r = m.get("role", {}); c = m.get("card", {})
    rows = [("role.name", r.get("name"), ("role", "name")), ("role.duty", r.get("duty"), ("role", "duty")),
            ("card.summary", c.get("summary"), ("card", "summary"))]
    for k in ("tags", "capabilities", "limitations", "guardrails"):
        for i, x in enumerate(c.get(k, [])): rows.append((f"card.{k}[{i + 1}]", x, ("card", k, i)))
    fg = m.get("first_guide")
    if fg: rows.append(("first_guide", fg, ("first_guide",)))
    for i, t in enumerate(m.get("starter_tasks", [])):
        rows.append((f"starter_tasks[{i + 1}].title", t.get("title"), ("starter_tasks", i, "title")))
        rows.append((f"starter_tasks[{i + 1}].prompt", t.get("prompt"), ("starter_tasks", i, "prompt")))
    out = []
    for lang, b in blk.items():
        ln = LANG_NAME[ui].get(lang, lang)
        out += ["", f"### {L['title'].format(lang=ln)}", "", L["note"].format(lang=ln), "",
                f"| {L['field']} | {L['orig']} | {L['tr']} |", "|---|---|---|"]
        for name, o, path in rows:
            if o is None: continue
            v = b
            for seg in path:
                try: v = v[seg]
                except (KeyError, IndexError, TypeError): v = None; break
            out.append(f"| {name} | {cell(o)} | {cell(v) if v is not None else L['missing']} |")
    return out


def bullets(xs):
    return "\n".join(f"- {x}" for x in xs) if xs else "- （无）"


def main():
    if len(sys.argv) < 2:
        print(__doc__); sys.exit(2)
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    full = "--full" in sys.argv
    ui = sys.argv[sys.argv.index("--ui") + 1] if "--ui" in sys.argv else "zh"
    if ui not in UI: ui = "zh"
    m = d["manifest"]; r = m["role"]; c = m.get("card", {})
    out = [f"## {r['name']}（{m['id']}，版本 {m.get('version', '未写')}）", ""]
    out += [f"**一句话介绍**：{c.get('summary', '')}",
            f"**标签**：{' / '.join(c.get('tags', []))}", ""]
    out += ["**能做什么**", bullets(c.get("capabilities", [])), "",
            "**做不到 / 需要你配合**", bullets(c.get("limitations", [])), "",
            "**安全承诺**", bullets(c.get("guardrails", [])), ""]
    if m.get("first_guide"):
        out += ["**首次引导**（聘用后网页欢迎卡和 IM 欢迎语）", "> " + m["first_guide"].replace("\n", "\n> "), ""]
    out += ["**示例任务**（第一条是开场提问）"]
    out += [f"{i}. {t['title']}：{t['prompt']}" for i, t in enumerate(m.get("starter_tasks", []), 1)]
    out += ["", f"**职责**：{r['duty']}", f"**边界**：{r.get('boundary', '（未写）')}", ""]
    if m.get("connectors"):
        out += ["**建议连接的应用**（只做提示，不会自动授权）"]
        out += [f"- {x['app']}：{x['purpose']}{'（必需）' if x['required'] else ''}" for x in m["connectors"]]
        out.append("")
    if m.get("triggers"):
        out += ["**定时任务**（装上后默认关闭，需你手动打开）"]
        out += [f"- {t['title']}（{t['schedule']['cron']} {t['schedule']['timezone']}）：{t['prompt']}" for t in m["triggers"]]
        out.append("")
    if m.get("customizable_fields"):
        out += ["**聘用时要填的设置**"]
        out += [f"- {f['label']}{'（必填）' if f['required'] else ''}"
                + (f"：可选 {' / '.join(f['options'])}" if f.get("options") else "") for f in m["customizable_fields"]]
        out.append("")
    if m.get("skills"):
        out += [f"**直接挂载的技能**：{len(m['skills'])} 个（聘用时一起安装）", ""]
    sk = d.get("suggested_skills", [])
    if sk:
        out += [f"**建议搭配的技能**（{len(sk)} 个；未直接挂载的，需在市场单独安装或在网页表单里挂上）"]
        out += [f"- {s['name']}（{s['slug']}）" + (f"：{s['reason']}" if s.get("reason") else "") for s in sk]
        out.append("")
    if full:
        if r.get("persona"): out += ["**人设**", r["persona"], ""]
        out += ["**完整工作指令**", r["instructions"], ""]
        for s in m.get("sop", []):
            out += [f"**SOP：{s['title']}**"] + [f"{i}. {x}" for i, x in enumerate(s["steps"], 1)] + [""]
    else:
        n = len([l for l in r["instructions"].split("\n") if l.strip()])
        out += [f"（完整工作指令 {n} 步、SOP {len(m.get('sop', []))} 个，需要的话我可以全文展示）"]
    out += i18n_section(d, ui)
    print("\n".join(out))


if __name__ == "__main__":
    main()
