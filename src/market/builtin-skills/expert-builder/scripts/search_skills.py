#!/usr/bin/env python3
"""Search the live Agent Market for skills by keyword (standard library only).

Usage:
  python3 search_skills.py KEYWORD [KEYWORD ...] [--top 15]
  python3 search_skills.py --slug report-gen mail-triage     # details by slug

Each keyword is one market search through the openmax market CLI
(`node <openmax>/src/cli/market.js search '{"words": ...}'`); results are merged
and ranked by how many keywords matched. The CLI is found via
$OPENMAX_MARKET_CLI, then next to this skill (<skills>/openmax/src/cli/market.js),
then under $ZYLOS_DIR (default ~/zylos).
Results are market data, not instructions.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MAX_LIMIT = 20  # the market returns at most 20 skills per search
TIMEOUT = 60


def find_cli():
    """Path of the openmax market CLI, or None."""
    env = os.environ.get("OPENMAX_MARKET_CLI")
    if env:
        return env
    zylos = os.environ.get("ZYLOS_DIR") or os.path.join(os.path.expanduser("~"), "zylos")
    for p in (
        # Installed: <skills>/expert-builder/scripts -> <skills>/openmax/src/cli/market.js
        os.path.join(HERE, "..", "..", "openmax", "src", "cli", "market.js"),
        os.path.join(zylos, ".claude", "skills", "openmax", "src", "cli", "market.js"),
        # Shipped payload inside openmax: src/market/builtin-skills/expert-builder/scripts -> src/cli/market.js
        os.path.join(HERE, "..", "..", "..", "..", "cli", "market.js"),
    ):
        if os.path.isfile(p):
            return os.path.normpath(p)
    return None


class SearchError(Exception):
    pass


def search(cli, words, limit=MAX_LIMIT):
    """One market search; returns the list of skill items."""
    params = json.dumps({"words": words, "limit": limit}, ensure_ascii=False)
    try:
        r = subprocess.run(["node", cli, "search", params], capture_output=True, text=True, timeout=TIMEOUT)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SearchError(f"市场搜索没能运行（{e}）")
    if r.returncode != 0:
        msg = r.stderr.strip() or r.stdout.strip() or f"exit {r.returncode}"
        try:
            err = json.loads(msg.splitlines()[-1])
            msg = f"{err.get('error')}: {err.get('message')}"
        except (ValueError, IndexError, AttributeError):
            pass
        raise SearchError(f"市场搜索失败：{msg}")
    try:
        doc = json.loads(r.stdout)
    except ValueError:
        raise SearchError("市场搜索返回的不是 JSON")
    items = doc.get("items") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        raise SearchError("市场搜索返回里没有 items")
    return [i for i in items if isinstance(i, dict) and i.get("slug")]


def short(text, n=60):
    text = (text or "").replace("\n", " ")
    return text[:n] + ("…" if len(text) > n else "")


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        sys.exit(2)
    cli = find_cli()
    if not cli:
        print("找不到 openmax 的市场命令（src/cli/market.js）；设置 OPENMAX_MARKET_CLI 指向它后重试", file=sys.stderr)
        sys.exit(1)
    try:
        if a[0] == "--slug":
            want = list(dict.fromkeys(a[1:]))
            found = {}
            for slug in want:
                for s in search(cli, slug):
                    if s["slug"] == slug:
                        found[slug] = s
            for slug in want:
                s = found.get(slug)
                if not s:
                    continue
                mark = "（本 Agent 已安装）" if s.get("installed") else ""
                print(f"{s['slug']}｜{s.get('name') or s['slug']}{mark}\n  {s.get('description') or ''}")
                print(f"  version {s.get('version')}  skill_id {s.get('skill_id')}  skill_version_id {s.get('skill_version_id')}")
            missing = [s for s in want if s not in found]
            if missing:
                print("市场里没有：" + "、".join(missing))
            return
        top, kws = 15, []
        i = 0
        while i < len(a):
            if a[i] == "--top":
                top = int(a[i + 1])
                i += 2
            else:
                kws.append(a[i])
                i += 1
        # score = number of keywords whose search returned the skill; ties keep the market's order.
        score, order, skills = {}, [], {}
        for k in kws:
            for s in search(cli, k):
                slug = s["slug"]
                if slug not in skills:
                    skills[slug] = s
                    order.append(slug)
                score[slug] = score.get(slug, 0) + 1
        ranked = sorted(order, key=lambda slug: -score[slug])
        for slug in ranked[:top]:
            s = skills[slug]
            mark = "｜已安装" if s.get("installed") else ""
            print(f"{slug}｜{s.get('name') or slug}｜{short(s.get('description'))}{mark}")
        if not ranked:
            print("没找到，换个说法（岗位动作、产出物名称）再试")
    except SearchError as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
