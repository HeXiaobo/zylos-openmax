#!/usr/bin/env python3
"""在平台技能目录快照里按关键词找技能（仅标准库）。

用法:
  python3 search_skills.py 关键词 [关键词 ...] [--top 15]
  python3 search_skills.py --slug report-gen mail-triage     # 按标识查详情

目录快照在 ../references/skill-catalog.json；市场实时上架情况以市场为准。
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
CAT = os.path.join(HERE, "..", "references", "skill-catalog.json")


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__); sys.exit(2)
    skills = json.load(open(CAT, encoding="utf-8"))["skills"]
    if a[0] == "--slug":
        want = set(a[1:])
        for s in skills:
            if s["slug"] in want:
                print(f"{s['slug']}｜{s['name']}\n  {s['description']}")
        missing = want - {s["slug"] for s in skills}
        if missing: print("目录里没有：" + "、".join(sorted(missing)))
        return
    top, kws = 15, []
    i = 0
    while i < len(a):
        if a[i] == "--top": top = int(a[i + 1]); i += 2
        else: kws.append(a[i]); i += 1
    res = []
    for s in skills:
        score = 0
        for k in kws:
            score += 3 * s["name"].count(k) + s["description"].count(k) + 2 * (k in s["slug"])
        if score or not kws: res.append((score, s))
    res.sort(key=lambda x: -x[0])
    for score, s in res[:top]:
        d = s["description"]
        print(f"{s['slug']}｜{s['name']}｜{d[:60]}{'…' if len(d) > 60 else ''}")
    if not res: print("没找到，换个说法（岗位动作、产出物名称）再试")


if __name__ == "__main__":
    main()
