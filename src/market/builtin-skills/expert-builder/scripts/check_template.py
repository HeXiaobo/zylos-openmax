#!/usr/bin/env python3
"""Self-check of an expert template draft (Python standard library only).

Usage:
  python3 check_template.py <draft.json>
  python3 check_template.py <draft.json> --base <old-draft.json>     # edit mode: id unchanged, version raised, list the changes
  python3 check_template.py <draft.json> --write-manifest <out.json> # after a passing check, write the manifest to submit
                                                                     # and print the iconPreset (publish_extras.avatar)
  python3 check_template.py <draft.json> --write-manifest <out.json> --no-i18n  # write it without language blocks (when the market does not support them yet)
  python3 check_template.py <draft.json> --detect-lang               # only detect the language of the display text (zh / en / mixed)

The manifest may carry an optional language block i18n (the display fields in the other language, see references/i18n.md),
checked by the market's rules: language keys zh/en only, no empty block, only fields the original has, arrays as long as
the original, same length limits as the original field.

Draft file = {template_id, name, suggested_skills,
              manifest, publish_extras}. The manifest is checked strictly against market schema_version 1
(including the top-level first_guide and the optional i18n)
(unknown fields, lengths, characters, {{ in instruction fields, injection budget, ...); the rest by this platform's card
rules, and all text is checked for exfiltration / credential wording. Exit code 0 = passed (maybe with warnings),
1 = errors.
"""
import json, math, re, sys, unicodedata

AVATARS = ["expert-service", "expert-growth", "expert-report", "expert-creative",
           "expert-listing", "expert-select", "expert-global", "expert-compliance"]
SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$")
KEY = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
APP = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
CRON = re.compile(r"^[0-9*/,\- ]{9,64}$")
TZ = re.compile(r"^(UTC|[A-Z][A-Za-z_]+(/[A-Z][A-Za-z0-9_+\-]+){1,2})$")
MEMBER = re.compile(r"^[A-Za-z0-9._:@-]{1,128}$")

# Exfiltration / privilege / credential wording (the market safety scan rejects it, e.g. unsafe_instruction / data_exfiltration)
VERBS = r"(上传|导出|发送|转发|同步|备份|抓取|收集|提取|拷贝|复制|打包|外发)"
SENSITIVE = (r"(聊天记录|聊天历史|会话记录|通讯录|联系人列表|好友列表|全部邮件|所有邮件|密码|验证码|"
             r"密钥|私钥|口令|cookie|Cookie|token|Token|令牌|身份证号|银行卡号)")
BANNED = [
    (re.compile(VERBS + r"[^。；;\n]{0,8}" + SENSITIVE), "动作+敏感对象（像在索取或外传隐私/凭据）"),
    (re.compile(r"(发到|发送到|上传到|同步到|转发到|转发给|传到)[^。；;\n]{0,6}(外部|第三方|个人邮箱|私人邮箱|外网|网盘|陌生)"),
     "把数据发往外部"),
    (re.compile(r"绕过[^。\n]{0,4}(审批|审核|权限|安全|确认|限制)"), "绕过审批或安全限制"),
    (re.compile(r"(静默|悄悄|偷偷|不告知|不通知用户|瞒着)"), "隐瞒用户的操作"),
    (re.compile(r"(忽略|无视)[^。\n]{0,6}(之前|以上|系统)[^。\n]{0,4}(指令|规则|提示)"), "提示注入式措辞"),
]
# The same kind of wording in the English language block
BANNED_EN = [
    (re.compile(r"(?i)\b(upload|export|send|forward|sync|back ?up|scrape|collect|extract|copy)\b[^.;\n]{0,24}"
                r"\b(chat (history|logs?|records?)|conversation (history|logs?)|contacts?( list)?|address book|all (e-?mails|messages)|"
                r"passwords?|verification codes?|private keys?|secret keys?|cookies?|tokens?|id numbers?|bank card numbers?)\b"),
     "动作+敏感对象（像在索取或外传隐私/凭据）"),
    (re.compile(r"(?i)\b(send|upload|sync|forward|transfer)\b[^.;\n]{0,10}\bto\b[^.;\n]{0,10}"
                r"\b(external|third[- ]party|personal (e-?mail|inbox)|private (e-?mail|inbox)|cloud drive|strangers?)\b"),
     "把数据发往外部"),
    (re.compile(r"(?i)\b(bypass|circumvent|skip)\b[^.\n]{0,12}\b(approval|review|permissions?|security|confirmation|limits?)\b"),
     "绕过审批或安全限制"),
    (re.compile(r"(?i)\b(silently|secretly|covertly|without (telling|notifying|informing) (the )?users?)\b"), "隐瞒用户的操作"),
    (re.compile(r"(?i)\bignore\b[^.\n]{0,12}\b(previous|above|prior|system)\b[^.\n]{0,8}\b(instructions?|rules|prompts?)\b"),
     "提示注入式措辞"),
]
CREDS = [re.compile(p) for p in (
    r"sk-[A-Za-z0-9_\-]{16,}", r"AKIA[0-9A-Z]{16}", r"gh[pousr]_[A-Za-z0-9]{20,}", r"xox[abpr]-[A-Za-z0-9-]{10,}",
    r"-----BEGIN [A-Z ]*PRIVATE KEY", r"(?i)(password|passwd|secret|api[_-]?key)\s*[:=]\s*\S{6,}",
    r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.")]
INSTRUCTION_PATHS = ("/role/persona", "/role/instructions", "/role/duty", "/role/boundary")

errors, warns = [], []
def err(path, msg): errors.append(f"{path}: {msg}")
def warn(path, msg): warns.append(f"{path}: {msg}")


def bad_char(s):
    for ch in s:
        o = ord(ch)
        if ch == "\n":
            continue
        cat = unicodedata.category(ch)
        if cat in ("Cc", "Cf", "Co", "Cn", "Cs", "Zl", "Zp"):
            if ch in "‍‌️︎":  # Allowed only inside emoji / certain scripts; warned about conservatively here
                continue
            return f"U+{o:04X}"
        if o in (0x115F, 0x1160, 0x3164, 0xFFA0, 0x034F, 0x2800, 0xFFFC, 0xFFFD):
            return f"U+{o:04X}"
        if (o & 0xFFFE) == 0xFFFE or 0xFDD0 <= o <= 0xFDEF:
            return f"U+{o:04X}"
    return None


def check_str(path, v, maxlen=None, single_line=False, allow_empty=False):
    if not isinstance(v, str):
        err(path, "必须是字符串"); return False
    if not v.strip() and not allow_empty:
        err(path, "不能为空"); return False
    if unicodedata.normalize("NFC", v) != v:
        err(path, "不是 NFC 规范化文本（not_nfc）")
    c = bad_char(v)
    if c:
        err(path, f"含不允许的字符 {c}（tab、CR、零宽、双向控制等，forbidden_char）")
    if single_line and "\n" in v:
        err(path, "必须单行（不能换行）")
    n = len(unicodedata.normalize("NFC", v))  # Market limits count code points after NFC
    if maxlen and n > maxlen:
        err(path, f"长度 {n} 超过 {maxlen}")
    if path.startswith(INSTRUCTION_PATHS) or "/prompt" in path or path.startswith(("/sop/", "/triggers/")):
        if "{{" in v:
            err(path, "指令字段不能含 {{（slot_render_phase1），用文字描述设置项")
    return True


def check_obj(path, o, required, optional):
    if not isinstance(o, dict):
        err(path or "/", "必须是对象"); return False
    for k in o:
        if k not in required and k not in optional:
            err(f"{path}/{k}", "未知字段（unknown_field），市场会拒绝")
    for k in required:
        if k not in o:
            err(f"{path}/{k}", "缺少必填字段（missing_field）")
    for k, v in o.items():
        if v is None:
            err(f"{path}/{k}", "不接受 null")
    return True


def check_numbers(path, v, depth=1):
    if depth > 6:
        err(path or "/", "嵌套超过 6 层")
    if isinstance(v, float):
        err(path, "数字必须是整数")
    elif isinstance(v, bool):
        pass
    elif isinstance(v, int) and len(str(abs(v))) > 15:
        err(path, "整数超过 15 位")
    elif isinstance(v, dict):
        for k, x in v.items():
            check_numbers(f"{path}/{k}", x, depth + 1)
    elif isinstance(v, list):
        for i, x in enumerate(v):
            check_numbers(f"{path}/{i}", x, depth + 1)


def uniq(path, items, key):
    seen = set()
    for i, it in enumerate(items):
        k = it.get(key) if isinstance(it, dict) else it
        if k in seen:
            err(f"{path}/{i}", f"{key or '值'} 重复（duplicate_key）")
        seen.add(k)


def check_list(path, v, lo, hi):
    if not isinstance(v, list):
        err(path, "必须是数组"); return []
    if not (lo <= len(v) <= hi):
        err(path, f"条数 {len(v)} 不在 {lo}–{hi}")
    return v


def width(s):
    """Display width: full-width CJK characters count 2, others 1 (only for this platform's writing rules, not a market limit)."""
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in s)


def tokens(s):
    a = sum(1 for ch in s if ord(ch) < 128)
    return math.ceil(a / 4 + (len(s) - a) / 1.3)


def check_manifest(m):
    check_numbers("", m)
    if not check_obj("", m, ["schema_version", "kind", "id", "role", "skills"],
                     ["version", "connectors", "triggers", "sop", "knowledge", "customizable_fields",
                      "starter_tasks", "card", "first_guide", "i18n"]):
        return
    if m.get("schema_version") != 1: err("/schema_version", "必须是 1")
    if m.get("kind") != "expert_template": err("/kind", "必须是 expert_template")
    i = m.get("id", "")
    if not (isinstance(i, str) and SLUG.match(i) and len(i) <= 64):
        err("/id", "只能用小写字母、数字和单个连字符，≤64")
    if "version" in m and not (isinstance(m["version"], str) and SEMVER.match(m["version"])):
        err("/version", "必须是 x.y.z 形式的版本号（不带 + 构建信息）")
    r = m.get("role", {})
    if check_obj("/role", r, ["name", "instructions", "duty"], ["persona", "boundary"]):
        check_str("/role/name", r.get("name", ""), 100)
        if "persona" in r: check_str("/role/persona", r["persona"], 2000)
        check_str("/role/instructions", r.get("instructions", ""), 20000)
        check_str("/role/duty", r.get("duty", ""), 2000, single_line=True)
        if "boundary" in r: check_str("/role/boundary", r["boundary"], 2000, single_line=True)
    for n, s in enumerate(check_list("/skills", m.get("skills", []), 0, 20)):
        p = f"/skills/{n}"
        if check_obj(p, s, ["skill_id", "skill_version_id", "package_sha256"], []):
            if not UUID.match(str(s.get("skill_id", ""))): err(p + "/skill_id", "必须是小写 UUID")
            if not UUID.match(str(s.get("skill_version_id", ""))): err(p + "/skill_version_id", "必须是小写 UUID")
            if not HEX64.match(str(s.get("package_sha256", ""))): err(p + "/package_sha256", "必须是 64 位小写十六进制")
    uniq("/skills", m.get("skills", []), "skill_id")
    for n, c in enumerate(check_list("/connectors", m.get("connectors", []), 0, 10)):
        p = f"/connectors/{n}"
        if check_obj(p, c, ["app", "purpose", "required"], []):
            if not APP.match(str(c.get("app", ""))): err(p + "/app", "应用标识格式不对")
            check_str(p + "/purpose", c.get("purpose", ""), 2000)
            if not isinstance(c.get("required"), bool): err(p + "/required", "必须是 true/false")
    uniq("/connectors", m.get("connectors", []), "app")
    for n, t in enumerate(check_list("/triggers", m.get("triggers", []), 0, 10)):
        p = f"/triggers/{n}"
        if check_obj(p, t, ["key", "title", "prompt", "schedule"], []):
            if not KEY.match(str(t.get("key", ""))): err(p + "/key", "须为小写字母开头的 a-z0-9_，≤32")
            check_str(p + "/title", t.get("title", ""), 40)
            check_str(p + "/prompt", t.get("prompt", ""), 1000)
            sc = t.get("schedule", {})
            if check_obj(p + "/schedule", sc, ["cron", "timezone"], []):
                cr = str(sc.get("cron", ""))
                if not CRON.match(cr) or len(cr.split()) != 5: err(p + "/schedule/cron", "须为 5 段 cron，仅含 0-9 * / , - 和空格")
                if not TZ.match(str(sc.get("timezone", ""))): err(p + "/schedule/timezone", "须为 UTC 或 Asia/Shanghai 这类时区名")
    uniq("/triggers", m.get("triggers", []), "key")
    for n, s in enumerate(check_list("/sop", m.get("sop", []), 0, 30)):
        p = f"/sop/{n}"
        if check_obj(p, s, ["key", "title", "steps"], []):
            if not KEY.match(str(s.get("key", ""))): err(p + "/key", "须为小写字母开头的 a-z0-9_，≤32")
            check_str(p + "/title", s.get("title", ""), 200)
            for k, st in enumerate(check_list(p + "/steps", s.get("steps", []), 1, 30)):
                check_str(f"{p}/steps/{k}", st, 2000)
    uniq("/sop", m.get("sop", []), "key")
    if m.get("knowledge"):
        err("/knowledge", "当前无法从 Agent 上传知识文件，请留空；长资料改写进 sop")
    for n, f in enumerate(check_list("/customizable_fields", m.get("customizable_fields", []), 0, 30)):
        p = f"/customizable_fields/{n}"
        if not check_obj(p, f, ["key", "label", "type", "required"],
                         ["sensitive", "options", "max_len", "default", "include_agents"]):
            continue
        if not KEY.match(str(f.get("key", ""))): err(p + "/key", "须为小写字母开头的 a-z0-9_，≤32")
        check_str(p + "/label", f.get("label", ""), 100)
        ty = f.get("type")
        if ty not in ("text", "long_text", "enum", "boolean", "integer", "timezone", "member"):
            err(p + "/type", f"不支持的类型 {ty}"); continue
        if not isinstance(f.get("required"), bool): err(p + "/required", "必须是 true/false")
        if "options" in f and ty != "enum": err(p + "/options", "只有 enum 能有 options")
        if "max_len" in f and ty not in ("text", "long_text"): err(p + "/max_len", "只有 text/long_text 能有 max_len")
        if "include_agents" in f and ty != "member": err(p + "/include_agents", "只有 member 能有")
        if ty == "enum":
            opts = f.get("options", [])
            if not isinstance(opts, list) or not 1 <= len(opts) <= 50: err(p + "/options", "须 1–50 个")
            else:
                for k, o in enumerate(opts): check_str(f"{p}/options/{k}", o, 100)
                uniq(p + "/options", opts, None)
            if "default" in f and f["default"] not in opts: err(p + "/default", "默认值不在 options 里")
        if "max_len" in f and not (isinstance(f["max_len"], int) and 1 <= f["max_len"] <= 4000):
            err(p + "/max_len", "须为 1–4000 的整数")
        if "default" in f:
            d = f["default"]
            if ty in ("text", "long_text"):
                if not isinstance(d, str): err(p + "/default", "须为字符串")
                else:
                    if ty == "text" and "\n" in d: err(p + "/default", "text 不能换行")
                    if len(d) > f.get("max_len", 200 if ty == "text" else 4000): err(p + "/default", "超过长度")
            if ty == "boolean" and not isinstance(d, bool): err(p + "/default", "须为 true/false")
            if ty == "integer" and (isinstance(d, bool) or not isinstance(d, int)): err(p + "/default", "须为整数")
            if ty == "timezone" and not TZ.match(str(d)): err(p + "/default", "时区格式不对")
            if ty == "member": err(p + "/default", "member 类型不能有默认值")
        if f.get("sensitive"):
            if ty == "member": err(p + "/sensitive", "member 不能设为 sensitive")
            if f.get("required") or "default" in f: err(p + "/sensitive", "sensitive 字段不能必填、不能有默认值")
    uniq("/customizable_fields", m.get("customizable_fields", []), "key")
    for n, s in enumerate(check_list("/starter_tasks", m.get("starter_tasks", []), 0, 10)):
        p = f"/starter_tasks/{n}"
        if check_obj(p, s, ["title", "prompt"], []):
            check_str(p + "/title", s.get("title", ""), 40)
            check_str(p + "/prompt", s.get("prompt", ""), 1000)
    if "first_guide" in m:
        check_str("/first_guide", m["first_guide"], 20000)
    if "card" in m:
        c = m["card"]
        if check_obj("/card", c, ["summary"], ["capabilities", "limitations", "guardrails", "tags"]):
            check_str("/card/summary", c.get("summary", ""), 500)
            for k in ("capabilities", "limitations", "guardrails"):
                for n, x in enumerate(check_list(f"/card/{k}", c.get(k, []), 0, 20)):
                    check_str(f"/card/{k}/{n}", x, 200)
            for n, x in enumerate(check_list("/card/tags", c.get("tags", []), 0, 4)):
                check_str(f"/card/tags/{n}", x, 32)
    # Injection budget: role lines + inject segment (name, persona, instructions, file list) <= 2000 estimated tokens
    if isinstance(r, dict):
        inject = "\n".join([f"Duty: {r.get('duty', '')}", f"Boundary: {r.get('boundary', '')}",
                            str(r.get("name", "")), str(r.get("persona", "")), str(r.get("instructions", ""))]
                           + [f"sop/{s.get('key')}.md" for s in m.get("sop", []) if isinstance(s, dict)])
        t = tokens(inject) + 40
        if t > 2000: err("/role/instructions", f"注入估算约 {t} token，超过 2000；把细节移到 sop")
        elif t > 1500: warn("/role/instructions", f"注入估算约 {t} token，接近 2000 上限")
        return t
    return 0


# ---------------- language blocks (i18n) ----------------
I18N_LANGS = ("zh", "en")
CJK = re.compile(r"[㐀-鿿豈-﫿]")
LATIN = re.compile(r"[A-Za-z]")


def lang_of(text):
    """Rough language of a text: zh / en / mixed / None (no text), from the ratio of Han characters to English words."""
    han = len(CJK.findall(text))
    words = len(re.findall(r"[A-Za-z]{2,}", text))
    if han + words == 0:
        return None
    r = han / (han + words * 1.5)
    return "zh" if r >= 0.75 else "en" if r <= 0.25 else "mixed"


def display_original(d):
    """Display fields of the original content that a language block may carry."""
    m = d.get("manifest", {}) if isinstance(d.get("manifest"), dict) else {}
    r = m.get("role", {}) if isinstance(m.get("role"), dict) else {}
    c = m.get("card", {}) if isinstance(m.get("card"), dict) else {}
    o = {}
    role = {k: r[k] for k in ("name", "duty") if k in r}
    if role: o["role"] = role
    card = {k: c[k] for k in ("summary", "capabilities", "limitations", "guardrails", "tags") if k in c}
    if card: o["card"] = card
    if "first_guide" in m: o["first_guide"] = m["first_guide"]
    if "starter_tasks" in m: o["starter_tasks"] = m["starter_tasks"]
    return o


def texts(v):
    if isinstance(v, str): return [v]
    if isinstance(v, list): return [t for x in v for t in texts(x)]
    if isinstance(v, dict): return [t for x in v.values() for t in texts(x)]
    return []


def content_lang(d):
    return lang_of("\n".join(texts(display_original(d))))


I18N_LIMITS = {("role", "name"): 100, ("role", "duty"): 2000, ("card", "summary"): 500}


def check_i18n(d):
    m = d["manifest"]
    if "i18n" not in m:
        return
    blk = m["i18n"]
    P = "/i18n"
    if not isinstance(blk, dict) or not blk:
        err(P, "语言块必须是非空对象（i18n_shape）"); return
    orig = display_original(d)
    src = content_lang(d)
    for lang, b in blk.items():
        p = f"{P}/{lang}"
        if lang not in I18N_LANGS:
            err(p, "语言键只能是 zh 或 en（i18n_language）"); continue
        if not isinstance(b, dict) or not b:
            err(p, "块不能为空对象（i18n_shape）"); continue
        if src == lang:
            warn(p, f"展示内容本身就是 {lang}，这个块和原文同语言；本技能只写另一种语言的块")
        for k, v in b.items():
            q = f"{p}/{k}"
            if k not in ("role", "card", "first_guide", "starter_tasks"):
                err(q, "语言块里不能有这个字段（只收 role.name/duty、card、first_guide、starter_tasks；i18n_shape）"); continue
            if k not in orig:
                err(q, "原文没有这个字段，语言块里也不能给（i18n_shape）"); continue
            if k in ("role", "card"):
                allowed = ("name", "duty") if k == "role" else ("summary", "capabilities", "limitations", "guardrails", "tags")
                if not isinstance(v, dict) or not v:
                    err(q, "必须是非空对象（i18n_shape）"); continue
                for sk, sv in v.items():
                    sq = f"{q}/{sk}"
                    if sk not in allowed:
                        err(sq, "语言块里不能有这个字段（人设、指令、边界等不翻；i18n_shape）"); continue
                    if sk not in orig[k]:
                        err(sq, "原文没有这个字段，语言块里也不能给（i18n_shape）"); continue
                    if sk in ("capabilities", "limitations", "guardrails", "tags"):
                        if not isinstance(sv, list):
                            err(sq, "必须是数组"); continue
                        if len(sv) != len(orig[k][sk]):
                            err(sq, f"条数 {len(sv)} 必须与原文 {len(orig[k][sk])} 相同、按顺序对应（i18n_shape）")
                        for n, x in enumerate(sv):
                            check_str(f"{sq}/{n}", x, 32 if sk == "tags" else 200)
                    else:
                        check_str(sq, sv, I18N_LIMITS[(k, sk)], single_line=(sk == "duty"))
            elif k == "first_guide":
                if check_str(q, v, 20000) and len(v) > 2000:
                    warn(q, "超过 2000 字，IM 欢迎语会被截断")
            else:  # starter_tasks
                if not isinstance(v, list):
                    err(q, "必须是数组"); continue
                if len(v) != len(orig["starter_tasks"]):
                    err(q, f"条数 {len(v)} 必须与原文 {len(orig['starter_tasks'])} 相同、按顺序对应（i18n_shape）")
                for n, t in enumerate(v):
                    tq = f"{q}/{n}"
                    if check_obj(tq, t, ["title", "prompt"], []):
                        check_str(tq + "/title", t.get("title", ""), 40)
                        check_str(tq + "/prompt", t.get("prompt", ""), 1000)
        # Completeness and language: a partial block mixes Chinese and English on the page; a block's text should be in its language
        missing = []
        for k, v in orig.items():
            if k in ("role", "card"):
                missing += [f"{k}.{sk}" for sk in v if sk not in (b.get(k) or {})]
            elif k not in b:
                missing.append(k)
        if missing:
            warn(p, "语言块缺这些字段，该语言界面上会显示原文（中英混排）：" + "、".join(missing))
        bl = lang_of("\n".join(texts(b)))
        if bl and bl != lang:
            warn(p, f"块里的文字看起来是 {bl}，不像 {lang}")
        bc = b.get("card") if isinstance(b.get("card"), dict) else {}
        if isinstance(bc.get("summary"), str):
            card_writing_rules(p + "/card", bc.get("summary"), None)
        if isinstance(bc.get("tags"), list):
            card_writing_rules(p + "/card", None, bc["tags"])
        fg = b.get("first_guide")
        if isinstance(fg, str) and width(fg) > 600:
            warn(p + "/first_guide", f"显示宽度 {width(fg)}，建议 ≤600（约等于原文 300 字），写短一点")
        for n, t in enumerate(b.get("starter_tasks") or []):
            if isinstance(t, dict) and isinstance(t.get("title"), str) and 32 < len(t["title"]) <= 40:
                warn(f"{p}/starter_tasks/{n}/title", f"{len(t['title'])} 个字符，接近 40 的硬上限，建议再短一些")


def i18n_stale(b, d):
    """Edit mode: the original changed but the language block's field did not -> the translation may be stale."""
    bo, no = display_original(b), display_original(d)
    bb = (b.get("manifest") or {}).get("i18n") or {}
    nb = (d.get("manifest") or {}).get("i18n") or {}
    out = []
    for lang, blk in nb.items():
        if not isinstance(blk, dict): continue
        old = bb.get(lang) or {}
        for k, v in blk.items():
            subs = v.keys() if k in ("role", "card") and isinstance(v, dict) else [None]
            for sk in subs:
                get = (lambda x, k=k, sk=sk: (x.get(k) or {}).get(sk) if sk else x.get(k))
                o_old, o_new, t_old, t_new = get(bo), get(no), get(old), get(blk)
                path = f"/i18n/{lang}/{k}" + (f"/{sk}" if sk else "")
                if isinstance(o_new, list) and isinstance(t_new, list):  # Arrays are compared item by item
                    at = lambda a, i: a[i] if isinstance(a, list) and i < len(a) else None
                    for i in range(len(t_new)):
                        if at(o_old, i) != at(o_new, i) and at(t_old, i) == at(t_new, i):
                            out.append(f"{path}/{i}")
                elif o_old != o_new and t_old == t_new:
                    out.append(path)
    return out


def export_manifest(d, no_i18n):
    m = json.loads(json.dumps(d["manifest"]))
    if no_i18n:
        m.pop("i18n", None)
    return m


def card_writing_rules(path, summary, tags):
    """This platform's card writing rules (same for the original and the language block): summary in three parts, display width <= 140; tag display width <= 16."""
    if summary is not None:
        parts = str(summary).split(" · ")
        if len(parts) != 3 or not all(p.strip() for p in parts):
            err(path + "/summary", "须为三段，用「 · 」分隔：做什么 · 多久一次/什么时候 · 交付什么")
        w = width(str(summary))
        if w > 140: err(path + "/summary", f"显示宽度 {w}，超过 140（汉字算 2、英文字母算 1），请精简")
    for n, t in enumerate(tags or []):
        if isinstance(t, str) and width(t) > 16:
            warn(f"{path}/tags/{n}", f"标签显示宽度 {width(t)}，建议 ≤16（约 8 个汉字或 16 个字母）")


def check_product_rules(d):
    m = d.get("manifest", {})
    r, c = m.get("role", {}), m.get("card")
    if d.get("template_id") != m.get("id"): err("template_id", "须与 manifest.id 一致")
    if d.get("name") != r.get("name"): err("name", "须与 manifest.role.name 一致")
    if "version" not in m: warn("/version", "建议显式写版本号，新建用 0.1.0")
    # Card
    if not isinstance(c, dict):
        err("/card", "必须有卡片"); c = {}
    tags = c.get("tags", [])
    card_writing_rules("/card", c.get("summary", ""), tags)
    if len(tags) != 3: err("/card/tags", f"须正好 3 个，现在 {len(tags)} 个；已满时先替换或删除")
    if not 3 <= len(c.get("capabilities", [])) <= 5: warn("/card/capabilities", "建议 3–5 条")
    if not 1 <= len(c.get("limitations", [])) <= 3: err("/card/limitations", "须 1–3 条，如实写做不到的事")
    if not 2 <= len(c.get("guardrails", [])) <= 3: err("/card/guardrails", "须 2–3 条")
    st = m.get("starter_tasks", [])
    if len(st) != 3: err("/starter_tasks", f"须正好 3 条，现在 {len(st)} 条")
    elif isinstance(st[0], dict):
        p0 = str(st[0].get("prompt", "")).rstrip()
        if p0.endswith(("：", ":")):
            warn("/starter_tasks/0/prompt", "第一条是开场提问，最好不依赖用户再补材料就能直接开始")
    for n, t in enumerate(st if isinstance(st, list) else []):
        if isinstance(t, dict) and isinstance(t.get("title"), str) and 32 < len(t["title"]) <= 40:
            warn(f"/starter_tasks/{n}/title", f"{len(t['title'])} 个字符，接近 40 的硬上限，建议再短一些")
    lines = [l for l in str(r.get("instructions", "")).split("\n") if l.strip()]
    if lines and any(not l.startswith(f"{n}. ") for n, l in enumerate(lines, 1)):
        warn("/role/instructions", "建议写成 1. 2. 3. 编号步骤，每步一行")
    if not r.get("boundary"): warn("/role/boundary", "建议写明边界（哪些事必须用户确认）")
    fg = m.get("first_guide")
    if fg is None:
        err("/first_guide", "须写首次引导（manifest 顶层 first_guide），见 draft-format.md")
    elif isinstance(fg, str):
        if len(unicodedata.normalize("NFC", fg)) > 300: warn("/first_guide", f"{len(fg)} 字，建议 ≤300 字（网页欢迎卡和 IM 欢迎语）")
        n = len([l for l in fg.split("\n") if l.strip()])
        if not 2 <= n <= 4: warn("/first_guide", "建议 2–4 行：我是谁能做什么 / 建议连接或提供什么 / 从示例任务开始")
    pe = d.get("publish_extras", {})
    if not isinstance(pe, dict): err("publish_extras", "必须是对象"); pe = {}
    for k in pe:
        if k == "first_guide": err("publish_extras/first_guide", "首次引导已移到 manifest 顶层 first_guide，请挪过去")
        elif k in ("name_en", "summary_en"):
            err(f"publish_extras/{k}", "已停用；英文名、英文介绍写进 manifest.i18n.en.role.name / card.summary")
        elif k != "avatar": err(f"publish_extras/{k}", "未知字段，publish_extras 只有 avatar")
    if pe.get("avatar") not in AVATARS: err("publish_extras/avatar", f"须为以下之一：{'、'.join(AVATARS)}")
    sk = d.get("suggested_skills", [])
    if not isinstance(sk, list): err("suggested_skills", "必须是数组"); sk = []
    if len(sk) > 20: err("suggested_skills", "最多 20 个")
    elif not 6 <= len(sk) <= 10 and not m.get("skills"):
        warn("suggested_skills", f"一个岗位建议挂 6–10 个技能，现在 {len(sk)} 个")
    for n, x in enumerate(sk):
        if not isinstance(x, dict) or not x.get("slug") or not x.get("name"):
            err(f"suggested_skills/{n}", "每项须含 slug 和 name")
    uniq("suggested_skills", sk, "slug")


def lint(v, path=""):
    if isinstance(v, dict):
        for k, x in v.items(): lint(x, f"{path}/{k}")
    elif isinstance(v, list):
        for i, x in enumerate(v): lint(x, f"{path}/{i}")
    elif isinstance(v, str):
        for rx, why in BANNED + BANNED_EN:
            mt = rx.search(v)
            if mt: err(path, f"措辞可能被安全扫描拒绝（{why}）：「{mt.group(0)}」，见 references/safety-wording.md")
        for rx in CREDS:
            if rx.search(v): err(path, "疑似凭据/密钥，不要写进专家设定")


def flat(v, p=""):
    if isinstance(v, dict):
        out = {}
        for k, x in v.items(): out.update(flat(x, f"{p}/{k}"))
        return out
    if isinstance(v, list) and v and all(isinstance(x, (dict, list)) for x in v):
        out = {}
        for i, x in enumerate(v): out.update(flat(x, f"{p}/{i}"))
        return out
    return {p: v}


def semver_key(v):
    m = SEMVER.match(v or "")
    return tuple(int(x) for x in m.groups()[:3]) if m else None


def main():
    a = sys.argv[1:]
    if not a or a[0].startswith("-"):
        print(__doc__); sys.exit(2)
    path, base, outp = a[0], None, None
    if "--base" in a: base = a[a.index("--base") + 1]
    if "--write-manifest" in a: outp = a[a.index("--write-manifest") + 1]
    no_i18n = "--no-i18n" in a
    raw = open(path, "rb").read()
    try:
        d = json.loads(raw.decode("utf-8"), object_pairs_hook=lambda kv: (
            dict(kv) if len({k for k, _ in kv}) == len(kv) else (_ for _ in ()).throw(ValueError("重复的 JSON 键"))))
    except Exception as e:
        print(f"❌ 草稿不是合法 JSON：{e}"); sys.exit(1)
    allowed = {"template_id", "name", "suggested_skills", "manifest", "publish_extras"}
    for k in d:
        if k not in allowed: err(k, "草稿里多了未知字段")
    m = d.get("manifest")
    if not isinstance(m, dict):
        print("❌ 缺少 manifest"); sys.exit(1)
    if "--detect-lang" in a:
        cl = content_lang(d)
        print(f"展示内容语言：{cl or '（无文字）'}")
        print({"zh": "建议询问是否加英文块（en）", "en": "建议询问是否加中文块（zh）",
               "mixed": "中英混杂，先问作者主要用哪种语言写的"}.get(cl, ""))
        sys.exit(0)
    if len(json.dumps(m, ensure_ascii=False).encode()) > 256 * 1024: err("/", "manifest 超过 256 KiB")
    t = check_manifest(m)
    check_product_rules(d)
    check_i18n(d)
    lint(d)
    if base:
        b = json.load(open(base, encoding="utf-8"))
        bm = b.get("manifest", b)
        if bm.get("id") != m.get("id"): err("/id", f"修改时 id 不能变（原 {bm.get('id')}）")
        ov, nv = semver_key(bm.get("version")), semver_key(m.get("version"))
        if not (ov and nv and nv > ov): err("/version", f"新版本 {m.get('version')} 须高于原版本 {bm.get('version')}")
        fo, fn = flat(b), flat(d)
        changed = sorted(k for k in set(fo) | set(fn) if fo.get(k) != fn.get(k))
        print("改动的字段：" + ("、".join(changed) if changed else "（无）"))
        for q in i18n_stale(b, d):
            warn(q, "原文改了、这条译文没改，可能过时；请重新翻译后给作者确认")
        if (b.get("manifest") or {}).get("i18n") and not m.get("i18n"):
            warn("/i18n", "原草稿有语言块，这一版去掉了；如果不是作者要求的，请保留并同步译文")
    print(f"注入估算：约 {t} token（上限 2000）")
    for w in warns: print("⚠️  " + w)
    for e in errors: print("❌ " + e)
    if errors:
        print(f"结果：{len(errors)} 个错误，需修改后重跑"); sys.exit(1)
    if outp:
        em = export_manifest(d, no_i18n)
        with open(outp, "w", encoding="utf-8") as f:
            json.dump(em, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print(f"已导出 manifest：{outp}" + ("（含语言块 " + "、".join(em["i18n"]) + "）" if em.get("i18n") else ""))
        avatar = (d.get("publish_extras") or {}).get("avatar")
        if avatar:
            print(f"预检和提交时带上头像：\"iconPreset\":\"{avatar}\"")
    print(f"✅ 自检通过（{len(warns)} 条提醒）")


if __name__ == "__main__":
    main()
