#!/usr/bin/env python3
"""Validate and package a skill (standard library only).

Usage: python3 package_skill.py <skill-dir> [out-dir] [--meta <listing-info.json>]
Runs every check of validate_skill.py first; when they pass, zips the directory's contents (SKILL.md at the top level
of the archive) into <out-dir>/<name>-<version>.zip and prints the size and SHA-256.
__pycache__, .pyc and .DS_Store are skipped.
"""
import hashlib, os, sys, zipfile

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import validate_skill as v

SKIP_DIRS = {"__pycache__"}
SKIP_FILES = (".pyc", ".DS_Store")


def main():
    a = [x for x in sys.argv[1:]]
    meta = None
    if "--meta" in a:
        i = a.index("--meta"); meta = a[i + 1]; del a[i:i + 2]
    if not a:
        print(__doc__); sys.exit(2)
    pkg = os.path.normpath(a[0]); out = a[1] if len(a) > 1 else "."
    fm = v.check_pkg(pkg) or {}
    if meta: v.check_meta(meta, fm)
    for w in v.warns: print("⚠️  " + w)
    if v.errors:
        for e in v.errors: print("❌ " + e)
        print("校验未通过，没有打包"); sys.exit(1)
    os.makedirs(out, exist_ok=True)
    zp = os.path.join(out, f"{fm['name']}-{fm.get('version', '0.0.0')}.zip")
    n = 0
    with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, fs in os.walk(pkg):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            for f in sorted(fs):
                if f.endswith(SKIP_FILES): continue
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, pkg).replace(os.sep, "/")); n += 1
    data = open(zp, "rb").read()
    print(f"✅ 已打包：{zp}（{n} 个文件，{len(data)} 字节，sha256 {hashlib.sha256(data).hexdigest()}）")


if __name__ == "__main__":
    main()
