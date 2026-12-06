#!/usr/bin/env python3
"""Render the language block of the listing info as a field-by-field "original / translation" comparison (Markdown,
standard library only).

Usage: python3 preview_i18n.py <listing-info.json> [--ui zh|en]
--ui picks Chinese or English for the labels (the language the author is using; default zh). Without a language block
it prints one line saying so.
"""
import json, sys

UI = {
    "zh": {"title": "另一种语言版本（{lang}）对照", "field": "字段", "orig": "原文", "tr": "译文",
           "note": "界面语言是{lang}的用户在市场里会看到右边这列；没翻的字段显示原文。SKILL.md 正文不翻译，Agent 会按用户的语言回复。",
           "missing": "（未翻，显示原文）", "none": "上架信息里没有语言块。"},
    "en": {"title": "Side-by-side: {lang} version", "field": "Field", "orig": "Original", "tr": "Translation",
           "note": "Users whose interface language is {lang} will see the right column in the market; fields left untranslated show the original. The SKILL.md body is not translated; the Agent replies in the user's language.",
           "missing": "(not translated, original shown)", "none": "No language block in the listing info."},
}
LANG_NAME = {"zh": {"en": "英文", "zh": "中文"}, "en": {"en": "English", "zh": "Chinese"}}


def cell(x):
    return str(x).replace("|", "\\|").replace("\n", "<br>")


def main():
    if len(sys.argv) < 2:
        print(__doc__); sys.exit(2)
    m = json.load(open(sys.argv[1], encoding="utf-8"))
    ui = sys.argv[sys.argv.index("--ui") + 1] if "--ui" in sys.argv else "zh"
    L = UI.get(ui, UI["zh"]); names = LANG_NAME.get(ui, LANG_NAME["zh"])
    blk = m.get("i18n") or {}
    if not blk:
        print(L["none"]); return
    rows = [("name", m.get("name"), ("name",)), ("description", m.get("description"), ("description",))]
    for i, e in enumerate(m.get("examples", [])):
        rows.append((f"examples[{i + 1}].title", e.get("title"), ("examples", i, "title")))
        rows.append((f"examples[{i + 1}].prompt", e.get("prompt"), ("examples", i, "prompt")))
    out = []
    for lang, b in blk.items():
        ln = names.get(lang, lang)
        out += [f"### {L['title'].format(lang=ln)}", "", L["note"].format(lang=ln), "",
                f"| {L['field']} | {L['orig']} | {L['tr']} |", "|---|---|---|"]
        for name, o, path in rows:
            if o is None: continue
            v = b
            for seg in path:
                try: v = v[seg]
                except (KeyError, IndexError, TypeError): v = None; break
            out.append(f"| {name} | {cell(o)} | {cell(v) if v is not None else L['missing']} |")
        out.append("")
    print("\n".join(out).rstrip())


if __name__ == "__main__":
    main()
