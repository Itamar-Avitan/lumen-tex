#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
"""
Self-contained POSIX remote helper for Lumen TeX SshTransport.
Zero third-party dependencies; runs via Python 3 stdin/exec bootstrap.
"""
import base64
import ctypes
import difflib
import errno
import fcntl
import hashlib
import json
import os
import posixpath
import re
import select
import shlex
import shutil
import signal
import stat as stat_mod
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from urllib.parse import urlparse

_DRAFT_GRAPHICX_SNIPPET = "\\PassOptionsToPackage{draft}{graphicx}"
_DOCCLASS_RE = re.compile(r"\\documentclass\b")


def _inject_draft_graphicx(text):
    if not text or _DRAFT_GRAPHICX_SNIPPET in text:
        return text
    parts = re.split(r"(\r\n|\n|\r)", text)
    for i in range(0, len(parts), 2):
        line = parts[i]
        comment_idx = -1
        j = 0
        while j < len(line):
            if line[j] == "\\":
                j += 2
                continue
            if line[j] == "%":
                comment_idx = j
                break
            j += 1
        code_part = line[:comment_idx] if comment_idx >= 0 else line
        m = _DOCCLASS_RE.search(code_part)
        if m:
            parts[i] = line[: m.start()] + _DRAFT_GRAPHICX_SNIPPET + line[m.start() :]
            return "".join(parts)
    return text


def _chunk_pdf_bytes(buf):
    min_chunk = 4096
    max_chunk = 65536
    n = len(buf)
    pos = 0
    pending_start = -1
    pending_end = -1
    out = []

    def _flush_pending():
        nonlocal pending_start, pending_end
        if pending_start >= 0 and pending_end > pending_start:
            sl = buf[pending_start:pending_end]
            out.append((hashlib.sha256(sl).hexdigest()[:12], sl))
        pending_start = -1
        pending_end = -1

    while pos < n:
        lf_idx = buf.find(b"endobj\n", pos)
        crlf_idx = buf.find(b"endobj\r\n", pos)
        seg_end = n
        if lf_idx >= 0:
            seg_end = lf_idx + 7
        if crlf_idx >= 0:
            cand = crlf_idx + 8
            if cand < seg_end:
                seg_end = cand
        seg_len = seg_end - pos

        if seg_len >= min_chunk:
            _flush_pending()
            off = pos
            while off < seg_end:
                next_off = min(seg_end, off + max_chunk)
                sl = buf[off:next_off]
                out.append((hashlib.sha256(sl).hexdigest()[:12], sl))
                off = next_off
        else:
            if pending_start < 0:
                pending_start = pos
            pending_end = seg_end
            if pending_end - pending_start >= min_chunk:
                _flush_pending()
        pos = seg_end

    _flush_pending()
    return out


def _encode_pdf_delta(pdf_raw, known_ids):
    if len(pdf_raw) < 16384 or not known_ids:
        return None
    known_set = set(known_ids)
    chunks = _chunk_pdf_bytes(pdf_raw)
    recipe = []
    misses = []
    miss_offset = 0
    hits = 0
    for cid, cbytes in chunks:
        if cid in known_set:
            recipe.append(cid)
            hits += 1
        else:
            misses.append(cbytes)
            recipe.append([miss_offset, len(cbytes)])
            miss_offset += len(cbytes)
    if hits == 0:
        return None
    miss_buf = b"".join(misses)
    miss_zlib = zlib.compress(miss_buf, 6)
    if len(miss_zlib) + len(recipe) * 16 >= len(pdf_raw) * 0.85:
        return None
    return {
        "recipe": recipe,
        "missZlibB64": base64.b64encode(miss_zlib).decode("ascii"),
    }

MAX_SCAN_DEPTH = 6
MAX_SCAN_ENTRIES = 20000
MAX_SCAN_DOCS = 300
MAX_TEX_BYTES = 4 * 1024 * 1024
MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_LIST_FILES = 3000
MAX_ENGINE_RUNS = 4
STEP_TIMEOUT_S = 180
DUMP_TIMEOUT_S = 120
LOG_TAIL_BYTES = 12 * 1024

SKIP_DIRS = {
    "node_modules",
    "build",
    "dist",
    "out",
    "target",
    "vendor",
    "__pycache__",
    ".git",
    ".orca",
    ".lumen-review",
    ".lumen",
}
EXCLUDED_FILES = {".lumen-review.json", ".lumen-review.json.tmp"}
TEX_EXTS = {".tex", ".ltx", ".latex"}
BIB_EXTS = {".bib"}
STYLE_EXTS = {".sty", ".cls", ".bst", ".clo", ".def", ".dtx"}
IMAGE_EXTS_ORDER = ["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf"]
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg", ".gif", ".tif", ".tiff"}
IMAGE_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "svg": "image/svg+xml",
    "pdf": "application/pdf",
    "eps": "application/postscript",
    "tif": "image/tiff",
    "tiff": "image/tiff",
}
SENSITIVE_NAME_RE = re.compile(
    r"^(?:\.env(?:\..*)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|id_ecdsa(?:\.pub)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|\.npmrc|\.netrc)$",
    re.I,
)
SAFE_REV_RE = re.compile(r"^(WORKTREE|OVERLAY|[A-Za-z0-9._/~^-]+)$")

TOOL_NAMES = [
    "latexmk",
    "latex",
    "pdflatex",
    "xelatex",
    "lualatex",
    "dvilualatex",
    "bibtex",
    "biber",
    "kpsewhich",
    "tlmgr",
    "miktex",
    "mpm",
    "latexdiff",
    "latexpand",
    "git-latexdiff",
    "git",
    "gh",
    "dvisvgm",
    "pdftocairo",
    "mutool",
    "pdftoppm",
]
SYSTEM_RC = [
    "/opt/local/share/latexmk/LatexMk",
    "/usr/local/share/latexmk/LatexMk",
    "/usr/local/lib/latexmk/LatexMk",
    "/etc/LatexMk",
    "/etc/latexmk/LatexMk",
]

DOCUMENTCLASS_RE = re.compile(r"^[^%\n]*\\documentclass\b", re.M)
MAGIC_ROOT_RE = re.compile(r"^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$", re.I | re.M)
MAGIC_PROGRAM_RE = re.compile(r"^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*([a-z0-9._-]+)\s*$", re.I | re.M)
UNICODE_PACKAGES_RE = re.compile(
    r"^[^%\n]*\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|polyglossia|xeCJK|mathspec)\b",
    re.M,
)
LUA_PACKAGES_RE = re.compile(
    r"(?:^[^%\n]*\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:luaotfload|luacode|luatexbase|luacolor)\b|\\directlua\b|\\luaexec\b)",
    re.M,
)
UNSAFE_PREAMBLE_RE = re.compile(
    r"\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:minted|pythontex|svg|epstopdf|currfile|standalone|subfiles|docmute|bibentry|tikzexternalize)\b"
)
LOCAL_INPUT_RE = re.compile(
    r"\\(?:input|include|usepackage|RequirePackage|documentclass|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}"
)
RERUN_RE = re.compile(
    r"Rerun to get|Label\(s\) may have changed|Please rerun|Package rerunfilecheck Warning|There were undefined references|Citation.*undefined|Table widths have changed",
    re.I,
)
EMERGENCY_STOP_RE = re.compile(r"^! Emergency stop|Fatal error occurred", re.M)
BIBDATA_RE = re.compile(r"\\bibdata\{")

SECTION_RE = re.compile(r"\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{")
INCLUDE_RE = re.compile(r"\\(input|include|subfile|InputIfFileExists)\s*\{([^}]+)\}")
IMPORT_RE = re.compile(r"\\(?:sub)?import\s*\{([^}]*)\}\s*\{([^}]+)\}")
LABEL_RE = re.compile(r"\\label\s*\{([^}]+)\}")
NEWCOMMAND_RE = re.compile(r"\\(?:new|renew|provide)command\*?\s*\{?\s*\\([A-Za-z@]+)\s*\}?\s*(?:\[(\d)\])?")
DEF_RE = re.compile(r"\\(?:def|gdef|edef|let)\s*\\([A-Za-z@]+)")
MATHOP_RE = re.compile(r"\\DeclareMathOperator\*?\s*\{\s*\\([A-Za-z]+)\s*\}")
NEWENV_RE = re.compile(r"\\(?:new|renew)environment\s*\{([^}]+)\}\s*(?:\[(\d)\])?")
NEWTHEOREM_RE = re.compile(r"\\newtheorem\*?\s*\{([^}]+)\}")
BIBLIOGRAPHY_RE = re.compile(r"\\bibliography\s*\{([^}]+)\}")
ADDBIB_RE = re.compile(r"\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}")
BIBITEM_RE = re.compile(r"\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}")
USEPACKAGE_RE = re.compile(r"\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}")
SECTION_LEVELS = {"part": 0, "chapter": 1, "section": 2, "subsection": 3, "subsubsection": 4, "paragraph": 5}


class PathTraversalError(Exception):
    pass


def is_safe_rel(rel, allow_empty=False):
    if not isinstance(rel, str):
        return False
    if "\x00" in rel:
        return False
    if rel == "" or rel == ".":
        return allow_empty
    if rel.startswith("/") or rel.startswith("\\"):
        return False
    if len(rel) >= 2 and rel[1] == ":" and rel[0].isalpha():
        return False
    parts = rel.replace("\\", "/").split("/")
    if any(part == ".." for part in parts):
        return False
    return True


def is_review_sidecar_path(rel):
    if not isinstance(rel, str) or not rel:
        return False
    norm = rel.replace("\\", "/")
    parts = [p for p in norm.split("/") if p]
    if not parts:
        return False
    for i, part in enumerate(parts):
        lower = part.lower()
        if lower == ".lumen-review" or lower.startswith(".lumen-review.tmp-"):
            return True
        if lower == ".lumen" and i + 1 < len(parts) and parts[i + 1].lower() == "agent-suggestions":
            return True
    base = parts[-1].lower()
    return (
        base in EXCLUDED_FILES
        or base.startswith(".lumen-review.json.")
        or base.startswith(".lumen-review.tmp-")
    )


def is_sensitive_rel(rel, allow_review_sidecar=False):
    norm = rel.replace("\\", "/")
    parts = [p for p in norm.split("/") if p]
    if any(p in (".git", "..") for p in parts):
        return True
    if any(p == ".lumen-review" or p.startswith(".lumen-review.tmp-") for p in parts):
        return True
    base = parts[-1] if parts else ""
    if allow_review_sidecar and norm == ".lumen-review.json":
        return False
    return bool(SENSITIVE_NAME_RE.match(base))


def redact(text, extra_secrets=None):
    if not text:
        return ""
    out = str(text)
    if extra_secrets:
        for secret in extra_secrets:
            if isinstance(secret, str):
                s = secret.strip()
                if len(s) >= 4 and s in out:
                    out = out.replace(s, "[REDACTED]")
    out = re.sub(r"://[^/@\s]+@", "://***@", out)
    out = re.sub(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b", "[REDACTED_GH_TOKEN]", out)
    out = re.sub(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b", "[REDACTED_GH_PAT]", out)
    out = re.sub(r"overleaf_session2=[^;\s]+", "overleaf_session2=[REDACTED]", out, flags=re.I)
    out = re.sub(r"Authorization:\s*[^\r\n]+", "Authorization: [REDACTED]", out, flags=re.I)
    return out


def _resolve_missing_target(real_ws, candidate):
    parts = []
    cur = candidate
    while True:
        if os.path.exists(cur) or os.path.islink(cur):
            real_existing = os.path.realpath(cur)
            if real_existing != real_ws and not real_existing.startswith(real_ws + os.sep):
                raise PathTraversalError("path_traversal_rejected")
            resolved = os.path.join(real_existing, *reversed(parts)) if parts else real_existing
            if resolved != real_ws and not resolved.startswith(real_ws + os.sep):
                raise PathTraversalError("path_traversal_rejected")
            return resolved
        parent, name = os.path.split(cur)
        if not parent or parent == cur:
            raise PathTraversalError("path_traversal_rejected")
        parts.append(name)
        cur = parent


def resolve_contained(real_ws, rel, allow_empty=False, allow_missing=False):
    if not is_safe_rel(rel, allow_empty=allow_empty):
        raise PathTraversalError("path_traversal_rejected")
    if rel in ("", "."):
        return real_ws
    rel_clean = rel.replace("\\", "/")
    candidate = os.path.normpath(os.path.join(real_ws, rel_clean))
    if candidate != real_ws and not candidate.startswith(real_ws + os.sep):
        raise PathTraversalError("path_traversal_rejected")
    if os.path.exists(candidate) or os.path.islink(candidate):
        resolved = os.path.realpath(candidate)
        if resolved != real_ws and not resolved.startswith(real_ws + os.sep):
            raise PathTraversalError("path_traversal_rejected")
        return resolved
    if not allow_missing:
        _resolve_missing_target(real_ws, candidate)
        return candidate
    return _resolve_missing_target(real_ws, candidate)


def is_excluded_name(name):
    lower = name.lower()
    return (
        lower in EXCLUDED_FILES
        or lower == ".lumen-review"
        or lower == ".lumen"
        or lower.startswith(".lumen-review.json.")
        or lower.startswith(".lumen-review.tmp-")
    )


def is_contained_dir_entry(real_ws, path):
    try:
        resolved = os.path.realpath(path)
    except OSError:
        return False
    return resolved == real_ws or resolved.startswith(real_ws + os.sep)


def expand_home(p):
    if not p:
        return ""
    if p == "~":
        return os.path.expanduser("~")
    if p.startswith("~/"):
        return os.path.join(os.path.expanduser("~"), p[2:])
    return p


def search_dirs(extra_dir=""):
    home = os.path.expanduser("~")
    dirs = []
    if extra_dir:
        dirs.append(expand_home(str(extra_dir).strip()))
    path_env = os.environ.get("PATH", "")
    for d in path_env.split(os.pathsep):
        if d:
            dirs.append(d)
    if sys.platform == "darwin":
        dirs.extend(["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"])
    dirs.extend(["/usr/bin", "/usr/local/bin", "/bin"])
    dirs.extend(
        [
            os.path.join(home, ".local", "bin"),
            os.path.join(home, "bin"),
            os.path.join(home, ".nix-profile", "bin"),
            "/run/current-system/sw/bin",
            "/nix/var/nix/profiles/default/bin",
            os.path.join(home, ".guix-profile", "bin"),
        ]
    )
    tl_roots = ["/usr/local/texlive", "/opt/texlive", os.path.join(home, "texlive"), os.path.join(home, ".local", "texlive")]
    for tl_root in tl_roots:
        try:
            years = sorted([y for y in os.listdir(tl_root) if re.fullmatch(r"\d{4}", y)], reverse=True)
        except OSError:
            continue
        for year in years:
            bin_dir = os.path.join(tl_root, year, "bin")
            try:
                for arch in sorted(os.listdir(bin_dir)):
                    dirs.append(os.path.join(bin_dir, arch))
            except OSError:
                pass
    for base in [os.path.join(home, "Library", "TinyTeX", "bin"), os.path.join(home, ".TinyTeX", "bin")]:
        try:
            for arch in sorted(os.listdir(base)):
                dirs.append(os.path.join(base, arch))
        except OSError:
            pass
    seen = set()
    unique = []
    for d in dirs:
        if d and d not in seen:
            seen.add(d)
            unique.append(d)
    return unique


def probe_tools(extra_dir=""):
    dirs = search_dirs(extra_dir)
    tools = {}
    for name in TOOL_NAMES:
        found = None
        for d in dirs:
            cand = os.path.join(d, name)
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                found = cand
                break
        tools[name] = found
    tex = describe_tex(tools)
    return {
        "tools": tools,
        "dirs": dirs,
        "tex": tex,
        "platform": sys.platform,
        "home": os.path.expanduser("~"),
    }


def describe_tex(tools):
    engine = tools.get("pdflatex") or tools.get("xelatex") or tools.get("lualatex") or tools.get("latexmk")
    if not engine:
        return {"kind": "none"}
    where = engine.replace("\\", "/")
    if "miktex" in where.lower() or ((tools.get("miktex") or tools.get("mpm")) and not tools.get("tlmgr")):
        return {"kind": "miktex", "bin": os.path.dirname(engine)}
    if "/tinytex/" in where.lower():
        return {"kind": "tinytex", "bin": os.path.dirname(engine), "userWritable": True}
    if "/Library/TeX/" in where or (sys.platform == "darwin" and "/texlive/" in where):
        return {"kind": "mactex", "bin": os.path.dirname(engine), "userWritable": False}
    if re.search(r"/texlive/\d{4}/", where):
        return {"kind": "texlive", "bin": os.path.dirname(engine), "userWritable": os.access(os.path.dirname(engine), os.W_OK)}
    if re.search(r"/nix/|/\.nix-profile/|/run/current-system/", where):
        return {"kind": "nix", "bin": os.path.dirname(engine)}
    return {"kind": "system", "bin": os.path.dirname(engine)}


def scan_tex_files(real_ws, only_main=False):
    docs = []
    dirs = set()
    visited = 0
    queue = [(real_ws, 0)]
    while queue and len(docs) < MAX_SCAN_DOCS and visited < MAX_SCAN_ENTRIES:
        cur_dir, depth = queue.pop(0)
        try:
            entries = sorted(os.scandir(cur_dir), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            visited += 1
            name = entry.name
            if is_excluded_name(name):
                continue
            full = os.path.join(cur_dir, name)
            if not is_contained_dir_entry(real_ws, full):
                continue
            try:
                is_dir = entry.is_dir(follow_symlinks=True)
                is_file = entry.is_file(follow_symlinks=True)
            except OSError:
                continue
            if is_dir:
                if depth < MAX_SCAN_DEPTH and not name.startswith(".") and name not in SKIP_DIRS:
                    queue.append((full, depth + 1))
            elif is_file and os.path.splitext(name)[1].lower() in TEX_EXTS:
                rel = posixpath.normpath(os.path.relpath(full, real_ws).replace(os.sep, "/"))
                dir_rel = posixpath.dirname(rel)
                dirs.add("" if dir_rel == "." else dir_rel)
                if only_main:
                    try:
                        with open(full, "rb") as f:
                            head = f.read(256 * 1024).decode("utf-8", errors="replace")
                        if not DOCUMENTCLASS_RE.search(head):
                            continue
                    except OSError:
                        continue
                docs.append(rel)
    return docs, sorted(dirs)


def line_similarity(left_text, right_text):
    left = left_text.split("\n")
    right_lines = right_text.split("\n")
    counts = {}
    for line in right_lines:
        counts[line] = counts.get(line, 0) + 1
    shared = 0
    for line in left:
        c = counts.get(line, 0)
        if c > 0:
            shared += 1
            counts[line] = c - 1
    return shared / max(len(left), len(right_lines), 1)


def op_ping(req):
    info = probe_tools(req.get("extraTexBinDir", ""))
    return {"ok": True, **info}


def op_locate(req):
    roots = req.get("workspaceRoots") or []
    target_sha = req.get("sha256") or ""
    target_sha_lf = req.get("sha256Lf") or target_sha
    target_bytes = req.get("bytes")
    target_text = req.get("text")
    target_text_lf = target_text.replace("\r\n", "\n") if isinstance(target_text, str) else None
    out = []
    for root in roots:
        if not root or not os.path.isdir(root):
            out.append({"root": root, "exact": [], "scored": [], "error": "workspace_not_found"})
            continue
        real_ws = os.path.realpath(root)
        docs, _ = scan_tex_files(real_ws, only_main=False)
        exact = []
        scored = []
        for rel in docs:
            full = os.path.join(real_ws, rel)
            if not is_contained_dir_entry(real_ws, full):
                continue
            try:
                st = os.stat(full)
                if st.st_size > MAX_TEX_BYTES:
                    continue
                with open(full, "rb") as f:
                    raw = f.read()
            except OSError:
                continue
            sha = hashlib.sha256(raw).hexdigest()
            sha_lf = hashlib.sha256(raw.replace(b"\r\n", b"\n")).hexdigest()
            if (target_bytes is not None and st.st_size == target_bytes and sha == target_sha) or (
                target_sha_lf and sha_lf == target_sha_lf
            ):
                exact.append({"file": rel})
            elif not exact and target_text_lf is not None:
                content = raw.decode("utf-8", errors="replace").replace("\r\n", "\n")
                score = line_similarity(target_text_lf, content)
                if score > 0.05:
                    scored.append({"file": rel, "score": score})
        scored.sort(key=lambda item: item["score"], reverse=True)
        out.append({"root": root, "exact": exact, "scored": scored[:25]})
    return {"ok": True, "results": out}


def op_list_tex(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    files, dirs = scan_tex_files(real_ws, only_main=not req.get("all", True))
    return {"ok": True, "files": files, "dirs": dirs}


def op_read_tex(req):
    ws = req.get("workspaceRoot")
    rel = req.get("rel")
    max_bytes = int(req.get("maxBytes") or MAX_TEX_BYTES)
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, rel, allow_empty=False, allow_missing=False)
    real_rel = os.path.relpath(target, real_ws).replace(os.sep, "/")
    if is_sensitive_rel(real_rel, allow_review_sidecar=False) or is_review_sidecar_path(real_rel):
        return {"ok": False, "error": "path_traversal_rejected"}
    if not os.path.isfile(target):
        return {"ok": True, "found": False}
    st = os.stat(target)
    if st.st_size > max_bytes:
        return {"ok": False, "error": "file_too_large", "size": st.st_size}
    with open(target, "rb") as f:
        raw = f.read()
    if b"\x00" in raw:
        return {"ok": False, "error": "binary_file_rejected"}
    return {
        "ok": True,
        "found": True,
        "size": len(raw),
        "mtimeMs": st.st_mtime * 1000.0,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "sha256Lf": hashlib.sha256(raw.replace(b"\r\n", b"\n")).hexdigest(),
        "text": raw.decode("utf-8", errors="replace"),
    }


def compute_review_digest(real_ws):
    entries = []
    max_mtime_ns = 0
    total_size = 0
    legacy_path = os.path.join(real_ws, ".lumen-review.json")
    if os.path.isfile(legacy_path) and is_contained_dir_entry(real_ws, legacy_path):
        try:
            st = os.stat(legacy_path)
            entries.append((".lumen-review.json", st.st_mtime_ns, st.st_size))
            max_mtime_ns = max(max_mtime_ns, st.st_mtime_ns)
            total_size += st.st_size
        except OSError:
            pass
    rev_dir = os.path.join(real_ws, ".lumen-review")
    if os.path.isdir(rev_dir) and is_contained_dir_entry(real_ws, rev_dir):
        for dirpath, dirnames, filenames in os.walk(rev_dir, followlinks=False):
            dirnames.sort()
            filenames.sort()
            for fname in filenames:
                if not fname.endswith(".json"):
                    continue
                full = os.path.join(dirpath, fname)
                if os.path.islink(full) or not is_contained_dir_entry(real_ws, full):
                    continue
                try:
                    st = os.stat(full)
                    rel = os.path.relpath(full, real_ws).replace(os.sep, "/")
                    entries.append((rel, st.st_mtime_ns, st.st_size))
                    max_mtime_ns = max(max_mtime_ns, st.st_mtime_ns)
                    total_size += st.st_size
                except OSError:
                    continue
                if len(entries) >= 5000:
                    break
            if len(entries) >= 5000:
                break
    return f"{len(entries)}:{max_mtime_ns}:{total_size}"


def list_agent_suggestions(real_ws):
    sdir = os.path.join(real_ws, ".lumen", "agent-suggestions")
    if not os.path.isdir(sdir) or os.path.islink(sdir) or not is_contained_dir_entry(real_ws, sdir):
        return []
    out = []
    try:
        names = sorted(os.listdir(sdir))
    except OSError:
        return []
    for name in names:
        if name.startswith(".") or not name.endswith(".json"):
            continue
        full = os.path.join(sdir, name)
        if os.path.islink(full) or not is_contained_dir_entry(real_ws, full):
            continue
        try:
            st = os.stat(full)
            if not os.path.isfile(full):
                continue
            out.append({
                "name": name,
                "rel": f".lumen/agent-suggestions/{name}",
                "size": st.st_size,
                "mtimeMs": st.st_mtime * 1000.0,
            })
        except OSError:
            continue
    return out


def op_stat_inputs(req):
    ws = req.get("workspaceRoot")
    rel_paths = req.get("relPaths") or []
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    stats = {}
    for rel in rel_paths:
        if not isinstance(rel, str):
            continue
        norm_rel = rel.replace("\\", "/")
        base = posixpath.basename(norm_rel)
        if is_excluded_name(base) or is_review_sidecar_path(norm_rel) or is_sensitive_rel(norm_rel, allow_review_sidecar=False):
            stats[rel] = None
            continue
        target = resolve_contained(real_ws, rel, allow_empty=False, allow_missing=False)
        try:
            st = os.stat(target)
            stats[rel] = {"size": st.st_size, "mtimeMs": st.st_mtime * 1000.0}
        except OSError:
            stats[rel] = None
    out = {"ok": True, "stats": stats}
    if req.get("reviewDigest"):
        out["reviewDigest"] = compute_review_digest(real_ws)
    if req.get("agentSuggestions"):
        out["agentSuggestions"] = list_agent_suggestions(real_ws)
    return out


def is_main_tex(path):
    try:
        with open(path, "rb") as f:
            head = f.read(256 * 1024).decode("utf-8", errors="replace")
        return bool(DOCUMENTCLASS_RE.search(head))
    except OSError:
        return False


def op_resolve_root(req):
    ws = req.get("workspaceRoot")
    file_rel = req.get("fileRel")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, file_rel, allow_empty=False, allow_missing=False)
    try:
        with open(target, "rb") as f:
            head = f.read(64 * 1024).decode("utf-8", errors="replace")
    except OSError:
        return {"ok": True, "rootRel": file_rel.replace("\\", "/")}

    magic = MAGIC_ROOT_RE.search(head)
    if magic:
        raw_ref = magic.group(1).strip()
        if (raw_ref.startswith('"') and raw_ref.endswith('"')) or (raw_ref.startswith("'") and raw_ref.endswith("'")):
            raw_ref = raw_ref[1:-1].strip()
        if raw_ref:
            cand = os.path.normpath(os.path.join(os.path.dirname(target), raw_ref))
            if not (is_contained_dir_entry(real_ws, cand) and os.path.isfile(cand)) and not os.path.splitext(cand)[1]:
                cand_tex = cand + ".tex"
                if is_contained_dir_entry(real_ws, cand_tex) and os.path.isfile(cand_tex):
                    cand = cand_tex
            if is_contained_dir_entry(real_ws, cand) and os.path.isfile(cand):
                return {"ok": True, "rootRel": os.path.relpath(os.path.realpath(cand), real_ws).replace(os.sep, "/"), "realWs": real_ws}

    if DOCUMENTCLASS_RE.search(head):
        return {"ok": True, "rootRel": os.path.relpath(target, real_ws).replace(os.sep, "/"), "realWs": real_ws}

    preferred = {"main.tex", "thesis.tex", "paper.tex", "report.tex"}
    cur_dir = os.path.dirname(target)
    while True:
        try:
            names = sorted(n for n in os.listdir(cur_dir) if os.path.splitext(n)[1].lower() in TEX_EXTS)
        except OSError:
            names = []
        names.sort(key=lambda n: (0 if n in preferred else 1, n))
        for name in names:
            cand = os.path.join(cur_dir, name)
            if cand != target and is_contained_dir_entry(real_ws, cand) and is_main_tex(cand):
                return {"ok": True, "rootRel": os.path.relpath(os.path.realpath(cand), real_ws).replace(os.sep, "/"), "realWs": real_ws}
        if cur_dir == real_ws or os.path.dirname(cur_dir) == cur_dir:
            break
        cur_dir = os.path.dirname(cur_dir)

    return {"ok": True, "rootRel": os.path.relpath(target, real_ws).replace(os.sep, "/"), "realWs": real_ws}


def op_choose_engine(req):
    ws = req.get("workspaceRoot")
    root_rel = req.get("rootRel")
    setting = req.get("setting") or "auto"
    if setting and setting != "auto":
        return {"ok": True, "engine": setting}
    if not ws or not os.path.isdir(ws):
        return {"ok": True, "engine": "pdflatex"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, root_rel, allow_empty=False, allow_missing=False)
    try:
        with open(target, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return {"ok": True, "engine": "pdflatex"}
    magic = MAGIC_PROGRAM_RE.search(text)
    if magic:
        name = re.sub(r"(?:-dev|\.exe)$", "", magic.group(1).lower())
        if name.startswith("xe"):
            return {"ok": True, "engine": "xelatex"}
        if name.startswith("lua"):
            return {"ok": True, "engine": "lualatex"}
        if name.startswith("pdf"):
            return {"ok": True, "engine": "pdflatex"}
    preamble = re.split(r"\\begin\s*\{document\}", text, maxsplit=1)[0]
    if LUA_PACKAGES_RE.search(preamble):
        return {"ok": True, "engine": "lualatex"}
    return {"ok": True, "engine": "xelatex" if UNICODE_PACKAGES_RE.search(preamble) else "pdflatex"}


def trusted_rc_files():
    home = os.path.expanduser("~")
    config = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    user = [os.path.join(config, "latexmk", "latexmkrc"), os.path.join(home, ".latexmkrc")]
    return [f for f in SYSTEM_RC + user if os.path.isfile(f)]


def latexmk_rc_args(main_dir, trust_project_rc):
    if trust_project_rc:
        return []
    args = ["-norc"]
    for f in trusted_rc_files():
        args.extend(["-r", f])
    return args


def _strip_tex_comments(text):
    out = []
    for line in text.splitlines(keepends=True):
        eol = ""
        body = line
        if body.endswith("\r\n"):
            eol = "\r\n"
            body = body[:-2]
        elif body.endswith("\n") or body.endswith("\r"):
            eol = body[-1]
            body = body[:-1]
        i = 0
        n = len(body)
        cut = n
        while i < n:
            ch = body[i]
            if ch == "\\":
                i += 2
                continue
            if ch == "%":
                cut = i
                break
            i += 1
        out.append(body[:cut] + eol)
    return "".join(out)


def preamble_of(text):
    idx = text.find("\\begin{document}")
    if idx < 0:
        return None
    preamble = text[:idx]
    code = _strip_tex_comments(preamble)
    if "\\documentclass" not in code or UNSAFE_PREAMBLE_RE.search(code) or "\\endofdump" in code:
        return None
    return preamble


_ACTIVE_PGIDS = set()
_PGID_LOCK = threading.Lock()
_ABORT_EVENT = threading.Event()
_STDIN_STOP_EVENT = threading.Event()
_STDIN_THREAD = None
_WATCHERS_INSTALLED = False


def _kill_pgid(pgid):
    if pgid is None:
        return
    try:
        os.killpg(pgid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pgid, signal.SIGKILL)
        except OSError:
            pass


def _kill_all_active():
    with _PGID_LOCK:
        pgids = list(_ACTIVE_PGIDS)
    for pgid in pgids:
        _kill_pgid(pgid)


def _install_cancel_watchers():
    global _WATCHERS_INSTALLED, _STDIN_THREAD
    if _WATCHERS_INSTALLED:
        return
    _WATCHERS_INSTALLED = True

    def _on_sig(_signum, _frame):
        _ABORT_EVENT.set()
        _kill_all_active()
        os._exit(143)

    for sig_name in ("SIGTERM", "SIGHUP"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _on_sig)
            except (ValueError, OSError):
                pass

    if globals().get("STDIN_WATCH") is True:
        def _watch_stdin():
            try:
                while not _ABORT_EVENT.is_set() and not _STDIN_STOP_EVENT.is_set():
                    try:
                        readable, _, _ = select.select([0], [], [], 0.25)
                    except (OSError, ValueError):
                        readable = [0]
                    if _ABORT_EVENT.is_set() or _STDIN_STOP_EVENT.is_set():
                        break
                    if not readable:
                        continue
                    chunk = os.read(0, 1)
                    if not chunk:
                        _ABORT_EVENT.set()
                        _kill_all_active()
                        break
            except OSError:
                _ABORT_EVENT.set()
                _kill_all_active()
            except Exception:
                if not _STDIN_STOP_EVENT.is_set():
                    _ABORT_EVENT.set()
                    _kill_all_active()

        _STDIN_THREAD = threading.Thread(target=_watch_stdin, daemon=True)
        _STDIN_THREAD.start()


def _safe_tex_input_arg(name):
    return f"./{name}" if name.startswith("-") else name


def _extract_input_tokens(tex_text):
    tokens = []
    stripped = _strip_tex_comments(tex_text)
    for match in LOCAL_INPUT_RE.finditer(stripped):
        for raw_name in match.group(1).split(","):
            base = raw_name.strip()
            if base and not re.search(r"#\d", base):
                tokens.append(base)
    return tokens


def _is_safe_tex_include_cand(cand):
    if not isinstance(cand, str) or not cand or "\x00" in cand:
        return None
    if cand.startswith("/") or cand.startswith("\\"):
        return None
    if len(cand) >= 2 and cand[1] == ":" and cand[0].isalpha():
        return None
    if re.match(r"^[a-z][a-z0-9+.-]*://", cand, re.I):
        return None
    clean_rel = posixpath.normpath(cand.replace("\\", "/"))
    if not clean_rel or clean_rel in (".", "..") or clean_rel.startswith("/"):
        return None
    parts = [p for p in clean_rel.split("/") if p]
    if any(
        p != ".."
        and (
            p in PROTECTED_MUTABLE_SEGMENTS
            or p == ".ssh"
            or p.startswith(".lumen-review.tmp-")
            or bool(SENSITIVE_NAME_RE.match(p))
        )
        for p in parts
    ):
        return None
    base = parts[-1] if parts else ""
    if base == ".." or is_review_sidecar_path(clean_rel) or bool(SENSITIVE_NAME_RE.match(base)):
        return None
    return clean_rel


def _leading_parent_count(norm_rel):
    count = 0
    for p in norm_rel.split("/"):
        if p == "..":
            count += 1
        else:
            break
    return count


def _resolve_local_dep(cand, roots):
    clean_rel = _is_safe_tex_include_cand(cand)
    if not clean_rel:
        return None
    has_parent = clean_rel == ".." or clean_rel.startswith("../") or "/../" in clean_rel
    up_count = _leading_parent_count(clean_rel)

    for entry in roots:
        if isinstance(entry, dict):
            root = entry["root"]
            bound = entry.get("bound")
            allow_symlink_inside = entry.get("allow_symlink_inside") or []
            max_up = entry.get("max_up_if_unbounded")
        else:
            root = entry
            bound = entry
            allow_symlink_inside = []
            max_up = None

        real_root = os.path.realpath(root)
        if has_parent:
            if bound:
                lex_bound = os.path.realpath(bound)
            elif max_up is not None and up_count <= max_up:
                lex_bound = os.path.normpath(os.path.join(real_root, *([".."] * up_count)))
            else:
                continue
        else:
            lex_bound = real_root

        p = os.path.normpath(os.path.join(real_root, clean_rel))
        if not inside_dir(p, lex_bound):
            continue
        real_p = os.path.realpath(p)
        real_bound = os.path.realpath(lex_bound)
        contained = inside_dir(real_p, real_bound)
        if not contained and allow_symlink_inside:
            for extra in allow_symlink_inside:
                if extra and inside_dir(real_p, os.path.realpath(extra)):
                    contained = True
                    break
        if not contained:
            continue
        try:
            st = os.stat(real_p)
            if os.path.isfile(real_p) and st.st_size <= 1024 * 1024:
                with open(real_p, "rb") as fp:
                    return clean_rel, fp.read()
        except OSError:
            pass
    return None


def prepare_preamble(
    main_file,
    main_dir,
    cwd_dir,
    out_dir,
    overlay_dir,
    engine,
    tools,
    env,
    main_text,
    shell_escape=False,
    real_ws=None,
    overlay_base_dir=None,
    work_dir=None,
):
    if engine != "pdflatex" or not tools.get("pdflatex") or not tools.get("kpsewhich"):
        return None
    preamble = preamble_of(main_text)
    if not preamble:
        return None
    kp = run_step([tools["kpsewhich"], "mylatexformat.ltx"], cwd_dir, env, 15)
    if kp["code"] != 0 or not kp["output"].strip():
        return None

    engine_bin = tools["pdflatex"]
    norm_preamble = preamble.replace("\r\n", "\n")
    h = hashlib.sha256()
    h.update(engine.encode("utf-8"))
    h.update(b"\x00")
    h.update(norm_preamble.encode("utf-8"))
    h.update(b"\x00")
    h.update(b"shell1" if shell_escape else b"shell0")
    h.update(b"\x00")
    h.update(engine_bin.encode("utf-8"))
    h.update(b"\x00")
    h.update((env.get("TEXINPUTS") or "").encode("utf-8"))
    h.update(b"\x00")
    h.update(out_dir.encode("utf-8"))
    h.update(b"\x00")
    try:
        bst = os.stat(engine_bin)
        h.update(f"bin:{bst.st_size}:{bst.st_mtime_ns}\x00".encode("utf-8"))
    except OSError:
        pass

    search_roots = []
    if work_dir and cwd_dir and cwd_dir != main_dir:
        search_roots.append({
            "root": cwd_dir,
            "bound": work_dir,
            "allow_symlink_inside": [real_ws] if real_ws else [],
        })
    if overlay_dir:
        search_roots.append({
            "root": overlay_dir,
            "bound": overlay_base_dir or overlay_dir,
        })
    if main_dir:
        search_roots.append({
            "root": main_dir,
            "bound": real_ws or main_dir,
            "max_up_if_unbounded": None if real_ws else 4,
        })
    seen_deps = set()
    queue = [(preamble, 0)]
    while queue and len(seen_deps) < 64:
        cur_text, depth = queue.pop(0)
        if depth >= 8:
            continue
        for base in _extract_input_tokens(cur_text):
            if len(seen_deps) >= 64:
                break
            has_ext = bool(re.search(r"\.[A-Za-z0-9]{1,8}$", base))
            cands = (base,) if has_ext else (base, f"{base}.tex", f"{base}.sty", f"{base}.cls", f"{base}.def")
            for cand in cands:
                resolved = _resolve_local_dep(cand, search_roots)
                if not resolved:
                    continue
                key_path, content = resolved
                if key_path in seen_deps:
                    break
                seen_deps.add(key_path)
                digest = hashlib.sha256(content).hexdigest()
                h.update(f"dep:{key_path}:{digest}\x00".encode("utf-8"))
                queue.append((content.decode("utf-8", errors="replace"), depth + 1))
                break

    key = h.hexdigest()[:16]
    fmt_name = f"ltxfmt-{key}"
    fmt_path = os.path.join(out_dir, f"{fmt_name}.fmt")
    meta_path = os.path.join(out_dir, f"{fmt_name}.fmt.meta.json")
    try:
        if os.path.isfile(meta_path):
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
            if meta.get("key") == key:
                if meta.get("state") == "failed":
                    return None
                if os.path.isfile(fmt_path) and os.path.getsize(fmt_path) > 0:
                    return {"name": fmt_name, "fresh": False, "key": key}
    except Exception:
        pass

    dumped = run_step(
        [
            engine_bin,
            "-ini",
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-shell-escape" if shell_escape else "-no-shell-escape",
            f"-jobname={fmt_name}",
            f"-output-directory={out_dir}",
            "--",
            "&pdflatex",
            "mylatexformat.ltx",
            _safe_tex_input_arg(main_file),
        ],
        cwd_dir,
        env,
        DUMP_TIMEOUT_S,
    )
    if _ABORT_EVENT.is_set():
        return None
    ok = dumped["code"] == 0 and os.path.isfile(fmt_path) and os.path.getsize(fmt_path) > 0

    try:
        with open(meta_path, "w", encoding="utf-8") as f:
            json.dump({"key": key, "state": "ready" if ok else "failed"}, f)
    except OSError:
        pass
    return {"name": fmt_name, "fresh": True, "key": key} if ok else None


def run_step(cmd, cwd, env, timeout_s=STEP_TIMEOUT_S):
    max_capture = 24 * 1024
    if _ABORT_EVENT.is_set():
        return {"code": -1, "output": "Aborted", "timedOut": False}
    proc = None
    pgid = None
    timer = None
    timed_out = [False]
    buf = bytearray()
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        pgid = proc.pid
        with _PGID_LOCK:
            _ACTIVE_PGIDS.add(pgid)

        if _ABORT_EVENT.is_set():
            _kill_pgid(pgid)

        def _on_timeout():
            timed_out[0] = True
            _kill_pgid(pgid)

        timer = threading.Timer(timeout_s, _on_timeout)
        timer.daemon = True
        timer.start()

        if proc.stdout is not None:
            while True:
                chunk = proc.stdout.read(4096)
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) > max_capture * 2:
                    del buf[: len(buf) - max_capture]

        rc = proc.wait()
        out = bytes(buf[-max_capture:]).decode("utf-8", errors="replace")
        return {"code": rc, "output": out, "timedOut": timed_out[0] and not _ABORT_EVENT.is_set()}
    except OSError as exc:
        return {"code": -1, "output": str(exc), "timedOut": False}
    finally:
        if timer is not None:
            timer.cancel()
        if pgid is not None:
            with _PGID_LOCK:
                _ACTIVE_PGIDS.discard(pgid)
        if proc is not None and proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass


def recorded_inputs(fls_text):
    pwd = ""
    inputs = []
    seen = set()
    for line in fls_text.splitlines():
        if line.startswith("PWD "):
            pwd = line[4:]
        elif line.startswith("INPUT "):
            f = line[6:]
            full = os.path.normpath(f if os.path.isabs(f) else os.path.join(pwd, f))
            if full not in seen:
                seen.add(full)
                inputs.append(full)
    return inputs


def inside_dir(file_path, dir_path):
    if not dir_path:
        return False
    return file_path == dir_path or file_path.startswith(dir_path + os.sep)


def compute_inputs_digest(fls_path, real_ws, main_dir, overlay_dir, work_dir, out_dir, engine):
    if not os.path.isfile(fls_path):
        return None, []
    try:
        with open(fls_path, "r", encoding="utf-8", errors="replace") as f:
            fls_text = f.read()
    except OSError:
        return None, []
    raw_inputs = recorded_inputs(fls_text)
    entries = []
    mapped_inputs = []
    for f in raw_inputs:
        name = None
        if inside_dir(f, overlay_dir):
            name = os.path.join(main_dir, os.path.relpath(f, overlay_dir))
        elif work_dir and inside_dir(f, work_dir):
            name = os.path.join(main_dir, os.path.relpath(f, work_dir))
        elif f.endswith(".fmt"):
            name = os.path.basename(f)
        elif inside_dir(f, out_dir):
            continue
        elif inside_dir(f, real_ws):
            name = f
        else:
            continue
        try:
            with open(f, "rb") as fp:
                content = fp.read()
        except OSError:
            continue
        label = name if name.endswith(".fmt") else os.path.relpath(name, real_ws).replace(os.sep, "/")
        mapped_inputs.append(label)
        digest = hashlib.sha256(content).hexdigest()
        entries.append(f"{label}\x00{digest}")
    entries.sort()
    payload = f"{engine}\n" + "\n".join(entries)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest(), sorted(set(mapped_inputs))


def _sync_overlay_dir(overlay_dir, staged):
    os.makedirs(overlay_dir, exist_ok=True)
    for dirpath, dirnames, filenames in os.walk(overlay_dir, topdown=False, followlinks=False):
        for fname in filenames:
            full = os.path.join(dirpath, fname)
            rel = os.path.relpath(full, overlay_dir).replace(os.sep, "/")
            if rel not in staged:
                try:
                    os.unlink(full)
                except OSError:
                    pass
        for dname in dirnames:
            dfull = os.path.join(dirpath, dname)
            try:
                if os.path.islink(dfull):
                    os.unlink(dfull)
                elif not os.listdir(dfull):
                    os.rmdir(dfull)
            except OSError:
                pass
    for rel, content_bytes in staged.items():
        stage_path = os.path.join(overlay_dir, rel)
        new_sha = hashlib.sha256(content_bytes).hexdigest()
        existing_sha = None
        if os.path.isfile(stage_path) and not os.path.islink(stage_path):
            try:
                with open(stage_path, "rb") as f:
                    existing_sha = hashlib.sha256(f.read()).hexdigest()
            except OSError:
                pass
        if existing_sha == new_sha:
            continue
        os.makedirs(os.path.dirname(stage_path), exist_ok=True)
        with open(stage_path, "wb") as f:
            f.write(content_bytes)


def _remove_entry(p):
    try:
        if os.path.islink(p) or os.path.isfile(p):
            os.unlink(p)
        elif os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
    except OSError:
        pass


def _kpse_safe_dir_list(paths, alias_dir):
    out = []
    seen = set()
    unsafe_chars = set(":$;{}")
    created_alias_dir = False
    for p in paths:
        if not p or p in seen:
            continue
        seen.add(p)
        if any(ch in p for ch in unsafe_chars):
            if not created_alias_dir:
                os.makedirs(alias_dir, exist_ok=True)
                created_alias_dir = True
            alias = os.path.join(alias_dir, hashlib.sha256(p.encode("utf-8")).hexdigest()[:12])
            if not os.path.lexists(alias):
                try:
                    os.symlink(p, alias)
                except OSError:
                    continue
            out.append(alias)
        else:
            out.append(p)
    return out


def build_work_dir(work_dir, main_dir, overlay_dir, staged_rels, ensure_real_dirs=None):
    overlaid_set = set(posixpath.normpath(r.replace("\\", "/")) for r in staged_rels)
    ancestor_dirs = {""}
    for rel in overlaid_set:
        cur = posixpath.dirname(rel)
        while cur and cur != ".":
            ancestor_dirs.add(cur)
            cur = posixpath.dirname(cur)
    for extra_dir in ensure_real_dirs or []:
        cur = posixpath.normpath(extra_dir.replace("\\", "/")).strip("/")
        while cur and cur != ".":
            ancestor_dirs.add(cur)
            cur = posixpath.dirname(cur)

    if os.path.islink(work_dir):
        os.unlink(work_dir)
    os.makedirs(work_dir, exist_ok=True)

    # Sort ancestor directories top-down so real dirs are materialized before children
    for rel_dir in sorted(ancestor_dirs, key=lambda d: (len(d.split("/")) if d else 0, d)):
        dst_dir = os.path.join(work_dir, rel_dir) if rel_dir else work_dir
        src_dir = os.path.join(main_dir, rel_dir) if rel_dir else main_dir
        if os.path.islink(dst_dir) or os.path.isfile(dst_dir):
            _remove_entry(dst_dir)
        os.makedirs(dst_dir, exist_ok=True)

        expected_names = set()
        if os.path.isdir(src_dir):
            for entry in os.listdir(src_dir):
                expected_names.add(entry)
                entry_rel = posixpath.join(rel_dir, entry) if rel_dir else entry
                src = os.path.join(src_dir, entry)
                dst = os.path.join(dst_dir, entry)
                if entry_rel in ancestor_dirs:
                    if os.path.islink(dst) or os.path.isfile(dst):
                        _remove_entry(dst)
                    os.makedirs(dst, exist_ok=True)
                elif entry_rel in overlaid_set:
                    ov_file = os.path.join(overlay_dir, entry_rel)
                    if os.path.islink(dst) or os.path.isdir(dst):
                        _remove_entry(dst)
                    copied = False
                    if os.path.isfile(dst):
                        try:
                            with open(ov_file, "rb") as f1, open(dst, "rb") as f2:
                                if f1.read() == f2.read():
                                    copied = True
                        except OSError:
                            pass
                    if not copied:
                        shutil.copyfile(ov_file, dst)
                else:
                    if os.path.islink(dst) and os.readlink(dst) == src:
                        continue
                    _remove_entry(dst)
                    try:
                        os.symlink(src, dst)
                    except OSError:
                        if os.path.isdir(src):
                            shutil.copytree(src, dst, dirs_exist_ok=True)
                        elif os.path.isfile(src):
                            shutil.copy2(src, dst)

        # Materialize overlaid files in rel_dir that don't yet exist on disk in src_dir
        for ov_rel in overlaid_set:
            ov_parent = posixpath.dirname(ov_rel)
            if ov_parent == ".":
                ov_parent = ""
            if ov_parent == rel_dir:
                name = posixpath.basename(ov_rel)
                expected_names.add(name)
                if not os.path.isdir(src_dir) or not os.path.exists(os.path.join(src_dir, name)):
                    dst = os.path.join(dst_dir, name)
                    ov_file = os.path.join(overlay_dir, ov_rel)
                    if os.path.islink(dst) or os.path.isdir(dst):
                        _remove_entry(dst)
                    copied = False
                    if os.path.isfile(dst):
                        try:
                            with open(ov_file, "rb") as f1, open(dst, "rb") as f2:
                                if f1.read() == f2.read():
                                    copied = True
                        except OSError:
                            pass
                    if not copied:
                        shutil.copyfile(ov_file, dst)

        # Prune stale entries in dst_dir
        for existing in os.listdir(dst_dir):
            if existing not in expected_names:
                _remove_entry(os.path.join(dst_dir, existing))


MAX_BIB_HASH_BYTES = 32 * 1024 * 1024


def _resolve_via_kpsewhich(kpsewhich_cmd, kpse_format, clean_rel, env=None, cwd_dir=None):
    if not kpsewhich_cmd:
        return ("error", None)
    cmd = [kpsewhich_cmd, f"-format={kpse_format}", "--", clean_rel] if kpse_format else [kpsewhich_cmd, "--", clean_rel]
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd_dir or None,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        if proc.returncode == 1 and not (proc.stdout or "").strip():
            return ("not_found", None)
        if proc.returncode != 0:
            return ("error", None)
        lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
        if not lines:
            return ("error", None)
        resolved = lines[0]
        if os.path.basename(resolved) != os.path.basename(clean_rel):
            return ("error", None)
        st = os.stat(resolved)
        if not stat_mod.S_ISREG(st.st_mode) or st.st_size > MAX_BIB_HASH_BYTES:
            return ("error", None)
        return ("found", resolved)
    except Exception:
        return ("error", None)


def _hash_bib_search_file(
    search_dirs,
    clean_rel,
    required=True,
    use_kpsewhich=True,
    kpsewhich_cmd=None,
    kpse_format=None,
    env=None,
    cwd_dir=None,
):
    for d in search_dirs:
        if not d:
            continue
        norm_d = os.path.normpath(d)
        cand = os.path.normpath(os.path.join(norm_d, clean_rel))
        if not inside_dir(cand, norm_d):
            continue
        if os.path.isfile(cand):
            try:
                if os.path.getsize(cand) > MAX_BIB_HASH_BYTES:
                    return None
                with open(cand, "rb") as f:
                    return hashlib.sha256(f.read()).hexdigest()
            except OSError:
                return None
    if use_kpsewhich:
        if not kpsewhich_cmd:
            return None
        status, resolved = _resolve_via_kpsewhich(kpsewhich_cmd, kpse_format, clean_rel, env=env, cwd_dir=cwd_dir)
        if status == "found" and resolved:
            try:
                with open(resolved, "rb") as f:
                    return "kpse:" + hashlib.sha256(f.read()).hexdigest()
            except OSError:
                return None
        if status == "error":
            return None
        if required:
            return None
        return "absent"
    if required:
        return None
    return "absent"


def _hash_optional_abs_file(file_path, require_readable_if_set=False):
    if not os.path.exists(file_path):
        return None if require_readable_if_set else "absent"
    if not os.path.isfile(file_path):
        return None
    try:
        if os.path.getsize(file_path) > MAX_BIB_HASH_BYTES:
            return None
        with open(file_path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return None


def _aux_tree_has_bibdata(out_dir, main_base, aux_text=""):
    real_out_dir = os.path.realpath(out_dir)
    max_aux_depth = 16
    max_aux_files = 256
    visited = set()
    queue = [(f"{main_base}.aux", 0)]
    while queue:
        rel_aux, depth = queue.pop(0)
        if depth > max_aux_depth:
            return False
        if not is_safe_rel(rel_aux, allow_empty=False):
            continue
        clean_aux_rel = posixpath.normpath(rel_aux.replace("\\", "/"))
        if clean_aux_rel in visited:
            continue
        if len(visited) >= max_aux_files:
            return False
        visited.add(clean_aux_rel)
        cand_aux = os.path.normpath(os.path.join(real_out_dir, clean_aux_rel))
        if not inside_dir(cand_aux, real_out_dir):
            continue
        real_aux = os.path.realpath(cand_aux)
        if not inside_dir(real_aux, real_out_dir):
            continue
        cur_text = None
        if os.path.isfile(cand_aux):
            try:
                with open(cand_aux, "r", encoding="utf-8", errors="replace") as f:
                    cur_text = f.read()
            except OSError:
                continue
        elif depth == 0 and isinstance(aux_text, str) and aux_text:
            cur_text = aux_text
        else:
            continue
        if BIBDATA_RE.search(cur_text):
            return True
        for m in re.finditer(r"\\@input\{([^}]+)\}", cur_text):
            child_rel = m.group(1).strip()
            if child_rel:
                queue.append((child_rel, depth + 1))
    return False


def _find_bibtex_aux_targets(out_dir, main_base, log_text="", aux_text=""):
    real_out_dir = os.path.realpath(out_dir)
    max_aux_depth = 16
    max_aux_files = 256
    visited = set()
    queue = [(f"{main_base}.aux", 0)]
    main_has_direct_bibdata = False
    children_with_bibdata = []
    while queue:
        rel_aux, depth = queue.pop(0)
        if depth > max_aux_depth:
            break
        if not is_safe_rel(rel_aux, allow_empty=False):
            continue
        clean_aux_rel = posixpath.normpath(rel_aux.replace("\\", "/"))
        if clean_aux_rel in visited:
            continue
        if len(visited) >= max_aux_files:
            break
        visited.add(clean_aux_rel)
        cand_aux = os.path.normpath(os.path.join(real_out_dir, clean_aux_rel))
        if not inside_dir(cand_aux, real_out_dir):
            continue
        real_aux = os.path.realpath(cand_aux)
        if not inside_dir(real_aux, real_out_dir):
            continue
        cur_text = None
        if os.path.isfile(real_aux):
            try:
                with open(real_aux, "r", encoding="utf-8", errors="replace") as f:
                    cur_text = f.read()
            except OSError:
                continue
        elif depth == 0 and isinstance(aux_text, str) and aux_text:
            cur_text = aux_text
        else:
            continue
        has_bibdata = bool(BIBDATA_RE.search(cur_text))
        if clean_aux_rel == f"{main_base}.aux":
            main_has_direct_bibdata = has_bibdata
        elif has_bibdata:
            children_with_bibdata.append(re.sub(r"\.aux$", "", clean_aux_rel, flags=re.I))
        for m in re.finditer(r"\\@input\{([^}]+)\}", cur_text):
            child_rel = m.group(1).strip()
            if child_rel:
                queue.append((child_rel, depth + 1))

    targets = []
    is_chapterbib = (not main_has_direct_bibdata) and (
        bool(re.search(r"\bchapterbib\b", log_text or "", re.I)) or len(children_with_bibdata) > 1
    )
    if is_chapterbib:
        targets.extend(children_with_bibdata)
    elif main_has_direct_bibdata or children_with_bibdata:
        targets.append(main_base)

    try:
        top_entries = sorted(os.scandir(real_out_dir), key=lambda e: e.name)
    except OSError:
        top_entries = []
    for entry in top_entries:
        try:
            if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                continue
            if not re.fullmatch(r"bu\d+\.aux", entry.name, re.I) or entry.name in visited:
                continue
            with open(entry.path, "r", encoding="utf-8", errors="replace") as f:
                t = f.read()
            if BIBDATA_RE.search(t):
                targets.append(re.sub(r"\.aux$", "", entry.name, flags=re.I))
        except OSError:
            continue

    seen_t = set()
    unique = []
    for t in targets:
        if t not in seen_t:
            seen_t.add(t)
            unique.append(t)
    return unique


def _compute_bib_fingerprint(
    bib_tool,
    search_dirs,
    out_dir,
    main_base,
    aux_text,
    tool_cmd=None,
    kpsewhich_cmd=None,
    env=None,
    cwd_dir=None,
):
    if not tool_cmd or not isinstance(tool_cmd, str):
        return None
    try:
        st_tool = os.stat(tool_cmd)
    except OSError:
        return None

    eff_env = env if isinstance(env, dict) else os.environ
    h = hashlib.sha256()
    h.update(bib_tool.encode("utf-8"))
    h.update(b"\x00")
    h.update(tool_cmd.encode("utf-8"))
    h.update(b"\x00")
    h.update(f"tool:{st_tool.st_size}:{st_tool.st_mtime_ns}\x00".encode("utf-8"))
    h.update(f"env:{eff_env.get('BIBINPUTS', '')}\x00{eff_env.get('BSTINPUTS', '')}\x00{eff_env.get('TEXINPUTS', '')}\x00".encode("utf-8"))

    bib_names = set()
    bst_names = set()
    biber_required_styles = set()
    biber_optional_styles = set()

    if bib_tool == "biber":
        bcf_path = os.path.join(out_dir, f"{main_base}.bcf")
        try:
            with open(bcf_path, "rb") as f:
                bcf_bytes = f.read()
        except OSError:
            return None
        if not bcf_bytes:
            return None
        h.update(bcf_bytes)
        h.update(b"\x00")
        bcf_text = bcf_bytes.decode("utf-8", errors="replace")
        for m in re.finditer(r"<bcf:datasource\b([^>]*)>([^<]*)</bcf:datasource>", bcf_text, re.I):
            attrs, raw_name = m.group(1), m.group(2).strip()
            if re.search(r'\btype\s*=\s*["\']remote["\']', attrs, re.I):
                return None
            if not re.search(r'\btype\s*=\s*["\']file["\']', attrs, re.I):
                return None
            if raw_name:
                if not is_safe_rel(raw_name, allow_empty=False):
                    return None
                bib_names.add(raw_name)
        if not bib_names:
            return None
        for m in re.finditer(r"<bcf:(bibstyle|citestyle)\b[^>]*>([^<]+)</bcf:(?:bibstyle|citestyle)>", bcf_text, re.I):
            kind = m.group(1).lower()
            s = m.group(2).strip()
            if not s:
                continue
            if not is_safe_rel(s, allow_empty=False):
                return None
            if kind == "bibstyle":
                biber_required_styles.add(s if s.endswith(".bbx") else f"{s}.bbx")
            else:
                biber_required_styles.add(s if s.endswith(".cbx") else f"{s}.cbx")
            biber_optional_styles.add(s if s.endswith(".dbx") else f"{s}.dbx")
        for m in re.finditer(
            r"<bcf:key>\s*(bibstyle|citestyle|datamodel)\s*</bcf:key>\s*<bcf:value>([^<]+)</bcf:value>",
            bcf_text,
            re.I,
        ):
            kind = m.group(1).lower()
            s = m.group(2).strip()
            if not s:
                continue
            if not is_safe_rel(s, allow_empty=False):
                return None
            if kind == "datamodel":
                biber_required_styles.add(s if s.endswith(".dbx") else f"{s}.dbx")
            elif kind == "bibstyle":
                biber_required_styles.add(s if s.endswith(".bbx") else f"{s}.bbx")
                biber_optional_styles.add(s if s.endswith(".dbx") else f"{s}.dbx")
            else:
                biber_required_styles.add(s if s.endswith(".cbx") else f"{s}.cbx")
                biber_optional_styles.add(s if s.endswith(".dbx") else f"{s}.dbx")
        biber_optional_styles.add("biblatex.cfg")
        for d in search_dirs:
            if not d or not os.path.isdir(d):
                continue
            try:
                for entry in os.scandir(d):
                    if entry.is_file(follow_symlinks=True) and entry.name.endswith((".bbx", ".cbx", ".dbx")):
                        biber_optional_styles.add(entry.name)
            except OSError:
                pass
        env_cfg = (eff_env.get("BIBER_CONFIG_FILE") or "").strip()
        h.update(f"biber_cfg_env:{env_cfg}\x00".encode("utf-8"))
        if env_cfg:
            resolved_env_cfg = env_cfg if os.path.isabs(env_cfg) else os.path.normpath(os.path.join(out_dir, env_cfg))
            cfg_digest = _hash_optional_abs_file(resolved_env_cfg, require_readable_if_set=True)
            if cfg_digest is None:
                return None
            h.update(f"biber_cfg_env_bytes:{cfg_digest}\x00".encode("utf-8"))
        home_dir = eff_env.get("HOME") or os.path.expanduser("~")
        xdg_dir = (eff_env.get("XDG_CONFIG_HOME") or "").strip() or (os.path.join(home_dir, ".config") if home_dir else "")
        app_data_dir = (eff_env.get("APPDATA") or "").strip()
        user_profile_dir = (eff_env.get("USERPROFILE") or "").strip()
        cfg_candidates = []
        for root_dir in [out_dir, *(search_dirs or [])]:
            if root_dir:
                cfg_candidates.extend([os.path.join(root_dir, "biber.conf"), os.path.join(root_dir, ".biber.conf")])
        if home_dir:
            cfg_candidates.extend(
                [
                    os.path.join(home_dir, ".biber.conf"),
                    os.path.join(home_dir, "biber.conf"),
                    os.path.join(home_dir, "Library", "biber", "biber.conf"),
                    os.path.join(home_dir, ".config", "biber", "biber.conf"),
                ]
            )
        if xdg_dir:
            cfg_candidates.append(os.path.join(xdg_dir, "biber", "biber.conf"))
        if app_data_dir:
            cfg_candidates.extend(
                [os.path.join(app_data_dir, "biber.conf"), os.path.join(app_data_dir, "biber", "biber.conf")]
            )
        if user_profile_dir:
            cfg_candidates.extend(
                [os.path.join(user_profile_dir, ".biber.conf"), os.path.join(user_profile_dir, "biber.conf")]
            )
        seen_cfgs = set()
        for raw_cfg in cfg_candidates:
            cfg_path = os.path.normpath(os.path.abspath(raw_cfg))
            if cfg_path in seen_cfgs:
                continue
            seen_cfgs.add(cfg_path)
            cfg_digest = _hash_optional_abs_file(cfg_path, require_readable_if_set=False)
            if cfg_digest is None:
                return None
            h.update(f"biber_cfg:{cfg_path}:{cfg_digest}\x00".encode("utf-8"))
        if not kpsewhich_cmd:
            return None
        kpse_status, kpse_biber_path = _resolve_via_kpsewhich(kpsewhich_cmd, None, "biber.conf", env=eff_env, cwd_dir=out_dir)
        if kpse_status == "error":
            return None
        if kpse_status == "found" and kpse_biber_path:
            try:
                with open(kpse_biber_path, "rb") as f:
                    biber_kpse_sha = hashlib.sha256(f.read()).hexdigest()
                h.update(f"biber_cfg_kpse:{kpse_biber_path}:{biber_kpse_sha}\x00".encode("utf-8"))
            except OSError:
                return None
        else:
            h.update(b"biber_cfg_kpse:absent\x00")
    else:
        real_out_dir = os.path.realpath(out_dir)
        max_aux_depth = 16
        max_aux_files = 256
        root_aux_rel = f"{main_base}.aux"
        visited = set()
        queue = [(root_aux_rel, 0)]
        aux_records = []

        while queue:
            rel_aux, depth = queue.pop(0)
            if depth > max_aux_depth:
                return None
            if not is_safe_rel(rel_aux, allow_empty=False):
                return None
            clean_aux_rel = posixpath.normpath(rel_aux.replace("\\", "/"))
            if clean_aux_rel in visited:
                continue
            if len(visited) >= max_aux_files:
                return None
            visited.add(clean_aux_rel)

            cand_aux = os.path.normpath(os.path.join(real_out_dir, clean_aux_rel))
            if not inside_dir(cand_aux, real_out_dir):
                return None
            real_aux = os.path.realpath(cand_aux)
            if not inside_dir(real_aux, real_out_dir):
                return None

            cur_aux_text = None
            if os.path.isfile(cand_aux):
                try:
                    with open(cand_aux, "r", encoding="utf-8", errors="replace") as f:
                        cur_aux_text = f.read()
                except OSError:
                    return None
            elif depth == 0 and isinstance(aux_text, str) and aux_text:
                cur_aux_text = aux_text
            else:
                return None

            rel_lines = [ln for ln in cur_aux_text.splitlines() if re.match(r"^\\(?:bibdata|citation|bibstyle)\{", ln)]
            aux_records.append((clean_aux_rel, rel_lines))

            for m in re.finditer(r"\\bibdata\{([^}]+)\}", cur_aux_text):
                for raw in m.group(1).split(","):
                    n = raw.strip()
                    if n:
                        bib_names.add(n if n.endswith(".bib") else f"{n}.bib")
            for m in re.finditer(r"\\bibstyle\{([^}]+)\}", cur_aux_text):
                n = m.group(1).strip()
                if n:
                    bst_names.add(n)
            for m in re.finditer(r"\\@input\{([^}]+)\}", cur_aux_text):
                child_rel = m.group(1).strip()
                if child_rel:
                    queue.append((child_rel, depth + 1))

        if not bib_names:
            return None
        for clean_aux_rel, rel_lines in aux_records:
            h.update(f"aux:{clean_aux_rel}\n".encode("utf-8"))
            h.update("\n".join(rel_lines).encode("utf-8"))
            h.update(b"\x00")

    for name in sorted(bib_names):
        if not is_safe_rel(name, allow_empty=False):
            return None
        clean_rel = posixpath.normpath(name.replace("\\", "/"))
        digest = _hash_bib_search_file(
            search_dirs,
            clean_rel,
            required=True,
            kpsewhich_cmd=kpsewhich_cmd,
            kpse_format="bib",
            env=eff_env,
            cwd_dir=cwd_dir,
        )
        if digest is None:
            return None
        h.update(f"bib:{clean_rel}:{digest}\x00".encode("utf-8"))

    for name in sorted(bst_names):
        if not is_safe_rel(name, allow_empty=False):
            return None
        clean_rel = posixpath.normpath(name.replace("\\", "/"))
        cands = (clean_rel,) if clean_rel.endswith(".bst") else (f"{clean_rel}.bst", clean_rel)
        digest = None
        for cand_rel in cands:
            d_res = _hash_bib_search_file(
                search_dirs,
                cand_rel,
                required=True,
                kpsewhich_cmd=kpsewhich_cmd,
                kpse_format="bst",
                env=eff_env,
                cwd_dir=cwd_dir,
            )
            if d_res is not None:
                digest = d_res
                break
        if digest is None:
            return None
        h.update(f"bst:{clean_rel}:{digest}\x00".encode("utf-8"))

    for name in sorted(biber_required_styles):
        if not is_safe_rel(name, allow_empty=False):
            return None
        clean_rel = posixpath.normpath(name.replace("\\", "/"))
        digest = _hash_bib_search_file(
            search_dirs,
            clean_rel,
            required=True,
            kpsewhich_cmd=kpsewhich_cmd,
            kpse_format="tex",
            env=eff_env,
            cwd_dir=cwd_dir,
        )
        if digest is None:
            return None
        h.update(f"style:{clean_rel}:{digest}\x00".encode("utf-8"))

    for name in sorted(biber_optional_styles):
        if name in biber_required_styles:
            continue
        if not is_safe_rel(name, allow_empty=False):
            return None
        clean_rel = posixpath.normpath(name.replace("\\", "/"))
        digest = _hash_bib_search_file(
            search_dirs,
            clean_rel,
            required=False,
            use_kpsewhich=True,
            kpsewhich_cmd=kpsewhich_cmd,
            kpse_format="tex",
            env=eff_env,
            cwd_dir=cwd_dir,
        )
        if digest is None:
            return None
        h.update(f"optstyle:{clean_rel}:{digest}\x00".encode("utf-8"))

    return h.hexdigest()


def _resolve_out_dir_from_rel(real_ws, main_dir_rel, out_dir_rel, default_out_dir):
    clean = (out_dir_rel or "").strip()
    if not clean:
        return default_out_dir
    if "\x00" in clean or clean.startswith("/") or clean.startswith("\\") or (len(clean) >= 2 and clean[1] == ":" and clean[0].isalpha()):
        raise PathTraversalError("path_traversal_rejected")
    combined_rel = posixpath.normpath(posixpath.join("" if main_dir_rel in ("", ".") else main_dir_rel, clean.replace("\\", "/")))
    return resolve_contained(real_ws, combined_rel, allow_empty=True, allow_missing=True)


def op_compile(req):
    started = time.time()
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)

    main_tex_rel = req.get("mainTexRel")
    main_path = resolve_contained(real_ws, main_tex_rel, allow_empty=False, allow_missing=False)
    if not os.path.isfile(main_path):
        return {"ok": False, "error": "main_tex_not_found"}

    main_dir = os.path.dirname(main_path)
    main_file = os.path.basename(main_path)
    main_base = os.path.splitext(main_file)[0]
    main_dir_rel = posixpath.normpath(os.path.relpath(main_dir, real_ws).replace(os.sep, "/"))

    host_key = str(req.get("hostKey") or "ssh")
    build_key_src = f"{host_key}\x00{real_ws}/{posixpath.normpath(main_tex_rel.replace(os.sep, '/'))}"
    build_hash = hashlib.sha256(build_key_src.encode("utf-8")).hexdigest()[:16]
    cache_base = os.path.expanduser(f"~/.cache/lumen-tex/remote-builds/{build_hash}")
    overlay_dir = os.path.join(cache_base, "overlay")
    work_dir = os.path.join(cache_base, "work")

    out_dir = _resolve_out_dir_from_rel(real_ws, main_dir_rel, req.get("outDirRel"), os.path.join(cache_base, "out"))

    os.makedirs(cache_base, exist_ok=True)
    real_out_dir = os.path.realpath(out_dir)
    out_target_key = hashlib.sha256(f"{real_out_dir}\x00{main_base}".encode("utf-8")).hexdigest()[:16]
    lock_dir = os.path.expanduser("~/.cache/lumen-tex/remote-locks")
    os.makedirs(lock_dir, exist_ok=True)
    lock_paths = sorted(
        {
            os.path.join(lock_dir, f"staging-{build_hash}.lock"),
            os.path.join(lock_dir, f"compile-{out_target_key}.lock"),
        }
    )
    lock_fds = []
    try:
        for lp in lock_paths:
            fd = os.open(lp, os.O_CREAT | os.O_RDWR, 0o600)
            lock_fds.append(fd)
            fcntl.flock(fd, fcntl.LOCK_EX)
        return _op_compile_locked(
            req,
            started,
            real_ws,
            main_path,
            main_dir,
            main_file,
            main_base,
            build_hash,
            cache_base,
            overlay_dir,
            work_dir,
            out_dir,
        )
    finally:
        for fd in reversed(lock_fds):
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass


def _op_compile_locked(
    req,
    started,
    real_ws,
    main_path,
    main_dir,
    main_file,
    main_base,
    build_hash,
    cache_base,
    overlay_dir,
    work_dir,
    out_dir,
):
    os.makedirs(out_dir, exist_ok=True)

    real_main_dir = os.path.realpath(main_dir)
    use_proj_hierarchy = bool(real_ws and real_ws != real_main_dir and is_contained_dir_entry(real_ws, real_main_dir))
    rel_root_from_proj = posixpath.normpath(os.path.relpath(real_main_dir, real_ws).replace(os.sep, "/")) if use_proj_hierarchy else ""
    if rel_root_from_proj == ".":
        rel_root_from_proj = ""
    stage_base_dir = real_ws if use_proj_hierarchy else main_dir
    main_rel_stage = posixpath.join(rel_root_from_proj, main_file) if rel_root_from_proj else main_file

    main_overlaid = False
    staged = {}
    staged_hashes = {}
    overlays = req.get("overlays") or []
    real_ov_dir = os.path.realpath(overlay_dir) if os.path.isdir(overlay_dir) else None
    for ov in overlays:
        ov_rel = ov.get("rel")
        ov_target = resolve_contained(real_ws, ov_rel, allow_empty=False, allow_missing=True)
        rel_to_stage = os.path.relpath(ov_target, stage_base_dir)
        if rel_to_stage.startswith("..") or os.path.isabs(rel_to_stage):
            continue
        norm_rel = posixpath.normpath(rel_to_stage.replace(os.sep, "/"))
        if ov.get("cached") and isinstance(ov.get("sha256"), str) and not ov.get("contentB64"):
            cached_path = os.path.join(overlay_dir, norm_rel)
            if (
                not real_ov_dir
                or os.path.islink(cached_path)
                or not os.path.isfile(cached_path)
                or not is_contained_dir_entry(real_ov_dir, cached_path)
            ):
                return {"ok": False, "error": "overlay_cache_miss"}
            try:
                with open(cached_path, "rb") as f:
                    content_bytes = f.read()
            except OSError:
                return {"ok": False, "error": "overlay_cache_miss"}
            if hashlib.sha256(content_bytes).hexdigest() != ov["sha256"]:
                return {"ok": False, "error": "overlay_cache_miss"}
        else:
            content_b64 = ov.get("contentB64") or ""
            content_bytes = base64.b64decode(content_b64)
        staged[norm_rel] = content_bytes
        staged_hashes[norm_rel] = hashlib.sha256(content_bytes).hexdigest()
        if norm_rel == main_rel_stage:
            main_overlaid = True

    draft_mode = bool(req.get("draftMode", False))
    if draft_mode:
        base_main_bytes = staged.get(main_rel_stage)
        if base_main_bytes is None:
            try:
                with open(main_path, "rb") as f:
                    base_main_bytes = f.read()
            except OSError:
                base_main_bytes = None
        if base_main_bytes is not None:
            try:
                main_str = base_main_bytes.decode("utf-8", errors="replace")
                drafted_str = _inject_draft_graphicx(main_str)
                if drafted_str != main_str:
                    drafted_bytes = drafted_str.encode("utf-8")
                    staged[main_rel_stage] = drafted_bytes
                    staged_hashes[main_rel_stage] = hashlib.sha256(drafted_bytes).hexdigest()
                    main_overlaid = True
            except Exception:
                pass

    _sync_overlay_dir(overlay_dir, staged)

    _, tex_dirs = scan_tex_files(main_dir, only_main=False)
    for d in tex_dirs:
        if d:
            os.makedirs(os.path.join(out_dir, d), exist_ok=True)

    if staged:
        build_work_dir(
            work_dir,
            stage_base_dir,
            overlay_dir,
            list(staged.keys()),
            ensure_real_dirs=[rel_root_from_proj] if rel_root_from_proj else None,
        )
        cwd_dir = os.path.join(work_dir, rel_root_from_proj) if rel_root_from_proj else work_dir
        effective_overlay_dir = os.path.join(overlay_dir, rel_root_from_proj) if rel_root_from_proj else overlay_dir
    else:
        shutil.rmtree(work_dir, ignore_errors=True)
        work_dir = None
        cwd_dir = main_dir
        effective_overlay_dir = overlay_dir

    extra_tex_bin = req.get("extraTexBinDir") or ""
    tool_info = probe_tools(extra_tex_bin)
    tools = tool_info["tools"]
    search_path = tool_info["dirs"]

    engine = req.get("engine") or "pdflatex"
    if engine not in ("pdflatex", "xelatex", "lualatex"):
        engine = "pdflatex"
    use_latexmk = bool(req.get("useLatexmk", True))
    fast_pass = bool(req.get("fastPass", False))
    shell_escape = bool(req.get("shellEscape", False))
    trust_rc = bool(req.get("trustProjectLatexmkrc", False))
    precompile = bool(req.get("precompilePreamble", True))
    disable_preamble = bool(req.get("disablePreamble", False))
    force_rebuild_req = bool(req.get("forceRebuild", False))
    known_pdf_sha = req.get("knownPdfSha256")
    raw_known_chunks = req.get("knownPdfChunks")
    known_pdf_chunks = (
        [c for c in raw_known_chunks[:4096] if isinstance(c, str) and len(c) == 12]
        if isinstance(raw_known_chunks, list)
        else []
    )

    env = dict(os.environ)
    env["PATH"] = os.pathsep.join(search_path + ([env.get("PATH", "")] if env.get("PATH") else []))
    env["max_print_line"] = "10000"
    env["error_line"] = "254"
    env["half_error_line"] = "238"
    kpse_alias_dir = os.path.join(cache_base, "kpse-aliases")
    tex_inputs = _kpse_safe_dir_list([cwd_dir, work_dir, effective_overlay_dir, overlay_dir, out_dir, main_dir], kpse_alias_dir)
    env["TEXINPUTS"] = ":".join(tex_inputs) + ":"
    bib_inputs = _kpse_safe_dir_list([cwd_dir, work_dir, effective_overlay_dir, overlay_dir, main_dir], kpse_alias_dir)
    env["BIBINPUTS"] = ":".join(bib_inputs) + ":"
    env["BSTINPUTS"] = ":".join(bib_inputs) + ":"
    env["TEXFORMATS"] = f"{out_dir}:"

    effective_main = os.path.join(overlay_dir, main_rel_stage) if main_overlaid else main_path
    try:
        with open(effective_main, "r", encoding="utf-8", errors="replace") as f:
            main_text = f.read()
    except OSError:
        main_text = ""

    fmt = None
    if precompile and not disable_preamble:
        fmt = prepare_preamble(
            main_file,
            main_dir,
            cwd_dir,
            out_dir,
            effective_overlay_dir,
            engine,
            tools,
            env,
            main_text,
            shell_escape=shell_escape,
            real_ws=real_ws,
            overlay_base_dir=overlay_dir,
            work_dir=work_dir,
        )

    pdf_path = os.path.join(out_dir, f"{main_base}.pdf")
    log_path = os.path.join(out_dir, f"{main_base}.log")
    synctex_path = os.path.join(out_dir, f"{main_base}.synctex.gz")
    fls_path = os.path.join(out_dir, f"{main_base}.fls")

    req_baseline = req.get("pdfBaseline") if isinstance(req.get("pdfBaseline"), dict) else None
    if req_baseline is not None:
        before_exists = bool(req_baseline.get("beforeExists", False))
        before_mtime_ns = int(req_baseline.get("beforeMtimeNs") or 0)
        before_sha256 = req_baseline.get("beforeSha256")
    else:
        before_exists = os.path.isfile(pdf_path)
        before_mtime_ns = 0
        before_sha256 = None
        if before_exists:
            try:
                before_mtime_ns = os.stat(pdf_path).st_mtime_ns
                with open(pdf_path, "rb") as f:
                    before_sha256 = hashlib.sha256(f.read()).hexdigest()
            except OSError:
                pass
    pdf_baseline = {
        "beforeExists": before_exists,
        "beforeMtimeNs": before_mtime_ns,
        "beforeSha256": before_sha256,
    }
    common = ["-interaction=nonstopmode", "-file-line-error", "-synctex=1", "-recorder"]
    common.append("-shell-escape" if shell_escape else "-no-shell-escape")
    if out_dir != cwd_dir:
        common.append(f"-output-directory={out_dir}")

    engine_cmd = tools.get(engine)
    missing_engine = None if engine_cmd else engine
    aux_exists_for_fast = os.path.isfile(os.path.join(out_dir, f"{main_base}.aux"))
    use_fast_direct = bool(fast_pass and not force_rebuild_req and not trust_rc and aux_exists_for_fast)
    used_latexmk = bool(use_latexmk and tools.get("latexmk") and not use_fast_direct)
    safe_main_file = _safe_tex_input_arg(main_file)
    base_hash = hashlib.sha256(main_base.encode("utf-8")).hexdigest()[:12]

    def _hash_stage_disk(rel_p):
        cand = os.path.normpath(os.path.join(stage_base_dir, rel_p))
        if not inside_dir(cand, os.path.normpath(stage_base_dir)) or not os.path.isfile(cand):
            return None
        try:
            with open(cand, "rb") as f:
                return hashlib.sha256(f.read()).hexdigest()
        except OSError:
            return None

    def _rewrite_prefix_py(raw_p, replacements, real_out_prefix):
        norm = os.path.normpath(raw_p)
        if inside_dir(norm, real_out_prefix):
            return raw_p
        for from_p, to_p in replacements:
            if norm == from_p:
                return to_p
            if norm.startswith(from_p + os.sep):
                return os.path.join(to_p, norm[len(from_p) + 1 :])
        return raw_p

    def _normalize_latexmk_state(prev_meta):
        if not prev_meta:
            return
        prev_cwd = prev_meta.get("cwdDir")
        if not prev_cwd or prev_cwd == cwd_dir:
            return
        real_out_prefix = os.path.normpath(out_dir)
        fallback_stage = prev_meta.get("stageBaseDir") or stage_base_dir
        raw_pairs = [
            (prev_meta.get("workDir"), work_dir or fallback_stage),
            (prev_meta.get("overlayDir"), effective_overlay_dir or fallback_stage),
            (prev_cwd, cwd_dir),
        ]
        seen_from = set()
        replacements = []
        for rf, rt in raw_pairs:
            if not rf or not rt:
                continue
            fp = os.path.normpath(rf)
            tp = os.path.normpath(rt)
            if fp == tp or fp in seen_from:
                continue
            seen_from.add(fp)
            replacements.append((fp, tp))
        if not replacements:
            return
        replacements.sort(key=lambda pair: len(pair[0]), reverse=True)

        fdb_path = os.path.join(out_dir, f"{main_base}.fdb_latexmk")
        if os.path.isfile(fdb_path):
            try:
                with open(fdb_path, "r", encoding="utf-8", errors="replace") as f:
                    fdb_text = f.read()
                changed = False
                out_lines = []
                for ln in fdb_text.splitlines():
                    if '"' in ln:
                        def _sub(m):
                            nonlocal changed
                            q = m.group(1)
                            if not os.path.isabs(q):
                                return m.group(0)
                            nxt = _rewrite_prefix_py(q, replacements, real_out_prefix)
                            if nxt != q:
                                changed = True
                                return f'"{nxt}"'
                            return m.group(0)
                        ln = re.sub(r'"([^"]+)"', _sub, ln)
                    out_lines.append(ln)
                if changed:
                    with open(fdb_path, "w", encoding="utf-8") as f:
                        f.write("\n".join(out_lines) + ("\n" if fdb_text.endswith("\n") else ""))
            except OSError:
                pass

        if os.path.isfile(fls_path):
            try:
                with open(fls_path, "r", encoding="utf-8", errors="replace") as f:
                    fls_text = f.read()
                changed = False
                out_lines = []
                for ln in fls_text.splitlines():
                    if ln.startswith("PWD "):
                        nxt = _rewrite_prefix_py(ln[4:], replacements, real_out_prefix)
                        if nxt != ln[4:]:
                            changed = True
                            ln = f"PWD {nxt}"
                    elif ln.startswith("INPUT ") or ln.startswith("OUTPUT "):
                        sp = ln.find(" ")
                        raw = ln[sp + 1 :]
                        if os.path.isabs(raw):
                            nxt = _rewrite_prefix_py(raw, replacements, real_out_prefix)
                            if nxt != raw:
                                changed = True
                                ln = f"{ln[: sp + 1]}{nxt}"
                    out_lines.append(ln)
                if changed:
                    with open(fls_path, "w", encoding="utf-8") as f:
                        f.write("\n".join(out_lines) + ("\n" if fls_text.endswith("\n") else ""))
            except OSError:
                pass

    def _run_compile_attempt(active_fmt):
        steps = []
        tool_error = None

        if missing_engine:
            tool_error = f"{engine} is not installed."
        elif used_latexmk:
            flag = {"pdflatex": "-pdf", "xelatex": "-pdfxe", "lualatex": "-pdflua"}[engine]
            rc = latexmk_rc_args(main_dir, trust_rc)
            shell_opt = "-shell-escape" if shell_escape else "-no-shell-escape"
            compile_meta_path = os.path.join(out_dir, f".lumen-compile-meta-{base_hash}.json")
            compile_meta_key = hashlib.sha256(
                json.dumps(
                    {
                        "engine": engine,
                        "engineCmd": engine_cmd,
                        "latexmk": tools.get("latexmk"),
                        "shellEscape": shell_escape,
                        "trustRc": trust_rc,
                        "draftMode": draft_mode,
                        "rc": rc,
                        "formatName": active_fmt["name"] if active_fmt else None,
                    },
                    sort_keys=True,
                ).encode("utf-8")
            ).hexdigest()
            prev_meta = None
            try:
                with open(compile_meta_path, "r", encoding="utf-8") as f:
                    prev_meta = json.load(f)
            except Exception:
                pass
            force_rebuild = force_rebuild_req or ((prev_meta or {}).get("key") != compile_meta_key)
            if not force_rebuild:
                prev_overlays = (prev_meta or {}).get("overlays") or {}
                for rel_p, prev_sha in prev_overlays.items():
                    if rel_p not in staged_hashes:
                        if _hash_stage_disk(rel_p) != prev_sha:
                            force_rebuild = True
                            break
                if not force_rebuild and not work_dir and staged_hashes:
                    for rel_p, cur_sha in staged_hashes.items():
                        if rel_p in prev_overlays:
                            if prev_overlays[rel_p] != cur_sha:
                                force_rebuild = True
                                break
                        elif _hash_stage_disk(rel_p) != cur_sha:
                            force_rebuild = True
                            break
            if not force_rebuild:
                _normalize_latexmk_state(prev_meta)

            latexmk_args = [
                tools["latexmk"],
                *rc,
                flag,
                "-bibtex",
                "-f",
                *(["-g"] if force_rebuild else []),
                "-interaction=nonstopmode",
                "-file-line-error",
                "-synctex=1",
                "-recorder",
                f"-latexoption={shell_opt}",
            ]
            fmt_opt = ""
            if active_fmt:
                fmt_name = active_fmt["name"]
                if not re.fullmatch(r"ltxfmt-[0-9a-f]{16}", fmt_name):
                    raise ValueError(f"Unsafe format name: {fmt_name}")
                fmt_opt = f" -fmt={fmt_name}"
            # With shell escape off, our engine command must replace a latexmkrc's, which could turn it back on.
            if active_fmt or (not shell_escape and not trust_rc):
                latexmk_args.append(f"-{engine}={shlex.quote(engine_cmd)}{fmt_opt} {shell_opt} %O %S")
            if out_dir != cwd_dir:
                latexmk_args.append(f"-outdir={out_dir}")
            latexmk_args.append(safe_main_file)
            res = run_step(latexmk_args, cwd_dir, env, STEP_TIMEOUT_S)
            steps.append({"tool": "latexmk", "code": res["code"], "timedOut": res["timedOut"]})
            if not _ABORT_EVENT.is_set() and not res["timedOut"] and res["code"] == 0:
                try:
                    with open(compile_meta_path, "w", encoding="utf-8") as f:
                        json.dump(
                            {
                                "key": compile_meta_key,
                                "cwdDir": cwd_dir,
                                "workDir": work_dir,
                                "overlayDir": effective_overlay_dir,
                                "stageBaseDir": stage_base_dir,
                                "overlays": staged_hashes,
                            },
                            f,
                        )
                except OSError:
                    pass
            if res["code"] != 0 and not os.path.isfile(log_path):
                tool_error = res["output"].strip()[-2000:]
        else:
            runs = 0
            bib_done = False
            post_bib_aux_sha = None
            aux_path = os.path.join(out_dir, f"{main_base}.aux")
            while True:
                if _ABORT_EVENT.is_set():
                    break
                cmd = [engine_cmd, *common]
                if active_fmt:
                    cmd.append(f"-fmt={active_fmt['name']}")
                cmd.extend(["--", safe_main_file])
                res = run_step(cmd, cwd_dir, env, STEP_TIMEOUT_S)
                runs += 1
                steps.append({"tool": engine, "code": res["code"], "timedOut": res["timedOut"]})
                if _ABORT_EVENT.is_set():
                    break
                if res["timedOut"]:
                    tool_error = f"{engine} took longer than {STEP_TIMEOUT_S} s and was stopped."
                    break
                if res["code"] == -1 and not os.path.isfile(log_path):
                    tool_error = res["output"].strip()[-2000:]
                    break
                try:
                    with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                        log_now = f.read()
                except OSError:
                    log_now = ""
                if EMERGENCY_STOP_RE.search(log_now) and not os.path.isfile(pdf_path):
                    break
                if not bib_done:
                    bib_done = True
                    bcf = os.path.join(out_dir, f"{main_base}.bcf")
                    try:
                        with open(aux_path, "r", encoding="utf-8", errors="replace") as f:
                            aux_text = f.read()
                    except OSError:
                        aux_text = ""
                    if os.path.isfile(bcf):
                        bib_tool = "biber"
                        bib_args = [f"--input-directory={cwd_dir}", f"--output-directory={out_dir}", "--", main_base]
                        if not tools.get(bib_tool):
                            steps.append({"tool": bib_tool, "code": -1, "missing": True})
                        else:
                            bbl_path = os.path.join(out_dir, f"{main_base}.bbl")
                            bib_meta_path = os.path.join(out_dir, f".lumen-bib-meta-{base_hash}.json")
                            bib_fp = _compute_bib_fingerprint(
                                bib_tool,
                                [d for d in (work_dir, overlay_dir, main_dir) if d],
                                out_dir,
                                main_base,
                                aux_text,
                                tools.get(bib_tool),
                                kpsewhich_cmd=tools.get("kpsewhich"),
                                env=env,
                                cwd_dir=cwd_dir,
                            )
                            prev_bib_fp = None
                            if os.path.isfile(bbl_path):
                                try:
                                    with open(bib_meta_path, "r", encoding="utf-8") as f:
                                        prev_bib_fp = json.load(f).get("key")
                                except Exception:
                                    pass
                            if not os.path.isfile(bbl_path) or bib_fp is None or prev_bib_fp != bib_fp:
                                bib_res = run_step([tools[bib_tool], *bib_args], out_dir, env, STEP_TIMEOUT_S)
                                steps.append({"tool": bib_tool, "code": bib_res["code"], "output": bib_res["output"][-2000:]})
                                if bib_res["code"] != 0 and not tool_error:
                                    tool_error = bib_res["output"].strip()[-2000:] or f"{bib_tool} exited with code {bib_res['code']}"
                                if bib_fp is not None and bib_res["code"] == 0 and not _ABORT_EVENT.is_set():
                                    try:
                                        with open(bib_meta_path, "w", encoding="utf-8") as f:
                                            json.dump({"key": bib_fp}, f)
                                    except OSError:
                                        pass
                                if runs < MAX_ENGINE_RUNS and not _ABORT_EVENT.is_set():
                                    try:
                                        with open(aux_path, "rb") as f:
                                            post_bib_aux_sha = hashlib.sha256(f.read()).hexdigest()
                                    except OSError:
                                        post_bib_aux_sha = ""
                                    continue
                    else:
                        bib_targets = _find_bibtex_aux_targets(out_dir, main_base, log_now, aux_text)
                        if bib_targets:
                            bib_tool = "bibtex"
                            if not tools.get(bib_tool):
                                steps.append({"tool": bib_tool, "code": -1, "missing": True})
                            else:
                                ran_any_bib = False
                                for aux_target in bib_targets:
                                    target_hash = (
                                        base_hash
                                        if aux_target == main_base
                                        else hashlib.sha256(aux_target.encode("utf-8")).hexdigest()[:12]
                                    )
                                    bbl_path = os.path.join(out_dir, f"{aux_target}.bbl")
                                    bib_meta_path = os.path.join(out_dir, f".lumen-bib-meta-{target_hash}.json")
                                    bib_fp = _compute_bib_fingerprint(
                                        bib_tool,
                                        [d for d in (work_dir, overlay_dir, main_dir) if d],
                                        out_dir,
                                        aux_target,
                                        aux_text if aux_target == main_base else "",
                                        tools.get(bib_tool),
                                        kpsewhich_cmd=tools.get("kpsewhich"),
                                        env=env,
                                        cwd_dir=cwd_dir,
                                    )
                                    prev_bib_fp = None
                                    if os.path.isfile(bbl_path):
                                        try:
                                            with open(bib_meta_path, "r", encoding="utf-8") as f:
                                                prev_bib_fp = json.load(f).get("key")
                                        except Exception:
                                            pass
                                    if not os.path.isfile(bbl_path) or bib_fp is None or prev_bib_fp != bib_fp:
                                        bib_res = run_step(
                                            [tools[bib_tool], _safe_tex_input_arg(aux_target)],
                                            out_dir,
                                            env,
                                            STEP_TIMEOUT_S,
                                        )
                                        steps.append(
                                            {"tool": bib_tool, "code": bib_res["code"], "output": bib_res["output"][-2000:]}
                                        )
                                        ran_any_bib = True
                                        if bib_res["code"] != 0 and not tool_error:
                                            tool_error = (
                                                bib_res["output"].strip()[-2000:]
                                                or f"{bib_tool} exited with code {bib_res['code']}"
                                            )
                                        if bib_fp is not None and bib_res["code"] == 0 and not _ABORT_EVENT.is_set():
                                            try:
                                                with open(bib_meta_path, "w", encoding="utf-8") as f:
                                                    json.dump({"key": bib_fp}, f)
                                            except OSError:
                                                pass
                                if ran_any_bib and runs < MAX_ENGINE_RUNS and not _ABORT_EVENT.is_set():
                                    try:
                                        with open(aux_path, "rb") as f:
                                            post_bib_aux_sha = hashlib.sha256(f.read()).hexdigest()
                                    except OSError:
                                        post_bib_aux_sha = ""
                                    continue
                elif post_bib_aux_sha is not None:
                    prev_aux_sha = post_bib_aux_sha
                    post_bib_aux_sha = None
                    if runs < MAX_ENGINE_RUNS:
                        try:
                            with open(aux_path, "rb") as f:
                                next_aux_sha = hashlib.sha256(f.read()).hexdigest()
                        except OSError:
                            next_aux_sha = ""
                        if next_aux_sha != prev_aux_sha:
                            continue
                if runs >= MAX_ENGINE_RUNS or not RERUN_RE.search(log_now):
                    break

        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                log_text = f.read()
        except OSError:
            log_text = ""

        pdf_raw = None
        pdf_b64 = None
        pdf_zlib_b64 = None
        pdf_delta = None
        pdf_size = 0
        pdf_mtime = 0.0
        after_mtime_ns = 0
        after_sha256 = None
        if os.path.isfile(pdf_path):
            try:
                st_pdf = os.stat(pdf_path)
                after_mtime_ns = st_pdf.st_mtime_ns
                pdf_mtime = st_pdf.st_mtime * 1000.0
                pdf_size = st_pdf.st_size
                if pdf_size > 0:
                    with open(pdf_path, "rb") as f:
                        pdf_raw = f.read()
                    after_sha256 = hashlib.sha256(pdf_raw).hexdigest()
                    if not (known_pdf_sha and after_sha256 == known_pdf_sha):
                        if known_pdf_chunks:
                            pdf_delta = _encode_pdf_delta(pdf_raw, known_pdf_chunks)
                        if pdf_delta is None:
                            if len(pdf_raw) >= 16384:
                                compressed = zlib.compress(pdf_raw, 6)
                                if len(compressed) < len(pdf_raw) * 0.90:
                                    pdf_zlib_b64 = base64.b64encode(compressed).decode("ascii")
                            if pdf_zlib_b64 is None:
                                pdf_b64 = base64.b64encode(pdf_raw).decode("ascii")
            except OSError:
                pass

        newly_produced = pdf_size > 0 and (
            not before_exists or after_mtime_ns > before_mtime_ns or after_sha256 != before_sha256
        )
        up_to_date_reuse = (
            pdf_size > 0
            and before_exists
            and not newly_produced
            and not _ABORT_EVENT.is_set()
            and not tool_error
            and used_latexmk
            and bool(steps)
            and steps[-1].get("tool") == "latexmk"
            and steps[-1].get("code") == 0
            and not steps[-1].get("timedOut")
        )
        produced = newly_produced or up_to_date_reuse
        pdf_unchanged = bool(produced and known_pdf_sha and after_sha256 and after_sha256 == known_pdf_sha)

        synctex_gz_b64 = None
        if os.path.isfile(synctex_path):
            try:
                with open(synctex_path, "rb") as f:
                    synctex_gz_b64 = base64.b64encode(f.read()).decode("ascii")
            except OSError:
                pass

        digest, fls_inputs = compute_inputs_digest(fls_path, real_ws, main_dir, overlay_dir, work_dir, out_dir, engine)

        return {
            "ok": True,
            "produced": produced,
            "newlyProduced": newly_produced,
            "pdfB64": pdf_b64,
            "pdfZlibB64": pdf_zlib_b64,
            "pdfDelta": pdf_delta,
            "pdfSha256": after_sha256,
            "pdfUnchanged": pdf_unchanged,
            "draftMode": draft_mode,
            "buildHash": build_hash,
            "pdfSize": pdf_size,
            "pdfMtime": pdf_mtime,
            "synctexGzB64": synctex_gz_b64,
            "logText": log_text,
            "logTail": log_text[-LOG_TAIL_BYTES:],
            "steps": steps,
            "toolError": tool_error,
            "missingEngine": missing_engine,
            "tools": tools,
            "tex": tool_info["tex"],
            "usedLatexmk": used_latexmk,
            "usedPreamble": bool(active_fmt),
            "preambleFresh": bool(active_fmt and active_fmt.get("fresh")),
            "preambleKey": active_fmt.get("key") if active_fmt else None,
            "durationMs": int((time.time() - started) * 1000),
            "flsInputs": fls_inputs,
            "inputsDigest": digest,
            "overlayDir": overlay_dir,
            "workDir": work_dir,
            "mainDir": main_dir,
            "outDir": out_dir,
            "realWs": real_ws,
            "platform": sys.platform,
            "pdfBaseline": pdf_baseline,
        }, pdf_raw

    def _count_compile_errors(res_dict):
        count = 0
        if res_dict.get("missingEngine"):
            count += 1
        if res_dict.get("toolError"):
            count += 1
        for st in res_dict.get("steps") or []:
            if st.get("timedOut") or int(st.get("code") or 0) != 0:
                count += 1
        lt = res_dict.get("logText") or ""
        if lt:
            for ln in lt.splitlines():
                if ln.startswith("! ") or re.match(r"^.+?:\d+:\s", ln):
                    count += 1
        return count

    first_res, first_pdf_raw = _run_compile_attempt(fmt)
    if fmt and fmt.get("fresh") and not _ABORT_EVENT.is_set():
        first_errors = _count_compile_errors(first_res)
        if first_errors > 0:
            plain_res, _ = _run_compile_attempt(None)
            plain_errors = _count_compile_errors(plain_res)
            if plain_errors < first_errors:
                fmt_key = fmt.get("key")
                if isinstance(fmt_key, str) and re.fullmatch(r"[0-9a-f]{16}", fmt_key):
                    meta_path = os.path.join(out_dir, f"ltxfmt-{fmt_key}.fmt.meta.json")
                    try:
                        _atomic_write_text(meta_path, json.dumps({"key": fmt_key, "state": "failed"}))
                    except OSError:
                        pass
                plain_res["preambleFallbackEvaluated"] = True
                plain_res["durationMs"] = int((time.time() - started) * 1000)
                return plain_res
            if first_pdf_raw is not None:
                try:
                    with open(pdf_path, "wb") as f:
                        f.write(first_pdf_raw)
                except OSError:
                    pass
        first_res["preambleFallbackEvaluated"] = True
    first_res["durationMs"] = int((time.time() - started) * 1000)
    return first_res


def op_invalidate_preamble(req):
    ws = req.get("workspaceRoot")
    out_dir = req.get("outDir")
    key = req.get("key")
    if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{16}", key):
        return {"ok": False, "error": "invalid_key"}
    if not isinstance(out_dir, str) or not out_dir or "\x00" in out_dir:
        return {"ok": False, "error": "invalid_out_dir"}
    real_out = os.path.realpath(out_dir)
    cache_builds_root = os.path.realpath(os.path.expanduser("~/.cache/lumen-tex/remote-builds"))
    in_cache = is_contained_dir_entry(cache_builds_root, real_out)
    in_ws = bool(ws and os.path.isdir(ws) and is_contained_dir_entry(os.path.realpath(ws), real_out))
    if not in_cache and not in_ws:
        raise PathTraversalError("path_traversal_rejected")
    os.makedirs(real_out, exist_ok=True)
    fmt_name = f"ltxfmt-{key}"
    meta_path = os.path.join(real_out, f"{fmt_name}.fmt.meta.json")
    _atomic_write_text(meta_path, json.dumps({"key": key, "state": "failed"}))
    return {"ok": True}


def op_upload_pdf(req):
    ws = req.get("workspaceRoot")
    rel = req.get("rel")
    content_b64 = req.get("contentB64") or ""
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, rel, allow_empty=False, allow_missing=True)
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    data = base64.b64decode(content_b64)
    tmp_name = f".{os.path.basename(target)}.lumen-tex-upload.{os.getpid()}"
    tmp_path = os.path.join(parent, tmp_name)
    try:
        with open(tmp_path, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return {"ok": True, "size": len(data)}


# ------------------------------------------------------------------ scan_project


def strip_comments(text):
    return re.sub(r"(^|[^\\])%.*$", r"\1", text, flags=re.M)


def group_at(text, open_idx):
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i]
        if ch == "\n" and i + 1 < n and text[i + 1] == "\n":
            return None
        i += 1
    return None


def plain_title(title):
    t = re.sub(r"\\(?:label|index|footnote|cite\w*)\s*\{[^}]*\}", "", title)
    t = re.sub(r"\\[a-zA-Z@]+\*?\s*(?:\[[^\]]*\])?", "", t)
    t = re.sub(r"[{}]", "", t)
    t = t.replace("~", " ")
    return re.sub(r"\s+", " ", t).strip()


def line_at(text, idx):
    return text.count("\n", 0, idx) + 1


def label_context(text, idx):
    before = text[max(0, idx - 3000) : idx]
    last_heading = None
    for m in SECTION_RE.finditer(before):
        last_heading = m
    stack = []
    for m in re.finditer(r"\\(begin|end)\s*\{([^}]+)\}", before):
        if m.group(1) == "begin":
            stack.append((m.group(2), m.start()))
        elif stack and stack[-1][0] == m.group(2):
            stack.pop()
    env = [e for e in stack if e[0] != "document"]
    top_env = env[-1] if env else None
    if last_heading and (not top_env or last_heading.start() > top_env[1]) and len(before) - last_heading.start() < 400:
        t = group_at(before, last_heading.end() - 1)
        if t is not None:
            return f"{last_heading.group(1)}: {plain_title(t)}"
    if top_env:
        start = max(0, idx - 3000) + top_env[1]
        close = text.find(f"\\end{{{top_env[0]}}}", idx)
        body = text[start : idx + 1500 if close == -1 else close]
        cap = re.search(r"\\caption\*?\s*(?:\[[^\]]*\])?\s*\{", body)
        t = group_at(body, cap.end() - 1) if cap else None
        return f"{top_env[0]}: {plain_title(t)}" if t else top_env[0]
    line_start = text.rfind("\n", 0, idx) + 1
    line_end = text.find("\n", idx)
    line_slice = text[line_start:] if line_end == -1 else text[line_start:line_end]
    return plain_title(line_slice)[:120]


ACCENTS = {
    "`": "\u0300",
    "'": "\u0301",
    "^": "\u0302",
    "~": "\u0303",
    "=": "\u0304",
    "u": "\u0306",
    ".": "\u0307",
    '"': "\u0308",
    "H": "\u030b",
    "v": "\u030c",
    "c": "\u0327",
    "k": "\u0328",
}
LETTERS = {
    "i": "ı",
    "j": "ȷ",
    "ss": "ß",
    "o": "ø",
    "O": "Ø",
    "aa": "å",
    "AA": "Å",
    "ae": "æ",
    "AE": "Æ",
    "oe": "œ",
    "OE": "Œ",
    "l": "ł",
    "L": "Ł",
}


def bib_text(val):
    import unicodedata

    val = re.sub(r"\\(ss|aa|AA|ae|AE|oe|OE|[ijoOlL])(?![A-Za-z])\s*(?:\{\})?", lambda m: LETTERS[m.group(1)], val)
    val = re.sub(
        r"""\\([`'^~=".]|[uHvck](?![A-Za-z]))\s*(?:\{\s*([A-Za-zıȷ])\s*\}|([A-Za-zıȷ]))""",
        lambda m: unicodedata.normalize(
            "NFC", f"{(m.group(2) or m.group(3)).replace('ı', 'i').replace('ȷ', 'j')}{ACCENTS[m.group(1)]}"
        ),
        val,
    )
    val = re.sub(r"\\([&%$#_])", r"\1", val)
    val = re.sub(
        r"\\([A-Za-z]+)\s*",
        lambda m: m.group(1) if m.group(1) in ("TeX", "LaTeX", "BibTeX", "XeTeX", "LuaTeX") else "",
        val,
    )
    val = re.sub(r"[{}]", "", val).replace("~", " ")
    return re.sub(r"\s+", " ", val).strip()


def bib_raw_field(val):
    val = re.sub(r"\\([&%$#_~])", r"\1", val)
    return re.sub(r"[{}]", "", val).strip()


def extract_bib_field(body, name):
    m = re.search(rf"(?:^|[,\s]){name}\s*=\s*", body, re.I)
    if not m:
        return None
    i = m.end()
    n = len(body)
    while i < n and body[i].isspace():
        i += 1
    if i >= n:
        return None
    delim = body[i]
    if delim == "{":
        depth = 0
        j = i
        while j < n:
            ch = body[j]
            if ch == "\\":
                j += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return body[i + 1 : j]
            j += 1
        return body[i + 1 :]
    if delim == '"':
        depth = 0
        j = i + 1
        while j < n:
            ch = body[j]
            if ch == "\\":
                j += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}" and depth > 0:
                depth -= 1
            elif ch == '"' and depth == 0:
                return body[i + 1 : j]
            j += 1
        return body[i + 1 :]
    bm = re.match(r"([^,\s}]+)", body[i:])
    return bm.group(1) if bm else None


_BIB_DISK_CACHE = {}
_BIB_OVERLAY_CACHE = {}
_MAX_BIB_CACHE = 64


def _bib_cache_put(cache, key, val):
    if key in cache:
        cache.pop(key, None)
    cache[key] = val
    while len(cache) > _MAX_BIB_CACHE:
        oldest = next(iter(cache))
        cache.pop(oldest, None)


def read_bib(path, overlay_map):
    if path in overlay_map:
        text = overlay_map[path]
        cached = _BIB_OVERLAY_CACHE.get(path)
        if cached is not None and cached[0] == text:
            _bib_cache_put(_BIB_OVERLAY_CACHE, path, cached)
            return [dict(e) for e in cached[1]]
    else:
        try:
            st = os.stat(path)
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            return None
        cached = _BIB_DISK_CACHE.get(path)
        if cached is not None and cached[0] == sig:
            _bib_cache_put(_BIB_DISK_CACHE, path, cached)
            return [dict(e) for e in cached[1]]
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            return None
    entries = []
    entry_re = re.compile(r"@(\w+)\s*[{(]\s*([^,\s{}]+)\s*,")
    for m in entry_re.finditer(text):
        etype = m.group(1).lower()
        if etype in ("comment", "string", "preamble"):
            continue
        start = m.end()
        chunk = text[start : start + 16384]
        nxt = re.search(r"\n\s*@\w+\s*[{(]", chunk)
        body = chunk if not nxt else chunk[: nxt.start()]

        def field(name):
            val = extract_bib_field(body, name)
            return bib_text(val) if val is not None else ""

        def raw_field(name):
            val = extract_bib_field(body, name)
            return bib_raw_field(val) if val is not None else ""

        doi = re.sub(r"^doi:\s*", "", re.sub(r"^https?://(?:dx\.)?doi\.org/", "", raw_field("doi"), flags=re.I), flags=re.I).strip()
        url = raw_field("url")
        eprint = raw_field("eprint") or raw_field("arxiv") or raw_field("arxivid")
        arch = raw_field("archiveprefix")
        etype_f = raw_field("eprinttype")
        arxiv = ""
        if eprint and (re.search(r"arxiv", arch, re.I) or re.search(r"arxiv", etype_f, re.I) or re.match(r"^(?:\d{4}\.\d{4,5}|[a-z-]+/\d{7})(?:v\d+)?$", eprint, re.I)):
            arxiv = re.sub(r"^arXiv:\s*", "", eprint, flags=re.I).strip()
        else:
            um = re.search(r"arxiv\.org/(?:abs|pdf|html)/([A-Za-z-]+/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)", url, re.I)
            if um:
                arxiv = um.group(1)
            else:
                dm = re.match(r"^10\.48550/arXiv\.([A-Za-z-]+/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)$", doi, re.I)
                if dm:
                    arxiv = dm.group(1)
        abstract = field("abstract")
        line = line_at(text, m.start())
        ent = {
            "key": m.group(2),
            "type": etype,
            "title": field("title"),
            "author": field("author"),
            "year": field("year") or field("date")[:4],
            "venue": field("journal")
            or field("journaltitle")
            or field("booktitle")
            or field("publisher")
            or field("school")
            or field("institution")
            or field("howpublished"),
            "file": path,
            "line": line,
        }
        if doi:
            ent["doi"] = doi
        if arxiv:
            ent["arxiv"] = arxiv
        if url:
            ent["url"] = url
        if abstract:
            ent["abstract"] = abstract
        entries.append(ent)
    if path in overlay_map:
        _bib_cache_put(_BIB_OVERLAY_CACHE, path, (text, entries))
    else:
        try:
            st = os.stat(path)
            _bib_cache_put(_BIB_DISK_CACHE, path, ((st.st_mtime_ns, st.st_size), entries))
        except OSError:
            pass
    return [dict(e) for e in entries]


def list_project_files_for_scan(main_dir, real_ws):
    tex = []
    images = []
    bib = []
    queue = [(main_dir, 0)]
    seen = 0
    while queue and seen < MAX_LIST_FILES:
        cur_dir, depth = queue.pop(0)
        try:
            entries = sorted(os.scandir(cur_dir), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            name = entry.name
            if name.startswith(".") or name in SKIP_DIRS or is_excluded_name(name):
                continue
            full = os.path.join(cur_dir, name)
            if not is_contained_dir_entry(real_ws, full):
                continue
            try:
                if entry.is_dir(follow_symlinks=True):
                    if depth < 4:
                        queue.append((full, depth + 1))
                    continue
            except OSError:
                continue
            rel = os.path.relpath(full, main_dir).replace(os.sep, "/")
            ext = os.path.splitext(name)[1].lower()
            if ext == ".tex":
                tex.append(re.sub(r"\.tex$", "", rel, flags=re.I))
            elif ext == ".bib":
                bib.append(rel)
            elif ext in IMAGE_EXTS:
                images.append(rel)
    return {"tex": tex, "images": images, "bib": bib}


def read_aux(out_dir):
    labels = {}
    cites = {}
    if not out_dir or not os.path.isdir(out_dir):
        return labels, cites
    queue = [(out_dir, 0)]
    while queue:
        cur_dir, depth = queue.pop(0)
        try:
            entries = os.scandir(cur_dir)
        except OSError:
            continue
        for entry in entries:
            full = os.path.join(cur_dir, entry.name)
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < 4:
                        queue.append((full, depth + 1))
                    continue
            except OSError:
                continue
            if not entry.name.endswith(".aux"):
                continue
            try:
                with open(full, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                continue
            for m in re.finditer(r"\\newlabel\{([^}]+)\}\{\{((?:[^{}]|\{[^{}]*\})*)\}\{((?:[^{}]|\{[^{}]*\})*)\}", text):
                if m.group(1).endswith("@cref"):
                    continue
                labels[m.group(1)] = {"number": plain_title(m.group(2)) or None, "page": plain_title(m.group(3)) or None}
            for m in re.finditer(r"\\bibcite\{([^}]+)\}\{(\{?)([^{}]*)", text):
                cites[m.group(1)] = m.group(3)
    return labels, cites


def count_words_snippet(text):
    body = strip_comments(text)
    body = re.sub(r"\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$]*\$|\\\([\s\S]*?\\\)", " ", body)
    body = re.sub(
        r"\\begin\{(equation|align|gather|multline|eqnarray|displaymath|math|verbatim|lstlisting|minted|tikzpicture)\*?\}[\s\S]*?\\end\{\1\*?\}",
        " ",
        body,
    )
    body = re.sub(
        r"\\(?:label|ref|eqref|cref|Cref|cite\w*|includegraphics|input|include|bibliography\w*|usepackage|documentclass|begin|end|vspace|hspace|newcommand|renewcommand|setlength|addcontentsline)\*?\s*(?:\[[^\]]*\])*\s*(?:\{[^}]*\})*",
        " ",
        body,
    )
    body = re.sub(r"\\[a-zA-Z@]+\*?", " ", body)
    body = re.sub(r"[{}[\]&~\\#^_]", " ", body)
    return len(re.findall(r"[^\W_](?:[^\W_]|['’-])*", body, re.UNICODE))


def count_words(texts):
    words = 0
    for text in texts:
        body = strip_comments(text)
        start = body.find("\\begin{document}")
        if start >= 0:
            body = body[start + 16 :]
        end = body.find("\\end{document}")
        if end >= 0:
            body = body[:end]
        words += count_words_snippet(body)
    return words


VENUE_SEEDS = [
    (re.compile(r"^neurips(?:_?20\d{2})?$", re.I), {"venue": "NeurIPS", "unit": "pages", "limit": 9}),
    (re.compile(r"^icml(?:20\d{2})?$", re.I), {"venue": "ICML", "unit": "pages", "limit": 8, "cameraReadyBonus": 1}),
    (re.compile(r"^iclr(?:20\d{2})?(?:_conference)?$", re.I), {"venue": "ICLR", "unit": "pages", "limit": 9}),
    (re.compile(r"^cvpr$", re.I), {"venue": "CVPR", "unit": "pages", "limit": 8}),
    (re.compile(r"^iccv$", re.I), {"venue": "ICCV", "unit": "pages", "limit": 8}),
    (re.compile(r"^eccv$", re.I), {"venue": "ECCV", "unit": "pages", "limit": 14}),
    (re.compile(r"^aaai(?:20\d{2}|\d{2})?$", re.I), {"venue": "AAAI", "unit": "pages", "limit": 7, "cameraReadyBonus": 1}),
    (re.compile(r"^acl(?:_latex|20\d{2})?$", re.I), {"venue": "ACL", "unit": "pages", "limit": 8}),
    (re.compile(r"^emnlp(?:20\d{2})?$", re.I), {"venue": "EMNLP", "unit": "pages", "limit": 8}),
    (re.compile(r"^naacl(?:20\d{2})?$", re.I), {"venue": "NAACL", "unit": "pages", "limit": 8}),
    (re.compile(r"^eacl(?:20\d{2})?$", re.I), {"venue": "EACL", "unit": "pages", "limit": 8}),
    (re.compile(r"^(?:chi|sigchi)$", re.I), {"venue": "CHI", "unit": "pages", "limit": 10}),
    (re.compile(r"^uist$", re.I), {"venue": "UIST", "unit": "pages", "limit": 10}),
    (re.compile(r"^acmart$", re.I), {"venue": "ACM", "unit": "pages", "limit": 10}),
    (re.compile(r"^ieeetran$", re.I), {"venue": "IEEE", "unit": "pages", "limit": 8}),
    (re.compile(r"^llncs$", re.I), {"venue": "Springer LNCS", "unit": "pages", "limit": 12}),
    (re.compile(r"^elsarticle$", re.I), {"venue": "Elsevier", "unit": "pages", "limit": 12}),
    (re.compile(r"^aistats(?:20\d{2})?$", re.I), {"venue": "AISTATS", "unit": "pages", "limit": 8}),
    (re.compile(r"^uai(?:20\d{2})?$", re.I), {"venue": "UAI", "unit": "pages", "limit": 8}),
    (re.compile(r"^corl(?:_?20\d{2})?$", re.I), {"venue": "CoRL", "unit": "pages", "limit": 8}),
    (re.compile(r"^nature(?:mag)?$", re.I), {"venue": "Nature", "unit": "words", "limit": 3000, "abstractLimit": 150}),
    (re.compile(r"^(?:scifile|science)$", re.I), {"venue": "Science", "unit": "words", "limit": 2500}),
    (re.compile(r"^pnas$", re.I), {"venue": "PNAS", "unit": "pages", "limit": 6}),
    (re.compile(r"^revtex(?:4-[12])?$", re.I), {"venue": "Physical Review", "unit": "words", "limit": 3750}),
]


def is_camera_ready_document(text, doc_class_opts=None):
    opts = doc_class_opts or []
    for o in opts:
        if o.strip().lower() in ("final", "accepted", "cameraready", "camera-ready"):
            return True
    if re.search(
        r"\\(?:usepackage|RequirePackage)\s*\[[^\]]*\b(?:final|accepted|cameraready)\b[^\]]*\]\s*\{[^}]*\}|\\(?:icmlfinalcopy|aclfinalcopy|emnlpfinalcopy|cvprfinalcopy|iccvfinalcopy|iclrfinalcopy|neuripsfinalcopy)\b",
        text,
        re.I,
    ):
        return True
    return False


def detect_venue_budget(raw_main, doc_class, packages, all_texts=None, doc_class_opts=None):
    search_texts = all_texts if all_texts else [raw_main]
    combined = "\n".join(t for t in search_texts if t)
    class_match = None
    source = "class"
    if doc_class:
        key = re.sub(r"\.cls$", "", doc_class.strip().lower())
        for pat, cfg in VENUE_SEEDS:
            if pat.match(key):
                class_match = cfg
                source = "class"
                break
    if not class_match:
        for pkg in packages:
            key = re.sub(r"\.sty$", "", pkg.strip().lower())
            for pat, cfg in VENUE_SEEDS:
                if pat.match(key):
                    class_match = cfg
                    source = "package"
                    break
            if class_match:
                break
    effective_cfg = dict(class_match) if class_match else None
    if effective_cfg and effective_cfg.get("cameraReadyBonus") and is_camera_ready_document(combined, doc_class_opts):
        effective_cfg["limit"] = effective_cfg["limit"] + effective_cfg["cameraReadyBonus"]
    for t in search_texts:
        if not t:
            continue
        m = re.search(r"^\s*%\s*!\s*LUMEN\s+budget\s*=\s*(\d+(?:\.\d+)?)\s*(pages?|words?|pp|p|w)\b", t, re.I | re.M)
        if m:
            limit = float(m.group(1))
            if limit.is_integer():
                limit = int(limit)
            unit = "words" if m.group(2).lower().startswith("w") else "pages"
            res = {"venue": effective_cfg["venue"] if effective_cfg else "custom", "unit": unit, "limit": limit, "source": "magic"}
            if effective_cfg and "abstractLimit" in effective_cfg:
                res["abstractLimit"] = effective_cfg["abstractLimit"]
            if effective_cfg and "cameraReadyBonus" in effective_cfg:
                res["cameraReadyBonus"] = effective_cfg["cameraReadyBonus"]
            return res
    return {**effective_cfg, "source": source} if effective_cfg else None


def _strip_nested_macro_calls(text, macro_names):
    pat = re.compile(r"\\(?:" + "|".join(macro_names) + r")\s*(?:\[[^\]]*\])?\s*\{")
    out = text
    for _ in range(32):
        m = pat.search(out)
        if not m:
            break
        open_idx = m.end() - 1
        depth = 0
        i = open_idx
        end_idx = None
        while i < len(out):
            ch = out[i]
            if ch == "\\":
                i += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end_idx = i
                    break
            i += 1
        if end_idx is None:
            break
        out = out[: m.start()] + " " + out[end_idx + 1 :]
    return out


def extract_author_names(text):
    names = []
    for m in re.finditer(r"\\author\s*(?:\[[^\]]*\])?\s*\{", text):
        content = group_at(text, m.end() - 1)
        if not content:
            continue
        cleaned = _strip_nested_macro_calls(
            content,
            ("thanks", "footnote", "affil", "affiliation", "email", "orcidlink", "inst", "authorcr"),
        )
        cleaned = re.sub(r"\$\^\{?[^}$]*\}?\$", "", cleaned)
        cleaned = re.sub(r"\\(?:textbf|textit|emph|textsuperscript|IEEEauthorblockN|IEEEauthorblockA)\s*\{([^}]*)\}", r"\1", cleaned)
        for part in re.split(r"\\(?:and|And|AND)\b|\\\\|,", cleaned):
            p = plain_title(part).strip()
            if p and len(p) >= 2 and not re.match(r"^(?:and|or)$", p, re.I):
                names.append(p)
    return names


LAYOUT_WRAPPERS = {
    "center",
    "centering",
    "flushleft",
    "flushright",
    "minipage",
    "adjustbox",
    "tabular",
    "tabular*",
    "tabularx",
    "array",
    "footnotesize",
    "small",
    "large",
    "normalsize",
    "sloppypar",
}
FIGURE_FLOATS = {"figure", "figure*", "wrapfigure", "SCfigure"}


def _group_at_multiline(text, open_idx, max_len=8192):
    depth = 0
    limit = min(len(text), open_idx + max_len)
    i = open_idx
    while i < limit:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i]
        i += 1
    return None


def _clean_caption_prose(prose):
    out = re.sub(r"\\(?:label|index)\s*\{[^}]*\}", "", prose)
    for _ in range(3):
        nxt = re.sub(
            r"\\(?:textbf|textit|emph|textrm|textsf|texttt|underline|textsc|textnormal|mbox)\s*\{([^{}]*)\}",
            r"\1",
            out,
        )
        if nxt == out:
            break
        out = nxt
    out = re.sub(
        r"\\(?:protect|centering|raggedright|raggedleft|smallskip|medskip|bigskip|newline)\b\s*", " ", out
    )
    out = re.sub(r"\\(?:cite\w*|ref|eqref|autoref|cref|Cref)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}", r"[\1]", out)
    out = re.sub(r"\\\\\s*(?:\[[^\]]*\])?", " ", out)
    out = out.replace("~", " ").replace("\\ ", " ")
    out = re.sub(r"\\([&%#_])", r"\1", out)
    out = re.sub(r"[{}]", "", out)
    return re.sub(r"\s+", " ", out)


def _clean_caption_text(raw):
    without_comments = strip_comments(raw)
    parts = []
    math_re = re.compile(r"\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]")
    last = 0
    for m in math_re.finditer(without_comments):
        if m.start() > last:
            parts.append(_clean_caption_prose(without_comments[last : m.start()]))
        parts.append(re.sub(r"\s+", " ", m.group(0)))
        last = m.end()
    if last < len(without_comments):
        parts.append(_clean_caption_prose(without_comments[last:]))
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def _collect_env_spans(text):
    stack = []
    spans = []
    for m in re.finditer(r"\\(begin|end)\s*\{([^}]+)\}", text):
        kind = m.group(1)
        name = m.group(2).strip()
        if name == "document":
            continue
        if kind == "begin":
            stack.append((name, m.start(), line_at(text, m.start())))
        else:
            for i in range(len(stack) - 1, -1, -1):
                if stack[i][0] == name:
                    env_name, start_idx, start_line = stack.pop(i)
                    spans.append({
                        "name": env_name,
                        "startIdx": start_idx,
                        "endIdx": m.end(),
                        "startLine": start_line,
                        "endLine": line_at(text, m.start()),
                    })
                    break
    end_line = line_at(text, len(text))
    for env_name, start_idx, start_line in stack:
        spans.append({
            "name": env_name,
            "startIdx": start_idx,
            "endIdx": len(text),
            "startLine": start_line,
            "endLine": end_line,
        })
    return spans


def _extract_label_float_meta(text, idx, spans):
    enclosing = sorted([s for s in spans if s["startIdx"] <= idx <= s["endIdx"]], key=lambda s: -s["startIdx"])
    non_wrappers = [s for s in enclosing if s["name"] not in LAYOUT_WRAPPERS]
    chosen = non_wrappers[0] if non_wrappers else (enclosing[0] if enclosing else None)
    if not chosen:
        return None
    if chosen["name"] == "tikzpicture":
        outer_fig = next((s for s in non_wrappers[1:] if s["name"] in FIGURE_FLOATS), None)
        if outer_fig:
            chosen = outer_fig
    body = text[chosen["startIdx"] : chosen["endIdx"]]
    cap_m = re.search(r"\\caption\*?\s*(?:\[[^\]]*\])?\s*\{", body)
    caption = None
    if cap_m:
        raw_cap = _group_at_multiline(body, cap_m.end() - 1)
        if raw_cap is not None:
            cleaned = _clean_caption_text(raw_cap)
            if cleaned:
                caption = cleaned
    graphics = []
    seen_graphics = set()
    for gm in re.finditer(r"\\(?:includegraphics|includesvg)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}", body):
        ref = gm.group(1).strip()
        if not ref or re.search(r"#\d", ref) or ref in seen_graphics:
            continue
        seen_graphics.add(ref)
        graphics.append(ref)
    return {
        "env": chosen["name"],
        "envStartLine": chosen["startLine"],
        "envEndLine": chosen["endLine"],
        "caption": caption,
        "graphics": graphics,
    }


def op_scan_project(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    main_tex_rel = req.get("mainTexRel")
    main_path = resolve_contained(real_ws, main_tex_rel, allow_empty=False, allow_missing=False)
    main_dir = os.path.dirname(main_path)
    main_dir_rel = posixpath.normpath(os.path.relpath(main_dir, real_ws).replace(os.sep, "/"))

    host_key = str(req.get("hostKey") or "ssh")
    build_key_src = f"{host_key}\x00{real_ws}/{posixpath.normpath(main_tex_rel.replace(os.sep, '/'))}"
    build_hash = hashlib.sha256(build_key_src.encode("utf-8")).hexdigest()[:16]
    cache_base = os.path.expanduser(f"~/.cache/lumen-tex/remote-builds/{build_hash}")
    out_dir = _resolve_out_dir_from_rel(real_ws, main_dir_rel, req.get("outDirRel"), os.path.join(cache_base, "out"))
    overlay_dir = os.path.join(cache_base, "overlay")
    real_main_dir = os.path.realpath(main_dir)
    use_proj_hierarchy = bool(real_ws and real_ws != real_main_dir and is_contained_dir_entry(real_ws, real_main_dir))
    stage_base_dir = real_ws if use_proj_hierarchy else main_dir
    real_ov_dir = os.path.realpath(overlay_dir) if os.path.isdir(overlay_dir) else None

    overlay_map = {}
    for ov in req.get("overlays") or []:
        ov_path = resolve_contained(real_ws, ov.get("rel"), allow_empty=False, allow_missing=True)
        if ov.get("cached") and isinstance(ov.get("sha256"), str) and not ov.get("contentB64"):
            rel_to_stage = os.path.relpath(ov_path, stage_base_dir)
            if rel_to_stage.startswith("..") or os.path.isabs(rel_to_stage):
                return {"ok": False, "error": "overlay_cache_miss"}
            norm_rel = posixpath.normpath(rel_to_stage.replace(os.sep, "/"))
            cached_path = os.path.join(overlay_dir, norm_rel)
            if (
                not real_ov_dir
                or os.path.islink(cached_path)
                or not os.path.isfile(cached_path)
                or not is_contained_dir_entry(real_ov_dir, cached_path)
            ):
                return {"ok": False, "error": "overlay_cache_miss"}
            try:
                with open(cached_path, "rb") as f:
                    raw_bytes = f.read()
            except OSError:
                return {"ok": False, "error": "overlay_cache_miss"}
            if hashlib.sha256(raw_bytes).hexdigest() != ov["sha256"]:
                return {"ok": False, "error": "overlay_cache_miss"}
            overlay_map[ov_path] = raw_bytes.decode("utf-8", errors="replace")
        else:
            overlay_map[ov_path] = base64.b64decode(ov.get("contentB64") or "").decode("utf-8", errors="replace")

    def read_text(p):
        if p in overlay_map:
            return overlay_map[p]
        if not is_contained_dir_entry(real_ws, p):
            return None
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        except OSError:
            return None

    outline = []
    labels = []
    commands = {}
    environments = {}
    packages = set()
    bib_files = []
    bib_files_seen = set()
    visited = []
    visited_set = set()
    texts = []
    file_texts = {}
    bib_items = []
    author_names = []
    has_thanks = False
    beamer_notes = []
    slide_counter = [0]
    body_end_location = [None]
    abstract_words = [0]
    body_words = [0]
    seen_body_end = [False]

    def resolve_tex(base, name):
        cand = os.path.normpath(os.path.join(base, name.strip()))
        return cand if os.path.splitext(cand)[1] else f"{cand}.tex"

    BODY_END_RE = re.compile(
        r"\\(?:bibliography\s*\{|printbibliography\b|appendix\b|begin\s*\{thebibliography\}|section\*?\s*\{References\})"
    )

    def walk(file_path, depth, base):
        if file_path in visited_set or len(visited_set) >= 200 or depth > 12:
            return
        if not is_contained_dir_entry(real_ws, file_path) and file_path not in overlay_map:
            return
        visited_set.add(file_path)
        visited.append(file_path)
        raw = read_text(file_path)
        if raw is None:
            return
        texts.append(raw)
        file_texts[file_path] = raw
        text = strip_comments(raw)
        rel_file = os.path.relpath(file_path, main_dir).replace(os.sep, "/")

        # Abstract words
        for am in re.finditer(r"\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}", text):
            abstract_words[0] += count_words_snippet(am.group(1))

        # Body end & body words
        if not seen_body_end[0]:
            btext = text
            bstart = btext.find("\\begin{document}")
            if bstart >= 0:
                btext = btext[bstart + 16 :]
            btext = re.sub(r"\\begin\{abstract\}[\s\S]*?\\end\{abstract\}", " ", btext)
            bend_m = BODY_END_RE.search(text)
            if bend_m:
                seen_body_end[0] = True
                body_end_location[0] = {
                    "file": file_path,
                    "rel": rel_file,
                    "line": line_at(text, bend_m.start()),
                }
                cutoff = text[: bend_m.start()]
                cstart = cutoff.find("\\begin{document}")
                if cstart >= 0:
                    cutoff = cutoff[cstart + 16 :]
                cutoff = re.sub(r"\\begin\{abstract\}[\s\S]*?\\end\{abstract\}", " ", cutoff)
                body_words[0] += count_words_snippet(cutoff)
            else:
                bend_doc = btext.find("\\end{document}")
                if bend_doc >= 0:
                    btext = btext[:bend_doc]
                body_words[0] += count_words_snippet(btext)

        # Author names & thanks
        author_names.extend(extract_author_names(text))
        if re.search(
            r"\\thanks\b|\\acks\b|\\begin\{(?:acks|acknowledgements?|acknowledgments?)\}|\\section\*?\{Acknowledg(?:e)?ments?\}",
            text,
            re.I,
        ):
            nonlocal has_thanks
            has_thanks = True

        # Beamer frames & notes
        for bm in re.finditer(r"(\\begin\{frame\}|\\frame(?:\s*\[[^\]]*\])?\s*\{|\\note(?:\s*\[[^\]]*\])?\s*\{)", text):
            tok = bm.group(1)
            if tok.startswith("\\note"):
                note_text = group_at(text, bm.end() - 1)
                if note_text is not None:
                    nt = re.sub(r"\\item\b", "- ", note_text)
                    nt = re.sub(r"[{}]", "", nt)
                    nt = re.sub(r"\s+", " ", nt).strip()
                    if nt:
                        beamer_notes.append({
                            "slide": max(1, slide_counter[0]),
                            "line": line_at(text, bm.start()),
                            "rel": rel_file,
                            "text": nt,
                        })
            else:
                slide_counter[0] += 1

        events = []
        for m in SECTION_RE.finditer(text):
            events.append((m.start(), "section", m))
        for m in INCLUDE_RE.finditer(text):
            events.append((m.start(), "include", m))
        for m in IMPORT_RE.finditer(text):
            events.append((m.start(), "import", m))
        events.sort(key=lambda e: e[0])
        for idx, kind, m in events:
            if kind == "section":
                title = group_at(text, m.end() - 1)
                if title is None or re.search(r"#\d", title):
                    continue
                outline.append(
                    {
                        "level": SECTION_LEVELS[m.group(1)],
                        "kind": m.group(1),
                        "title": plain_title(title) or "(untitled)",
                        "file": file_path,
                        "rel": rel_file,
                        "line": line_at(text, idx),
                    }
                )
            elif kind == "include":
                for name in m.group(2).split(","):
                    walk(resolve_tex(base, name), depth + 1, base)
            else:
                imp_dir = os.path.normpath(os.path.join(os.path.dirname(file_path), m.group(1)))
                walk(resolve_tex(imp_dir, m.group(2)), depth + 1, imp_dir)

        env_spans = _collect_env_spans(text)
        for m in LABEL_RE.finditer(text):
            lbl_entry = {
                "name": m.group(1).strip(),
                "file": file_path,
                "rel": rel_file,
                "line": line_at(text, m.start()),
                "context": label_context(text, m.start()),
            }
            float_meta = _extract_label_float_meta(text, m.start(), env_spans)
            if float_meta:
                lbl_entry.update(float_meta)
            labels.append(lbl_entry)
        for m in BIBITEM_RE.finditer(text):
            bib_items.append(
                {
                    "key": m.group(1).strip(),
                    "type": "bibitem",
                    "title": "",
                    "author": "",
                    "year": "",
                    "venue": "",
                    "file": file_path,
                    "line": line_at(text, m.start()),
                }
            )
        for m in NEWCOMMAND_RE.finditer(text):
            commands[m.group(1)] = {"name": m.group(1), "args": int(m.group(2) or 0), "file": file_path}
        for m in DEF_RE.finditer(text):
            if m.group(1) not in commands:
                commands[m.group(1)] = {"name": m.group(1), "args": 0, "file": file_path}
        for m in MATHOP_RE.finditer(text):
            commands[m.group(1)] = {"name": m.group(1), "args": 0, "file": file_path}
        for m in NEWENV_RE.finditer(text):
            n = m.group(1).strip()
            environments[n] = {"name": n, "args": int(m.group(2) or 0)}
        for m in NEWTHEOREM_RE.finditer(text):
            n = m.group(1).strip()
            environments[n] = {"name": n, "args": 0}
        for m in USEPACKAGE_RE.finditer(text):
            for n in m.group(1).split(","):
                if n.strip():
                    packages.add(n.strip())
        for m in BIBLIOGRAPHY_RE.finditer(text):
            for n in m.group(1).split(","):
                b = os.path.normpath(os.path.join(main_dir, n.strip()))
                b = b if os.path.splitext(b)[1] else f"{b}.bib"
                if b not in bib_files_seen:
                    bib_files_seen.add(b)
                    bib_files.append(b)
        for m in ADDBIB_RE.finditer(text):
            b = os.path.normpath(os.path.join(main_dir, m.group(1).strip()))
            if b not in bib_files_seen:
                bib_files_seen.add(b)
                bib_files.append(b)

    walk(main_path, 0, main_dir)
    files = list_project_files_for_scan(main_dir, real_ws)
    own_pdf = f"{os.path.splitext(os.path.basename(main_path))[0]}.pdf"
    files["images"] = [f for f in files["images"] if f != own_pdf]
    if not bib_files:
        for f in files["bib"]:
            b = os.path.join(main_dir, f)
            if b not in bib_files_seen:
                bib_files_seen.add(b)
                bib_files.append(b)

    citations = []
    bib_found = 0
    for b in bib_files:
        if not is_contained_dir_entry(real_ws, b) and b not in overlay_map:
            continue
        entries = read_bib(b, overlay_map)
        if entries is not None:
            bib_found += 1
            citations.extend(entries)
    citations.extend(bib_items)

    aux_labels, aux_cites = read_aux(out_dir)
    for lbl in labels:
        if lbl["name"] in aux_labels:
            lbl.update(aux_labels[lbl["name"]])
    for c in citations:
        if c["key"] in aux_cites:
            c["number"] = aux_cites[c["key"]]

    # Compute OutlineEntry.endLine and OutlineEntry.words per file
    by_file = {}
    for idx, entry in enumerate(outline):
        by_file.setdefault(entry["file"], []).append(idx)
    for fp, indices in by_file.items():
        raw = file_texts.get(fp, "")
        lines = raw.splitlines()
        total_lines = max(1, len(lines))
        for j, idx in enumerate(indices):
            start_line = outline[idx]["line"]
            if j + 1 < len(indices):
                end_line = max(start_line, outline[indices[j + 1]]["line"] - 1)
            else:
                end_line = total_lines
            outline[idx]["endLine"] = end_line
            slice_text = "\n".join(lines[start_line - 1 : end_line])
            outline[idx]["words"] = count_words_snippet(slice_text)

    raw_main = file_texts.get(main_path, "")
    clean_main = strip_comments(raw_main)
    dc_m = re.search(r"\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^}]+)\}", clean_main)
    doc_class = dc_m.group(2).strip() if dc_m else None
    doc_class_opts = [o.strip() for o in dc_m.group(1).split(",") if o.strip()] if (dc_m and dc_m.group(1)) else []
    sorted_packages = sorted(packages)
    all_raw_texts = [raw_main] + [t for fp, t in file_texts.items() if fp != main_path]
    venue_budget = detect_venue_budget(raw_main, doc_class, sorted_packages, all_texts=all_raw_texts, doc_class_opts=doc_class_opts)

    ws_norm = posixpath.normpath(ws.replace(os.sep, "/"))

    def to_ws_path(p):
        if real_ws != ws_norm and (p == real_ws or p.startswith(real_ws + os.sep)):
            rel = os.path.relpath(p, real_ws).replace(os.sep, "/")
            return ws_norm if rel == "." else posixpath.join(ws_norm, rel)
        return p.replace(os.sep, "/")

    for item in outline:
        item["file"] = to_ws_path(item["file"])
    for lbl in labels:
        lbl["file"] = to_ws_path(lbl["file"])
    if body_end_location[0]:
        body_end_location[0]["file"] = to_ws_path(body_end_location[0]["file"])
    cmds_out = [{**c, "file": to_ws_path(c["file"])} for c in commands.values()]
    sources_out = [to_ws_path(s) for s in visited]

    dedup_authors = []
    seen_authors = set()
    for a in author_names:
        key_a = a.lower()
        if key_a not in seen_authors:
            seen_authors.add(key_a)
            dedup_authors.append(a)

    return {
        "ok": True,
        "project": {
            "outline": outline,
            "labels": labels,
            "commands": cmds_out,
            "environments": list(environments.values()),
            "packages": sorted_packages,
            "citations": citations,
            "citationSources": bib_found + (1 if bib_items else 0),
            "files": files,
            "sources": sources_out,
            "words": count_words(texts),
            "documentClass": doc_class,
            "documentClassOptions": doc_class_opts,
            "venueBudget": venue_budget,
            "bodyWordCount": body_words[0],
            "abstractWordCount": abstract_words[0],
            "bodyEndLocation": body_end_location[0],
            "beamerNotes": beamer_notes,
            "authorNames": dedup_authors,
            "hasThanks": has_thanks,
        },
    }


# ------------------------------------------------------------------ Phase 2: project files, images, pictures, git


def categorize_file(name):
    ext = os.path.splitext(name)[1].lower()
    if ext in TEX_EXTS:
        return "tex", True
    if ext in BIB_EXTS:
        return "bib", True
    if ext in STYLE_EXTS:
        return "style", True
    if ext.lstrip(".") in IMAGE_EXTS_ORDER or ext == ".eps":
        return "image", False
    return "other", False


def op_list_files(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    files = []
    dirs = []
    visited_dirs = {real_ws}
    queue = [(real_ws, "", 0)]
    seen = 0
    while queue and seen < 5000 and len(files) < 1500:
        cur_dir, rel_dir, depth = queue.pop(0)
        try:
            entries = sorted(os.scandir(cur_dir), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > 5000:
                break
            name = entry.name
            if name.startswith(".") or name in SKIP_DIRS:
                continue
            full = os.path.join(cur_dir, name)
            rel = f"{rel_dir}/{name}" if rel_dir else name
            if is_sensitive_rel(rel, allow_review_sidecar=False):
                continue
            if not is_contained_dir_entry(real_ws, full):
                continue
            try:
                is_dir = entry.is_dir(follow_symlinks=True)
                is_file = entry.is_file(follow_symlinks=True)
            except OSError:
                continue
            if is_dir:
                real_sub = os.path.realpath(full)
                if not inside_dir(real_sub, real_ws):
                    continue
                real_sub_rel = os.path.relpath(real_sub, real_ws).replace(os.sep, "/")
                if (
                    is_sensitive_rel(real_sub_rel, allow_review_sidecar=False)
                    or is_review_sidecar_path(real_sub_rel)
                    or any(seg in PROTECTED_MUTABLE_SEGMENTS for seg in real_sub_rel.split("/"))
                ):
                    continue
                dirs.append(rel)
                if depth < 8 and real_sub not in visited_dirs:
                    visited_dirs.add(real_sub)
                    queue.append((full, rel, depth + 1))
                continue
            if not is_file:
                continue
            category, editable = categorize_file(name)
            ext = os.path.splitext(name)[1].lower()
            if not editable and category == "other" and ext not in (".txt", ".md", ".csv", ".json", ".yaml", ".yml"):
                continue
            try:
                st = os.stat(full)
            except OSError:
                continue
            files.append(
                {
                    "rel": rel,
                    "name": name,
                    "category": category,
                    "size": st.st_size,
                    "mtimeMs": st.st_mtime * 1000.0,
                    "editable": editable,
                }
            )
    order = {"tex": 0, "bib": 1, "style": 2, "image": 3, "other": 4}
    files.sort(key=lambda item: (order.get(item["category"], 9), item["rel"]))
    dirs.sort()
    return {"ok": True, "files": files, "dirs": dirs}


def _is_canonical_sensitive_target(real_ws, target, allow_review_sidecar=True):
    real_rel = os.path.relpath(target, real_ws).replace(os.sep, "/")
    if is_sensitive_rel(real_rel, allow_review_sidecar=allow_review_sidecar):
        return True
    if is_review_sidecar_path(real_rel) and not (allow_review_sidecar and real_rel == ".lumen-review.json"):
        return True
    return False


def op_read_file(req):
    ws = req.get("workspaceRoot")
    rel = req.get("rel")
    allow_missing = bool(req.get("allowMissing", False))
    max_bytes = int(req.get("maxBytes") or MAX_TEX_BYTES)
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    if not is_safe_rel(rel, allow_empty=False):
        raise PathTraversalError("path_traversal_rejected")
    rel_clean = rel.replace("\\", "/")
    if is_sensitive_rel(rel_clean, allow_review_sidecar=True) or (
        is_review_sidecar_path(rel_clean) and rel_clean != ".lumen-review.json"
    ):
        return {"ok": False, "error": "path_traversal_rejected"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=allow_missing)
    if _is_canonical_sensitive_target(real_ws, target, allow_review_sidecar=True):
        return {"ok": False, "error": "path_traversal_rejected"}
    if not os.path.isfile(target):
        if allow_missing:
            return {"ok": True, "found": False, "rel": rel_clean}
        return {"ok": False, "error": f"file not found: {rel_clean}"}
    st = os.stat(target)
    if st.st_size > max_bytes:
        return {"ok": False, "error": "file_too_large"}
    with open(target, "rb") as f:
        raw = f.read()
    if b"\x00" in raw:
        return {"ok": False, "error": "binary_file_rejected"}
    return {
        "ok": True,
        "found": True,
        "rel": rel_clean,
        "text": raw.decode("utf-8"),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size": len(raw),
        "mtimeMs": st.st_mtime * 1000.0,
    }


def op_read_files(req):
    ws = req.get("workspaceRoot")
    rels = req.get("rels") or []
    max_bytes = int(req.get("maxBytes") or MAX_TEX_BYTES)
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    files = {}
    for rel in rels[:500]:
        if not isinstance(rel, str) or not is_safe_rel(rel, allow_empty=False):
            continue
        rel_clean = rel.replace("\\", "/")
        if is_sensitive_rel(rel_clean, allow_review_sidecar=True) or (
            is_review_sidecar_path(rel_clean) and rel_clean != ".lumen-review.json"
        ):
            files[rel] = None
            continue
        try:
            target = resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=False)
        except PathTraversalError:
            files[rel] = None
            continue
        if _is_canonical_sensitive_target(real_ws, target, allow_review_sidecar=True):
            files[rel] = None
            continue
        if not os.path.isfile(target):
            files[rel] = None
            continue
        try:
            st = os.stat(target)
            if st.st_size > max_bytes:
                files[rel] = None
                continue
            with open(target, "rb") as f:
                raw = f.read()
            if b"\x00" in raw:
                files[rel] = None
                continue
            files[rel] = raw.decode("utf-8", errors="replace")
        except OSError:
            files[rel] = None
    return {"ok": True, "files": files}


def op_write_file(req):
    ws = req.get("workspaceRoot")
    rel = req.get("rel")
    text = req.get("text")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    if not is_safe_rel(rel, allow_empty=False) or not isinstance(text, str):
        raise PathTraversalError("path_traversal_rejected")
    rel_clean = rel.replace("\\", "/")
    if is_sensitive_rel(rel_clean, allow_review_sidecar=True) or (
        is_review_sidecar_path(rel_clean) and rel_clean != ".lumen-review.json"
    ):
        return {"ok": False, "error": "path_traversal_rejected"}
    raw = text.encode("utf-8")
    if len(raw) > MAX_TEX_BYTES:
        return {"ok": False, "error": "file_too_large"}
    if b"\x00" in raw:
        return {"ok": False, "error": "binary_file_rejected"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=True)
    if _is_canonical_sensitive_target(real_ws, target, allow_review_sidecar=True):
        return {"ok": False, "error": "path_traversal_rejected"}
    if "baseSha256" in req:
        expected = req.get("baseSha256")
        current_sha = None
        if os.path.exists(target):
            if not os.path.isfile(target):
                return {"ok": False, "error": "not_a_file"}
            with open(target, "rb") as cur_f:
                current_sha = hashlib.sha256(cur_f.read()).hexdigest()
        if current_sha != expected:
            return {"ok": False, "conflict": True, "sha256": current_sha or ""}
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    tmp_path = os.path.join(parent, f".{os.path.basename(target)}.lumen-tex-write.{os.getpid()}")
    try:
        with open(tmp_path, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise
    st = os.stat(target)
    return {
        "ok": True,
        "rel": rel_clean,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size": len(raw),
        "mtimeMs": st.st_mtime * 1000.0,
    }


PROTECTED_MUTABLE_SEGMENTS = {".git", ".orca", ".lumen", ".lumen-review"}


def _validate_mutable_rel(rel):
    if not is_safe_rel(rel, allow_empty=False):
        raise PathTraversalError("path_traversal_rejected")
    rel_clean = posixpath.normpath(rel.replace("\\", "/"))
    if not rel_clean or rel_clean in (".", "..") or rel_clean.startswith("/"):
        raise PathTraversalError("path_traversal_rejected")
    segs = rel_clean.split("/")
    if (
        is_sensitive_rel(rel_clean, allow_review_sidecar=False)
        or is_review_sidecar_path(rel_clean)
        or any(seg in PROTECTED_MUTABLE_SEGMENTS for seg in segs)
    ):
        raise PathTraversalError("path_traversal_rejected")
    return rel_clean


def _assert_canonical_mutable(real_ws, abs_target):
    if not inside_dir(abs_target, real_ws) or os.path.normpath(abs_target) == os.path.normpath(real_ws):
        raise PathTraversalError("path_traversal_rejected")
    real_rel = os.path.relpath(abs_target, real_ws).replace(os.sep, "/")
    if not real_rel or real_rel in (".", "..") or real_rel.startswith(".."):
        raise PathTraversalError("path_traversal_rejected")
    segs = real_rel.split("/")
    if (
        is_sensitive_rel(real_rel, allow_review_sidecar=False)
        or is_review_sidecar_path(real_rel)
        or any(seg in PROTECTED_MUTABLE_SEGMENTS for seg in segs)
    ):
        raise PathTraversalError("path_traversal_rejected")


def op_create_folder(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    rel_clean = _validate_mutable_rel(req.get("rel"))
    real_ws = os.path.realpath(ws)
    cand = os.path.normpath(os.path.join(real_ws, rel_clean))
    if not inside_dir(cand, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    if os.path.lexists(cand) and (os.path.islink(cand) or not os.path.isdir(cand)):
        return {"ok": False, "error": "already_exists"}
    target = resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=True)
    _assert_canonical_mutable(real_ws, target)
    if os.path.lexists(target) and (os.path.islink(target) or not os.path.isdir(target)):
        return {"ok": False, "error": "already_exists"}
    os.makedirs(target, exist_ok=True)
    real_created = os.path.realpath(target)
    _assert_canonical_mutable(real_ws, real_created)
    return {"ok": True, "rel": rel_clean}


def op_create_file(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    rel_clean = _validate_mutable_rel(req.get("rel"))
    text = req.get("text")
    if text is None:
        text = ""
    if not isinstance(text, str):
        return {"ok": False, "error": "invalid_text"}
    raw = text.encode("utf-8")
    if len(raw) > MAX_TEX_BYTES:
        return {"ok": False, "error": "file_too_large"}
    if b"\x00" in raw:
        return {"ok": False, "error": "binary_file_rejected"}
    real_ws = os.path.realpath(ws)
    target = resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=True)
    _assert_canonical_mutable(real_ws, target)
    parent = os.path.dirname(target)
    if parent != real_ws:
        _assert_canonical_mutable(real_ws, parent)
    os.makedirs(parent, exist_ok=True)
    real_parent = os.path.realpath(parent)
    if not inside_dir(real_parent, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    if real_parent != real_ws:
        _assert_canonical_mutable(real_ws, real_parent)
    final_target = os.path.join(real_parent, os.path.basename(target))
    _assert_canonical_mutable(real_ws, final_target)
    try:
        fd = os.open(final_target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except FileExistsError:
        return {"ok": False, "error": "already_exists"}
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
    except Exception:
        try:
            os.unlink(final_target)
        except OSError:
            pass
        raise
    st = os.stat(final_target)
    return {
        "ok": True,
        "rel": rel_clean,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size": len(raw),
        "mtimeMs": st.st_mtime * 1000.0,
    }


def _is_protected_target(real_ws, target_real, protected_rels):
    if not protected_rels:
        return False
    for pr in protected_rels:
        if not isinstance(pr, str) or not pr.strip():
            continue
        pr_clean = pr.replace("\\", "/")
        cand = pr_clean if os.path.isabs(pr_clean) else os.path.normpath(os.path.join(real_ws, pr_clean))
        prot_real = os.path.realpath(cand)
        if prot_real == target_real or inside_dir(prot_real, target_real):
            return True
    return False


def _try_native_atomic_move_noreplace(from_target, to_target):
    """Attempt kernel-atomic no-replace rename (Linux renameat2 / macOS renamex_np).
    Returns 'ok', 'already_exists', or None if unsupported on this platform/filesystem.
    """
    try:
        libc = ctypes.CDLL(None, use_errno=True)
    except OSError:
        return None
    b_from = os.fsencode(from_target)
    b_to = os.fsencode(to_target)
    if sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        AT_FDCWD = -100
        RENAME_NOREPLACE = 1
        ctypes.set_errno(0)
        rc = fn(AT_FDCWD, b_from, AT_FDCWD, b_to, RENAME_NOREPLACE)
        if rc == 0:
            return "ok"
        err = ctypes.get_errno()
        if err in (errno.EEXIST, errno.ENOTEMPTY, errno.ENOTDIR):
            return "already_exists"
        if err in (errno.ENOSYS, errno.EINVAL, errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP)):
            return None
        raise OSError(err, os.strerror(err), from_target, None, to_target)
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        fn = libc.renamex_np
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        RENAME_EXCL = 0x00000004
        ctypes.set_errno(0)
        rc = fn(b_from, b_to, RENAME_EXCL)
        if rc == 0:
            return "ok"
        err = ctypes.get_errno()
        if err in (errno.EEXIST, errno.ENOTEMPTY, errno.ENOTDIR):
            return "already_exists"
        if err in (errno.ENOSYS, errno.EINVAL, errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP)):
            return None
        raise OSError(err, os.strerror(err), from_target, None, to_target)
    return None


def _move_no_clobber_posix(from_target, to_target, is_dir):
    native = _try_native_atomic_move_noreplace(from_target, to_target)
    if native == "ok":
        return None
    if native == "already_exists":
        return "already_exists"
    if is_dir:
        # Fail closed rather than publishing an empty directory and replacing children non-atomically
        return "atomic_move_unsupported"
    try:
        os.link(from_target, to_target)
    except FileExistsError:
        return "already_exists"
    except OSError as exc:
        if exc.errno in (errno.EXDEV, errno.EPERM, errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP)):
            with open(from_target, "rb") as src_f:
                data = src_f.read()
            try:
                fd = os.open(to_target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            except FileExistsError:
                return "already_exists"
            try:
                with os.fdopen(fd, "wb") as dst_f:
                    dst_f.write(data)
                    dst_f.flush()
            except Exception:
                try:
                    os.unlink(to_target)
                except OSError:
                    pass
                raise
            os.unlink(from_target)
            return None
        raise
    try:
        os.unlink(from_target)
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            try:
                os.unlink(to_target)
            except OSError:
                pass
            raise
    return None


def op_move_entry(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    from_rel = _validate_mutable_rel(req.get("fromRel"))
    to_rel = _validate_mutable_rel(req.get("toRel"))
    if from_rel == to_rel or to_rel.startswith(from_rel + "/"):
        return {"ok": False, "error": "invalid_move_target"}
    real_ws = os.path.realpath(ws)
    from_cand = os.path.normpath(os.path.join(real_ws, from_rel))
    if not inside_dir(from_cand, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    from_parent = os.path.realpath(os.path.dirname(from_cand))
    if not inside_dir(from_parent, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    if from_parent != real_ws:
        _assert_canonical_mutable(real_ws, from_parent)
    from_target = os.path.join(from_parent, os.path.basename(from_cand))
    _assert_canonical_mutable(real_ws, from_target)
    if not os.path.lexists(from_target):
        return {"ok": False, "error": "not_found"}
    if os.path.islink(from_target):
        raise PathTraversalError("path_traversal_rejected")
    from_real = os.path.realpath(from_target)
    _assert_canonical_mutable(real_ws, from_real)
    if _is_protected_target(real_ws, from_real, req.get("protectedRels")):
        return {"ok": False, "error": "active_document_protected"}
    is_dir = os.path.isdir(from_target)

    to_parent_rel = posixpath.dirname(to_rel)
    to_base = posixpath.basename(to_rel)
    if to_parent_rel:
        to_parent_cand = resolve_contained(real_ws, to_parent_rel, allow_empty=False, allow_missing=True)
        _assert_canonical_mutable(real_ws, to_parent_cand)
    else:
        to_parent_cand = real_ws
    to_target_cand = os.path.join(to_parent_cand, to_base)
    _assert_canonical_mutable(real_ws, to_target_cand)
    is_case_only_same_dir = (
        os.path.dirname(from_target) == os.path.dirname(to_target_cand)
        and os.path.basename(from_target).lower() == os.path.basename(to_target_cand).lower()
        and os.path.basename(from_target) != os.path.basename(to_target_cand)
    )
    if not is_case_only_same_dir and (to_target_cand == from_real or inside_dir(to_target_cand, from_real)):
        return {"ok": False, "error": "invalid_move_target"}
    to_parent = to_parent_cand
    if to_parent != real_ws:
        _assert_canonical_mutable(real_ws, to_parent)
    os.makedirs(to_parent, exist_ok=True)
    real_to_parent = os.path.realpath(to_parent)
    if not inside_dir(real_to_parent, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    if real_to_parent != real_ws:
        _assert_canonical_mutable(real_ws, real_to_parent)
    to_target = os.path.join(real_to_parent, os.path.basename(to_target_cand))
    _assert_canonical_mutable(real_ws, to_target)
    same_inode_case = False
    if os.path.lexists(to_target):
        if is_case_only_same_dir:
            try:
                same_inode_case = os.path.samefile(from_target, to_target)
            except OSError:
                same_inode_case = False
        if not same_inode_case:
            return {"ok": False, "error": "already_exists"}
    if same_inode_case:
        os.rename(from_target, to_target)
    else:
        err_code = _move_no_clobber_posix(from_target, to_target, is_dir)
        if err_code:
            return {"ok": False, "error": err_code}
    return {"ok": True, "fromRel": from_rel, "toRel": to_rel, "kind": "dir" if is_dir else "file"}


def op_delete_entry(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    rel_clean = _validate_mutable_rel(req.get("rel"))
    recursive = bool(req.get("recursive", False))
    real_ws = os.path.realpath(ws)
    cand = os.path.normpath(os.path.join(real_ws, rel_clean))
    if not inside_dir(cand, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    parent_real = os.path.realpath(os.path.dirname(cand))
    if not inside_dir(parent_real, real_ws):
        raise PathTraversalError("path_traversal_rejected")
    target = os.path.join(parent_real, os.path.basename(cand))
    _assert_canonical_mutable(real_ws, target)
    if not os.path.lexists(target):
        return {"ok": False, "error": "not_found"}
    if os.path.islink(target):
        os.unlink(target)
        return {"ok": True, "rel": rel_clean, "kind": "file"}
    real_target = os.path.realpath(target)
    _assert_canonical_mutable(real_ws, real_target)
    if _is_protected_target(real_ws, real_target, req.get("protectedRels")):
        return {"ok": False, "error": "active_document_protected"}
    if os.path.isdir(target):
        if not recursive and os.listdir(target):
            return {"ok": False, "error": "dir_not_empty"}
        shutil.rmtree(target)
        return {"ok": True, "rel": rel_clean, "kind": "dir"}
    os.unlink(target)
    return {"ok": True, "rel": rel_clean, "kind": "file"}


def find_image_contained(real_ws, tex_dir, ref, graphics_path):
    if not isinstance(ref, str) or not ref or "\x00" in ref:
        return None
    folders = [tex_dir]
    for gp in (graphics_path or [])[:32]:
        if isinstance(gp, str) and gp and "\x00" not in gp:
            folders.append(os.path.normpath(os.path.join(tex_dir, gp)))
    ext = os.path.splitext(ref)[1].lstrip(".").lower()
    if ext in IMAGE_MIME:
        names = [ref]
    else:
        names = [f"{ref}.{e}" for e in IMAGE_EXTS_ORDER] + [f"{ref}.{e.upper()}" for e in IMAGE_EXTS_ORDER]
    for folder in folders:
        for name in names:
            cand = os.path.normpath(os.path.join(folder, name))
            if not is_contained_dir_entry(real_ws, cand):
                continue
            real_file = os.path.realpath(cand)
            rel_ws = os.path.relpath(real_file, real_ws).replace(os.sep, "/")
            if is_sensitive_rel(rel_ws, allow_review_sidecar=False) or is_review_sidecar_path(rel_ws):
                continue
            fext = os.path.splitext(real_file)[1].lstrip(".").lower()
            if fext not in IMAGE_MIME or not os.path.isfile(real_file):
                continue
            try:
                st = os.stat(real_file)
            except OSError:
                continue
            if st.st_size > MAX_IMAGE_BYTES:
                continue
            rel_path = os.path.relpath(cand, tex_dir).replace(os.sep, "/")
            return real_file, rel_path, IMAGE_MIME[fext], st
    return None


def op_stat_binary(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": True, "found": False}
    real_ws = os.path.realpath(ws)
    tex_dir_rel = req.get("texDirRel") or ""
    tex_dir = resolve_contained(real_ws, tex_dir_rel, allow_empty=True, allow_missing=False)
    found = find_image_contained(real_ws, tex_dir, req.get("ref"), req.get("graphicsPath") or [])
    if not found:
        return {"ok": True, "found": False}
    _, rel_path, _, st = found
    return {"ok": True, "found": True, "path": rel_path, "size": st.st_size, "mtimeMs": st.st_mtime * 1000.0}


def op_read_binary(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": True, "found": False}
    real_ws = os.path.realpath(ws)
    tex_dir_rel = req.get("texDirRel") or ""
    tex_dir = resolve_contained(real_ws, tex_dir_rel, allow_empty=True, allow_missing=False)
    found = find_image_contained(real_ws, tex_dir, req.get("ref"), req.get("graphicsPath") or [])
    if not found:
        return {"ok": True, "found": False}
    real_file, rel_path, mime, st = found
    offset = int(req.get("offset") or 0)
    chunk_bytes = int(req.get("chunkBytes") or (700 * 1024))
    draw_pdf = bool(req.get("drawPdf", False))
    raw_bytes = bool(req.get("rawBytes", False))

    if mime == "application/pdf" and draw_pdf and not raw_bytes:
        tools = probe_tools()["tools"]
        conv = tools.get("pdftocairo") or tools.get("mutool")
        if conv:
            tmp = tempfile.mkdtemp(prefix="lumen-tex-pdf-")
            try:
                out_svg = os.path.join(tmp, "page.svg")
                if tools.get("pdftocairo"):
                    args = [tools["pdftocairo"], "-svg", "-f", "1", "-l", "1", real_file, out_svg]
                else:
                    args = [tools["mutool"], "draw", "-F", "svg", "-o", out_svg, real_file, "1"]
                subprocess.run(args, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
                if os.path.isfile(out_svg) and os.path.getsize(out_svg) <= 16 * 1024 * 1024:
                    with open(out_svg, "rb") as f:
                        svg_bytes = f.read()
                    end = min(len(svg_bytes), offset + chunk_bytes)
                    return {
                        "ok": True,
                        "found": True,
                        "path": rel_path,
                        "mime": "image/svg+xml",
                        "size": st.st_size,
                        "mtimeMs": st.st_mtime * 1000.0,
                        "data": base64.b64encode(svg_bytes[offset:end]).decode("ascii"),
                        "next": end if end < len(svg_bytes) else None,
                    }
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    if mime == "application/pdf" and not raw_bytes:
        return {"ok": True, "found": True, "path": rel_path, "mime": mime, "size": st.st_size, "mtimeMs": st.st_mtime * 1000.0, "data": "", "next": None}
    if offset < 0 or chunk_bytes <= 0:
        return {"ok": False, "error": "invalid_offset"}
    if offset > st.st_size:
        return {"ok": False, "error": "offset_past_end"}
    with open(real_file, "rb") as f:
        f.seek(offset)
        chunk = f.read(chunk_bytes)
    end = offset + len(chunk)
    return {
        "ok": True,
        "found": True,
        "path": rel_path,
        "mime": mime,
        "size": st.st_size,
        "mtimeMs": st.st_mtime * 1000.0,
        "data": base64.b64encode(chunk).decode("ascii"),
        "next": end if end < st.st_size else None,
    }


def op_write_binary(req):
    ws = req.get("workspaceRoot")
    rel_dir = req.get("relDir") or ""
    stem = re.sub(r"[^A-Za-z0-9._-]", "-", str(req.get("stem") or "image")).strip("-.") or "image"
    ext = str(req.get("ext") or "").lower()
    data = base64.b64decode(req.get("dataB64") or "")
    if ext not in IMAGE_MIME or len(data) > MAX_IMAGE_BYTES:
        return {"ok": False, "error": "invalid_image"}
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    if rel_dir:
        norm_rel_dir = posixpath.normpath(rel_dir.replace("\\", "/"))
        if norm_rel_dir != ".":
            segs = [s for s in norm_rel_dir.split("/") if s]
            if (
                is_sensitive_rel(norm_rel_dir, allow_review_sidecar=False)
                or is_review_sidecar_path(norm_rel_dir)
                or any(seg in PROTECTED_MUTABLE_SEGMENTS for seg in segs)
            ):
                raise PathTraversalError("path_traversal_rejected")
    target_dir = resolve_contained(real_ws, rel_dir, allow_empty=True, allow_missing=True)
    if os.path.normpath(target_dir) != os.path.normpath(real_ws):
        _assert_canonical_mutable(real_ws, target_dir)
    os.makedirs(target_dir, exist_ok=True)
    for n in range(1000):
        name = f"{stem}.{ext}" if n == 0 else f"{stem}-{n}.{ext}"
        cand = os.path.join(target_dir, name)
        try:
            fd = os.open(cand, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError:
            continue
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            return {"ok": True, "fileName": name}
        except Exception:
            try:
                os.unlink(cand)
            except OSError:
                pass
            raise
    return {"ok": False, "error": "no_free_name"}


_ALLOWED_SVG_TAGS = {
    "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
    "text", "tspan", "defs", "use", "symbol", "clippath", "mask", "lineargradient",
    "radialgradient", "stop", "pattern", "marker", "style", "title", "desc", "metadata",
    "switch", "a",
}
_SAFE_SVG_HREF_RE = re.compile(
    r"^(?:#[A-Za-z_][A-Za-z0-9._:-]*|data:image/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+)$",
    re.I,
)
_UNSAFE_STYLE_RE = re.compile(r"(?:javascript:|vbscript:|expression\s*\(|@import|url\s*\(\s*[\"']?\s*(?!#))", re.I)


def sanitize_svg_basic(svg):
    import xml.etree.ElementTree as ET

    if not isinstance(svg, str) or not svg.strip():
        return ""
    try:
        ET.register_namespace("", "http://www.w3.org/2000/svg")
        ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")
        root = ET.fromstring(svg)
    except Exception:
        # Strict strip fallback if malformed XML
        out = re.sub(r"<(?:script|foreignObject|iframe|object|embed|meta|link|base)\b[\s\S]*?</(?:script|foreignObject|iframe|object|embed|meta|link|base)>", "", svg, flags=re.I)
        out = re.sub(r"<(?:script|foreignObject|iframe|object|embed|meta|link|base)\b[^>]*/?>", "", out, flags=re.I)
        out = re.sub(r"\son[a-z]+\s*=\s*(?:([\"']).*?\1|[^\s>]+)", "", out, flags=re.I | re.S)
        out = re.sub(r"\s(?:xlink:)?href\s*=\s*([\"'])\s*(?:javascript|vbscript|data:text/html|data:image/svg\+xml)[^\"']*\1", "", out, flags=re.I)
        return out

    def _local(tag):
        return tag.split("}", 1)[1] if "}" in tag else tag

    def _clean_elem(elem):
        for child in list(elem):
            lname = _local(child.tag).lower()
            if lname not in _ALLOWED_SVG_TAGS:
                elem.remove(child)
                continue
            _clean_elem(child)
        for attr in list(elem.attrib.keys()):
            lattr = _local(attr).lower()
            val = elem.attrib[attr]
            if lattr.startswith("on"):
                del elem.attrib[attr]
                continue
            if lattr in ("href", "src"):
                if not _SAFE_SVG_HREF_RE.match(val.strip()):
                    del elem.attrib[attr]
                    continue
            if lattr == "style" and _UNSAFE_STYLE_RE.search(val):
                del elem.attrib[attr]
                continue
            if re.search(r"(?:javascript|vbscript)\s*:|data\s*:\s*(?:text/html|image/svg\+xml)", val, re.I):
                del elem.attrib[attr]
        if _local(elem.tag).lower() == "style" and elem.text and _UNSAFE_STYLE_RE.search(elem.text):
            elem.text = ""

    if _local(root.tag).lower() != "svg":
        return ""
    _clean_elem(root)
    return ET.tostring(root, encoding="unicode")


def op_render_picture(req):
    ws = req.get("workspaceRoot")
    preamble = str(req.get("preamble") or "")
    snippet = str(req.get("snippet") or "")
    mode = str(req.get("mode") or "block")
    tex_dir_rel = str(req.get("texDirRel") or "")
    graphics_path = req.get("graphicsPath") or []
    allow_lua = bool(req.get("allowLua", False))
    req_engine = req.get("engine")

    tool_info = probe_tools()
    tools = tool_info["tools"]
    if not tools.get("latex") and not tools.get("pdflatex") and not tools.get("xelatex") and not tools.get("lualatex"):
        return {"ok": True, "status": "unavailable", "message": "No TeX installation found on remote host"}
    if not tools.get("dvisvgm") and not tools.get("pdftocairo"):
        return {"ok": True, "status": "unavailable", "message": "dvisvgm / pdftocairo not found on remote host"}

    tex_inputs = []
    if ws and os.path.isdir(ws):
        real_ws = os.path.realpath(ws)
        try:
            tdir = resolve_contained(real_ws, tex_dir_rel, allow_empty=True, allow_missing=False)
            tex_inputs.append(tdir)
            for gp in graphics_path[:32]:
                if isinstance(gp, str) and gp and "\x00" not in gp:
                    cand = os.path.normpath(os.path.join(tdir, gp))
                    if is_contained_dir_entry(real_ws, cand) and os.path.isdir(cand):
                        tex_inputs.append(os.path.realpath(cand))
        except Exception:
            pass

    use_lua = bool(req_engine == "lualatex" or LUA_PACKAGES_RE.search(preamble))
    use_xe = bool(not use_lua and (req_engine == "xelatex" or UNICODE_PACKAGES_RE.search(preamble)))
    wants_lua = bool(re.search(r"\\directlua\b|\\luaexec\b|luacode", preamble)) and not allow_lua
    if use_lua and not wants_lua and tools.get("lualatex") and tools.get("dvisvgm"):
        engine_cmd = tools["lualatex"]
        route = "dvi"
        eng_args = ["--output-format=dvi", "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"]
        label = "LuaLaTeX (remote)"
    elif use_lua and not wants_lua and tools.get("lualatex") and tools.get("pdftocairo"):
        engine_cmd = tools["lualatex"]
        route = "pdf"
        eng_args = ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"]
        label = "LuaLaTeX (remote)"
    elif use_xe and tools.get("xelatex") and tools.get("dvisvgm"):
        engine_cmd = tools["xelatex"]
        route = "xdv"
        eng_args = ["-no-pdf", "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"]
        label = "XeLaTeX (remote)"
    elif tools.get("latex") and tools.get("dvisvgm"):
        engine_cmd = tools["latex"]
        route = "dvi"
        eng_args = ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"]
        label = "pdfLaTeX (remote)"
    elif tools.get("pdflatex") and tools.get("pdftocairo"):
        engine_cmd = tools["pdflatex"]
        route = "pdf"
        eng_args = ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"]
        label = "pdfLaTeX (remote)"
    else:
        return {"ok": True, "status": "unavailable", "message": "No compatible engine + SVG converter on remote host"}

    if not preamble.strip() or "\\documentclass" not in preamble:
        eff_preamble = "\\documentclass{article}\n\\usepackage{amsmath,amssymb}\n\\usepackage{tikz}\n\\usetikzlibrary{arrows.meta,positioning,calc}"
    else:
        eff_preamble = preamble
    if route != "pdf":
        eff_preamble = re.sub(r"\\documentclass(\s*\[)?", lambda m: f"\\documentclass{m.group(1)}dvisvgm," if m.group(1) else "\\documentclass[dvisvgm]", eff_preamble, count=1)

    ship = [
        "\\makeatletter",
        "\\newsavebox\\rte@box",
        "\\newenvironment{rtesnippet}{\\begin{lrbox}{\\rte@box}}{\\end{lrbox}\\rte@ship}",
    ]
    if route == "pdf":
        ship.extend([
            "\\def\\rte@ship{\\typeout{RTE-BOX:\\the\\wd\\rte@box:\\the\\ht\\rte@box:\\the\\dp\\rte@box}%",
            "\\hoffset=-1in\\voffset=-1in\\ifdefined\\pagewidth\\pagewidth=\\wd\\rte@box\\pageheight=\\dimexpr\\ht\\rte@box+\\dp\\rte@box\\relax\\else\\pdfpagewidth=\\wd\\rte@box\\pdfpageheight=\\dimexpr\\ht\\rte@box+\\dp\\rte@box\\relax\\fi",
            "\\shipout\\vbox{\\hbox{\\usebox\\rte@box}}}",
        ])
    else:
        ship.extend([
            "\\def\\rte@ship{\\typeout{RTE-BOX:\\the\\wd\\rte@box:\\the\\ht\\rte@box:\\the\\dp\\rte@box}%",
            "\\shipout\\hbox{\\special{dvisvgm:bbox rel \\the\\wd\\rte@box\\space\\the\\ht\\rte@box\\space\\the\\dp\\rte@box}\\special{dvisvgm:bbox lock}\\special{dvisvgm:raw <g class='rte-base' data-y='{?y}'/>}\\usebox\\rte@box}}",
        ])
    ship.extend(["\\AtBeginDocument{\\typeout{RTE-FONTSIZE:\\f@size}}", "\\makeatother"])

    is_math = mode in ("display-math", "inline-math")
    open_env = "\\begin{rtesnippet}$\\displaystyle" if mode == "display-math" else "\\begin{rtesnippet}$" if mode == "inline-math" else "\\begin{rtesnippet}%"
    snip_lines = ["%" if (is_math and not ln.strip()) else ln for ln in snippet.split("\n")]
    doc_lines = [
        "%rte" if route == "pdf" else "\\def\\pgfsysdriver{pgfsys-dvisvgm.def}",
        eff_preamble,
        "\\makeatletter\\@ifpackageloaded{tikz}{\\makeatother}{\\makeatother\\usepackage{tikz}}\\makeatother",
        *ship,
        "\\begin{document}",
        open_env,
        *snip_lines,
        "$%" if is_math else "%",
        "\\end{rtesnippet}",
        "\\end{document}",
    ]

    cwd = tempfile.mkdtemp(prefix="lumen-tex-pic-")
    try:
        with open(os.path.join(cwd, "snippet.tex"), "w", encoding="utf-8") as f:
            f.write("\n".join(doc_lines))
        env = dict(os.environ)
        env["PATH"] = os.pathsep.join(tool_info["dirs"] + ([env.get("PATH", "")] if env.get("PATH") else []))
        if tex_inputs:
            safe_ti = _kpse_safe_dir_list(tex_inputs, os.path.join(cwd, "kpse-aliases"))
            if safe_ti:
                env["TEXINPUTS"] = ":".join(safe_ti) + ":"
        env["openout_any"] = "p"
        env["openin_any"] = "p"
        env["shell_escape"] = "f"
        env["TEXMFOUTPUT"] = cwd

        res = run_step([engine_cmd, *eng_args, "snippet.tex"], cwd, env, 30)
        log_path = os.path.join(cwd, "snippet.log")
        log_text = ""
        if os.path.isfile(log_path):
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                log_text = f.read()
        if res["timedOut"]:
            return {"ok": True, "status": "failed", "key": "", "reason": "timeout", "message": "Remote picture compile timed out", "where": "other", "line": None, "file": None, "context": "", "label": label, "notes": [], "wantsLua": wants_lua}
        if res["code"] != 0:
            err_line = next((ln for ln in log_text.splitlines() if ln.startswith("! ") or "Error:" in ln), "TeX error")
            return {"ok": True, "status": "failed", "key": "", "reason": "error", "message": err_line[:240], "where": "picture", "line": None, "file": None, "context": "", "label": label, "notes": [], "wantsLua": wants_lua}

        depth_pt = None
        font_size = None
        bm = re.search(r"^RTE-BOX:[\d.]+pt:[\d.]+pt:(-?[\d.]+)pt", log_text, re.M)
        if bm:
            depth_pt = float(bm.group(1))
        fm = re.search(r"^RTE-FONTSIZE:([\d.]+)", log_text, re.M)
        if fm:
            font_size = float(fm.group(1))

        svg_raw = None
        if route == "pdf":
            c_res = run_step([tools["pdftocairo"], "-svg", "-f", "1", "-l", "1", "snippet.pdf", "rte.svg"], cwd, env, 20)
            if c_res["code"] == 0 and os.path.isfile(os.path.join(cwd, "rte.svg")):
                with open(os.path.join(cwd, "rte.svg"), "r", encoding="utf-8", errors="replace") as f:
                    svg_raw = f.read()
        else:
            in_file = "snippet.xdv" if route == "xdv" else "snippet.dvi"
            c_res = run_step([tools["dvisvgm"], "--no-fonts", "--page=1-", "--output=rte-%p.svg", "--no-specials=ps,pdf,html,em,tpic", in_file], cwd, env, 20)
            if c_res["code"] == 0:
                pages = sorted([n for n in os.listdir(cwd) if re.fullmatch(r"rte-\d+\.svg", n)])
                for p in pages:
                    with open(os.path.join(cwd, p), "r", encoding="utf-8", errors="replace") as f:
                        cand = f.read()
                    if "rte-base" in cand or p == pages[0]:
                        svg_raw = cand
                        if "rte-base" in cand:
                            break
        if not svg_raw:
            return {"ok": True, "status": "failed", "key": "", "reason": "error", "message": "SVG conversion produced no output", "where": "other", "line": None, "file": None, "context": "", "label": label, "notes": [], "wantsLua": wants_lua}

        m_svg = re.search(r"<svg\b[^>]*>", svg_raw, re.I)
        m_vb = re.search(r"viewBox\s*=\s*[\"']\s*([-\d.eE]+)[\s,]+([-\d.eE]+)[\s,]+([-\d.eE]+)[\s,]+([-\d.eE]+)\s*[\"']", m_svg.group(0)) if m_svg else None
        if not m_svg or not m_vb:
            return {"ok": True, "status": "failed", "key": "", "reason": "error", "message": "SVG missing viewBox", "where": "other", "line": None, "file": None, "context": "", "label": label, "notes": [], "wantsLua": wants_lua}
        x, y, w, h = float(m_vb.group(1)), float(m_vb.group(2)), float(m_vb.group(3)), float(m_vb.group(4))
        baseline = None
        m_base = re.search(r"<g\s+class=['\"]rte-base['\"]\s+data-y=['\"]([-\d.eE]+)['\"]\s*/>", svg_raw)
        if m_base:
            baseline = float(m_base.group(1))
            svg_raw = svg_raw.replace(m_base.group(0), "")
        if baseline is None:
            depth_bp = 0.0 if depth_pt is None else (depth_pt * 72.0) / 72.27
            baseline = y + h - depth_bp
        depth = max(0.0, y + h - baseline)
        pad = 1.5
        x -= pad
        y -= pad
        w += 2 * pad
        h += 2 * pad
        tag = m_svg.group(0)
        new_tag = re.sub(r"\s(?:width|height|viewBox)\s*=\s*([\"'])[^\"']*\1", "", tag, flags=re.I)
        new_tag = re.sub(r"<svg\b", f"<svg width='{round(w, 3)}' height='{round(h, 3)}' viewBox='{round(x, 3)} {round(y, 3)} {round(w, 3)} {round(h, 3)}'", new_tag, flags=re.I)
        clean_svg = sanitize_svg_basic(svg_raw.replace(tag, new_tag, 1))
        return {
            "ok": True,
            "status": "drawn",
            "key": "",
            "svg": None,
            "svgFull": clean_svg,
            "length": len(clean_svg),
            "width": round(w, 3),
            "height": round(h, 3),
            "depth": round(depth + pad, 3),
            "fontSize": font_size,
            "label": label,
            "notes": [],
            "wantsLua": wants_lua,
        }
    finally:
        shutil.rmtree(cwd, ignore_errors=True)


TRAVERSAL_SEG_RE = re.compile(r"(?:^|[\\/])\.\.(?:[\\/]|$)")


def validate_git_rev(rev):
    if (
        not isinstance(rev, str)
        or not rev
        or rev.startswith("-")
        or re.search(r"[\x00\s]", rev)
        or TRAVERSAL_SEG_RE.search(rev)
        or not SAFE_REV_RE.match(rev)
    ):
        raise ValueError(f"invalid_git_rev: {rev}")
    return rev


def op_git_log(req):
    ws = req.get("workspaceRoot")
    limit = max(1, min(100, int(req.get("limit") or 30)))
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    chk = run_step([git_bin, "-C", real_ws, "rev-parse", "--is-inside-work-tree"], real_ws, os.environ, 10)
    if chk["code"] != 0 or chk["output"].strip() != "true":
        return {"ok": True, "isGitRepo": False, "branch": None, "head": None, "commits": []}

    br = run_step([git_bin, "-C", real_ws, "branch", "--show-current"], real_ws, os.environ, 10)
    hd = run_step([git_bin, "-C", real_ws, "rev-parse", "HEAD"], real_ws, os.environ, 10)
    lg = run_step(
        [git_bin, "-C", real_ws, "log", f"-n{limit}", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%D%x1e"],
        real_ws,
        os.environ,
        15,
    )
    commits = []
    for rec in lg["output"].split("\x1e"):
        rec = rec.strip()
        if not rec:
            continue
        parts = rec.split("\x1f")
        if len(parts) < 5:
            continue
        refs = [r.strip() for r in (parts[5] if len(parts) > 5 else "").split(",") if r.strip()]
        commits.append(
            {
                "hash": parts[0],
                "shortHash": parts[1],
                "subject": parts[2],
                "author": parts[3],
                "date": parts[4],
                "refs": refs,
            }
        )
    return {
        "ok": True,
        "isGitRepo": True,
        "branch": br["output"].strip() or None if br["code"] == 0 else None,
        "head": hd["output"].strip() or None if hd["code"] == 0 else None,
        "commits": commits,
    }


def parse_unified_diff(diff_text):
    files = []
    cur = None
    cur_hunk = None
    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            m = re.match(r"^diff --git a/(.*?) b/(.*)$", line)
            fname = m.group(2) if m else line[11:]
            cur = {"file": fname, "status": "modified", "hunks": []}
            files.append(cur)
            cur_hunk = None
        elif cur and line.startswith("new file"):
            cur["status"] = "added"
        elif cur and line.startswith("deleted file"):
            cur["status"] = "deleted"
        elif cur and line.startswith("@@ "):
            hm = re.match(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$", line)
            if hm:
                cur_hunk = {
                    "header": line,
                    "oldStart": int(hm.group(1)),
                    "oldLines": int(hm.group(2) or 1),
                    "newStart": int(hm.group(3)),
                    "newLines": int(hm.group(4) or 1),
                    "lines": [],
                }
                cur["hunks"].append(cur_hunk)
        elif cur_hunk is not None and (line.startswith("+") or line.startswith("-") or line.startswith(" ") or line == "\\ No newline at end of file"):
            cur_hunk["lines"].append(line)
    return files


def op_git_diff(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    base_rev = validate_git_rev(req.get("baseRev") or "HEAD")
    target_rev = validate_git_rev(req.get("targetRev") or "WORKTREE")
    file_rel = req.get("file")
    if file_rel:
        resolve_contained(real_ws, file_rel, allow_empty=False, allow_missing=True)

    git_bin = probe_tools()["tools"].get("git") or "git"
    chk = run_step([git_bin, "-C", real_ws, "rev-parse", "--is-inside-work-tree"], real_ws, os.environ, 10)
    if chk["code"] != 0 or chk["output"].strip() != "true":
        return {"ok": True, "isGitRepo": False, "baseRev": base_rev, "targetRev": target_rev, "files": []}

    args = [git_bin, "-c", "core.quotepath=false", "-C", real_ws, "diff", "--no-color", "-U3"]
    if target_rev in ("WORKTREE", "OVERLAY"):
        if base_rev not in ("WORKTREE", "OVERLAY"):
            args.append(base_rev)
    else:
        args.extend([base_rev, target_rev])
    if file_rel:
        args.extend(["--", file_rel.replace("\\", "/")])

    if target_rev in ("WORKTREE", "OVERLAY") and base_rev in ("WORKTREE", "OVERLAY"):
        files = []
    else:
        proc = subprocess.run(args, cwd=real_ws, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        diff_text = proc.stdout.decode("utf-8", errors="replace")
        files = parse_unified_diff(diff_text)

    overlays = req.get("overlays") or []
    if target_rev == "OVERLAY" and overlays:
        tmp_dir = tempfile.mkdtemp(prefix="lumen-git-overlay-")
        try:
            filter_rel = file_rel.replace("\\", "/") if file_rel else None
            for ov in overlays:
                ov_rel = ov.get("rel")
                if not is_safe_rel(ov_rel, allow_empty=False):
                    continue
                ov_target = resolve_contained(real_ws, ov_rel, allow_empty=False, allow_missing=True)
                ov_clean = os.path.relpath(ov_target, real_ws).replace(os.sep, "/")
                if filter_rel and ov_clean != filter_rel:
                    continue
                ov_bytes = base64.b64decode(ov.get("contentB64") or "")
                old_bytes = b""
                old_exists = False
                if base_rev in ("WORKTREE", "OVERLAY"):
                    if os.path.isfile(ov_target):
                        try:
                            with open(ov_target, "rb") as f:
                                old_bytes = f.read()
                            old_exists = True
                        except OSError:
                            pass
                else:
                    show_proc = subprocess.run(
                        [git_bin, "-C", real_ws, "show", f"{base_rev}:{ov_clean}"],
                        cwd=real_ws,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=10,
                    )
                    if show_proc.returncode == 0:
                        old_bytes = show_proc.stdout
                        old_exists = True

                files = [item for item in files if item.get("file") != ov_clean]
                if old_bytes == ov_bytes:
                    continue
                old_path = os.path.join(tmp_dir, "old.tex")
                new_path = os.path.join(tmp_dir, "new.tex")
                with open(old_path, "wb") as f:
                    f.write(old_bytes)
                with open(new_path, "wb") as f:
                    f.write(ov_bytes)
                dproc = subprocess.run(
                    [git_bin, "diff", "--no-index", "--no-color", "-U3", "--", old_path, new_path],
                    cwd=tmp_dir,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=10,
                )
                if dproc.stdout:
                    ov_parsed = parse_unified_diff(dproc.stdout.decode("utf-8", errors="replace"))
                    if ov_parsed:
                        ov_parsed[0]["file"] = ov_clean
                        ov_parsed[0]["status"] = "modified" if old_exists else "added"
                        files.append(ov_parsed[0])
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    return {
        "ok": True,
        "isGitRepo": True,
        "baseRev": base_rev,
        "targetRev": target_rev,
        "files": files,
    }


def op_git_latexdiff(req):
    ws = req.get("workspaceRoot")
    main_rel = req.get("mainTexRel")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    main_path = resolve_contained(real_ws, main_rel, allow_empty=False, allow_missing=False)
    main_clean = os.path.relpath(main_path, real_ws).replace(os.sep, "/")
    base_rev = validate_git_rev(req.get("baseRev") or "HEAD~1")
    target_rev = validate_git_rev(req.get("targetRev") or "WORKTREE")
    engine = req.get("engine") or "pdflatex"
    if engine not in ("pdflatex", "xelatex", "lualatex"):
        engine = "pdflatex"

    tool_info = probe_tools()
    tools = tool_info["tools"]
    git_bin = tools.get("git") or "git"
    env = dict(os.environ)
    env["PATH"] = os.pathsep.join(tool_info["dirs"] + ([env.get("PATH", "")] if env.get("PATH") else []))
    env["openout_any"] = "p"
    env["openin_any"] = "p"
    env["shell_escape"] = "f"

    tmp_dir = tempfile.mkdtemp(prefix="lumen-latexdiff-")
    try:
        out_pdf = os.path.join(tmp_dir, "diff.pdf")
        if tools.get("git-latexdiff") and target_rev != "OVERLAY":
            cmd = [
                tools["git-latexdiff"],
                "--no-view",
                "--main",
                main_clean,
                "--latexopt",
                "-interaction=nonstopmode -no-shell-escape",
                "-o",
                out_pdf,
            ]
            if engine == "xelatex":
                cmd.append("--xelatex")
            elif engine == "lualatex":
                cmd.append("--lualatex")
            if tools.get("biber") and os.path.exists(os.path.join(os.path.dirname(main_path), "references.bib")):
                cmd.append("--bibtex")
            cmd.append(base_rev)
            cmd.append("--" if target_rev == "WORKTREE" else target_rev)
            proc = subprocess.run(cmd, cwd=real_ws, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180)
            if proc.returncode == 0 and os.path.isfile(out_pdf) and os.path.getsize(out_pdf) > 0:
                with open(out_pdf, "rb") as f:
                    pdf_bytes = f.read()
                return {"ok": True, "pdfB64": base64.b64encode(pdf_bytes).decode("ascii"), "pdfSize": len(pdf_bytes)}

        # Fallback: archive base_rev + copy target/overlays + latexdiff + engine compile
        if not tools.get("latexdiff"):
            return {"ok": False, "error": "Neither git-latexdiff nor latexdiff is installed on the remote host."}
        base_dir = os.path.join(tmp_dir, "base")
        new_dir = os.path.join(tmp_dir, "new")
        os.makedirs(base_dir, exist_ok=True)
        os.makedirs(new_dir, exist_ok=True)

        arch = subprocess.run([git_bin, "-C", real_ws, "archive", base_rev], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        if arch.returncode != 0:
            return {"ok": False, "error": f"git archive {base_rev} failed: {arch.stderr.decode('utf-8', errors='replace')[:300]}"}
        subprocess.run(["tar", "-x", "-C", base_dir], input=arch.stdout, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=True)

        if target_rev in ("WORKTREE", "OVERLAY"):
            shutil.copytree(
                real_ws,
                new_dir,
                dirs_exist_ok=True,
                ignore=shutil.ignore_patterns(".git", "node_modules", ".lumen-review", ".lumen-review.tmp-*", ".lumen", ".lumen-review.json*"),
            )
            for ov in req.get("overlays") or []:
                ov_rel = ov.get("rel")
                if is_safe_rel(ov_rel, allow_empty=False):
                    dst = os.path.normpath(os.path.join(new_dir, ov_rel.replace("\\", "/")))
                    if dst.startswith(new_dir + os.sep):
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, "wb") as f:
                            f.write(base64.b64decode(ov.get("contentB64") or ""))
        else:
            arch2 = subprocess.run([git_bin, "-C", real_ws, "archive", target_rev], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
            if arch2.returncode != 0:
                return {"ok": False, "error": f"git archive {target_rev} failed"}
            subprocess.run(["tar", "-x", "-C", new_dir], input=arch2.stdout, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=True)

        old_main = os.path.join(base_dir, main_clean)
        new_main = os.path.join(new_dir, main_clean)
        if not os.path.isfile(old_main) or not os.path.isfile(new_main):
            return {"ok": False, "error": f"Main file {main_clean} missing in one of the revisions."}

        old_src = old_main
        new_src = new_main
        if tools.get("latexpand"):
            exp_old = os.path.join(tmp_dir, "old_flat.tex")
            exp_new = os.path.join(tmp_dir, "new_flat.tex")
            r1 = subprocess.run([tools["latexpand"], os.path.basename(old_main)], cwd=os.path.dirname(old_main), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
            r2 = subprocess.run([tools["latexpand"], os.path.basename(new_main)], cwd=os.path.dirname(new_main), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
            if r1.returncode == 0 and r2.returncode == 0:
                with open(exp_old, "wb") as f:
                    f.write(r1.stdout)
                with open(exp_new, "wb") as f:
                    f.write(r2.stdout)
                old_src = exp_old
                new_src = exp_new

        diff_tex = os.path.join(os.path.dirname(new_main), "_lumen_diff.tex")
        ld = subprocess.run([tools["latexdiff"], old_src, new_src], cwd=os.path.dirname(new_main), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        if ld.returncode != 0 or not ld.stdout:
            return {"ok": False, "error": f"latexdiff failed: {ld.stderr.decode('utf-8', errors='replace')[:400]}"}
        with open(diff_tex, "wb") as f:
            f.write(ld.stdout)

        eng_cmd = tools.get(engine) or tools.get("pdflatex")
        if not eng_cmd:
            return {"ok": False, "error": f"{engine} not found on remote host."}
        run_step([eng_cmd, "-interaction=nonstopmode", "-no-shell-escape", "_lumen_diff.tex"], os.path.dirname(new_main), env, 90)
        if tools.get("bibtex"):
            run_step([tools["bibtex"], "_lumen_diff"], os.path.dirname(new_main), env, 30)
        run_step([eng_cmd, "-interaction=nonstopmode", "-no-shell-escape", "_lumen_diff.tex"], os.path.dirname(new_main), env, 90)
        run_step([eng_cmd, "-interaction=nonstopmode", "-no-shell-escape", "_lumen_diff.tex"], os.path.dirname(new_main), env, 90)

        gen_pdf = os.path.join(os.path.dirname(new_main), "_lumen_diff.pdf")
        if not os.path.isfile(gen_pdf) or os.path.getsize(gen_pdf) == 0:
            return {"ok": False, "error": "Diff PDF compilation failed."}
        with open(gen_pdf, "rb") as f:
            pdf_bytes = f.read()
        return {"ok": True, "pdfB64": base64.b64encode(pdf_bytes).decode("ascii"), "pdfSize": len(pdf_bytes)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


SAFE_REMOTE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
SAFE_OID_RE = re.compile(r"^[0-9a-f]{40}$")
REVIEW_WRITE_REL_RE = re.compile(
    r"^\.lumen-review/(?:manifest\.json|(?:threads|suggestions)/[A-Za-z0-9_-]{1,80}\.json|replies/[A-Za-z0-9_-]{1,80}/[A-Za-z0-9_-]{1,80}\.json)$"
)
SAFE_HOSTNAME_RE = re.compile(r"^[A-Za-z0-9.-]{1,253}$")
SAFE_AGENT_SUGG_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.json$")
MAX_REVIEW_RECORD_BYTES = 256 * 1024
MAX_REVIEW_FILES = 5000
MAX_REVIEW_TREE_BYTES = 8 * 1024 * 1024
MAX_GH_BODY_BYTES = 8 * 1024 * 1024

_GH_O = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?"
_GH_R = r"[A-Za-z0-9._][A-Za-z0-9._-]{0,99}"
GH_ENDPOINT_RES = [
    re.compile(r"^graphql$"),
    re.compile(r"^user$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/pulls(?:\?.*)?$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/pulls/\d+$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/pulls/\d+/(?:comments|reviews|files)(?:\?.*)?$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/pulls/\d+/comments/\d+/replies$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/issues/\d+/comments(?:\?.*)?$"),
    re.compile(rf"^repos/{_GH_O}/{_GH_R}/contents/[A-Za-z0-9._/%~()'!*_-]+\?ref=[0-9a-f]{{40}}$"),
]


def validate_gh_endpoint(endpoint):
    if not isinstance(endpoint, str) or not endpoint or endpoint.startswith("-") or "\x00" in endpoint or "\r" in endpoint or "\n" in endpoint:
        raise ValueError("invalid_gh_endpoint")
    if ".." in endpoint:
        raise ValueError("invalid_gh_endpoint")
    if not any(pat.match(endpoint) for pat in GH_ENDPOINT_RES):
        raise ValueError("gh_endpoint_not_allowlisted")
    return endpoint


def redact_remote_url(raw_url):
    trimmed = str(raw_url or "").strip()
    if not trimmed:
        return "", False
    m = re.match(r"^([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s]+)@(.*)$", trimmed)
    if m:
        scheme, userinfo, rest = m.group(1), m.group(2), m.group(3)
        is_ssh_git = scheme.lower() == "ssh://" and userinfo == "git"
        had_cred = (":" in userinfo) or (not is_ssh_git)
        display = f"{scheme}git@{rest}" if is_ssh_git else f"{scheme}{rest}"
        return display, had_cred
    scp_pass = re.match(r"^([^/@:\s]+):([^/@\s]+)@([A-Za-z0-9._-]+):(.*)$", trimmed)
    if scp_pass:
        return f"{scp_pass.group(1)}@{scp_pass.group(3)}:{scp_pass.group(4)}", True
    return trimmed, False


def extract_ssh_alias(raw_url):
    trimmed = str(raw_url or "").strip()
    if re.match(r"^ssh://", trimmed, re.I):
        m = re.match(r"^ssh://(?:[^/@\s]+@)?([^/:]+)", trimmed, re.I)
        if m:
            h = m.group(1).lower()
            if h not in ("github.com", "gitlab.com", "bitbucket.org", "git.overleaf.com"):
                return h
        return None
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", trimmed) or trimmed.startswith("/") or trimmed.startswith("."):
        return None
    scp = re.match(r"^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+):.+$", trimmed)
    if scp:
        h = scp.group(1).lower()
        if h not in ("github.com", "gitlab.com", "bitbucket.org", "git.overleaf.com"):
            return h
    return None


def resolve_ssh_alias_py(alias):
    if not alias or not SAFE_REMOTE_RE.match(alias) or alias.startswith("-"):
        return None
    try:
        proc = subprocess.run(
            ["ssh", "-G", alias],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
        if proc.returncode != 0:
            return None
        for line in proc.stdout.decode("utf-8", errors="replace").splitlines():
            m = re.match(r"^hostname\s+(\S+)$", line.strip(), re.I)
            if m:
                return m.group(1).lower()
    except Exception:
        return None
    return None


def validate_remote_name(remote):
    if (
        not isinstance(remote, str)
        or not remote
        or remote in (".", "..")
        or ".." in remote
        or remote.startswith(".")
        or remote.endswith(".lock")
        or remote.startswith("-")
        or not SAFE_REMOTE_RE.match(remote)
    ):
        raise ValueError("invalid_remote_name")
    return remote


def validate_branch_name(git_bin, real_ws, branch):
    if not isinstance(branch, str) or not branch or branch.startswith("-") or "\x00" in branch or re.search(r"\s", branch):
        raise ValueError("invalid_branch_name")
    chk = subprocess.run(
        [git_bin, "check-ref-format", "--branch", branch],
        cwd=real_ws,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=5,
    )
    if chk.returncode != 0:
        raise ValueError("invalid_branch_name")
    return branch


def run_git_sync_cmd(git_bin, real_ws, args, token=None, timeout_s=30):
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "never"
    env["SSH_ASKPASS_REQUIRE"] = "never"
    askpass_dir = None
    secrets = [token] if token else []
    try:
        prefix = []
        if token:
            askpass_dir = tempfile.mkdtemp(prefix="lumen-askpass-")
            os.chmod(askpass_dir, 0o700)
            script_path = os.path.join(askpass_dir, "askpass")
            script_body = (
                "#!/bin/sh\n"
                'case "$1" in\n'
                '  *[Uu]sername*) printf "%s\\n" "git" ;;\n'
                '  *) printf "%s\\n" "$LUMEN_OL_GIT_TOKEN" ;;\n'
                "esac\n"
            )
            with open(script_path, "w", encoding="utf-8") as f:
                f.write(script_body)
            os.chmod(script_path, 0o700)
            env["GIT_ASKPASS"] = script_path
            env["LUMEN_OL_GIT_TOKEN"] = token
            prefix = ["-c", "credential.helper=", "-c", "core.askPass="]
        cmd = [git_bin, *prefix, "-C", real_ws, *args]
        proc = subprocess.run(
            cmd,
            cwd=real_ws,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout_s,
        )
        return {
            "code": proc.returncode,
            "stdout": redact(proc.stdout.decode("utf-8", errors="replace"), secrets),
            "stderr": redact(proc.stderr.decode("utf-8", errors="replace"), secrets),
        }
    except subprocess.TimeoutExpired:
        return {"code": -1, "stdout": "", "stderr": "git command timed out"}
    finally:
        if askpass_dir:
            shutil.rmtree(askpass_dir, ignore_errors=True)


def _field_after_n_spaces(line, n):
    pos = 0
    for _ in range(n):
        idx = line.find(" ", pos)
        if idx == -1:
            return ""
        pos = idx + 1
    return line[pos:]


def _parse_porcelain_v2_branch_z(raw_bytes):
    tokens = raw_bytes.decode("utf-8", errors="replace").split("\x00")
    head = None
    branch = None
    ab = None
    uncommitted_count = 0
    review_uncommitted = 0
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        i += 1
        if not tok:
            continue
        if tok.startswith("# "):
            if tok.startswith("# branch.oid "):
                oid = tok[len("# branch.oid "):].strip()
                head = oid if oid and oid != "(initial)" else None
            elif tok.startswith("# branch.head "):
                br = tok[len("# branch.head "):].strip()
                branch = br if br and br != "(detached)" else None
            elif tok.startswith("# branch.ab "):
                m = re.match(r"^\+(\d+)\s+-(\d+)$", tok[len("# branch.ab "):].strip())
                if m:
                    ab = {"ahead": int(m.group(1)), "behind": int(m.group(2))}
            continue
        if tok.startswith("1 "):
            rel = _field_after_n_spaces(tok, 8)
        elif tok.startswith("2 "):
            rel = _field_after_n_spaces(tok, 9)
            i += 1
        elif tok.startswith("u "):
            rel = _field_after_n_spaces(tok, 10)
        elif tok.startswith("? "):
            rel = tok[2:]
        else:
            continue
        if not rel:
            continue
        uncommitted_count += 1
        if (
            rel == ".lumen-review.json"
            or rel == ".lumen-review"
            or rel == ".lumen-review/"
            or rel.startswith(".lumen-review/")
        ):
            review_uncommitted += 1
    return head, branch, ab, uncommitted_count, review_uncommitted


def op_collab_probe(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    tools = probe_tools()["tools"]
    git_bin = tools.get("git") or "git"
    gh_path = tools.get("gh")

    overleaf_sync_file = None
    ol_sync_path = os.path.join(real_ws, ".overleaf-sync")
    if os.path.isfile(ol_sync_path) and is_contained_dir_entry(real_ws, ol_sync_path):
        try:
            with open(ol_sync_path, "r", encoding="utf-8", errors="replace") as f:
                overleaf_sync_file = f.read(64 * 1024)
        except OSError:
            pass

    rev_legacy = os.path.isfile(os.path.join(real_ws, ".lumen-review.json"))
    rev_v2 = os.path.isfile(os.path.join(real_ws, ".lumen-review", "manifest.json"))

    chk = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--show-toplevel", "--git-dir"],
        cwd=real_ws,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=8,
    )
    if chk.returncode != 0:
        return {
            "ok": True,
            "isGitRepo": False,
            "topLevel": None,
            "projectRelToTop": "",
            "branch": None,
            "head": None,
            "upstream": None,
            "remotes": [],
            "trackingCounts": None,
            "fetchHeadMtimeMs": None,
            "gitConfigMtimeMs": None,
            "overleafSyncFile": overleaf_sync_file,
            "review": {"legacy": rev_legacy, "v2": rev_v2, "tracked": False, "ignored": False, "uncommitted": 0},
            "ghPath": gh_path,
            "gitUserName": None,
            "sshAliases": {},
        }
    rp_lines = chk.stdout.decode("utf-8", errors="replace").splitlines()
    top_level = rp_lines[0].strip() if len(rp_lines) >= 1 else real_ws
    git_dir_raw = rp_lines[1].strip() if len(rp_lines) >= 2 else ".git"

    git_dir = git_dir_raw if os.path.isabs(git_dir_raw) else os.path.normpath(os.path.join(real_ws, git_dir_raw))
    real_top = os.path.realpath(top_level)
    rel_to_top = os.path.relpath(real_ws, real_top).replace(os.sep, "/")
    project_rel_to_top = "" if rel_to_top == "." else rel_to_top

    fetch_head_mtime = None
    git_config_mtime = None
    try:
        fetch_head_mtime = os.stat(os.path.join(git_dir, "FETCH_HEAD")).st_mtime * 1000.0
    except OSError:
        pass
    try:
        git_config_mtime = os.stat(os.path.join(git_dir, "config")).st_mtime * 1000.0
    except OSError:
        pass

    st_v2 = subprocess.run(
        [git_bin, "-C", real_ws, "status", "--porcelain=v2", "--branch", "-z"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
    )
    if st_v2.returncode == 0:
        head, branch, tracking_ab, uncommitted_count, uncommitted = _parse_porcelain_v2_branch_z(st_v2.stdout)
    else:
        head, branch, tracking_ab, uncommitted_count, uncommitted = None, None, None, 0, 0

    cfg_p = subprocess.run(
        [git_bin, "-C", real_ws, "config", "--get-regexp", r"^(remote\..*\.(url|pushurl)|branch\..*\.(remote|merge)|user\.name)$"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    remotes_map = {}
    branch_cfg = {}
    git_user_name = None
    for line in cfg_p.stdout.decode("utf-8", errors="replace").splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        k, v = parts[0], parts[1].strip()
        if k == "user.name":
            git_user_name = v or None
            continue
        rm = re.match(r"^remote\.([^.]+)\.(url|pushurl)$", k)
        if rm:
            rname, rfield = rm.group(1), rm.group(2)
            ent = remotes_map.setdefault(rname, {"name": rname, "fetchUrl": "", "pushUrl": None, "hadEmbeddedCredential": False})
            disp, had_cred = redact_remote_url(v)
            if had_cred:
                ent["hadEmbeddedCredential"] = True
            if rfield == "url":
                ent["fetchUrl"] = disp
            else:
                ent["pushUrl"] = disp
            continue
        bm = re.match(r"^branch\.(.+)\.(remote|merge)$", k)
        if bm:
            branch_cfg.setdefault(bm.group(1), {})[bm.group(2)] = v

    remotes = []
    ssh_aliases = {}
    for ent in remotes_map.values():
        if not ent["fetchUrl"] and ent["pushUrl"]:
            ent["fetchUrl"] = ent["pushUrl"]
        if not ent["hadEmbeddedCredential"]:
            del ent["hadEmbeddedCredential"]
        remotes.append(ent)
        for u in (ent.get("fetchUrl"), ent.get("pushUrl")):
            if u:
                alias = extract_ssh_alias(u)
                if alias and alias not in ssh_aliases:
                    resolved = resolve_ssh_alias_py(alias)
                    if resolved:
                        ssh_aliases[alias] = resolved

    upstream = None
    if branch and branch in branch_cfg:
        binfo = branch_cfg[branch]
        if binfo.get("remote") and binfo.get("merge"):
            upstream = {"remote": binfo["remote"], "mergeRef": binfo["merge"]}

    tracking_counts = tracking_ab if (head and upstream) else None

    remote_branches = {}
    if remotes:
        rref_p = subprocess.run(
            [git_bin, "-C", real_ws, "for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes"],
            cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
        )
        if rref_p.returncode == 0:
            rnames = [r["name"] for r in remotes]
            sorted_rnames = sorted(rnames, key=len, reverse=True)
            head_target = {}
            by_remote = {}
            for raw_ln in rref_p.stdout.decode("utf-8", errors="replace").splitlines():
                if not raw_ln:
                    continue
                parts = raw_ln.split("\t", 1)
                ref_name = parts[0]
                sym_ref = parts[1] if len(parts) > 1 else ""
                if not ref_name.startswith("refs/remotes/"):
                    continue
                rest = ref_name[len("refs/remotes/"):]
                rname = next((r for r in sorted_rnames if rest.startswith(f"{r}/")), None)
                if not rname:
                    continue
                leaf = rest[len(rname) + 1:]
                if not leaf:
                    continue
                if leaf == "HEAD":
                    sym_prefix = f"refs/remotes/{rname}/"
                    if sym_ref.startswith(sym_prefix):
                        tgt = sym_ref[len(sym_prefix):]
                        if tgt and tgt != "HEAD":
                            head_target[rname] = tgt
                    continue
                by_remote.setdefault(rname, []).append(leaf)
            for rname in rnames:
                if rname in head_target:
                    remote_branches[rname] = head_target[rname]
                else:
                    blist = by_remote.get(rname, [])
                    if len(blist) == 1:
                        remote_branches[rname] = blist[0]
                    elif branch and branch in blist:
                        remote_branches[rname] = branch
                    elif "main" in blist and "master" not in blist:
                        remote_branches[rname] = "main"
                    elif "master" in blist and "main" not in blist:
                        remote_branches[rname] = "master"
                    elif "main" in blist:
                        remote_branches[rname] = "main"
                    elif blist:
                        remote_branches[rname] = blist[0]

    ls_p = subprocess.run(
        [git_bin, "-C", real_ws, "ls-files", "--", ".lumen-review", ".lumen-review.json"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    tracked = bool(ls_p.returncode == 0 and ls_p.stdout.strip())

    ign_p = subprocess.run(
        [git_bin, "-C", real_ws, "check-ignore", "-q", ".lumen-review/manifest.json"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5
    )
    ignored = ign_p.returncode == 0

    in_merge = bool(
        git_dir and (
            os.path.exists(os.path.join(git_dir, "MERGE_HEAD"))
            or os.path.exists(os.path.join(git_dir, "CHERRY_PICK_HEAD"))
        )
    )

    return {
        "ok": True,
        "isGitRepo": True,
        "topLevel": top_level,
        "projectRelToTop": project_rel_to_top,
        "branch": branch,
        "head": head,
        "upstream": upstream,
        "remotes": remotes,
        "trackingCounts": tracking_counts,
        "fetchHeadMtimeMs": fetch_head_mtime,
        "gitConfigMtimeMs": git_config_mtime,
        "overleafSyncFile": overleaf_sync_file,
        "review": {
            "legacy": rev_legacy,
            "v2": rev_v2,
            "tracked": tracked,
            "ignored": ignored,
            "uncommitted": uncommitted,
        },
        "ghPath": gh_path,
        "gitUserName": git_user_name,
        "sshAliases": ssh_aliases,
        "remoteBranches": remote_branches,
        **({"inMerge": True} if in_merge else {}),
        "uncommittedCount": uncommitted_count,
    }


def _parse_porcelain_status_z(raw_bytes):
    tokens = raw_bytes.decode("utf-8", errors="replace").split("\x00")
    entries = []
    i = 0
    while i < len(tokens):
        rec = tokens[i]
        i += 1
        if not rec or len(rec) < 4:
            continue
        x, y = rec[0], rec[1]
        rel = rec[3:]
        if x in ("R", "C") or y in ("R", "C"):
            i += 1
        if not rel:
            continue
        is_untracked = x == "?" and y == "?"
        if is_untracked:
            st = "untracked"
        elif x == "D" or y == "D":
            st = "deleted"
        elif x == "R" or y == "R":
            st = "renamed"
        elif x == "A":
            st = "added"
        else:
            st = "modified"
        entries.append({
            "rel": rel,
            "status": st,
            "staged": (not is_untracked) and x not in (" ", "?"),
            "unstaged": is_untracked or y not in (" ", "?"),
        })
    return entries


def _resolve_repo_root_py(git_bin, real_ws):
    tp = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--show-toplevel"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    if tp.returncode != 0:
        return real_ws
    return os.path.realpath(tp.stdout.decode("utf-8", errors="replace").strip())


def _resolve_oid_py(git_bin, repo_root, ref):
    p = subprocess.run(
        [git_bin, "-C", repo_root, "rev-parse", "-q", "--verify", ref],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    if p.returncode != 0:
        return None
    val = p.stdout.decode("utf-8", errors="replace").strip()
    return val or None


def _build_filtered_tree_py(git_bin, repo_root, excluded_paths):
    import tempfile
    fd, tmp_idx = tempfile.mkstemp(prefix="lumen-ol-idx-")
    os.close(fd)
    try:
        os.unlink(tmp_idx)
    except OSError:
        pass
    env = dict(os.environ)
    env["GIT_INDEX_FILE"] = tmp_idx
    try:
        rt = subprocess.run(
            [git_bin, "-C", repo_root, "read-tree", "HEAD"],
            cwd=repo_root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
        )
        if rt.returncode != 0:
            raise RuntimeError(rt.stderr.decode("utf-8", errors="replace").strip() or "git read-tree failed")
        safe_paths = [_safe_repo_rel(p) for p in excluded_paths]
        for i in range(0, len(safe_paths), 200):
            chunk = safe_paths[i:i + 200]
            rm = subprocess.run(
                [git_bin, "-C", repo_root, "rm", "--cached", "--ignore-unmatch", "-q", "--"] + chunk,
                cwd=repo_root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if rm.returncode != 0:
                raise RuntimeError(rm.stderr.decode("utf-8", errors="replace").strip() or "git rm --cached failed")
        wt = subprocess.run(
            [git_bin, "-C", repo_root, "write-tree"],
            cwd=repo_root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
        )
        if wt.returncode != 0:
            raise RuntimeError(wt.stderr.decode("utf-8", errors="replace").strip() or "git write-tree failed")
        tree = wt.stdout.decode("utf-8", errors="replace").strip()
        if not tree:
            raise RuntimeError("git write-tree returned empty OID")
        return tree
    finally:
        try:
            os.unlink(tmp_idx)
        except OSError:
            pass


def _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded_paths):
    base_ref = f"refs/lumen/overleaf-base/{remote}"
    local_ref = f"refs/lumen/overleaf-local/{remote}"
    base_oid = _resolve_oid_py(git_bin, repo_root, base_ref)
    if not base_oid:
        ahead, behind, known = _count_ahead_behind_status(git_bin, repo_root, remote, target_branch)
        return ahead, behind, known
    remote_oid = (
        _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/{target_branch}")
        or _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/HEAD")
    )
    behind = 0
    if remote_oid and remote_oid != base_oid:
        bp = subprocess.run(
            [git_bin, "-C", repo_root, "rev-list", "--count", f"{base_oid}..{remote_oid}"],
            cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
        )
        if bp.returncode == 0:
            try:
                behind = int(bp.stdout.decode("utf-8", errors="replace").strip() or "0")
            except ValueError:
                behind = 0
    ahead = 0
    try:
        base_tree = _resolve_oid_py(git_bin, repo_root, f"{base_oid}^{{tree}}")
        cur_tree = _build_filtered_tree_py(git_bin, repo_root, excluded_paths or [])
        if base_tree and cur_tree != base_tree:
            local_oid = _resolve_oid_py(git_bin, repo_root, local_ref)
            if local_oid:
                ap = subprocess.run(
                    [git_bin, "-C", repo_root, "rev-list", "--count", f"{local_oid}..HEAD"],
                    cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
                )
                try:
                    ahead = max(1, int(ap.stdout.decode("utf-8", errors="replace").strip() or "1"))
                except ValueError:
                    ahead = 1
            else:
                ahead = 1
    except Exception:
        ahead = 0
    return ahead, behind, bool(remote_oid)


def _count_ahead_behind_status(git_bin, real_ws, remote, branch):
    seen = set()
    candidates = []
    for ref in (f"{remote}/{branch}", f"{remote}/HEAD", f"{remote}/main", f"{remote}/master"):
        if ref not in seen:
            seen.add(ref)
            candidates.append(ref)
    for ref in candidates:
        res = subprocess.run(
            [git_bin, "-C", real_ws, "rev-list", "--left-right", "--count", f"HEAD...{ref}"],
            cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
        )
        if res.returncode == 0:
            parts = res.stdout.decode("utf-8", errors="replace").strip().split()
            if len(parts) >= 2:
                return int(parts[0]), int(parts[1]), True
    return 0, 0, False


def _count_ahead_behind(git_bin, real_ws, remote, branch):
    ahead, behind, _ = _count_ahead_behind_status(git_bin, real_ws, remote, branch)
    return ahead, behind


def op_git_sync(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"

    action = req.get("action")
    if action not in ("fetch", "ls_remote", "pull_ff", "merge", "push", "counts"):
        return {"ok": False, "error": "invalid_action"}
    remote = validate_remote_name(req.get("remote"))
    branch = validate_branch_name(git_bin, real_ws, req.get("branch") or "master")
    target_branch = validate_branch_name(git_bin, real_ws, req.get("targetBranch") or branch)

    cred = req.get("credential")
    token = None
    if isinstance(cred, dict) and cred.get("kind") == "askpass-token":
        raw_tok = cred.get("token")
        if isinstance(raw_tok, str) and raw_tok:
            token = raw_tok

    repo_root = _resolve_repo_root_py(git_bin, real_ws)
    excluded = req.get("overleafExclude") or []
    if not isinstance(excluded, list):
        excluded = []
    base_ref = f"refs/lumen/overleaf-base/{remote}"
    local_ref = f"refs/lumen/overleaf-local/{remote}"
    pending_ref = f"refs/lumen/overleaf-pending/{remote}"

    if action == "counts":
        ahead, behind, known = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
        return {"ok": True, "code": 0, "ahead": ahead, "behind": behind, "remoteTipKnown": known}

    if action == "ls_remote":
        res = run_git_sync_cmd(git_bin, real_ws, ["ls-remote", "--heads", "--", remote], token=token, timeout_s=25)
        return {"ok": res["code"] == 0, "code": res["code"], "stderr": res["stderr"]}

    if action == "fetch":
        res = run_git_sync_cmd(git_bin, real_ws, ["fetch", "--prune", "--", remote], token=token, timeout_s=30)
        if res["code"] == 0:
            ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
        else:
            ahead, behind = 0, 0
        return {"ok": res["code"] == 0, "code": res["code"], "ahead": ahead, "behind": behind, "stderr": res["stderr"]}

    mirror_base_oid = _resolve_oid_py(git_bin, repo_root, base_ref)

    if action == "pull_ff":
        if mirror_base_oid:
            fres = run_git_sync_cmd(git_bin, real_ws, ["fetch", "--prune", "--", remote], token=token, timeout_s=30)
            if fres["code"] != 0:
                return {"ok": False, "code": fres["code"], "stderr": fres["stderr"]}
            remote_tip = _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/{target_branch}")
            if not remote_tip or remote_tip == mirror_base_oid:
                ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
                return {"ok": True, "code": 0, "ahead": ahead, "behind": behind}
            pre_ahead, pre_behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
            if pre_ahead > 0 and pre_behind > 0:
                return {"ok": False, "code": 1, "ahead": pre_ahead, "behind": pre_behind, "stderr": "Not possible to fast-forward, aborting."}
            base_tree = _resolve_oid_py(git_bin, repo_root, f"{mirror_base_oid}^{{tree}}")
            tip_tree = _resolve_oid_py(git_bin, repo_root, f"{remote_tip}^{{tree}}")
            if base_tree and tip_tree and base_tree == tip_tree:
                subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
                return {"ok": True, "code": 0, "ahead": ahead, "behind": behind}
            if not tip_tree:
                return {"ok": False, "code": 1, "stderr": f"Could not read tree for {remote}/{target_branch}"}
            sp = subprocess.run(
                [git_bin, "-C", repo_root, "commit-tree", tip_tree, "-p", mirror_base_oid, "-m", "Update from Overleaf"],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
            )
            if sp.returncode != 0:
                return {"ok": False, "code": sp.returncode, "stderr": sp.stderr.decode("utf-8", errors="replace").strip()}
            synth_oid = sp.stdout.decode("utf-8", errors="replace").strip()
            subprocess.run([git_bin, "-C", repo_root, "update-ref", pending_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            cp = run_git_sync_cmd(git_bin, repo_root, ["cherry-pick", synth_oid], token=token, timeout_s=45)
            conflicts = []
            if cp["code"] == 0:
                new_head = _resolve_oid_py(git_bin, repo_root, "HEAD")
                subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                if new_head:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", local_ref, new_head], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                subprocess.run([git_bin, "-C", repo_root, "update-ref", "-d", pending_ref], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            else:
                cf = subprocess.run(
                    [git_bin, "-C", repo_root, "diff", "--name-only", "--diff-filter=U"],
                    cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10
                )
                conflicts = [ln.strip() for ln in cf.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
                if not conflicts:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", "-d", pending_ref], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
            return {"ok": cp["code"] == 0, "code": cp["code"], "ahead": ahead, "behind": behind, "conflicts": conflicts, "stderr": cp["stderr"]}
        res = run_git_sync_cmd(git_bin, real_ws, ["pull", "--ff-only", "--", remote, target_branch], token=token, timeout_s=45)
        ahead, behind = _count_ahead_behind(git_bin, real_ws, remote, target_branch)
        return {"ok": res["code"] == 0, "code": res["code"], "ahead": ahead, "behind": behind, "stderr": res["stderr"]}

    if action == "merge":
        discard_files = req.get("discardDirtyFiles") or []
        if isinstance(discard_files, list) and discard_files:
            clean_paths = [_safe_repo_rel(rel) for rel in discard_files]
            co = run_git_sync_cmd(git_bin, repo_root, ["checkout", "--"] + clean_paths, token=None, timeout_s=20)
            if co["code"] != 0:
                return {"ok": False, "code": co["code"], "stderr": co["stderr"] or "Failed to discard overlapping local changes"}
        if mirror_base_oid:
            remote_tip = _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/{target_branch}")
            if not remote_tip or remote_tip == mirror_base_oid:
                ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
                return {"ok": True, "code": 0, "ahead": ahead, "behind": behind}
            base_tree = _resolve_oid_py(git_bin, repo_root, f"{mirror_base_oid}^{{tree}}")
            tip_tree = _resolve_oid_py(git_bin, repo_root, f"{remote_tip}^{{tree}}")
            if base_tree and tip_tree and base_tree == tip_tree:
                subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
                return {"ok": True, "code": 0, "ahead": ahead, "behind": behind}
            if not tip_tree:
                return {"ok": False, "code": 1, "stderr": f"Could not read tree for {remote}/{target_branch}"}
            sp = subprocess.run(
                [git_bin, "-C", repo_root, "commit-tree", tip_tree, "-p", mirror_base_oid, "-m", "Merge updates from Overleaf"],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
            )
            if sp.returncode != 0:
                return {"ok": False, "code": sp.returncode, "stderr": sp.stderr.decode("utf-8", errors="replace").strip()}
            synth_oid = sp.stdout.decode("utf-8", errors="replace").strip()
            subprocess.run([git_bin, "-C", repo_root, "update-ref", pending_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            cp_args = ["cherry-pick"]
            strategy = req.get("strategy")
            if strategy == "theirs":
                cp_args.extend(["-X", "theirs"])
            elif strategy == "ours":
                cp_args.extend(["-X", "ours"])
            cp_args.append(synth_oid)
            cp = run_git_sync_cmd(git_bin, repo_root, cp_args, token=token, timeout_s=45)
            conflicts = []
            if cp["code"] == 0:
                new_head = _resolve_oid_py(git_bin, repo_root, "HEAD")
                subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                if new_head:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", local_ref, new_head], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                subprocess.run([git_bin, "-C", repo_root, "update-ref", "-d", pending_ref], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            else:
                cf = subprocess.run(
                    [git_bin, "-c", "core.quotepath=false", "-C", repo_root, "diff", "--name-only", "--diff-filter=U"],
                    cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10
                )
                conflicts = [ln.strip() for ln in cf.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
                if not conflicts:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", "-d", pending_ref], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
            return {"ok": cp["code"] == 0, "code": cp["code"], "ahead": ahead, "behind": behind, "conflicts": conflicts, "stderr": cp["stderr"]}
        merge_args = ["merge", "--no-edit"]
        strategy = req.get("strategy")
        if strategy == "theirs":
            merge_args.extend(["-X", "theirs"])
        elif strategy == "ours":
            merge_args.extend(["-X", "ours"])
        merge_args.extend(["--", f"{remote}/{target_branch}"])
        res = run_git_sync_cmd(git_bin, repo_root, merge_args, token=token, timeout_s=45)
        conflicts = []
        if res["code"] != 0:
            cf = subprocess.run(
                [git_bin, "-c", "core.quotepath=false", "-C", repo_root, "diff", "--name-only", "--diff-filter=U"],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10
            )
            conflicts = [ln.strip() for ln in cf.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
        ahead, behind = _count_ahead_behind(git_bin, repo_root, remote, target_branch)
        return {"ok": res["code"] == 0, "code": res["code"], "ahead": ahead, "behind": behind, "conflicts": conflicts, "stderr": res["stderr"]}

    if action == "push":
        if excluded or mirror_base_oid:
            head_oid = _resolve_oid_py(git_bin, repo_root, "HEAD")
            if not head_oid:
                return {"ok": False, "code": 1, "stderr": "No commits to push yet."}
            filtered_tree = _build_filtered_tree_py(git_bin, repo_root, excluded)
            remote_tip = _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/{target_branch}")
            if not remote_tip:
                fres = run_git_sync_cmd(git_bin, real_ws, ["fetch", "--prune", "--", remote], token=token, timeout_s=30)
                if fres["code"] != 0:
                    return {
                        "ok": False,
                        "code": fres["code"] or 1,
                        "stderr": fres["stderr"] or f"Fetch from {remote} failed before filtered Overleaf push.",
                    }
                remote_tip = _resolve_oid_py(git_bin, repo_root, f"refs/remotes/{remote}/{target_branch}")
                if not remote_tip:
                    lres = run_git_sync_cmd(git_bin, real_ws, ["ls-remote", "--heads", "--", remote], token=token, timeout_s=25)
                    if lres["code"] != 0 or lres["stdout"].strip():
                        return {
                            "ok": False,
                            "code": 1,
                            "stderr": f"Remote tip for {remote}/{target_branch} is unknown; fetch or pull from {remote} first.",
                        }
            if remote_tip:
                remote_tree = _resolve_oid_py(git_bin, repo_root, f"{remote_tip}^{{tree}}")
                if remote_tree and remote_tree == filtered_tree:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, remote_tip], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", local_ref, head_oid], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                    return {"ok": True, "code": 0, "ahead": 0, "behind": 0}
                if not mirror_base_oid:
                    anc = subprocess.run(
                        [git_bin, "-C", repo_root, "merge-base", "--is-ancestor", remote_tip, "HEAD"],
                        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5
                    )
                    if anc.returncode != 0:
                        return {
                            "ok": False,
                            "code": 1,
                            "behind": 1,
                            "stderr": f"Remote {remote}/{target_branch} has commits not in your branch. Pull or merge first.",
                        }
            mp = subprocess.run(
                [git_bin, "-C", repo_root, "log", "-1", "--format=%B", "HEAD"],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
            )
            cmsg = mp.stdout.decode("utf-8", errors="replace").strip() if mp.returncode == 0 else ""
            if not cmsg:
                cmsg = "Update from Lumen TeX"
            ct_args = [git_bin, "-C", repo_root, "commit-tree", filtered_tree]
            if remote_tip:
                ct_args.extend(["-p", remote_tip])
            ct_args.extend(["-m", cmsg])
            ctp = subprocess.run(ct_args, cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
            if ctp.returncode != 0:
                return {"ok": False, "code": ctp.returncode, "stderr": ctp.stderr.decode("utf-8", errors="replace").strip()}
            filtered_commit = ctp.stdout.decode("utf-8", errors="replace").strip()
            pres = run_git_sync_cmd(git_bin, repo_root, ["push", "--", remote, f"{filtered_commit}:refs/heads/{target_branch}"], token=token, timeout_s=45)
            if pres["code"] == 0:
                subprocess.run([git_bin, "-C", repo_root, "update-ref", f"refs/remotes/{remote}/{target_branch}", filtered_commit], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                subprocess.run([git_bin, "-C", repo_root, "update-ref", base_ref, filtered_commit], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                subprocess.run([git_bin, "-C", repo_root, "update-ref", local_ref, head_oid], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            ahead, behind, _ = _count_ahead_behind_with_mirror_py(git_bin, repo_root, remote, target_branch, excluded)
            return {"ok": pres["code"] == 0, "code": pres["code"], "ahead": ahead, "behind": behind, "stderr": pres["stderr"]}
        refspec = f"{branch}:{target_branch}"
        res = run_git_sync_cmd(git_bin, real_ws, ["push", "--", remote, refspec], token=token, timeout_s=45)
        ahead, behind = _count_ahead_behind(git_bin, real_ws, remote, target_branch)
        return {"ok": res["code"] == 0, "code": res["code"], "ahead": ahead, "behind": behind, "stderr": res["stderr"]}

    return {"ok": False, "error": "unhandled_action"}


def _safe_repo_rel(rel):
    if not isinstance(rel, str):
        raise ValueError("invalid_params: path must be string")
    norm = rel.replace("\\", "/").lstrip("/")
    segs = norm.split("/")
    if not norm or norm.startswith("-") or any(not s or s in (".", "..", ".git") for s in segs):
        raise ValueError(f"invalid_params: unsafe path {rel}")
    return norm


def op_git_merge_state(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    remote = validate_remote_name(req.get("remote"))
    target_branch = validate_branch_name(git_bin, real_ws, req.get("targetBranch") or "main")
    remote_ref = f"{remote}/{target_branch}"

    top_p = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--show-toplevel"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    repo_root = os.path.realpath(top_p.stdout.decode("utf-8", errors="replace").strip()) if top_p.returncode == 0 else real_ws

    def _lines(args, timeout=8):
        p = subprocess.run(
            [git_bin, "-c", "core.quotepath=false", "-C", repo_root] + args,
            cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout
        )
        if p.returncode != 0:
            return []
        return [ln.strip() for ln in p.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]

    mh = subprocess.run(
        [git_bin, "-C", repo_root, "rev-parse", "-q", "--verify", "MERGE_HEAD"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5
    )
    cph = subprocess.run(
        [git_bin, "-C", repo_root, "rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5
    )
    in_merge = mh.returncode == 0 or cph.returncode == 0
    base_oid = _resolve_oid_py(git_bin, repo_root, f"refs/lumen/overleaf-base/{remote}")
    local_base_oid = _resolve_oid_py(git_bin, repo_root, f"refs/lumen/overleaf-local/{remote}")
    excl_set = set(req.get("overleafExclude") or [])
    raw_local_files = _lines(["diff", "--name-only", f"{local_base_oid}..HEAD" if (base_oid and local_base_oid) else f"{remote_ref}...HEAD"])
    local_files = [f for f in raw_local_files if f not in excl_set] if excl_set else raw_local_files
    remote_files = _lines(["diff", "--name-only", f"{base_oid}..{remote_ref}" if base_oid else f"HEAD...{remote_ref}"])
    dirty_set = set(_lines(["diff", "--name-only"]) + _lines(["diff", "--cached", "--name-only"]))
    remote_set = set(remote_files)
    overlapping = [f for f in local_files if f in remote_set]
    dirty_overlap = [f for f in sorted(dirty_set) if f in remote_set]
    dirty_other = [f for f in sorted(dirty_set) if f not in remote_set]
    conflict_rels = _lines(["diff", "--name-only", "--diff-filter=U"])

    conflict_files = []
    max_bytes = 1024 * 1024
    for rel in conflict_rels:
        try:
            norm = _safe_repo_rel(rel)
        except ValueError:
            continue
        full_p = os.path.join(repo_root, *norm.split("/"))
        raw_work = None
        try:
            with open(full_p, "rb") as fh:
                raw_work = fh.read(max_bytes + 1)
        except OSError:
            raw_work = None

        def _stage(stage_num):
            sp = subprocess.run(
                [git_bin, "-C", repo_root, "show", f":{stage_num}:{norm}"],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
            )
            if sp.returncode != 0:
                return None, False
            data = sp.stdout[:max_bytes]
            if b"\x00" in data:
                return None, True
            return data.decode("utf-8", errors="replace"), False

        base_t, base_bin = _stage(1)
        ours_t, ours_bin = _stage(2)
        theirs_t, theirs_bin = _stage(3)
        is_bin = bool(base_bin or ours_bin or theirs_bin or (raw_work is not None and b"\x00" in raw_work))
        entry = {
            "rel": norm,
            "content": "" if is_bin or raw_work is None else raw_work[:max_bytes].decode("utf-8", errors="replace"),
            "base": base_t,
            "ours": ours_t,
            "theirs": theirs_t,
        }
        if is_bin:
            entry["binary"] = True
        conflict_files.append(entry)

    return {
        "inMerge": in_merge,
        "localFiles": local_files,
        "remoteFiles": remote_files,
        "overlappingFiles": overlapping,
        "dirtyOverlapFiles": dirty_overlap,
        "dirtyOtherFiles": dirty_other,
        "conflictFiles": conflict_files,
    }


def op_git_resolve_merge(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    top_p = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--show-toplevel"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    repo_root = os.path.realpath(top_p.stdout.decode("utf-8", errors="replace").strip()) if top_p.returncode == 0 else real_ws

    def _clear_pending(promote):
        pp = subprocess.run(
            [git_bin, "-C", repo_root, "for-each-ref", "--format=%(refname)%09%(objectname)", "refs/lumen/overleaf-pending"],
            cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
        )
        if pp.returncode != 0:
            return
        new_head = _resolve_oid_py(git_bin, repo_root, "HEAD") if promote else None
        for ln in pp.stdout.decode("utf-8", errors="replace").splitlines():
            if not ln or "\t" not in ln:
                continue
            rname, oid = ln.split("\t", 1)
            rem = rname[len("refs/lumen/overleaf-pending/"):]
            if not rem or not oid:
                continue
            if promote:
                subprocess.run([git_bin, "-C", repo_root, "update-ref", f"refs/lumen/overleaf-base/{rem}", oid], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
                if new_head:
                    subprocess.run([git_bin, "-C", repo_root, "update-ref", f"refs/lumen/overleaf-local/{rem}", new_head], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)
            subprocess.run([git_bin, "-C", repo_root, "update-ref", "-d", rname], cwd=repo_root, stdin=subprocess.DEVNULL, timeout=5)

    action = req.get("action")
    if action == "abort":
        is_cp = _resolve_oid_py(git_bin, repo_root, "CHERRY_PICK_HEAD") is not None
        res = subprocess.run(
            [git_bin, "-C", repo_root, "cherry-pick" if is_cp else "merge", "--abort"],
            cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20
        )
        _clear_pending(False)
        return {"ok": res.returncode == 0, "stderr": res.stderr.decode("utf-8", errors="replace").strip()}

    added = []
    for item in req.get("resolutions") or []:
        norm = _safe_repo_rel(item.get("rel"))
        pick = item.get("pick")
        if pick in ("ours", "theirs"):
            co = subprocess.run(
                [git_bin, "-C", repo_root, "checkout", f"--{pick}", "--", norm],
                cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if co.returncode != 0:
                return {"ok": False, "stderr": co.stderr.decode("utf-8", errors="replace").strip() or f"checkout --{pick} failed"}
        elif isinstance(item.get("text"), str):
            target = os.path.join(repo_root, *norm.split("/"))
            cur_anc = repo_root
            for seg in norm.split("/")[:-1]:
                cur_anc = os.path.join(cur_anc, seg)
                if os.path.islink(cur_anc):
                    raise PathTraversalError("symlink ancestor rejected")
            if os.path.islink(target):
                raise PathTraversalError("symlink target rejected")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            parent_real = os.path.realpath(os.path.dirname(target))
            if not (parent_real == repo_root or parent_real.startswith(repo_root + os.sep)):
                raise PathTraversalError("escaped repo root")
            final_path = os.path.join(parent_real, os.path.basename(target))
            tmp_path = f"{final_path}.lumen-merge-{os.getpid()}.tmp"
            with open(tmp_path, "wb") as fh:
                fh.write(item["text"].encode("utf-8"))
            os.replace(tmp_path, final_path)
        added.append(norm)

    if added:
        add_p = subprocess.run(
            [git_bin, "-C", repo_root, "add", "--"] + added,
            cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
        )
        if add_p.returncode != 0:
            return {"ok": False, "stderr": add_p.stderr.decode("utf-8", errors="replace").strip() or "git add failed"}

    rem_p = subprocess.run(
        [git_bin, "-c", "core.quotepath=false", "-C", repo_root, "diff", "--name-only", "--diff-filter=U"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10
    )
    remaining = [ln.strip() for ln in rem_p.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()] if rem_p.returncode == 0 else []
    if remaining:
        return {"ok": False, "conflicts": remaining, "stderr": f"{len(remaining)} file(s) still have unresolved conflicts."}

    c_p = subprocess.run(
        [git_bin, "-C", repo_root, "commit", "--no-edit"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=25
    )
    if c_p.returncode == 0:
        _clear_pending(True)
    return {"ok": c_p.returncode == 0, "stderr": c_p.stderr.decode("utf-8", errors="replace").strip()}


def op_git_working_changes(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "entries": []}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    repo_root = _resolve_repo_root_py(git_bin, real_ws)
    p = subprocess.run(
        [git_bin, "-c", "core.quotepath=false", "-C", repo_root, "status", "--porcelain=v1", "-z", "-uall"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
    )
    return {"ok": p.returncode == 0, "entries": _parse_porcelain_status_z(p.stdout) if p.returncode == 0 else []}


def op_git_commit_files(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "stderr": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    repo_root = _resolve_repo_root_py(git_bin, real_ws)
    msg = str(req.get("message") or "").replace("\x00", "").strip()[:500]
    if not msg:
        return {"ok": False, "stderr": "Commit message is required."}
    paths = [_safe_repo_rel(p) for p in (req.get("paths") or [])]
    paths = list(dict.fromkeys(paths))
    if not paths:
        return {"ok": False, "stderr": "Select at least one file to commit."}

    sp = subprocess.run(
        [git_bin, "-C", repo_root, "status", "--porcelain=v1", "-z", "-uall"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
    )
    status_by_rel = {e["rel"]: e for e in _parse_porcelain_status_z(sp.stdout)} if sp.returncode == 0 else {}
    to_remove = [p for p in paths if status_by_rel.get(p, {}).get("status") == "deleted"]
    to_add = [p for p in paths if status_by_rel.get(p, {}).get("status") != "deleted"]

    import tempfile
    fd, tmp_idx = tempfile.mkstemp(prefix="lumen-commit-idx-")
    os.close(fd)
    try:
        os.unlink(tmp_idx)
    except OSError:
        pass
    tmp_env = dict(os.environ)
    tmp_env["GIT_INDEX_FILE"] = tmp_idx
    try:
        if _resolve_oid_py(git_bin, repo_root, "HEAD"):
            rt = subprocess.run(
                [git_bin, "-C", repo_root, "read-tree", "HEAD"],
                cwd=repo_root, env=tmp_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if rt.returncode != 0:
                return {"ok": False, "stderr": rt.stderr.decode("utf-8", errors="replace").strip() or "git read-tree failed"}
        if to_add:
            ap = subprocess.run(
                [git_bin, "-C", repo_root, "add", "-A", "--"] + to_add,
                cwd=repo_root, env=tmp_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if ap.returncode != 0:
                return {"ok": False, "stderr": ap.stderr.decode("utf-8", errors="replace").strip() or "git add failed"}
        if to_remove:
            rp = subprocess.run(
                [git_bin, "-C", repo_root, "rm", "--cached", "--ignore-unmatch", "-q", "--"] + to_remove,
                cwd=repo_root, env=tmp_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
            )
            if rp.returncode != 0:
                return {"ok": False, "stderr": rp.stderr.decode("utf-8", errors="replace").strip() or "git rm --cached failed"}
        cp = subprocess.run(
            [git_bin, "-C", repo_root, "commit", "-m", msg],
            cwd=repo_root, env=tmp_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20
        )
        if cp.returncode != 0:
            return {"ok": False, "stderr": cp.stderr.decode("utf-8", errors="replace").strip() or cp.stdout.decode("utf-8", errors="replace").strip() or "git commit failed"}
    finally:
        try:
            os.unlink(tmp_idx)
        except OSError:
            pass

    subprocess.run(
        [git_bin, "-C", repo_root, "reset", "-q", "HEAD", "--"] + paths,
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10
    )
    head_oid = _resolve_oid_py(git_bin, repo_root, "HEAD")
    return {"ok": True, **({"commit": head_oid} if head_oid else {})}


def op_git_ignore_read(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"isGitRepo": False, "gitignore": {"exists": False, "text": ""}, "local": {"exists": False, "text": ""}, "overleaf": {"exists": False, "text": ""}, "trackedFiles": [], "untrackedFiles": [], "uncommittedFiles": []}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    tp = subprocess.run([git_bin, "-C", real_ws, "rev-parse", "--show-toplevel"], cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
    gp = subprocess.run([git_bin, "-C", real_ws, "rev-parse", "--git-dir"], cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
    if tp.returncode != 0 or gp.returncode != 0:
        return {"isGitRepo": False, "gitignore": {"exists": False, "text": ""}, "local": {"exists": False, "text": ""}, "overleaf": {"exists": False, "text": ""}, "trackedFiles": [], "untrackedFiles": [], "uncommittedFiles": []}
    repo_root = os.path.realpath(tp.stdout.decode("utf-8", errors="replace").strip())
    raw_gd = gp.stdout.decode("utf-8", errors="replace").strip()
    git_dir = raw_gd if os.path.isabs(raw_gd) else os.path.normpath(os.path.join(real_ws, raw_gd))

    def _read_opt(p):
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as fh:
                return {"exists": True, "text": fh.read()}
        except OSError:
            return {"exists": False, "text": ""}

    def _ls_z(args):
        p = subprocess.run([git_bin, "-C", repo_root] + args, cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
        if p.returncode != 0:
            return []
        return [t for t in p.stdout.decode("utf-8", errors="replace").split("\x00") if t]

    sp = subprocess.run([git_bin, "-C", repo_root, "status", "--porcelain=v1", "-z", "-uall"], cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
    uncommitted = [e["rel"] for e in _parse_porcelain_status_z(sp.stdout)] if sp.returncode == 0 else []
    extra_dirs = []
    try:
        for ent in os.scandir(repo_root):
            if ent.is_dir(follow_symlinks=False) and ent.name != ".git":
                extra_dirs.append(f"{ent.name}/")
    except OSError:
        pass
    return {
        "isGitRepo": True,
        "gitignore": _read_opt(os.path.join(repo_root, ".gitignore")),
        "local": _read_opt(os.path.join(git_dir, "info", "exclude")),
        "overleaf": _read_opt(os.path.join(repo_root, ".overleafignore")),
        "trackedFiles": _ls_z(["ls-files", "-z"]),
        "untrackedFiles": _ls_z(["ls-files", "--others", "--exclude-standard", "-z"]),
        "uncommittedFiles": uncommitted,
        "extraDirs": extra_dirs,
    }


def op_git_ignore_write(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "stderr": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    tp = subprocess.run([git_bin, "-C", real_ws, "rev-parse", "--show-toplevel"], cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
    gp = subprocess.run([git_bin, "-C", real_ws, "rev-parse", "--git-dir"], cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
    if tp.returncode != 0 or gp.returncode != 0:
        return {"ok": False, "stderr": "Not a Git repository."}
    repo_root = os.path.realpath(tp.stdout.decode("utf-8", errors="replace").strip())
    raw_gd = gp.stdout.decode("utf-8", errors="replace").strip()
    git_dir = raw_gd if os.path.isabs(raw_gd) else os.path.normpath(os.path.join(real_ws, raw_gd))
    scope = req.get("scope")
    text = str(req.get("text") or "")
    if scope == "local":
        info_dir = os.path.join(git_dir, "info")
        if os.path.islink(git_dir) or os.path.islink(info_dir):
            return {"ok": False, "stderr": "Refusing to write through symlink git info directory"}
        os.makedirs(info_dir, exist_ok=True)
        excl_target = os.path.join(info_dir, "exclude")
        if os.path.islink(excl_target):
            return {"ok": False, "stderr": "Refusing to write through symlink info/exclude"}
        _atomic_write_text(excl_target, text)
        return {"ok": True}
    fname = ".overleafignore" if scope == "overleaf" else ".gitignore"
    target = os.path.join(repo_root, fname)
    if os.path.islink(target):
        return {"ok": False, "stderr": f"Refusing to write through symlink {fname}"}
    if scope == "overleaf" and not text.strip():
        try:
            os.unlink(target)
        except OSError:
            pass
        return {"ok": True}
    tmp_p = f"{target}.lumen-{os.getpid()}.tmp"
    with open(tmp_p, "wb") as fh:
        fh.write(text.encode("utf-8"))
    os.replace(tmp_p, target)
    return {"ok": True}


def op_git_untrack_paths(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "stderr": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    repo_root = _resolve_repo_root_py(git_bin, real_ws)
    paths = [_safe_repo_rel(str(p).rstrip("/")) for p in (req.get("paths") or [])]
    paths = list(dict.fromkeys(paths))
    if not paths:
        return {"ok": False, "stderr": "No paths specified."}
    p = subprocess.run(
        [git_bin, "-C", repo_root, "rm", "--cached", "--ignore-unmatch", "-r", "--"] + paths,
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
    )
    return {"ok": p.returncode == 0, "stderr": p.stderr.decode("utf-8", errors="replace").strip()}


def _parse_numstat_z(raw_bytes):
    tokens = raw_bytes.decode("utf-8", errors="replace").split("\x00")
    rows = []
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if not tok:
            i += 1
            continue
        parts = tok.split("\t", 2)
        if len(parts) < 3:
            i += 1
            continue
        added_s, deleted_s, path_s = parts[0], parts[1], parts[2]
        if path_s == "":
            # Rename record under -M -z: <added>\t<deleted>\t\0<old>\0<new>\0
            if i + 2 >= len(tokens):
                break
            rel = tokens[i + 2]
            i += 3
        else:
            rel = path_s
            i += 1
        if not rel:
            continue
        is_bin = added_s == "-" or deleted_s == "-"
        rows.append({
            "rel": rel,
            "added": 0 if is_bin else int(added_s),
            "deleted": 0 if is_bin else int(deleted_s),
            "binary": is_bin,
        })
    return rows


def op_git_diff_stat(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    base = validate_git_rev(req.get("base") or "HEAD")
    target = validate_git_rev(req.get("target") or "WORKTREE")
    file_rel = req.get("file")
    if file_rel:
        resolve_contained(real_ws, file_rel, allow_empty=False, allow_missing=True)
    git_bin = probe_tools()["tools"].get("git") or "git"

    rev_args = [base] if target == "WORKTREE" else [base, target]
    tail = ["--", file_rel.replace("\\", "/")] if file_rel else []

    ns_p = subprocess.run(
        [git_bin, "-c", "core.quotepath=false", "-C", real_ws, "diff", "--numstat", "-M", "-z", *rev_args, *tail],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30
    )
    numstat = _parse_numstat_z(ns_p.stdout)

    w_p = subprocess.run(
        [git_bin, "-c", "core.quotepath=false", "-C", real_ws, "diff", "-w", "--numstat", "-M", "-z", *rev_args, *tail],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30
    )
    w_map = {row["rel"]: row["added"] + row["deleted"] for row in _parse_numstat_z(w_p.stdout) if not row["binary"]}
    eol = []
    for item in numstat:
        if item["binary"]:
            continue
        total_churn = item["added"] + item["deleted"]
        non_ws = w_map.get(item["rel"], total_churn)
        ws_only = max(0, total_churn - non_ws)
        eol.append({"rel": item["rel"], "ratio": (ws_only / total_churn) if total_churn > 0 else 0.0})

    out = {"ok": True, "numstat": numstat, "eol": eol}
    if req.get("unified0"):
        u0_p = subprocess.run(
            [git_bin, "-c", "core.quotepath=false", "-C", real_ws, "diff", "--no-color", "-U0", *rev_args, *tail],
            cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30
        )
        out["hunks"] = parse_unified_diff(u0_p.stdout.decode("utf-8", errors="replace"))
    return out


def op_git_show_file(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    rev = validate_git_rev(req.get("rev") or "HEAD")
    rel = req.get("rel")
    if not is_safe_rel(rel, allow_empty=False):
        raise PathTraversalError("path_traversal_rejected")
    rel_clean = rel.replace("\\", "/")
    resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=True)
    max_bytes = int(req.get("maxBytes") or MAX_TEX_BYTES)
    git_bin = probe_tools()["tools"].get("git") or "git"

    proc = subprocess.run(
        [git_bin, "-C", real_ws, "show", f"{rev}:{rel_clean}"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
    )
    if proc.returncode != 0:
        return {"ok": True, "found": False, "text": "", "sha256": ""}
    raw = proc.stdout
    if len(raw) > max_bytes:
        return {"ok": False, "error": "file_too_large"}
    if b"\x00" in raw:
        return {"ok": False, "error": "binary_file_rejected"}
    return {
        "ok": True,
        "found": True,
        "text": raw.decode("utf-8", errors="replace"),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def op_git_count_lines_batch(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    rev = validate_git_rev(req.get("rev") or "HEAD")
    rels = req.get("rels") or []
    max_bytes = int(req.get("maxBytes") or MAX_TEX_BYTES)
    validated = []
    for rel in rels[:500]:
        if not isinstance(rel, str) or not is_safe_rel(rel, allow_empty=False):
            continue
        rel_clean = rel.replace("\\", "/")
        resolve_contained(real_ws, rel_clean, allow_empty=False, allow_missing=True)
        validated.append((rel, f"{rev}:{rel_clean}"))
    if not validated:
        return {"ok": True, "counts": {}}
    git_bin = probe_tools()["tools"].get("git") or "git"
    stdin_bytes = ("\n".join(q for _, q in validated) + "\n").encode("utf-8")
    proc = subprocess.run(
        [git_bin, "-C", real_ws, "cat-file", "--batch"],
        cwd=real_ws,
        input=stdin_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=20,
    )
    if proc.returncode != 0:
        return {"ok": False, "error": proc.stderr.decode("utf-8", errors="replace").strip() or "git_cat_file_failed"}
    buf = proc.stdout
    counts = {}
    pos = 0
    n = len(buf)
    for orig_rel, _ in validated:
        if pos >= n:
            break
        nl = buf.find(b"\n", pos)
        if nl == -1:
            break
        header = buf[pos:nl].decode("utf-8", errors="replace")
        pos = nl + 1
        if header.endswith(" missing") or header.endswith(" ambiguous"):
            continue
        parts = header.split(" ", 2)
        if len(parts) < 3:
            break
        obj_type = parts[1]
        try:
            size = int(parts[2])
        except ValueError:
            break
        if size < 0 or pos + size > n:
            break
        content = buf[pos : pos + size]
        pos += size
        if pos < n and buf[pos : pos + 1] == b"\n":
            pos += 1
        if obj_type == "blob" and size <= max_bytes and b"\x00" not in content:
            counts[orig_rel] = max(1, len(re.split(r"\r?\n", content.decode("utf-8", errors="replace"))))
    return {"ok": True, "counts": counts}


def op_git_fetch_commit(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    remote = validate_remote_name(req.get("remote"))
    oid = req.get("oid")
    if not isinstance(oid, str) or not SAFE_OID_RE.match(oid):
        raise ValueError("invalid_oid")
    git_bin = probe_tools()["tools"].get("git") or "git"
    res = run_git_sync_cmd(git_bin, real_ws, ["fetch", "--", remote, oid], timeout_s=30)
    return {"ok": res["code"] == 0, "stderr": res["stderr"]}


def op_review_tree_read(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    max_files = min(MAX_REVIEW_FILES, int(req.get("maxFiles") or MAX_REVIEW_FILES))
    max_bytes = min(MAX_REVIEW_TREE_BYTES, int(req.get("maxBytes") or MAX_REVIEW_TREE_BYTES))

    legacy = None
    legacy_path = os.path.join(real_ws, ".lumen-review.json")
    if os.path.isfile(legacy_path) and not os.path.islink(legacy_path) and is_contained_dir_entry(real_ws, legacy_path):
        try:
            with open(legacy_path, "rb") as f:
                raw = f.read(MAX_TEX_BYTES + 1)
            if len(raw) <= MAX_TEX_BYTES:
                legacy = {"text": raw.decode("utf-8", errors="replace"), "sha256": hashlib.sha256(raw).hexdigest()}
        except OSError:
            pass

    rev_dir = os.path.join(real_ws, ".lumen-review")
    files = []
    manifest = None
    total_bytes = 0
    if os.path.isdir(rev_dir) and not os.path.islink(rev_dir) and is_contained_dir_entry(real_ws, rev_dir):
        for dirpath, dirnames, filenames in os.walk(rev_dir, followlinks=False):
            dirnames.sort()
            filenames.sort()
            for fname in filenames:
                if not fname.endswith(".json"):
                    continue
                full = os.path.join(dirpath, fname)
                if os.path.islink(full) or not is_contained_dir_entry(real_ws, full):
                    continue
                try:
                    st = os.stat(full)
                    if st.st_size > MAX_REVIEW_RECORD_BYTES:
                        continue
                    total_bytes += st.st_size
                    if len(files) >= max_files or total_bytes > max_bytes:
                        return {"ok": False, "error": "too_large"}
                    with open(full, "rb") as f:
                        raw = f.read()
                except OSError:
                    continue
                rel = os.path.relpath(full, real_ws).replace(os.sep, "/")
                text = raw.decode("utf-8", errors="replace")
                sha = hashlib.sha256(raw).hexdigest()
                if rel == ".lumen-review/manifest.json":
                    manifest = text
                files.append({"rel": rel, "text": text, "sha256": sha, "mtimeMs": st.st_mtime * 1000.0})

    return {
        "ok": True,
        "legacy": legacy,
        "manifest": manifest,
        "files": files,
        "digest": compute_review_digest(real_ws),
    }


def _atomic_write_text(target, text):
    raw = text.encode("utf-8")
    if len(raw) > MAX_REVIEW_RECORD_BYTES:
        raise ValueError("record_too_large")
    if b"\x00" in raw:
        raise ValueError("binary_rejected")
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    tmp_path = os.path.join(parent, f".{os.path.basename(target)}.tmp.{os.getpid()}")
    try:
        with open(tmp_path, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _assert_no_symlink_review_segments(real_ws, rel):
    cur = real_ws
    parts = [p for p in rel.split("/") if p]
    for i, part in enumerate(parts):
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            raise PathTraversalError("path_traversal_rejected")
        if i < len(parts) - 1 and os.path.exists(cur) and not os.path.isdir(cur):
            raise PathTraversalError("path_traversal_rejected")
    return cur


def op_review_tree_write(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    writes = req.get("writes") or []
    deletes = req.get("deletes") or []
    expect = req.get("expect") or {}

    for w in writes:
        rel = w.get("rel")
        text = w.get("text")
        if not isinstance(rel, str) or not REVIEW_WRITE_REL_RE.match(rel) or not isinstance(text, str):
            raise PathTraversalError("invalid_review_rel")
        raw = text.encode("utf-8")
        if len(raw) > MAX_REVIEW_RECORD_BYTES:
            return {"ok": False, "error": "too_large"}
        if b"\x00" in raw:
            return {"ok": False, "error": "binary_file_rejected"}
    for rel in deletes:
        if not isinstance(rel, str) or not REVIEW_WRITE_REL_RE.match(rel):
            raise PathTraversalError("invalid_review_rel")

    ws_lock_key = hashlib.sha256(real_ws.encode("utf-8")).hexdigest()[:16]
    review_lock_path = os.path.expanduser(f"~/.cache/lumen-tex/remote-locks/review-{ws_lock_key}.lock")
    os.makedirs(os.path.dirname(review_lock_path), exist_ok=True)
    lock_fd = os.open(review_lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        return _op_review_tree_write_locked(real_ws, writes, deletes, expect)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lock_fd)


def _op_review_tree_write_locked(real_ws, writes, deletes, expect):
    # Enforce projected tree caps (accounting for deletes and replacements)
    projected = {}
    rev_dir = os.path.join(real_ws, ".lumen-review")
    if os.path.isdir(rev_dir) and not os.path.islink(rev_dir) and is_contained_dir_entry(real_ws, rev_dir):
        for dirpath, _, filenames in os.walk(rev_dir, followlinks=False):
            for fname in filenames:
                if fname.endswith(".json"):
                    full = os.path.join(dirpath, fname)
                    if os.path.islink(full):
                        continue
                    rel_item = os.path.relpath(full, real_ws).replace(os.sep, "/")
                    try:
                        projected[rel_item] = os.path.getsize(full)
                    except OSError:
                        pass
    for rel in deletes:
        projected.pop(rel, None)
    for w in writes:
        projected[w["rel"]] = len(w["text"].encode("utf-8"))
    if len(projected) > MAX_REVIEW_FILES or sum(projected.values()) > MAX_REVIEW_TREE_BYTES:
        return {"ok": False, "error": "too_large"}

    conflicts = []
    latest_mtime = time.time() * 1000.0
    resolved_writes = []
    resolved_deletes = []

    for w in writes:
        rel = w["rel"]
        _assert_no_symlink_review_segments(real_ws, rel)
        target = resolve_contained(real_ws, rel, allow_empty=False, allow_missing=True)
        if rel in expect:
            expected_sha = expect[rel]
            cur_sha = ""
            if os.path.isfile(target):
                try:
                    with open(target, "rb") as f:
                        cur_sha = hashlib.sha256(f.read()).hexdigest()
                except OSError:
                    cur_sha = ""
            if (expected_sha or "") != cur_sha:
                conflicts.append(rel)
        resolved_writes.append((target, w["text"]))

    for rel in deletes:
        _assert_no_symlink_review_segments(real_ws, rel)
        target = resolve_contained(real_ws, rel, allow_empty=False, allow_missing=True)
        if rel in expect:
            expected_sha = expect[rel]
            cur_sha = ""
            if os.path.isfile(target):
                try:
                    with open(target, "rb") as f:
                        cur_sha = hashlib.sha256(f.read()).hexdigest()
                except OSError:
                    cur_sha = ""
            if (expected_sha or "") != cur_sha:
                conflicts.append(rel)
        resolved_deletes.append(target)

    if conflicts:
        return {"ok": False, "mtimeMs": latest_mtime, "conflicts": conflicts}

    for target, text in resolved_writes:
        _atomic_write_text(target, text)
        try:
            latest_mtime = max(latest_mtime, os.stat(target).st_mtime * 1000.0)
        except OSError:
            pass

    for target in resolved_deletes:
        try:
            if os.path.isfile(target):
                os.unlink(target)
        except OSError:
            pass

    return {"ok": True, "mtimeMs": latest_mtime, "conflicts": []}


def _safe_review_id_py(raw_id):
    if isinstance(raw_id, str) and SAFE_ID_RE.match(raw_id):
        return raw_id, None
    h = hashlib.sha256(str(raw_id).encode("utf-8")).hexdigest()[:24]
    return f"l_{h}", str(raw_id)


REVIEW_V2_KEY_ORDER = [
    "schema",
    "kind",
    "createdBy",
    "migratedFrom",
    "id",
    "threadId",
    "anchor",
    "file",
    "line",
    "startCol",
    "endCol",
    "anchorText",
    "beforeText",
    "afterText",
    "originalText",
    "baseCommit",
    "proposedText",
    "author",
    "rationale",
    "source",
    "status",
    "value",
    "at",
    "by",
    "root",
    "text",
    "track",
    "groupId",
    "orphaned",
    "agent",
    "label",
    "createdAt",
    "editedAt",
    "deleted",
    "home",
    "host",
    "owner",
    "repo",
    "pr",
    "threadNodeId",
    "rootCommentId",
    "url",
    "outdated",
    "mapping",
    "externalId",
    "external",
    "readOnly",
    "legacyId",
    "sha256",
    "items",
]
_REVIEW_V2_KEY_RANK = {k: i for i, k in enumerate(REVIEW_V2_KEY_ORDER)}


def _sort_v2_obj(val):
    if isinstance(val, list):
        return [_sort_v2_obj(x) for x in val]
    if not isinstance(val, dict):
        return val
    keys = [k for k in val.keys() if val[k] is not None or k in ("deleted", "home", "editedAt", "legacyId", "migratedFrom")]
    keys.sort(key=lambda k: (0, _REVIEW_V2_KEY_RANK[k]) if k in _REVIEW_V2_KEY_RANK else (1, k))
    return {k: _sort_v2_obj(val[k]) for k in keys}


def _serialize_v2(record):
    return json.dumps(_sort_v2_obj(record), indent=2, ensure_ascii=False) + "\n"


def op_review_migrate(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    dry_run = bool(req.get("dryRun", False))
    ws_lock_key = hashlib.sha256(real_ws.encode("utf-8")).hexdigest()[:16]
    review_lock_path = os.path.expanduser(f"~/.cache/lumen-tex/remote-locks/review-{ws_lock_key}.lock")
    os.makedirs(os.path.dirname(review_lock_path), exist_ok=True)
    lock_fd = os.open(review_lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        return _op_review_migrate_locked(real_ws, dry_run)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lock_fd)


def _op_review_migrate_locked(real_ws, dry_run):
    legacy_path = os.path.join(real_ws, ".lumen-review.json")
    rev_dir = os.path.join(real_ws, ".lumen-review")

    if not os.path.lexists(legacy_path):
        return {"ok": True, "dryRun": dry_run, "from": "none", "threads": 0, "replies": 0, "suggestions": 0, "backup": None}
    if not is_contained_dir_entry(real_ws, legacy_path):
        raise PathTraversalError("path_traversal_rejected")
    if not os.path.isfile(legacy_path):
        return {"ok": True, "dryRun": dry_run, "from": "none", "threads": 0, "replies": 0, "suggestions": 0, "backup": None}

    with open(legacy_path, "rb") as f:
        raw_bytes = f.read(MAX_TEX_BYTES + 1)
    if len(raw_bytes) > MAX_TEX_BYTES:
        return {"ok": False, "error": "too_large"}
    legacy_sha = hashlib.sha256(raw_bytes).hexdigest()
    try:
        data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
    except Exception:
        data = {}

    threads_raw = data.get("threads") if isinstance(data, dict) and isinstance(data.get("threads"), list) else []
    suggs_raw = data.get("suggestions") if isinstance(data, dict) and isinstance(data.get("suggestions"), list) else []

    files_to_write = {}
    t_count = 0
    r_count = 0
    s_count = 0
    now_ms = int(time.time() * 1000)

    for t in threads_raw:
        if not isinstance(t, dict) or not isinstance(t.get("id"), str) or not isinstance(t.get("anchor"), dict):
            continue
        tid, legacy_tid = _safe_review_id_py(t["id"])
        msgs = t.get("messages") if isinstance(t.get("messages"), list) else []
        root_raw = msgs[0] if msgs and isinstance(msgs[0], dict) else {"id": f"r_{tid}", "author": "Author", "text": "", "createdAt": now_ms}
        root_id, _ = _safe_review_id_py(root_raw.get("id") or f"r_{tid}")
        root_rec = {
            "id": root_id,
            "author": root_raw.get("author") or "Author",
            "text": root_raw.get("text") or "",
            "createdAt": int(root_raw.get("createdAt") or now_ms),
        }
        if isinstance(root_raw.get("external"), dict):
            root_rec["external"] = root_raw["external"]
        if isinstance(root_raw.get("agent"), dict):
            root_rec["agent"] = root_raw["agent"]
        updated_at = int(t.get("updatedAt") or t.get("createdAt") or now_ms)
        status_val = t.get("status") if t.get("status") in ("open", "resolved", "drifted") else "open"
        src = t.get("source") if isinstance(t.get("source"), str) and t.get("source") != "github" else "local"
        rec = {
            "schema": 2,
            "kind": "thread",
            "id": tid,
            "anchor": t["anchor"],
            "source": src,
            "status": {"value": status_val, "at": updated_at, "by": "migrated"},
            "root": root_rec,
            "createdAt": int(t.get("createdAt") or now_ms),
            "deleted": None,
            "home": None,
            "legacyId": legacy_tid,
        }
        if isinstance(t.get("externalId"), str) and t.get("externalId"):
            rec["externalId"] = t["externalId"]
        if isinstance(t.get("external"), dict):
            rec["external"] = t["external"]
        if t.get("readOnly") is True:
            rec["readOnly"] = True
        files_to_write[f"threads/{tid}.json"] = _serialize_v2(rec)
        t_count += 1
        for m in msgs[1:]:
            if not isinstance(m, dict) or not isinstance(m.get("text"), str):
                continue
            mid, _ = _safe_review_id_py(m.get("id") or hashlib.sha256(str(r_count).encode()).hexdigest()[:12])
            rrec = {
                "schema": 2,
                "kind": "reply",
                "id": mid,
                "threadId": tid,
                "author": m.get("author") or "Author",
                "text": m["text"],
                "createdAt": int(m.get("createdAt") or now_ms),
                "editedAt": None,
                "deleted": None,
            }
            if isinstance(m.get("external"), dict):
                rrec["external"] = m["external"]
            if isinstance(m.get("agent"), dict):
                rrec["agent"] = m["agent"]
            files_to_write[f"replies/{tid}/{mid}.json"] = _serialize_v2(rrec)
            r_count += 1

    for s in suggs_raw:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str) or not isinstance(s.get("anchor"), dict) or not isinstance(s.get("proposedText"), str):
            continue
        sid, legacy_sid = _safe_review_id_py(s["id"])
        updated_at = int(s.get("updatedAt") or s.get("createdAt") or now_ms)
        status_val = s.get("status") if s.get("status") in ("pending", "accepted", "rejected", "drifted") else "pending"
        src = s.get("source") if isinstance(s.get("source"), str) and s.get("source") != "github" else "local"
        srec = {
            "schema": 2,
            "kind": "suggestion",
            "id": sid,
            "anchor": s["anchor"],
            "proposedText": s["proposedText"],
            "author": s.get("author") or "Author",
            "source": src,
            "status": {"value": status_val, "at": updated_at, "by": "migrated"},
            "createdAt": int(s.get("createdAt") or now_ms),
            "deleted": None,
            "home": None,
            "legacyId": legacy_sid,
        }
        if isinstance(s.get("rationale"), str) and s.get("rationale"):
            srec["rationale"] = s["rationale"]
        if isinstance(s.get("track"), dict):
            srec["track"] = s["track"]
        if isinstance(s.get("agent"), dict):
            srec["agent"] = s["agent"]
        if isinstance(s.get("threadId"), str) and s.get("threadId"):
            srec["threadId"] = s.get("threadId")
        if isinstance(s.get("external"), dict):
            srec["external"] = s["external"]
        if s.get("readOnly") is True:
            srec["readOnly"] = True
        files_to_write[f"suggestions/{sid}.json"] = _serialize_v2(srec)
        s_count += 1

    if dry_run:
        return {
            "ok": True,
            "dryRun": True,
            "from": "legacy",
            "threads": t_count,
            "replies": r_count,
            "suggestions": s_count,
            "backup": None,
        }

    manifest = {
        "schema": 2,
        "createdBy": "lumen-tex/0.2.0",
        "migratedFrom": {"sha256": legacy_sha, "items": t_count + s_count, "at": now_ms},
    }
    files_to_write["manifest.json"] = _serialize_v2(manifest)

    tmp_dir = tempfile.mkdtemp(prefix=".lumen-review.tmp-", dir=real_ws)
    try:
        for rel_sub, content in files_to_write.items():
            dst = os.path.join(tmp_dir, rel_sub)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, "wb") as f:
                f.write(content.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
        if os.path.exists(rev_dir):
            return {"ok": False, "error": "v2_already_exists"}
        os.rename(tmp_dir, rev_dir)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    backup_name = f".lumen-review.json.migrated-{now_ms}"
    backup_path = os.path.join(real_ws, backup_name)
    os.rename(legacy_path, backup_path)
    return {
        "ok": True,
        "dryRun": False,
        "from": "legacy",
        "threads": t_count,
        "replies": r_count,
        "suggestions": s_count,
        "backup": backup_name,
    }


def op_git_info_exclude(req):
    ws = req.get("workspaceRoot")
    action = req.get("action")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    if action not in ("add", "remove"):
        return {"ok": False, "error": "invalid_action"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"

    gd = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--git-common-dir", "--git-path", "info/exclude"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8
    )
    if gd.returncode != 0:
        return {"ok": False, "error": "not_git_repo"}
    lines = gd.stdout.decode("utf-8", errors="replace").splitlines()
    if len(lines) < 2:
        return {"ok": False, "error": "invalid_git_path"}
    common_dir = lines[0].strip()
    excl_raw = lines[1].strip()
    common_abs = os.path.realpath(common_dir if os.path.isabs(common_dir) else os.path.join(real_ws, common_dir))
    excl_abs = os.path.realpath(excl_raw if os.path.isabs(excl_raw) else os.path.join(real_ws, excl_raw))
    expected_abs = os.path.normpath(os.path.join(common_abs, "info", "exclude"))
    if excl_abs != expected_abs:
        raise PathTraversalError("exclude_path_mismatch")

    os.makedirs(os.path.dirname(excl_abs), exist_ok=True)
    existing = ""
    if os.path.isfile(excl_abs):
        with open(excl_abs, "r", encoding="utf-8", errors="replace") as f:
            existing = f.read()

    kept = []
    in_lumen_block = False
    for ln in existing.splitlines():
        trimmed = ln.strip()
        if trimmed == "# lumen-tex:begin":
            in_lumen_block = True
            continue
        if trimmed == "# lumen-tex:end":
            in_lumen_block = False
            continue
        if in_lumen_block or "# lumen-tex" in ln:
            continue
        kept.append(ln)
    while kept and kept[-1] == "":
        kept.pop()
    if action == "add":
        kept.extend(["# lumen-tex:begin", "/.lumen-review/", "/.lumen-review.json", "# lumen-tex:end"])
    new_text = "\n".join(kept) + ("\n" if kept else "")
    _atomic_write_text(excl_abs, new_text)
    return {"ok": True, "path": excl_abs}


def op_git_commit_paths(req):
    ws = req.get("workspaceRoot")
    msg = req.get("message")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    if not isinstance(msg, str) or not msg.strip() or len(msg) > 200 or "\x00" in msg:
        return {"ok": False, "error": "invalid_commit_message"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"

    ls_p = subprocess.run(
        [git_bin, "-C", real_ws, "ls-files", "--", ".lumen-review", ".lumen-review.json"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
    )
    tracked_set = set(ls_p.stdout.decode("utf-8", errors="replace").splitlines())
    paths = []
    if os.path.exists(os.path.join(real_ws, ".lumen-review")) or any(p == ".lumen-review" or p.startswith(".lumen-review/") for p in tracked_set):
        paths.append(".lumen-review")
    if os.path.exists(os.path.join(real_ws, ".lumen-review.json")) or ".lumen-review.json" in tracked_set:
        paths.append(".lumen-review.json")
    if not paths:
        return {"ok": False, "error": "nothing_to_commit"}

    add_p = subprocess.run(
        [git_bin, "-C", real_ws, "add", "-A", "--", *paths],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
    )
    if add_p.returncode != 0:
        return {"ok": False, "error": redact(add_p.stderr.decode("utf-8", errors="replace"))}

    cm_p = subprocess.run(
        [git_bin, "-C", real_ws, "commit", "--only", "-m", msg, "--", *paths],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20
    )
    if cm_p.returncode != 0:
        err = redact(cm_p.stderr.decode("utf-8", errors="replace") or cm_p.stdout.decode("utf-8", errors="replace"))
        return {"ok": False, "stderr": err}

    hd_p = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "HEAD"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    commit_sha = hd_p.stdout.decode("utf-8", errors="replace").strip() if hd_p.returncode == 0 else None
    return {"ok": True, "commit": commit_sha}


def _parse_gh_http_response(raw_bytes):
    text = raw_bytes[:MAX_GH_BODY_BYTES].decode("utf-8", errors="replace")
    sep = "\r\n\r\n" if "\r\n\r\n" in text else "\n\n"
    idx = text.find(sep)
    if idx == -1:
        return 200, {}, text
    head = text[:idx]
    body = text[idx + len(sep) :]
    lines = head.splitlines()
    status = 200
    if lines:
        sm = re.match(r"^HTTP/\S+\s+(\d{3})", lines[0])
        if sm:
            status = int(sm.group(1))
    headers = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return status, headers, body


def op_gh_exec(req):
    ws = req.get("workspaceRoot")
    action = req.get("action")
    hostname = req.get("hostname") or "github.com"
    if not isinstance(hostname, str) or not SAFE_HOSTNAME_RE.match(hostname) or hostname.startswith("-"):
        return {"ok": False, "error": "invalid_hostname"}

    gh_bin = probe_tools()["tools"].get("gh")
    if not gh_bin:
        return {"ok": False, "error": "gh_not_found"}

    env = dict(os.environ)
    env.update({
        "GH_PROMPT_DISABLED": "1",
        "GH_NO_UPDATE_NOTIFIER": "1",
        "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1",
        "GH_PAGER": "cat",
        "PAGER": "cat",
        "NO_COLOR": "1",
        "CLICOLOR": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GH_SPINNER_DISABLED": "1",
    })
    cwd = os.path.realpath(ws) if (ws and os.path.isdir(ws)) else os.getcwd()

    if action == "auth_status":
        proc = subprocess.run(
            [gh_bin, "auth", "status", "--hostname", hostname],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15
        )
        out = redact(proc.stdout.decode("utf-8", errors="replace") + "\n" + proc.stderr.decode("utf-8", errors="replace"))
        return {"ok": proc.returncode == 0, "status": 200 if proc.returncode == 0 else 401, "headers": {}, "body": out}

    if action == "api":
        method = str(req.get("method") or "GET").upper()
        if method not in ("GET", "POST", "PATCH", "PUT", "DELETE"):
            return {"ok": False, "error": "invalid_method"}
        endpoint = validate_gh_endpoint(req.get("endpoint"))
        args = [gh_bin, "api", "--hostname", hostname, "--include", "-X", method]
        req_headers = req.get("headers") or {}
        if isinstance(req_headers, dict):
            for hk, hv in req_headers.items():
                if hk in ("If-None-Match", "Accept") and isinstance(hv, str) and "\r" not in hv and "\n" not in hv and "\x00" not in hv:
                    args.extend(["-H", f"{hk}: {hv}"])
        fields = req.get("fields") or {}
        if isinstance(fields, dict):
            for fk, fv in fields.items():
                if not isinstance(fk, str) or not re.match(r"^[A-Za-z0-9_.-]+$", fk) or not isinstance(fv, str):
                    return {"ok": False, "error": "invalid_field"}
                args.extend(["-f", f"{fk}={fv}"])
        int_fields = req.get("intFields") or {}
        if isinstance(int_fields, dict):
            for ik, iv in int_fields.items():
                if not isinstance(ik, str) or not re.match(r"^[A-Za-z0-9_.-]+$", ik) or not isinstance(iv, int) or isinstance(iv, bool):
                    return {"ok": False, "error": "invalid_int_field"}
                args.extend(["-F", f"{ik}={iv}"])
        body_json = req.get("bodyJson")
        if body_json is not None:
            if not isinstance(body_json, str):
                return {"ok": False, "error": "invalid_body"}
            args.extend(["--input", "-"])
        args.append(endpoint)
        proc = subprocess.run(
            args,
            cwd=cwd,
            env=env,
            input=body_json.encode("utf-8") if body_json is not None else None,
            stdin=None if body_json is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        status, headers, body = _parse_gh_http_response(proc.stdout)
        if proc.returncode != 0 and status == 200:
            status = 500
        return {
            "ok": proc.returncode == 0 and status < 400,
            "status": status,
            "headers": headers,
            "body": redact(body),
            "stderr": redact(proc.stderr.decode("utf-8", errors="replace")),
        }

    return {"ok": False, "error": "invalid_gh_action"}


def op_agent_suggestions_read(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    sdir = os.path.join(real_ws, ".lumen", "agent-suggestions")
    if not os.path.isdir(sdir) or os.path.islink(sdir) or not is_contained_dir_entry(real_ws, sdir):
        return {"ok": True, "files": []}

    only_name = req.get("name")
    if only_name is not None:
        if not isinstance(only_name, str) or not SAFE_AGENT_SUGG_NAME_RE.match(only_name):
            raise PathTraversalError("invalid_suggestion_name")
        names = [only_name]
    else:
        names = [n for n in sorted(os.listdir(sdir)) if not n.startswith(".") and SAFE_AGENT_SUGG_NAME_RE.match(n)][:200]

    files = []
    for name in names:
        full = os.path.join(sdir, name)
        if os.path.islink(full) or not os.path.isfile(full) or not is_contained_dir_entry(real_ws, full):
            continue
        try:
            st = os.stat(full)
            if st.st_size > 1024 * 1024:
                continue
            with open(full, "rb") as f:
                raw = f.read()
            files.append({
                "name": name,
                "rel": f".lumen/agent-suggestions/{name}",
                "text": raw.decode("utf-8", errors="replace"),
                "sha256": hashlib.sha256(raw).hexdigest(),
                "mtimeMs": st.st_mtime * 1000.0,
            })
        except OSError:
            continue
    return {"ok": True, "files": files}


def op_agent_suggestions_consume(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    sdir = os.path.join(real_ws, ".lumen", "agent-suggestions")
    names = req.get("names") or []
    mode = req.get("mode") or "delete"
    if mode not in ("delete", "archive"):
        return {"ok": False, "error": "invalid_mode"}
    consumed = []
    for name in names:
        if not isinstance(name, str) or not SAFE_AGENT_SUGG_NAME_RE.match(name):
            raise PathTraversalError("invalid_suggestion_name")
        full = resolve_contained(real_ws, f".lumen/agent-suggestions/{name}", allow_empty=False, allow_missing=True)
        if not os.path.isfile(full) or os.path.islink(full):
            continue
        if mode == "archive":
            proc_dir = os.path.join(sdir, ".processed")
            os.makedirs(proc_dir, exist_ok=True)
            os.replace(full, os.path.join(proc_dir, name))
        else:
            os.unlink(full)
        consumed.append(name)
    return {"ok": True, "consumed": consumed}


def op_git_init(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "stderr": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    git_bin = probe_tools()["tools"].get("git") or "git"
    chk = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--is-inside-work-tree"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    if chk.returncode == 0 and chk.stdout.decode("utf-8", errors="replace").strip() == "true":
        return {"ok": True}
    res = subprocess.run(
        [git_bin, "init", "-b", "main"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
    )
    if res.returncode != 0:
        res = subprocess.run(
            [git_bin, "init"],
            cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
        )
        if res.returncode == 0:
            subprocess.run(
                [git_bin, "-C", real_ws, "symbolic-ref", "HEAD", "refs/heads/main"],
                cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5
            )
    stderr = redact(res.stderr.decode("utf-8", errors="replace").strip()) if res.stderr else ""
    return {"ok": res.returncode == 0, **({"stderr": stderr} if stderr else {})}


def op_git_remote_set(req):
    ws = req.get("workspaceRoot")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "stderr": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    remote = validate_remote_name(req.get("remote") or req.get("name"))
    raw_url = str(req.get("url") or req.get("remoteUrl") or req.get("urlOrId") or "").strip()
    if not raw_url or raw_url.startswith("-") or "\x00" in raw_url or re.search(r"\s", raw_url):
        raise ValueError("invalid_remote_url")
    if re.fullmatch(r"[0-9a-f]{24}", raw_url, re.I):
        clean_url = f"https://git.overleaf.com/{raw_url.lower()}"
    else:
        if not raw_url.lower().startswith("https://") or "@" in raw_url:
            raise ValueError("invalid_remote_url")
        parsed = urlparse(raw_url)
        if parsed.scheme.lower() != "https" or parsed.username or parsed.password or not parsed.hostname:
            raise ValueError("invalid_remote_url")
        host = parsed.hostname.lower()
        if host in ("www.overleaf.com", "overleaf.com"):
            m = re.match(r"^/project/([0-9a-f]{24})(?:/.*)?$", parsed.path or "", re.I)
            clean_url = f"https://git.overleaf.com/{m.group(1).lower()}" if m else raw_url
        elif host == "git.overleaf.com":
            m = re.match(r"^/([0-9a-f]{24})(?:\.git)?/?$", parsed.path or "", re.I)
            clean_url = f"https://git.overleaf.com/{m.group(1).lower()}" if m else raw_url
        else:
            clean_url = raw_url
    git_bin = probe_tools()["tools"].get("git") or "git"
    chk = subprocess.run(
        [git_bin, "-C", real_ws, "rev-parse", "--is-inside-work-tree"],
        cwd=real_ws, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5
    )
    if chk.returncode != 0 or chk.stdout.decode("utf-8", errors="replace").strip() != "true":
        return {"ok": False, "stderr": "Not a Git repository."}
    repo_root = _resolve_repo_root_py(git_bin, real_ws)
    list_p = subprocess.run(
        [git_bin, "-C", repo_root, "remote"],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5
    )
    if list_p.returncode != 0:
        return {"ok": False, "remoteUrl": clean_url, "stderr": redact(list_p.stderr.decode("utf-8", errors="replace").strip())}
    existing = [ln.strip() for ln in list_p.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
    sub_cmd = "set-url" if remote in existing else "add"
    res = subprocess.run(
        [git_bin, "-C", repo_root, "remote", sub_cmd, "--", remote, clean_url],
        cwd=repo_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8
    )
    return {
        "ok": res.returncode == 0,
        "remoteUrl": clean_url,
        **({"stderr": redact(res.stderr.decode("utf-8", errors="replace").strip())} if res.stderr else {}),
    }


def op_read_out_bbl(req):
    ws = req.get("workspaceRoot")
    main_tex_rel = req.get("mainTexRel") or req.get("rootRel")
    if not ws or not os.path.isdir(ws):
        return {"ok": False, "error": "workspace_not_found"}
    real_ws = os.path.realpath(ws)
    main_path = resolve_contained(real_ws, main_tex_rel, allow_empty=False, allow_missing=True)
    main_dir = os.path.dirname(main_path)
    main_base = os.path.splitext(os.path.basename(main_path))[0]
    main_dir_rel = posixpath.normpath(os.path.relpath(main_dir, real_ws).replace(os.sep, "/"))
    host_key = str(req.get("hostKey") or "ssh")
    build_key_src = f"{host_key}\x00{real_ws}/{posixpath.normpath(main_tex_rel.replace(os.sep, '/'))}"
    build_hash = hashlib.sha256(build_key_src.encode("utf-8")).hexdigest()[:16]
    cache_base = os.path.expanduser(f"~/.cache/lumen-tex/remote-builds/{build_hash}")
    default_out = os.path.join(cache_base, "out")
    out_dir_rel = req.get("outDirRel")
    if out_dir_rel is not None:
        out_dir = _resolve_out_dir_from_rel(real_ws, main_dir_rel, out_dir_rel, default_out)
    elif isinstance(req.get("outDir"), str) and req.get("outDir").strip():
        raw_out = req.get("outDir").strip()
        if raw_out.startswith("/") or raw_out.startswith("~"):
            exp_out = os.path.realpath(os.path.expanduser(raw_out))
            cache_builds_root = os.path.realpath(os.path.expanduser("~/.cache/lumen-tex/remote-builds"))
            if is_contained_dir_entry(cache_builds_root, exp_out) or is_contained_dir_entry(real_ws, exp_out):
                out_dir = exp_out
            else:
                raise PathTraversalError("path_traversal_rejected")
        else:
            out_dir = _resolve_out_dir_from_rel(real_ws, main_dir_rel, raw_out, default_out)
    else:
        out_dir = default_out
    bbl_path = os.path.join(out_dir, f"{main_base}.bbl")
    if not os.path.isfile(bbl_path) or os.path.islink(bbl_path):
        return {"ok": True, "found": False}
    real_bbl = os.path.realpath(bbl_path)
    if not inside_dir(real_bbl, os.path.realpath(out_dir)):
        raise PathTraversalError("path_traversal_rejected")
    try:
        st = os.stat(real_bbl)
        if st.st_size > MAX_TEX_BYTES:
            return {"ok": False, "error": "file_too_large"}
        with open(real_bbl, "rb") as f:
            raw = f.read()
        if b"\x00" in raw:
            return {"ok": False, "error": "binary_file_rejected"}
        return {"ok": True, "found": True, "text": raw.decode("utf-8", errors="replace"), "mtimeMs": st.st_mtime * 1000.0}
    except OSError:
        return {"ok": True, "found": False}


OPS = {
    "ping": op_ping,
    "probe_tools": op_ping,
    "locate": op_locate,
    "list_tex": op_list_tex,
    "read_tex": op_read_tex,
    "stat_inputs": op_stat_inputs,
    "resolve_root": op_resolve_root,
    "choose_engine": op_choose_engine,
    "compile": op_compile,
    "invalidate_preamble": op_invalidate_preamble,
    "upload_pdf": op_upload_pdf,
    "scan_project": op_scan_project,
    "list_files": op_list_files,
    "read_file": op_read_file,
    "read_files": op_read_files,
    "write_file": op_write_file,
    "create_folder": op_create_folder,
    "create_file": op_create_file,
    "move_entry": op_move_entry,
    "delete_entry": op_delete_entry,
    "stat_binary": op_stat_binary,
    "read_binary": op_read_binary,
    "write_binary": op_write_binary,
    "render_picture": op_render_picture,
    "git_log": op_git_log,
    "git_diff": op_git_diff,
    "git_latexdiff": op_git_latexdiff,
    "collab_probe": op_collab_probe,
    "git_sync": op_git_sync,
    "git_merge_state": op_git_merge_state,
    "git_resolve_merge": op_git_resolve_merge,
    "git_working_changes": op_git_working_changes,
    "git_commit_files": op_git_commit_files,
    "git_ignore_read": op_git_ignore_read,
    "git_ignore_write": op_git_ignore_write,
    "git_untrack_paths": op_git_untrack_paths,
    "git_diff_stat": op_git_diff_stat,
    "git_show_file": op_git_show_file,
    "git_count_lines_batch": op_git_count_lines_batch,
    "git_fetch_commit": op_git_fetch_commit,
    "git_init": op_git_init,
    "git_remote_set": op_git_remote_set,
    "read_out_bbl": op_read_out_bbl,
    "review_tree_read": op_review_tree_read,
    "review_tree_write": op_review_tree_write,
    "review_migrate": op_review_migrate,
    "git_info_exclude": op_git_info_exclude,
    "git_commit_paths": op_git_commit_paths,
    "gh_exec": op_gh_exec,
    "agent_suggestions_read": op_agent_suggestions_read,
    "agent_suggestions_consume": op_agent_suggestions_consume,
}

FAST_PERSISTENT_OPS = frozenset({
    "ping",
    "probe_tools",
    "locate",
    "list_tex",
    "read_tex",
    "stat_inputs",
    "resolve_root",
    "choose_engine",
    "scan_project",
    "list_files",
    "read_file",
    "read_files",
    "stat_binary",
    "read_binary",
    "read_out_bbl",
    "collab_probe",
    "git_log",
    "git_diff_stat",
    "git_show_file",
    "git_count_lines_batch",
    "git_working_changes",
    "git_ignore_read",
    "review_tree_read",
    "agent_suggestions_read",
})


def _exec_single_op(req, allowed_ops=None):
    if not isinstance(req, dict):
        return {"ok": False, "error": "invalid_request"}
    op = req.get("op")
    if allowed_ops is not None and op not in allowed_ops:
        return {"ok": False, "error": f"op_not_persistent: {op}"}
    handler = OPS.get(op)
    if not handler:
        return {"ok": False, "error": f"unknown_op: {op}"}
    try:
        return handler(req)
    except PathTraversalError:
        return {"ok": False, "error": "path_traversal_rejected"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def main():
    _install_cancel_watchers()
    try:
        if globals().get("PERSISTENT") is True:
            mux_out = sys.stdout
            sys.stdout = sys.stderr
            try:
                first_req = globals().get("REQ")
                if first_req is not None:
                    mux_id = first_req.pop("__muxId", None) if isinstance(first_req, dict) else None
                    res = _exec_single_op(first_req, FAST_PERSISTENT_OPS)
                    mux_out.write(json.dumps({"__muxId": mux_id, "res": res}) + "\n")
                    mux_out.flush()
                while True:
                    line = sys.stdin.readline()
                    if not line:
                        break
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        next_req = json.loads(s) if s.startswith("{") else json.loads(base64.b64decode(s))
                    except Exception as exc:
                        mux_out.write(json.dumps({"__muxId": None, "res": {"ok": False, "error": f"invalid_json: {exc}"}}) + "\n")
                        mux_out.flush()
                        continue
                    if isinstance(next_req, dict) and next_req.get("__close"):
                        break
                    mux_id = next_req.pop("__muxId", None) if isinstance(next_req, dict) else None
                    res = _exec_single_op(next_req, FAST_PERSISTENT_OPS)
                    mux_out.write(json.dumps({"__muxId": mux_id, "res": res}) + "\n")
                    mux_out.flush()
            finally:
                sys.stdout = mux_out
            return

        req = globals().get("REQ")
        if req is None:
            raw = sys.stdin.read()
            req = json.loads(raw) if raw.strip() else {}
        res = _exec_single_op(req)
        print(json.dumps(res))
        sys.stdout.flush()
    finally:
        _STDIN_STOP_EVENT.set()
        t = _STDIN_THREAD
        if t is not None and t.is_alive():
            t.join(0.5)


if __name__ == "__main__" or "REQ" in globals():
    main()
