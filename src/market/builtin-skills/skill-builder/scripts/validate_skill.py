#!/usr/bin/env python3
"""Local check of a skill package (standard library only) by the market's skill package rules.

Usage:
  python3 validate_skill.py <skill-dir> [--meta <listing-info.json>] [--base <old-skill-dir-or-old-version>]
                            [--base-meta <old-listing-info.json>] [--write-examples <out.json>] [--write-i18n <out.json>]
  python3 validate_skill.py --detect-lang <listing-info.json>   # only detect the language of the display text (zh / en / mixed)

Checks: SKILL.md location and frontmatter (allowed keys, YAML subset, name/description/version), reserved names,
inline commands, file count / size / paths, npm install hooks and lock files, .claude directory, symlinks,
files that may hold credentials (the names submit-skill refuses, service-account JSON keys), credentials in any text
file, personal home paths (warning);
with --meta the listing info (display name, description, at most 3 examples);
the listing info may carry an optional language block i18n (display name, description and examples in the other
language, see references/i18n.md), checked by the market's rules: language keys zh/en only, no empty block, only
name/description/examples, examples as many as the original ones, same length limits as the original field (NFC code
points); --write-examples / --write-i18n write the examples and the language block to their own files, passed to
submit-skill as its "examples" / "i18n" fields;
with --base-meta, lists the fields whose original changed but whose translation did not.
With --base the version must be strictly higher. Exit code 0 = passed, 1 = errors.
"""
import json, os, re, sys, unicodedata

ALLOWED = {"name", "description", "version", "when_to_use", "argument-hint", "arguments",
           "disable-model-invocation", "user-invocable", "disallowed-tools", "model", "effort",
           "paths", "metadata", "license", "compatibility"}
RESERVED = set(("activity-monitor agent-market audio-gateway botshub browser check-context clawvita comm-bridge "
                "component-management create-skill dashboard doccraft health-check http hxa-link lark market "
                "market-client ms-teams new-session openmax openmax-kb restart-claude scheduler shell telegram "
                "thinking-patterns upgrade-claude web-console wechat wecom whatsapp zylos zylos-memory").split())
# Names of the platform's built-in skills would collide; avoided as well
AVOID = {"skill-creator", "expert-creator", "expert-manager", "expert-builder", "skill-builder"}
SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$")
KEYLINE = re.compile(r"^([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}):(?:[ \t]+(.*)|)$")
INJECT = [re.compile(r"!`"), re.compile(r"!\$"), re.compile(r"(```|~~~)[ \t]*[!$]")]
ARGPH = re.compile(r"\$ARGUMENTS|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9]+")
LOCKS = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", ".npmrc", "binding.gyp"}
HOOKS = {"preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish", "prepack", "postpack"}
DEPS = {"dependencies", "devdependencies", "optionaldependencies", "peerdependencies", "bundledependencies",
        "bundleddependencies", "overrides"}
CREDS = [re.compile(p) for p in (r"sk-[A-Za-z0-9_\-]{16,}", r"AKIA[0-9A-Z]{16}", r"gh[pousr]_[A-Za-z0-9]{20,}",
                                 r"xox[abpr]-[A-Za-z0-9-]{10,}", r"-----BEGIN [A-Z ]*PRIVATE KEY")]
# File names that usually hold credentials; submit-skill refuses a directory containing any of them (same list).
SECRET_FILE = [re.compile(p, re.I) for p in (r"^\.env", r"\.pem$", r"\.key$", r"\.p12$", r"\.pfx$",
                                             r"^id_(rsa|dsa|ecdsa|ed25519)", r"^\.npmrc$", r"^\.netrc$", r"^\.pypirc$",
                                             r"^\.git-credentials$", r"^credentials(\..*)?$")]
MAX_SCANNED_JSON = 1 << 20  # JSON files up to this size are read to find service-account keys whatever their name
# A personal home directory or a credential store in it: not portable, and may point at private data.
HOME_PATH = re.compile(r"(?<![\w.])(?:/home/[^/\s]+/|/Users/[^/\s]+/|[A-Za-z]:\\Users\\[^\\\s]+\\|~/\.(?:ssh|aws|gnupg|kube|docker|config/gcloud)\b)")

errors, warns = [], []
def err(m): errors.append(m)
def warn(m): warns.append(m)


def semver_key(v):
    m = SEMVER.match(v or "")
    return tuple(int(x) for x in m.groups()[:3]) if m else None


def parse_frontmatter(path, rel):
    raw = open(path, "rb").read()
    if raw.startswith(b"\xef\xbb\xbf"):
        err(f"{rel}: 文件开头有 BOM"); raw = raw[3:]
    if len(raw) > 256 * 1024: err(f"{rel}: 超过 256 KiB")
    text = raw.decode("utf-8", errors="replace")
    lines = text.replace("\r\n", "\n").split("\n")
    if not lines or lines[0] != "---":
        err(f"{rel}: 第一行必须是 ---"); return {}
    try:
        end = lines.index("---", 1)
    except ValueError:
        err(f"{rel}: frontmatter 没有用 --- 结束"); return {}
    fm, cur, block = {}, None, False
    for i, line in enumerate(lines[1:end], 2):
        if not line.strip():
            continue
        if line[0] in " \t" or line.startswith("- "):
            if line.startswith("\t"): err(f"{rel}:{i}: 不能用 tab 缩进")
            if cur is None or (fm.get(cur) and not block):
                err(f"{rel}:{i}: 缩进行或列表行只能跟在值为空的键后面")
            continue
        if line.startswith("#"):
            err(f"{rel}:{i}: frontmatter 里不能有注释行"); continue
        m = KEYLINE.match(line)
        if not m:
            err(f"{rel}:{i}: 不是「键: 值」格式"); cur = None; continue
        k, v = m.group(1), (m.group(2) or "").strip()
        if k not in ALLOWED: err(f"{rel}:{i}: 不允许的键 {k!r}（允许：{', '.join(sorted(ALLOWED))}）")
        if k in fm: err(f"{rel}:{i}: 重复的键 {k}")
        block = v in ("|", ">", "|-", ">-")
        if k in ("name", "description", "version"):
            if k in ("name", "version") and block: err(f"{rel}:{i}: {k} 不能用块文本")
            if v[:1] in "\"'":
                if len(v) < 2 or v[-1] != v[0]: err(f"{rel}:{i}: 引号没有在同一行闭合")
                elif v[0] == '"' and "\\" in v: err(f"{rel}:{i}: 双引号值里不能有反斜杠转义")
                v = v[1:-1]
            elif not block:
                if v[:1] and v[0] in "&*!%@`|>[{,?:-#" : err(f"{rel}:{i}: {k} 的值不能以 YAML 符号开头")
                if ": " in v or v.endswith(":"): err(f"{rel}:{i}: {k} 的值里不能有英文「冒号+空格」或以冒号结尾，改用中文冒号")
        elif v[:1] in "&*!": err(f"{rel}:{i}: 值不能以 & * ! 开头")
        fm[k] = v
        cur = k
    for i, line in enumerate(lines[end + 1:], end + 2):
        if len(line.encode()) > 1 << 20: err(f"{rel}:{i}: 单行超过 1 MiB")
    return fm


def is_service_account_key(path):
    try:
        if os.path.getsize(path) > MAX_SCANNED_JSON: return False
        v = json.load(open(path, encoding="utf-8"))
    except Exception:
        return False
    return isinstance(v, dict) and v.get("type") == "service_account" and isinstance(v.get("private_key"), str)


def scan_text(rel, txt):
    """Credential and home-path scan of one text file, line by line."""
    for i, line in enumerate(txt.split("\n"), 1):
        if any(rx.search(line) for rx in CREDS): err(f"{rel}:{i}: 疑似密钥")
        if HOME_PATH.search(line): warn(f"{rel}:{i}: 写了个人主目录路径或凭据目录（如 /home/<用户>/、~/.ssh），换成通用写法")


def check_pkg(pkg):
    pkg = os.path.normpath(pkg)
    base = os.path.basename(pkg)
    files, total, seen_lower = [], 0, {}
    for root, dirs, fs in os.walk(pkg):
        for x in dirs + fs:
            p = os.path.join(root, x)
            rel = os.path.relpath(p, pkg)
            if os.path.islink(p): err(f"{rel}: 不能有软链接")
            if any(seg.lower() == ".claude" for seg in rel.split(os.sep)): err(f"{rel}: 不能有 .claude 目录或文件")
            if re.search(r'[\\:\x00-\x1f]', x): err(f"{rel}: 文件名含反斜杠、冒号或控制字符")
            if len(x.encode()) > 255: err(f"{rel}: 文件名太长")
            key = unicodedata.normalize("NFC", rel).lower()
            if key in seen_lower: err(f"{rel}: 与 {seen_lower[key]} 只差大小写")
            seen_lower[key] = rel
        for f in fs:
            p = os.path.join(root, f)
            rel = os.path.relpath(p, pkg)
            if os.path.islink(p): continue
            files.append(rel); total += os.path.getsize(p)
            if "__pycache__" in rel.split(os.sep) or f.endswith((".pyc", ".DS_Store")):
                warn(f"{rel}: 无用文件，建议删除")
    if len(files) > 200: err(f"文件数 {len(files)} 超过 200")
    if total > 20 << 20: err(f"总大小 {total} 字节超过 20 MiB")
    if "SKILL.md" not in files:
        err("最外层没有 SKILL.md（文件名必须大写）"); return None
    fm = {}
    for rel in files:
        name = os.path.basename(rel)
        p = os.path.join(pkg, rel)
        if name.lower() in LOCKS: err(f"{rel}: 不能有锁文件、.npmrc 或 binding.gyp")
        if any(rx.search(name) for rx in SECRET_FILE) or (name.lower().endswith(".json") and is_service_account_key(p)):
            err(f"{rel}: 可能存有凭据的文件（.env、*.pem、*.key、id_rsa、credentials、服务账号密钥等），移出技能目录"); continue
        if name.lower() == "package.json":
            try:
                pj = json.load(open(p, encoding="utf-8"))
                sc = {k.lower(): v for k, v in (pj.get("scripts") or {}).items()}
                if HOOKS & set(sc): err(f"{rel}: 声明了安装脚本")
                if any(k.lower() in DEPS and v for k, v in pj.items()): err(f"{rel}: 声明了依赖")
                if pj.get("gypfile") not in (None, False): err(f"{rel}: gypfile 必须为 false")
            except Exception:
                err(f"{rel}: 不是可读的 JSON 对象")
        is_md = rel.lower().endswith(".md")
        raw = open(p, "rb").read()
        try:
            txt = raw.decode("utf-8")
        except UnicodeDecodeError:
            if is_md: err(f"{rel}: 不是 UTF-8")
            continue  # not text: nothing to scan
        if "\0" in txt:
            if is_md: err(f"{rel}: 含 NUL")
            continue
        scan_text(rel, txt)
        if is_md:
            if "[待填" in txt: err(f"{rel}: 还有 [待填] 占位没写完")
            for i, line in enumerate(txt.split("\n"), 1):
                for cand in (line, ARGPH.sub("", line)):
                    if any(rx.search(cand) for rx in INJECT):
                        err(f"{rel}:{i}: 内联命令写法（感叹号紧跟反引号或美元符，或代码围栏后紧跟 ! 或 $）"); break
            if name.lower() == "skill.md":
                f2 = parse_frontmatter(p, rel)
                if rel == "SKILL.md": fm = f2
    name = fm.get("name", "")
    if not SLUG.match(name) or len(name) > 64: err(f"name {name!r}：只能用小写字母、数字和单个连字符，≤64")
    if name != base: warn(f"name {name!r} 与目录名 {base!r} 不同（建议一致）")
    if name in RESERVED or name.startswith(("zylos-", "market-")): err(f"name {name!r} 是保留名")
    if name in AVOID: err(f"name {name!r} 与平台内置技能冲突，换一个")
    desc = fm.get("description", "")
    if desc in ("|", ">", "|-", ">-"): warn("description 用了块文本，建议写成一行")
    elif not desc: err("缺少 description")
    elif len(desc) > 500: err(f"description {len(desc)} 字，超过 500")
    ver = fm.get("version")
    if ver is None: warn("建议写 version（如 1.0.0），方便之后升级")
    elif not SEMVER.match(ver) or len(ver.encode()) > 64: err(f"version {ver!r} 不是 x.y.z 形式")
    print(f"文件 {len(files)} 个，共 {total} 字节")
    return fm


def check_meta(path, fm):
    try:
        m = json.load(open(path, encoding="utf-8"))
    except Exception as e:
        err(f"上架信息不是合法 JSON：{e}"); return
    if "[待填" in json.dumps(m, ensure_ascii=False): err("上架信息还有 [待填] 占位没写完")
    for k in m:
        if k not in ("slug", "name", "description", "examples", "changelog", "i18n"):
            err(f"上架信息多了字段 {k}")
    if m.get("slug") and m["slug"] != fm.get("name"): err("上架信息 slug 与 SKILL.md name 不一致")
    def line(k, n):
        v = m.get(k, "")
        if not isinstance(v, str) or not v.strip(): err(f"上架信息 {k} 不能为空"); return
        v = unicodedata.normalize("NFC", v)
        if "\n" in v or len(v) > n: err(f"上架信息 {k} 须单行且 ≤{n} 字")
    line("name", 64); line("description", 500)
    ex = m.get("examples", [])
    if not isinstance(ex, list) or len(ex) > 3: err("examples 最多 3 条")
    else:
        for i, e in enumerate(ex, 1):
            t, p = str(e.get("title", "")), str(e.get("prompt", ""))
            if not t.strip() or not p.strip(): err(f"examples 第 {i} 条标题和内容都不能为空")
            if len(unicodedata.normalize("NFC", t)) > 40: err(f"examples 第 {i} 条标题超过 40 字")
            elif len(unicodedata.normalize("NFC", t)) > 32: warn(f"examples 第 {i} 条标题 {len(t)} 个字符，接近 40 的硬上限，建议再短一些")
            if len(unicodedata.normalize("NFC", p)) > 1000: err(f"examples 第 {i} 条内容超过 1000 字")
            if any(rx.search(t + p) for rx in CREDS): err(f"examples 第 {i} 条像含凭据")
            if set(e) - {"title", "prompt"}: err(f"examples 第 {i} 条只能有 title 和 prompt")
    if len(str(m.get("changelog", ""))) > 2000: err("changelog 超过 2000 字")
    if "i18n" in m: check_i18n(m)
    return m


# ---------------- language blocks (i18n) ----------------
CJK = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")


def lang_of(text):
    """Rough language: zh / en / mixed / None, from the ratio of Han characters to English words."""
    han = len(CJK.findall(text))
    words = len(re.findall(r"[A-Za-z]{2,}", text))
    if han + words == 0:
        return None
    r = han / (han + words * 1.5)
    return "zh" if r >= 0.75 else "en" if r <= 0.25 else "mixed"


def texts(v):
    if isinstance(v, str): return [v]
    if isinstance(v, list): return [t for x in v for t in texts(x)]
    if isinstance(v, dict): return [t for x in v.values() for t in texts(x)]
    return []


def content_lang(m):
    return lang_of("\n".join(texts({k: m.get(k) for k in ("name", "description", "examples") if k in m})))


def check_i18n(m):
    blk = m["i18n"]
    if not isinstance(blk, dict) or not blk:
        err("i18n 必须是非空对象"); return
    src = content_lang(m)
    oex = m.get("examples", []) if isinstance(m.get("examples"), list) else []
    for lang, b in blk.items():
        P = f"i18n.{lang}"
        if lang not in ("zh", "en"):
            err(f"{P}：语言键只能是 zh 或 en"); continue
        if not isinstance(b, dict) or not b:
            err(f"{P}：块不能为空对象"); continue
        if src == lang:
            warn(f"{P}：展示内容本身就是 {lang}，这个块和原文同语言；本技能只写另一种语言的块")
        for k in b:
            if k not in ("name", "description", "examples"):
                err(f"{P}.{k}：语言块只能有 name、description、examples（SKILL.md 正文不翻）")
            elif k not in m:
                err(f"{P}.{k}：原文没有这个字段，语言块里也不能给")
        for k, n in (("name", 64), ("description", 500)):
            if k not in b: continue
            v = b[k]
            if not isinstance(v, str) or not v.strip(): err(f"{P}.{k} 不能为空"); continue
            if unicodedata.normalize("NFC", v) != v: err(f"{P}.{k} 不是 NFC 规范化文本")
            if "\n" in v or len(v) > n: err(f"{P}.{k} 须单行且 ≤{n} 字")
            if any(rx.search(v) for rx in CREDS): err(f"{P}.{k} 像含凭据")
        if "examples" in b:
            ex = b["examples"]
            if not isinstance(ex, list): err(f"{P}.examples 必须是数组")
            else:
                if len(ex) != len(oex):
                    err(f"{P}.examples 条数 {len(ex)} 必须与原示例 {len(oex)} 相同、按顺序对应")
                for i, e in enumerate(ex):
                    q = f"{P}.examples[{i}]"
                    if not isinstance(e, dict): err(f"{q} 必须是对象"); continue
                    if set(e) - {"title", "prompt"}: err(f"{q} 只能有 title 和 prompt")
                    t, p = e.get("title"), e.get("prompt")
                    if not isinstance(t, str) or not t.strip() or not isinstance(p, str) or not p.strip():
                        err(f"{q} 标题和内容都不能为空"); continue
                    for fld, v, n in (("title", t, 40), ("prompt", p, 1000)):
                        if unicodedata.normalize("NFC", v) != v: err(f"{q}.{fld} 不是 NFC 规范化文本")
                        if len(v) > n: err(f"{q}.{fld} {len(v)} 字，超过 {n}")
                    if "\n" in t: err(f"{q}.title 须单行")
                    elif 32 < len(t) <= 40: warn(f"{q}.title {len(t)} 个字符，接近 40 的硬上限，建议再短一些")
                    if any(rx.search(t + p) for rx in CREDS): err(f"{q} 像含凭据")
        missing = [k for k in ("name", "description", "examples") if k in m and m.get(k) and k not in b]
        if missing:
            warn(f"{P}：缺 {'、'.join(missing)}，该语言界面上会显示原文（中英混排）")
        bl = lang_of("\n".join(texts(b)))
        if bl and bl != lang:
            warn(f"{P}：块里的文字看起来是 {bl}，不像 {lang}")


def i18n_stale(old, new):
    out = []
    ob = old.get("i18n") or {}
    for lang, b in (new.get("i18n") or {}).items():
        if not isinstance(b, dict): continue
        o = ob.get(lang) or {}
        for k in ("name", "description"):
            if k in b and old.get(k) != new.get(k) and o.get(k) == b.get(k):
                out.append(f"i18n.{lang}.{k}")
        oe, ne = old.get("examples") or [], new.get("examples") or []
        be, bo = b.get("examples") or [], o.get("examples") or []
        for i in range(len(be)):
            if (oe[i] if i < len(oe) else None) != (ne[i] if i < len(ne) else None) and \
                    (bo[i] if i < len(bo) else None) == be[i]:
                out.append(f"i18n.{lang}.examples[{i}]")
    return out


def main():
    a = sys.argv[1:]
    if a[:1] == ["--detect-lang"] and len(a) > 1:
        cl = content_lang(json.load(open(a[1], encoding="utf-8")))
        print(f"展示内容语言：{cl or '（无文字）'}")
        print({"zh": "建议询问是否加英文块（en）", "en": "建议询问是否加中文块（zh）",
               "mixed": "中英混杂，先问作者主要用哪种语言写的"}.get(cl, ""))
        sys.exit(0)
    if not a or a[0].startswith("-"):
        print(__doc__); sys.exit(2)
    fm = check_pkg(a[0]) or {}
    meta = None
    if "--meta" in a: meta = check_meta(a[a.index("--meta") + 1], fm)
    if "--base-meta" in a and meta is not None:
        old = json.load(open(a[a.index("--base-meta") + 1], encoding="utf-8"))
        for q in i18n_stale(old, meta):
            warn(f"{q}：原文改了、这条译文没改，可能过时；请重新翻译后给作者确认")
        if old.get("i18n") and not meta.get("i18n"):
            warn("i18n：原上架信息有语言块，这一版去掉了；如果不是作者要求的，请保留并同步译文")
    if "--base" in a:
        b = a[a.index("--base") + 1]
        old = b
        if os.path.isdir(b):
            sk = os.path.join(b, "SKILL.md")
            old = None
            for l in open(sk, encoding="utf-8").read().split("\n")[1:]:
                if l.startswith("version:"): old = l.split(":", 1)[1].strip(); break
                if l == "---": break
        if not (semver_key(fm.get("version")) and semver_key(old) and semver_key(fm["version"]) > semver_key(old)):
            err(f"新版本 {fm.get('version')} 必须高于 {old}")
    for w in warns: print("⚠️  " + w)
    for e in errors: print("❌ " + e)
    if errors:
        print(f"结果：{len(errors)} 个错误"); sys.exit(1)
    if "--write-examples" in a and meta is not None:
        outp = a[a.index("--write-examples") + 1]
        with open(outp, "w", encoding="utf-8") as f:
            json.dump(meta.get("examples", []), f, ensure_ascii=False, indent=2); f.write("\n")
        print(f"已导出示例（--examples 用）：{outp}")
    if "--write-i18n" in a:
        outp = a[a.index("--write-i18n") + 1]
        if not (meta and meta.get("i18n")):
            print("（上架信息没有语言块，未导出 i18n）")
        else:
            with open(outp, "w", encoding="utf-8") as f:
                json.dump(meta["i18n"], f, ensure_ascii=False, indent=2); f.write("\n")
            print(f"已导出语言块：{outp}（{'、'.join(meta['i18n'])}）")
    print(f"✅ 校验通过：{fm.get('name')} {fm.get('version', '')}")


if __name__ == "__main__":
    main()
