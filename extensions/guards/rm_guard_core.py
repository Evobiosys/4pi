# SPDX-License-Identifier: LicenseRef-AMPL-1.0
"""rm-guard core: one logic file that an agent harness calls before it runs a bash command (the pi adapter is extensions/rm-guard.ts).

Decision for a bash command string:
  rewrite  `rm [flags] <paths>` outside scratch space -> `trash <paths>` (Finder Trash, restorable; Finder empties it after 30 days
           when "Remove items from Trash after 30 days" is on). Flags are dropped; every other part of the command line is kept.
  allow    rm whose every path is absolute and under /tmp, /private/tmp, $TMPDIR, /var/folders, or ends in a regenerable dir
           (node_modules, dist, build, target, .cache, __pycache__, .venv, coverage, DerivedData, releases); `trash ...`; everything else.
  block    rm on "." ".." "~" "/" "*" or any glob (trash would take the whole tree); find -delete / -exec rm; rsync --delete;
           git clean -f*; git checkout/restore of the whole tree. These cannot be routed through the Trash: archive instead.

CLI:  rm_guard_core.py --check '<command>'   -> JSON {"action": "allow"|"rewrite"|"block", "command": <possibly rewritten>, "reason": str}
      rm_guard_core.py --self-test            -> runs the table below, exit 1 on any mismatch
"""
import json
import os
import re
import sys

SCRATCH = ("/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/")
REGEN = {"node_modules", "dist", "build", "target", ".cache", "__pycache__", ".venv", "coverage", "DerivedData", "releases"}
SPLIT = re.compile(r"(\n|&&|\|\||;|\|)")
PREFIX = re.compile(r"^(\s*)((?:sudo\s+|env\s+\S+=\S+\s+|[A-Z_]+=\S+\s+)*)")
BARE = re.compile(r"\.|\.\.|~|/|\$\w+/?")
TRASH_BIN = "/usr/bin/trash" if os.path.exists("/usr/bin/trash") else "trash"


def scratch_ok(p: str) -> bool:
    tmp = os.environ.get("TMPDIR")
    if tmp and p.startswith(tmp.rstrip("/") + "/"):
        return True
    if p.startswith(SCRATCH):
        return True
    return p.startswith("/") and p.rstrip("/").split("/")[-1] in REGEN


def judge_simple(simple: str):
    """-> (action, replacement_or_None, reason) for one simple command."""
    m = PREFIX.match(simple)
    lead, prefix = m.group(1), m.group(2)
    body = simple[m.end():]
    tail = body[len(body.rstrip()):]
    t = body.split()
    if not t:
        return "allow", None, ""
    binary = t[0].split("/")[-1]
    if binary == "rm":
        paths = [x for x in t[1:] if not x.startswith("-")]
        if any(BARE.fullmatch(p) or "*" in p or "?" in p for p in paths):
            return "block", None, f"rm on a bare or glob target ({' '.join(paths)}); move the items into a dated archive folder instead"
        if not paths or all(scratch_ok(p) for p in paths):
            return "allow", None, ""
        return "rewrite", f"{lead}{prefix}{TRASH_BIN} {' '.join(paths)}{tail}", f"rm -> trash ({' '.join(paths)}): restorable from the Finder Trash"
    if binary == "find" and re.search(r"\s(-delete|-exec\s+rm)\b", body):
        return "block", None, "find -delete / find -exec rm cannot go through the Trash: `find ... -exec trash {} +` or archive"
    if binary == "rsync" and "--delete" in body:
        return "block", None, "rsync --delete removes files unrecoverably; run it without --delete"
    if binary == "git" and re.search(r"\bclean\s+(-\S*f|--force)", body):
        return "block", None, "git clean -f removes untracked files unrecoverably; trash them by name"
    if binary == "git" and re.search(r"\b(checkout|restore)\s+(--\s+)?\.(\s|$)", body):
        return "block", None, "git checkout/restore of the whole tree discards every local change; name the files"
    return "allow", None, ""


def check(cmd: str) -> dict:
    parts = SPLIT.split(cmd)
    out, reasons, action = [], [], "allow"
    for part in parts:
        if SPLIT.fullmatch(part):
            out.append(part)
            continue
        a, repl, why = judge_simple(part)
        if a == "block":
            return {"action": "block", "command": cmd, "reason": why}
        if a == "rewrite":
            action = "rewrite"
            reasons.append(why)
            out.append(repl)
        else:
            out.append(part)
    return {"action": action, "command": "".join(out), "reason": "; ".join(reasons)}


TABLE = [
    ("rm -rf docs/old/shots", "rewrite", "/usr/bin/trash docs/old/shots"),
    ("rm -rf /tmp/x/y", "allow", None),
    ("rm -rf node_modules", "rewrite", "/usr/bin/trash node_modules"),
    ("rm -rf /home/u/proj/node_modules", "allow", None),
    ("cd /x && rm -r ../docs", "rewrite", "cd /x && /usr/bin/trash ../docs"),
    ("rm foo.txt", "rewrite", "/usr/bin/trash foo.txt"),
    ("rm -rf *", "block", None),
    ("rm -rf .", "block", None),
    ("find . -name '*.png' -delete", "block", None),
    ("git clean -fd", "block", None),
    ("rsync -a --delete a/ b/", "block", None),
    ("trash /x/y", "allow", None),
    ("ls -la; rm -f a.txt b.txt | cat", "rewrite", "ls -la; /usr/bin/trash a.txt b.txt | cat"),
    ("sudo rm -rf /opt/thing", "rewrite", "sudo /usr/bin/trash /opt/thing"),
]


def self_test() -> int:
    bad = 0
    for cmd, action, rewritten in TABLE:
        r = check(cmd)
        ok = r["action"] == action and (rewritten is None or r["command"] == rewritten)
        print(("PASS" if ok else "FAIL"), f"{cmd!r:45} -> {r['action']}", r["command"] if r["action"] == "rewrite" else "")
        bad += 0 if ok else 1
    return 1 if bad else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    if "--check" in sys.argv:
        print(json.dumps(check(sys.argv[sys.argv.index("--check") + 1])))
