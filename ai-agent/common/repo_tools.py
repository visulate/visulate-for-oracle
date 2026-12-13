"""
Shared repository inspection, search, Git status, rename, and safe deletion tools
for Visulate AI agents (app_developer, migration_agent, etc.).

Gives agents live awareness of the active Git workspace — including uncommitted files
created or modified by parallel background jobs or other agents — without ever
auto-committing changes.
"""

from __future__ import annotations

import ast
import asyncio
import json
import logging
import os
import re
import shlex
import shutil
import subprocess
import time
from typing import Any, Dict, List, Optional, Tuple

from common.config import resolve_repo_path
from common.context import progress_callback_var, ui_context_var
from common.file_changes import delete_file_tracked, emit_file_change, write_text_tracked

logger = logging.getLogger(__name__)

SKIP_DIRS = {
    ".git", "node_modules", "vendor", "dist", "build", "__pycache__",
    ".venv", "venv", ".angular", ".pytest_cache", ".mypy_cache", "target",
}

BINARY_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".pdf", ".zip",
    ".tar", ".gz", ".jar", ".war", ".class", ".pyc", ".so", ".dll",
    ".exe", ".bin", ".woff", ".woff2", ".ttf", ".eot", ".db", ".sqlite",
}


def _report(message: str) -> None:
    cb = progress_callback_var.get()
    if cb:
        try:
            cb(message)
        except Exception:
            pass
    logger.info(message)


def _resolve_active_repo(repo: str = "") -> Tuple[str, str]:
    ui_ctx = ui_context_var.get() if ui_context_var else {}
    username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
    repo_name = (repo or "").strip()
    if not repo_name and isinstance(ui_ctx, dict):
        repo_name = str(ui_ctx.get("projectId") or "").strip()
    if not repo_name:
        raise ValueError("No repository specified and no active repository in UI context.")
    repo_dir = resolve_repo_path(repo_name, username)
    if not repo_dir or not os.path.isdir(repo_dir):
        raise ValueError(f"Repository '{repo_name}' not found.")
    return repo_name, os.path.realpath(repo_dir)


def _safe_repo_target(real_repo: str, rel_path: str) -> Tuple[str, str]:
    canonical_repo = os.path.realpath(real_repo)
    clean_rel = str(rel_path or "").replace("\\", "/").lstrip("/")
    parts = [p for p in clean_rel.split("/") if p]
    if not parts or ".." in parts or "." in parts or ".git" in parts:
        raise ValueError(f"Invalid repository path: '{rel_path}'")
    # Reject any symlink component along the path (blocks internal symlinks to .git or outside repo)
    curr = canonical_repo
    for part in parts:
        curr = os.path.join(curr, part)
        if os.path.islink(curr):
            raise ValueError(f"Refusing to operate on symlink: '{rel_path}'")
    joined = os.path.join(canonical_repo, *parts)
    abs_target = os.path.abspath(joined)
    if os.path.commonpath([canonical_repo, abs_target]) != canonical_repo or abs_target == canonical_repo:
        raise ValueError(f"Path escapes repository root: '{rel_path}'")
    # Always resolve realpath (even if target doesn't exist yet) to block symlinked parent directories or .git aliases
    real_target = os.path.realpath(abs_target)
    if os.path.commonpath([canonical_repo, real_target]) != canonical_repo or real_target == canonical_repo:
        raise ValueError(f"Resolved path escapes repository root: '{rel_path}'")
    real_rel_parts = os.path.relpath(real_target, canonical_repo).split(os.sep)
    if ".git" in real_rel_parts:
        raise ValueError(f"Resolved path enters .git metadata: '{rel_path}'")
    return "/".join(parts), abs_target


def _run_git(repo_dir: str, args: List[str], timeout: int = 10) -> Tuple[bool, str]:
    try:
        res = subprocess.run(
            ["git", "-c", "safe.directory=*"] + args,
            cwd=repo_dir,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return res.returncode == 0, res.stdout
    except Exception as err:
        logger.debug(f"git {' '.join(args)} failed in {repo_dir}: {err}")
        return False, ""


def get_repo_workspace_snapshot(repo_name: str, username: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """
    Fast, read-only snapshot of a local repository's current branch, uncommitted working-tree
    changes (modified/added/deleted/untracked), and last 5 commits.
    """
    if not repo_name:
        return None
    try:
        repo_dir = resolve_repo_path(repo_name, username)
        if not repo_dir or not os.path.isdir(repo_dir):
            return None
        real_repo = os.path.realpath(repo_dir)
        is_git = os.path.isdir(os.path.join(real_repo, ".git"))

        branch = ""
        changed_files: List[Dict[str, str]] = []
        recent_commits: List[str] = []

        if is_git:
            ok_b, out_b = _run_git(real_repo, ["rev-parse", "--abbrev-ref", "HEAD"])
            if ok_b:
                branch = out_b.strip()

            ok_s, out_s = _run_git(real_repo, ["status", "--porcelain=v1", "-uall"])
            if ok_s and out_s:
                for line in out_s.splitlines():
                    if len(line) < 4:
                        continue
                    code = line[:2].strip() or "M"
                    path_part = line[3:].strip()
                    if " -> " in path_part:
                        path_part = path_part.split(" -> ", 1)[1].strip()
                    if path_part.startswith('"') and path_part.endswith('"'):
                        path_part = path_part[1:-1]
                    changed_files.append({"status": code, "path": path_part})

            ok_l, out_l = _run_git(real_repo, ["log", "-n", "5", "--oneline"])
            if ok_l and out_l:
                recent_commits = [ln.strip() for ln in out_l.splitlines() if ln.strip()]

        return {
            "repository": repo_name,
            "isGitRepo": is_git,
            "branch": branch,
            "uncommittedCount": len(changed_files),
            "uncommittedFiles": changed_files,
            "recentCommits": recent_commits,
        }
    except Exception as err:
        logger.debug(f"Could not build workspace snapshot for {repo_name}: {err}")
        return None


def format_repo_context_preamble(
    repo_name: Optional[str],
    username: Optional[str] = None,
    max_files: int = 40,
) -> str:
    """
    Formats a compact live Git workspace summary for prompt preamble injection so agents
    immediately see the active branch, recently created/modified uncommitted files
    (including outputs from parallel background tasks), and recent commits.
    """
    if not repo_name:
        return ""
    snap = get_repo_workspace_snapshot(repo_name, username)
    if not snap or not snap.get("isGitRepo"):
        return ""

    lines = [
        f"Active Repository Live Git Context (`{snap['repository']}` on branch `{snap['branch'] or 'HEAD'}`):"
    ]
    uncommitted = snap.get("uncommittedFiles") or []
    if uncommitted:
        shown = uncommitted[:max_files]
        lines.append(
            f"- Uncommitted / Recently Created or Modified Working-Tree Files ({len(uncommitted)} total):"
        )
        for item in shown:
            lines.append(f"  - [{item['status']}] {item['path']}")
        if len(uncommitted) > max_files:
            lines.append(f"  - ... ({len(uncommitted) - max_files} more; call get_repo_status or list_repo_files for full list)")
    else:
        lines.append("- Working tree is clean (no uncommitted changes).")

    commits = snap.get("recentCommits") or []
    if commits:
        lines.append("- Recent Commits:")
        for c in commits[:5]:
            lines.append(f"  - {c}")

    return "\n".join(lines)


async def get_repo_status(repo: str = "") -> str:
    """
    Inspects the current Git branch, all uncommitted/modified/untracked files (including files
    created by parallel tasks or earlier prompts), and recent commits in the repository.
    Defaults to the active repository in UI context when `repo` is empty.
    """
    try:
        repo_name, _ = _resolve_active_repo(repo)
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
        snap = get_repo_workspace_snapshot(repo_name, username)
        if not snap:
            return json.dumps({"error": f"Repository '{repo_name}' not found."})
        return json.dumps(snap, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def list_repo_files(repo: str = "", subdir: str = "", max_files: int = 250) -> str:
    """
    Lists source, config, migration, and documentation files in a local Git repository.
    Defaults to the active repository in UI context when `repo` is empty.
    """
    try:
        repo_name, real_repo = _resolve_active_repo(repo)
        if subdir:
            _, base_dir = _safe_repo_target(real_repo, subdir)
        else:
            base_dir = real_repo
        if not os.path.isdir(base_dir):
            return json.dumps({"error": f"Directory '{subdir}' does not exist in '{repo_name}'."})

        files: List[str] = []
        limit = max(1, min(int(max_files or 250), 1000))
        for root, dirs, fnames in os.walk(base_dir):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            for fn in sorted(fnames):
                files.append(os.path.relpath(os.path.join(root, fn), real_repo).replace("\\", "/"))
                if len(files) >= limit:
                    return json.dumps({"repo": repo_name, "truncated": True, "files": files}, indent=2)
        return json.dumps({"repo": repo_name, "truncated": False, "files": files}, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def read_repo_file(rel_path: str, repo: str = "", start_line: int = 1, end_line: int = 350) -> str:
    """
    Reads a text file from a local Git repository (with optional line range).
    Defaults to the active repository in UI context when `repo` is empty.
    """
    try:
        repo_name, real_repo = _resolve_active_repo(repo)
        clean_rel, full_path = _safe_repo_target(real_repo, rel_path)
        if not os.path.isfile(full_path):
            return json.dumps({"error": f"File '{clean_rel}' not found in '{repo_name}'."})

        with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
            all_lines = fh.readlines()
        s_idx = max(0, int(start_line or 1) - 1)
        e_idx = min(len(all_lines), max(s_idx + 1, int(end_line or 350)))
        return json.dumps({
            "repo": repo_name,
            "path": clean_rel,
            "totalLines": len(all_lines),
            "startLine": s_idx + 1,
            "endLine": e_idx,
            "content": "".join(all_lines[s_idx:e_idx]),
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def search_repo_files(
    query: str,
    repo: str = "",
    subdir: str = "",
    max_matches: int = 60,
) -> str:
    """
    Searches text files in the repository for a case-insensitive substring or regex pattern.
    Useful for finding all references to environment variables, config files, cloud storage
    (e.g. S3/GCS), table names, or redundant files across both code and docs/projects/.
    """
    try:
        if not query or not str(query).strip():
            return json.dumps({"error": "query is required."})
        repo_name, real_repo = _resolve_active_repo(repo)
        if subdir:
            _, base_dir = _safe_repo_target(real_repo, subdir)
        else:
            base_dir = real_repo
        if not os.path.isdir(base_dir):
            return json.dumps({"error": f"Directory '{subdir}' does not exist in '{repo_name}'."})

        try:
            pattern = re.compile(str(query), re.IGNORECASE)
        except re.error:
            pattern = re.compile(re.escape(str(query)), re.IGNORECASE)

        matches: List[Dict[str, Any]] = []
        limit = max(1, min(int(max_matches or 60), 200))
        truncated = False

        for root, dirs, fnames in os.walk(base_dir):
            dirs[:] = sorted(
                d for d in dirs
                if d not in SKIP_DIRS and not os.path.islink(os.path.join(root, d))
            )
            for fn in sorted(fnames):
                ext = os.path.splitext(fn)[1].lower()
                if ext in BINARY_EXTENSIONS:
                    continue
                full = os.path.join(root, fn)
                if os.path.islink(full):
                    continue
                try:
                    real_full = os.path.realpath(full)
                    if os.path.commonpath([real_repo, real_full]) != real_repo:
                        continue
                    if os.path.getsize(real_full) > 512_000:
                        continue
                    with open(real_full, "r", encoding="utf-8", errors="ignore") as fh:
                        for lineno, line in enumerate(fh, start=1):
                            if pattern.search(line):
                                rel = os.path.relpath(full, real_repo).replace("\\", "/")
                                matches.append({
                                    "path": rel,
                                    "line": lineno,
                                    "text": line.rstrip()[:240],
                                })
                                if len(matches) >= limit:
                                    truncated = True
                                    break
                except Exception:
                    continue
                if truncated:
                    break
            if truncated:
                break

        return json.dumps({
            "repo": repo_name,
            "query": query,
            "matchCount": len(matches),
            "truncated": truncated,
            "matches": matches,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def delete_repo_files(
    paths: List[str],
    repo: str = "",
    reason: str = "Removed obsolete/redundant files",
) -> str:
    """
    Safely deletes one or more redundant or obsolete files from the repository working tree
    (uncommitted for human review and diffing; never deletes .git metadata or directories).
    Emits tracked before/after file change events so the user can inspect or revert deletions in the UI.
    """
    try:
        if not paths or not isinstance(paths, list):
            return json.dumps({"error": "paths must be a non-empty list of relative file paths."})
        repo_name, real_repo = _resolve_active_repo(repo)
        deleted: List[str] = []
        missing: List[str] = []
        rejected: List[Dict[str, str]] = []

        for raw_path in paths:
            try:
                clean_rel, full_path = _safe_repo_target(real_repo, raw_path)
                if not os.path.exists(full_path):
                    missing.append(clean_rel)
                    continue
                if os.path.isdir(full_path):
                    rejected.append({"path": clean_rel, "error": "Cannot delete a directory directly; list files instead."})
                    continue
                delete_file_tracked(full_path, repo=repo_name, rel_path=clean_rel)
                deleted.append(clean_rel)
            except Exception as perr:
                rejected.append({"path": str(raw_path), "error": str(perr)})

        if deleted:
            _report(f"Deleted {len(deleted)} file(s) from {repo_name}: {', '.join(deleted)}")
        return json.dumps({
            "repo": repo_name,
            "reason": reason,
            "deletedFiles": deleted,
            "notFound": missing,
            "rejected": rejected,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def rename_repo_file(old_path: str, new_path: str, repo: str = "") -> str:
    """
    Safely renames or moves a file inside the repository working tree (uncommitted).
    Rejects overwriting an existing file or escaping the repository root.
    """
    try:
        repo_name, real_repo = _resolve_active_repo(repo)
        old_rel, old_abs = _safe_repo_target(real_repo, old_path)
        new_rel, new_abs = _safe_repo_target(real_repo, new_path)
        if not os.path.isfile(old_abs):
            return json.dumps({"error": f"Source file '{old_rel}' not found in '{repo_name}'."})
        if os.path.exists(new_abs):
            return json.dumps({"error": f"Destination '{new_rel}' already exists in '{repo_name}'."})

        # Read text preview only if non-binary so we can emit file-change notifications without rewriting bytes/mode
        ext = os.path.splitext(old_abs)[1].lower()
        preview_text = ""
        if ext not in BINARY_EXTENSIONS:
            try:
                with open(old_abs, "rb") as fh:
                    raw_bytes = fh.read()
                if b"\x00" not in raw_bytes:
                    preview_text = raw_bytes.decode("utf-8")
            except (OSError, UnicodeDecodeError):
                preview_text = ""

        os.makedirs(os.path.dirname(new_abs), exist_ok=True)
        shutil.move(old_abs, new_abs)
        emit_file_change(repo=repo_name, rel_path=old_rel, before_content=preview_text, after_content="", action="deleted")
        emit_file_change(repo=repo_name, rel_path=new_rel, before_content="", after_content=preview_text, action="created")
        _report(f"Renamed {old_rel} -> {new_rel} in {repo_name}")
        return json.dumps({
            "repo": repo_name,
            "oldPath": old_rel,
            "newPath": new_rel,
            "success": True,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


# ---------------------------------------------------------------------------
# Deterministic syntax validation, surgical editing, diff self-check,
# and safe verification command runner for coding agents.
# ---------------------------------------------------------------------------

_SQL_EXTS = {".sql", ".pks", ".pkb", ".pls", ".prc", ".fnc", ".trg"}
_JS_CHECK_EXTS = {".js", ".mjs", ".cjs"}
_SH_CHECK_EXTS = {".sh", ".bash"}
_YAML_EXTS = {".yml", ".yaml"}

_SHELL_META_TOKENS = {";", "&&", "||", "|", ">", ">>", "<", "<<", "&"}
_DIRECT_VERIFY_BINARIES = {
    "pytest", "ruff", "flake8", "mypy", "pylint", "black", "isort",
    "eslint", "prettier", "tsc", "jest", "vitest", "mocha", "karma",
    "phpunit", "rspec", "sqlfluff", "shellcheck", "hadolint",
}
_PYTHON_ALLOWED_MODULES = {
    "pytest", "unittest", "py_compile", "compileall", "ruff",
    "flake8", "mypy", "pylint", "json.tool", "doctest",
}
_NPM_ALLOWED_SCRIPTS = {
    "test", "build", "lint", "typecheck", "check", "compile",
    "verify", "format:check", "test:unit", "test:ci",
}
_NPX_ALLOWED_TOOLS = {"tsc", "eslint", "jest", "vitest", "mocha", "ng", "prettier", "playwright"}
_NG_ALLOWED_CMDS = {"test", "build", "lint"}
_GO_ALLOWED_CMDS = {"test", "vet", "build"}
_CARGO_ALLOWED_CMDS = {"test", "check", "clippy", "build"}
_JVM_ALLOWED_GOALS = {
    "test", "compile", "test-compile", "check", "verify", "build",
    "testClasses", "checkstyleMain", "spotbugsMain", "clean",
}
_MAKE_TARGET_RE = re.compile(r"^(?:test|tests|check|lint|build|verify|typecheck|vet|validate)(?:[-_][a-z0-9_-]+)?$", re.IGNORECASE)


def _validate_sql_lexical(content: str, rel_path: str) -> List[Dict[str, Any]]:
    """Lightweight lexical check for SQL/PLSQL/PLpgSQL: balanced quotes, comments, and parens."""
    errors: List[Dict[str, Any]] = []
    i = 0
    n = len(content)
    line = 1
    paren_stack: List[int] = []

    while i < n:
        ch = content[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        # Line comment `-- ...`
        if ch == "-" and i + 1 < n and content[i + 1] == "-":
            nl = content.find("\n", i)
            if nl == -1:
                break
            line += 1
            i = nl + 1
            continue
        # Block comment `/* ... */`
        if ch == "/" and i + 1 < n and content[i + 1] == "*":
            start_line = line
            end = content.find("*/", i + 2)
            if end == -1:
                errors.append({
                    "path": rel_path,
                    "line": start_line,
                    "column": None,
                    "validator": "sql_lexical",
                    "message": f"Unclosed block comment `/*` starting at line {start_line}.",
                })
                return errors
            line += content[i:end + 2].count("\n")
            i = end + 2
            continue
        # PostgreSQL dollar-quoted string `$tag$...$tag$`
        if ch == "$":
            m = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", content[i:])
            if m:
                tag = m.group(0)
                start_line = line
                end = content.find(tag, i + len(tag))
                if end == -1:
                    errors.append({
                        "path": rel_path,
                        "line": start_line,
                        "column": None,
                        "validator": "sql_lexical",
                        "message": f"Unclosed dollar-quoted string `{tag}` starting at line {start_line}.",
                    })
                    return errors
                line += content[i:end + len(tag)].count("\n")
                i = end + len(tag)
                continue
        # Single-quoted string literal `'...'` (with `''` escape)
        if ch == "'":
            start_line = line
            i += 1
            closed = False
            while i < n:
                if content[i] == "\n":
                    line += 1
                if content[i] == "'":
                    if i + 1 < n and content[i + 1] == "'":
                        i += 2
                        continue
                    closed = True
                    i += 1
                    break
                i += 1
            if not closed:
                errors.append({
                    "path": rel_path,
                    "line": start_line,
                    "column": None,
                    "validator": "sql_lexical",
                    "message": f"Unclosed single-quoted string starting at line {start_line}.",
                })
                return errors
            continue
        # Double-quoted identifier `"..."`
        if ch == '"':
            start_line = line
            i += 1
            closed = False
            while i < n:
                if content[i] == "\n":
                    line += 1
                if content[i] == '"':
                    if i + 1 < n and content[i + 1] == '"':
                        i += 2
                        continue
                    closed = True
                    i += 1
                    break
                i += 1
            if not closed:
                errors.append({
                    "path": rel_path,
                    "line": start_line,
                    "column": None,
                    "validator": "sql_lexical",
                    "message": f"Unclosed double-quoted identifier starting at line {start_line}.",
                })
                return errors
            continue
        if ch == "(":
            paren_stack.append(line)
        elif ch == ")":
            if not paren_stack:
                errors.append({
                    "path": rel_path,
                    "line": line,
                    "column": None,
                    "validator": "sql_lexical",
                    "message": f"Unmatched closing parenthesis `)` at line {line}.",
                })
                return errors
            paren_stack.pop()
        i += 1

    if paren_stack:
        errors.append({
            "path": rel_path,
            "line": paren_stack[-1],
            "column": None,
            "validator": "sql_lexical",
            "message": f"Unclosed opening parenthesis `(` from line {paren_stack[-1]}.",
        })
    return errors


def validate_file_syntax(full_path: str, rel_path: str) -> List[Dict[str, Any]]:
    """
    Runs fast, deterministic static syntax validation on a saved repository file
    (Python AST, JSON, YAML, Node JS check, Bash syntax check, SQL lexical balance).
    Returns a list of error dicts (empty when valid or when no validator applies).
    """
    if not full_path or not os.path.isfile(full_path):
        return []

    ext = os.path.splitext(rel_path.lower())[1]
    errors: List[Dict[str, Any]] = []

    try:
        if ext == ".py":
            with open(full_path, "r", encoding="utf-8", errors="replace") as fh:
                src = fh.read()
            try:
                ast.parse(src, filename=rel_path)
            except SyntaxError as err:
                errors.append({
                    "path": rel_path,
                    "line": err.lineno,
                    "column": err.offset,
                    "validator": "python_ast",
                    "message": f"{err.__class__.__name__}: {err.msg}",
                })
            return errors

        if ext == ".json":
            with open(full_path, "r", encoding="utf-8", errors="replace") as fh:
                src = fh.read()
            try:
                json.loads(src)
            except json.JSONDecodeError as err:
                errors.append({
                    "path": rel_path,
                    "line": err.lineno,
                    "column": err.colno,
                    "validator": "json",
                    "message": err.msg,
                })
            return errors

        if ext in _YAML_EXTS:
            try:
                import yaml  # type: ignore
            except ImportError:
                return []
            with open(full_path, "r", encoding="utf-8", errors="replace") as fh:
                src = fh.read()
            try:
                list(yaml.safe_load_all(src))
            except Exception as err:
                mark = getattr(err, "problem_mark", None)
                errors.append({
                    "path": rel_path,
                    "line": (mark.line + 1) if mark else None,
                    "column": (mark.column + 1) if mark else None,
                    "validator": "yaml",
                    "message": str(getattr(err, "problem", None) or err),
                })
            return errors

        if ext in _JS_CHECK_EXTS and shutil.which("node"):
            res = subprocess.run(
                ["node", "--check", full_path],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if res.returncode != 0:
                msg = (res.stderr or res.stdout or "JavaScript syntax error").strip()
                errors.append({
                    "path": rel_path,
                    "line": None,
                    "column": None,
                    "validator": "node_check",
                    "message": msg[:400],
                })
            return errors

        if ext in _SH_CHECK_EXTS and shutil.which("bash"):
            res = subprocess.run(
                ["bash", "-n", full_path],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if res.returncode != 0:
                msg = (res.stderr or res.stdout or "Shell syntax error").strip()
                errors.append({
                    "path": rel_path,
                    "line": None,
                    "column": None,
                    "validator": "bash_n",
                    "message": msg[:400],
                })
            return errors

        if ext in _SQL_EXTS:
            with open(full_path, "r", encoding="utf-8", errors="replace") as fh:
                src = fh.read()
            return _validate_sql_lexical(src, rel_path)
    except Exception as err:
        logger.debug(f"Syntax validation skipped for {rel_path}: {err}")

    return errors


async def edit_repo_file(
    rel_path: str,
    edits: List[Dict[str, Any]],
    repo: str = "",
) -> str:
    """
    Applies one or more surgical exact-match search-and-replace edits to an existing file
    in the repository working tree (uncommitted) WITHOUT rewriting untouched lines.

    Use this instead of full-file overwrites whenever modifying existing files or fixing
    test failures, so unrelated logic, imports, and prior fixes stay intact.
    All edits are validated atomically before writing, followed by automatic syntax validation.

    Args:
        rel_path: Relative path to the existing file inside the repository.
        edits: Ordered list of edit objects, each containing:
               - "target": Exact existing text block to replace (include surrounding lines if needed to be unique).
               - "replacement": Exact drop-in replacement text (may be "" to delete the block).
               - "replace_all" (optional bool, default False): Replace all occurrences when True.
        repo: Optional repository folder name (defaults to active repository in UI context).
    """
    try:
        if not edits or not isinstance(edits, list):
            return json.dumps({"error": "edits must be a non-empty list of {target, replacement} objects."})
        repo_name, real_repo = _resolve_active_repo(repo)
        clean_rel, full_path = _safe_repo_target(real_repo, rel_path)
        if not os.path.isfile(full_path):
            return json.dumps({
                "error": f"File '{clean_rel}' not found in '{repo_name}'. Use save_source_files / write_implementation_files to create new files."
            })

        with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
            original = fh.read()

        updated = original
        applied = 0
        for idx, edit in enumerate(edits, start=1):
            if not isinstance(edit, dict):
                return json.dumps({"error": f"Edit #{idx} must be an object with 'target' and 'replacement'."})
            target = edit.get("target")
            replacement = edit.get("replacement", "")
            replace_all = bool(edit.get("replace_all", False))
            if not isinstance(target, str) or target == "":
                return json.dumps({"error": f"Edit #{idx} requires a non-empty 'target' string."})
            if not isinstance(replacement, str):
                return json.dumps({"error": f"Edit #{idx} 'replacement' must be a string."})

            count = updated.count(target)
            if count == 0:
                return json.dumps({
                    "error": (
                        f"Edit #{idx} target was not found in '{clean_rel}'. No changes were written. "
                        "Call read_repo_file to inspect the exact current lines and whitespace, then retry."
                    ),
                    "path": clean_rel,
                    "failedEditIndex": idx,
                }, indent=2)
            if count > 1 and not replace_all:
                return json.dumps({
                    "error": (
                        f"Edit #{idx} target matched {count} occurrences in '{clean_rel}'. No changes were written. "
                        "Include more surrounding context lines to make target unique, or pass replace_all=true."
                    ),
                    "path": clean_rel,
                    "failedEditIndex": idx,
                    "matchCount": count,
                }, indent=2)

            if replace_all:
                updated = updated.replace(target, replacement)
                applied += count
            else:
                updated = updated.replace(target, replacement, 1)
                applied += 1

        change_event = write_text_tracked(full_path, updated, repo=repo_name, rel_path=clean_rel, sanitize_escapes=False)
        validation_errors = validate_file_syntax(full_path, clean_rel)

        _report(
            f"Edited {repo_name}/{clean_rel} ({applied} hunk(s))"
            + (f" — {len(validation_errors)} syntax error(s) detected!" if validation_errors else "")
        )
        return json.dumps({
            "repo": repo_name,
            "path": clean_rel,
            "appliedEdits": applied,
            "addedLines": change_event.get("addedLines", 0) if change_event else 0,
            "removedLines": change_event.get("removedLines", 0) if change_event else 0,
            "syntaxValid": len(validation_errors) == 0,
            "validationErrors": validation_errors,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def validate_repo_files(paths: Optional[List[str]] = None, repo: str = "") -> str:
    """
    Runs deterministic syntax validation (Python AST, JSON, YAML, Node --check, Bash -n, SQL lexical balance)
    on the specified files, or on all currently modified/untracked files in the working tree when `paths` is omitted.
    """
    try:
        repo_name, real_repo = _resolve_active_repo(repo)
        target_paths: List[str] = []
        if paths and isinstance(paths, list):
            for p in paths:
                if p:
                    target_paths.append(str(p))
        else:
            ui_ctx = ui_context_var.get() if ui_context_var else {}
            username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
            snap = get_repo_workspace_snapshot(repo_name, username)
            if snap:
                for item in snap.get("uncommittedFiles") or []:
                    if item.get("status") != "D" and item.get("path"):
                        target_paths.append(item["path"])

        checked: List[str] = []
        all_errors: List[Dict[str, Any]] = []
        for raw_p in target_paths:
            try:
                clean_rel, full_path = _safe_repo_target(real_repo, raw_p)
                if not os.path.isfile(full_path):
                    continue
                checked.append(clean_rel)
                all_errors.extend(validate_file_syntax(full_path, clean_rel))
            except Exception as perr:
                all_errors.append({
                    "path": str(raw_p),
                    "line": None,
                    "column": None,
                    "validator": "path",
                    "message": str(perr),
                })

        return json.dumps({
            "repo": repo_name,
            "checkedCount": len(checked),
            "checkedFiles": checked,
            "valid": len(all_errors) == 0,
            "errorCount": len(all_errors),
            "errors": all_errors,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def get_repo_diff(
    repo: str = "",
    paths: Optional[List[str]] = None,
    max_chars: int = 24000,
) -> str:
    """
    Returns the uncommitted working-tree & staged Git diff for the repository (optionally
    scoped to specific file paths) so you can self-review your changes for regressions,
    broken imports, or accidental deletions before replying to the user.
    """
    try:
        repo_name, real_repo = _resolve_active_repo(repo)
        clean_paths: List[str] = []
        if paths and isinstance(paths, list):
            for p in paths:
                if p:
                    clean_rel, _ = _safe_repo_target(real_repo, str(p))
                    clean_paths.append(clean_rel)

        path_args = ["--"] + clean_paths if clean_paths else []
        _, unstaged = _run_git(real_repo, ["diff", "--unified=3"] + path_args, timeout=15)
        _, staged = _run_git(real_repo, ["diff", "--cached", "--unified=3"] + path_args, timeout=15)

        sections: List[str] = []
        if staged.strip():
            sections.append(f"### Staged Diff\n```diff\n{staged.strip()}\n```")
        if unstaged.strip():
            sections.append(f"### Unstaged Diff\n```diff\n{unstaged.strip()}\n```")

        combined = "\n\n".join(sections)
        limit = max(2000, min(int(max_chars or 24000), 60000))
        truncated = len(combined) > limit
        if truncated:
            combined = combined[:limit] + "\n... [Diff truncated — pass specific `paths` for full diff] ..."

        return json.dumps({
            "repo": repo_name,
            "paths": clean_paths,
            "hasDiff": bool(combined.strip()),
            "truncated": truncated,
            "diff": combined or "(No uncommitted git diff for tracked files; check get_repo_status for untracked files.)",
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


_SAFE_VERIFY_ENV_KEYS = (
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "NODE_PATH",
    "NVM_DIR",
    "GOPATH",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "JAVA_HOME",
    "MAVEN_HOME",
    "GRADLE_USER_HOME",
    "CI",
)


def _has_disallowed_path_arg(tokens: List[str]) -> Optional[str]:
    for tok in tokens:
        # Check both plain positional arguments and --flag=value arguments
        candidate = tok.split("=", 1)[1] if (tok.startswith("-") and "=" in tok) else ("" if tok.startswith("-") else tok)
        if not candidate:
            continue
        norm = candidate.replace("\\", "/")
        if norm.startswith("/") or norm.startswith("~"):
            return f"Absolute or home-relative path argument '{tok}' is not allowed in verification commands."
        if ".." in norm.split("/"):
            return f"Parent-directory traversal argument '{tok}' is not allowed in verification commands."
    return None


def _validate_verification_argv(argv: List[str], real_repo: str) -> Tuple[bool, str, List[str]]:
    """
    Validates a parsed argv command list against a strict non-destructive test/build/lint allowlist.
    Returns (is_allowed, reason, normalized_argv).
    """
    if not argv:
        return False, "Empty command.", []

    for tok in argv:
        if tok in _SHELL_META_TOKENS or any(bad in tok for bad in ("`", "$(", "${", "\n", "\r", ";", "&&", "||")):
            return False, f"Shell metacharacters are not permitted in verification commands (found '{tok}').", []

    exe_raw = argv[0]
    exe_norm = exe_raw.replace("\\", "/")
    resolved_exe = exe_raw

    # Allow repo-local virtualenvs / wrapper binaries (e.g. .venv/bin/pytest, ./gradlew, node_modules/.bin/tsc)
    if "/" in exe_norm:
        if exe_norm.startswith("/"):
            return False, f"Absolute executable paths are not allowed: '{exe_raw}'. Use repo-relative paths or PATH commands.", []
        _, candidate_abs = _safe_repo_target(real_repo, exe_norm)
        if not os.path.isfile(candidate_abs):
            return False, f"Repo-local executable '{exe_raw}' not found.", []
        resolved_exe = candidate_abs
        base = os.path.basename(exe_norm).lower()
    else:
        base = exe_norm.lower()

    rest = argv[1:]
    bad_path_msg = _has_disallowed_path_arg(rest)
    if bad_path_msg:
        return False, bad_path_msg, []
    norm_argv = [resolved_exe] + rest

    if base in _DIRECT_VERIFY_BINARIES:
        return True, "", norm_argv

    if base in ("python", "python3"):
        if len(rest) >= 2 and rest[0] == "-m" and rest[1] in _PYTHON_ALLOWED_MODULES:
            return True, "", norm_argv
        return (
            False,
            "python/python3 verification commands must use `-m <module>` with one of: "
            + ", ".join(sorted(_PYTHON_ALLOWED_MODULES)),
            [],
        )

    if base == "uv":
        if len(rest) >= 2 and rest[0] == "run":
            ok, reason, inner = _validate_verification_argv(rest[1:], real_repo)
            if ok:
                return True, "", [resolved_exe, "run"] + inner
            return False, reason, []
        return False, "Only `uv run <allowed-test-or-lint-command>` is permitted.", []

    if base in ("npm", "yarn", "pnpm"):
        if not rest:
            return False, f"{base} requires a subcommand (test, run build, run lint, etc.).", []
        sub = rest[0].lower()
        if sub in _NPM_ALLOWED_SCRIPTS:
            return True, "", norm_argv
        if sub == "run" and len(rest) >= 2 and rest[1].lower() in _NPM_ALLOWED_SCRIPTS:
            return True, "", norm_argv
        return False, f"Only safe {base} test/build/lint scripts are allowed: {', '.join(sorted(_NPM_ALLOWED_SCRIPTS))}.", []

    if base == "npx":
        if rest and rest[0].lower() in _NPX_ALLOWED_TOOLS:
            if rest[0].lower() == "ng" and (len(rest) < 2 or rest[1].lower() not in _NG_ALLOWED_CMDS):
                return False, "npx ng only supports test, build, or lint.", []
            return True, "", norm_argv
        return False, f"Only allowlisted npx tools are permitted: {', '.join(sorted(_NPX_ALLOWED_TOOLS))}.", []

    if base == "ng":
        if rest and rest[0].lower() in _NG_ALLOWED_CMDS:
            return True, "", norm_argv
        return False, "ng only supports test, build, or lint.", []

    if base == "node":
        if rest and rest[0] in ("--check", "-c", "--test"):
            return True, "", norm_argv
        return False, "node verification commands only support `--check` or `--test`.", []

    if base == "go":
        if rest and rest[0].lower() in _GO_ALLOWED_CMDS:
            return True, "", norm_argv
        return False, "go verification commands only support test, vet, or build.", []

    if base == "cargo":
        if rest and rest[0].lower() in _CARGO_ALLOWED_CMDS:
            return True, "", norm_argv
        return False, "cargo verification commands only support test, check, clippy, or build.", []

    if base in ("mvn", "mvnw", "gradle", "gradlew"):
        non_flag = [a for a in rest if not a.startswith("-")]
        if non_flag and all(g in _JVM_ALLOWED_GOALS for g in non_flag):
            return True, "", norm_argv
        return False, f"{base} only supports safe goals: {', '.join(sorted(_JVM_ALLOWED_GOALS))}.", []

    if base == "php":
        if rest and rest[0] == "-l":
            return True, "", norm_argv
        return False, "php verification commands only support syntax check (`php -l <file>`).", []

    if base == "make":
        for a in rest:
            if "=" in a:
                return False, f"make variable overrides are not permitted in verification commands (found '{a}').", []
            if a.startswith("-") and (
                a in ("-E", "--eval", "-f", "--file", "--makefile", "-C", "--directory")
                or a.startswith(("-E", "--eval=", "-f", "--file=", "--makefile=", "-C", "--directory="))
            ):
                return False, f"Unsafe make flag '{a}' is not permitted in verification commands.", []
        non_flag = [a for a in rest if not a.startswith("-")]
        if non_flag and all(_MAKE_TARGET_RE.match(t) for t in non_flag):
            return True, "", norm_argv
        return False, "make verification commands only support test/lint/build/check/verify targets.", []

    return (
        False,
        f"Command '{exe_raw}' is not in the safe verification allowlist. "
        "Allowed runners include pytest, python -m pytest/unittest/py_compile, ruff, flake8, mypy, "
        "npm test/build/lint, npx tsc/eslint/jest/vitest, node --check/--test, go test/vet/build, "
        "cargo test/check, mvn/gradle test/compile, php -l, phpunit, rspec, shellcheck, and sqlfluff.",
        [],
    )


def _tail_truncate(text: str, max_chars: int) -> Tuple[str, bool]:
    if len(text) <= max_chars:
        return text, False
    return "... [earlier output truncated] ...\n" + text[-max_chars:], True


async def run_repo_verification(
    command: str,
    repo: str = "",
    subdir: str = "",
    timeout_seconds: int = 60,
) -> str:
    """
    Runs a safe, allowlisted test, build, or lint verification command inside the repository
    working directory (no shell interpretation; disabled by default in GIT_MODE=server unless
    ENABLE_AGENT_TEST_RUNNER=true).

    Examples:
      - `pytest -q` or `.venv/bin/pytest tests/test_loader.py -q`
      - `python3 -m unittest discover`
      - `npm test` / `npm run build` / `npx tsc --noEmit`
      - `ruff check .` / `node --check src/index.js` / `go test ./...`
    """
    try:
        git_mode = (os.getenv("GIT_MODE") or "local").lower()
        opt_in = (os.getenv("ENABLE_AGENT_TEST_RUNNER") or "").lower() in ("true", "1", "yes")
        if git_mode == "server" and not opt_in:
            return json.dumps({
                "error": (
                    "Verification command runner is disabled in GIT_MODE=server "
                    "(set ENABLE_AGENT_TEST_RUNNER=true to opt in). "
                    "Use validate_repo_files for static syntax validation."
                )
            })

        if not command or not str(command).strip():
            return json.dumps({"error": "command is required."})

        repo_name, real_repo = _resolve_active_repo(repo)
        if subdir:
            _, work_dir = _safe_repo_target(real_repo, subdir)
        else:
            work_dir = real_repo
        if not os.path.isdir(work_dir):
            return json.dumps({"error": f"Working directory '{subdir}' does not exist in '{repo_name}'."})

        try:
            argv = shlex.split(str(command).strip())
        except ValueError as serr:
            return json.dumps({"error": f"Invalid command syntax: {serr}"})

        allowed, reason, norm_argv = _validate_verification_argv(argv, real_repo)
        if not allowed:
            return json.dumps({"error": reason, "command": command})

        timeout = max(5, min(int(timeout_seconds or 60), 180))
        _report(f"Running verification in {repo_name}{('/' + subdir) if subdir else ''}: {command}")
        started = time.time()
        run_env = {k: os.environ[k] for k in _SAFE_VERIFY_ENV_KEYS if k in os.environ}
        # Prevent stale .pyc timestamp/size collisions when an agent edits a .py file and re-runs tests within 1 second
        run_env["PYTHONDONTWRITEBYTECODE"] = "1"
        try:
            res = await asyncio.to_thread(
                subprocess.run,
                norm_argv,
                cwd=work_dir,
                env=run_env,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
            duration = round(time.time() - started, 2)
            stdout_trimmed, out_trunc = _tail_truncate(res.stdout or "", 12000)
            stderr_trimmed, err_trunc = _tail_truncate(res.stderr or "", 8000)
            passed = res.returncode == 0
            _report(
                f"Verification {'PASSED' if passed else 'FAILED'} (exit {res.returncode}, {duration}s): {command}"
            )
            return json.dumps({
                "repo": repo_name,
                "subdir": subdir or "",
                "command": command,
                "exitCode": res.returncode,
                "passed": passed,
                "durationSeconds": duration,
                "truncated": bool(out_trunc or err_trunc),
                "stdout": stdout_trimmed,
                "stderr": stderr_trimmed,
            }, indent=2)
        except FileNotFoundError:
            return json.dumps({
                "error": f"Executable '{argv[0]}' is not installed or not on PATH.",
                "command": command,
            })
        except subprocess.TimeoutExpired as terr:
            duration = round(time.time() - started, 2)
            stdout_trimmed, _ = _tail_truncate((terr.stdout or "") if isinstance(terr.stdout, str) else "", 6000)
            stderr_trimmed, _ = _tail_truncate((terr.stderr or "") if isinstance(terr.stderr, str) else "", 4000)
            return json.dumps({
                "repo": repo_name,
                "command": command,
                "passed": False,
                "timedOut": True,
                "durationSeconds": duration,
                "error": f"Verification command timed out after {timeout}s.",
                "stdout": stdout_trimmed,
                "stderr": stderr_trimmed,
            }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})
