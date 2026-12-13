"""
Tracks before/after snapshots whenever an AI agent writes or modifies a file in a
Git repository and emits structured ▌FILE_CHANGE events over the existing stream.
"""

from __future__ import annotations

import difflib
import json
import logging
import os
import time
import uuid
from typing import Any, Dict, Optional

from common.context import progress_callback_var

logger = logging.getLogger(__name__)

FILE_CHANGE_PREFIX = "▌FILE_CHANGE:"
MAX_INLINE_DIFF_BYTES = 250_000

_MARKDOWN_EXTS = {".md", ".markdown", ".rst", ".adoc"}
_ENV_OR_INI_EXTS = {".env", ".ini", ".conf", ".cfg", ".properties", ".txt"}
_ENV_OR_INI_BASENAMES = {".gitignore", ".dockerignore", ".editorconfig", ".env"}
_HASH_COMMENT_EXTS = {".py", ".sh", ".bash", ".zsh", ".yml", ".yaml", ".toml", ".rb", ".r", ".pl", ".ps1"}
_HASH_COMMENT_BASENAMES = {"dockerfile", "makefile", "gnumakefile", "justfile", "procfile"}
_SQL_EXTS = {".sql", ".pks", ".pkb", ".pls", ".prc", ".fnc", ".trg"}
_SLASH_COMMENT_EXTS = {
    ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".java", ".go", ".c", ".cpp",
    ".h", ".hpp", ".cs", ".rs", ".php", ".kt", ".scala", ".swift", ".css", ".scss",
}
_LATEX_N_COMMANDS = (
    "newline", "newpage", "noindent", "normalsize", "nonumber",
    "nabla", "neq", "not", "nu", "ni",
)


def _is_windows_drive_path(text: str, pos: int) -> bool:
    """Returns True if `pos` is a backslash inside a Windows drive path like `C:\\dir\\notes`."""
    j = pos
    while j > 0 and text[j - 1] not in (" ", "\t", "\r", "\n", "=", '"', "'", "(", "[", "{", ",", ";"):
        j -= 1
    return (j + 2 < len(text) and text[j].isalpha() and text[j + 1] == ":" and text[j + 2] == "\\")


def _is_latex_n_macro(text: str, pos: int) -> bool:
    rest = text[pos + 1:]
    for cmd in _LATEX_N_COMMANDS:
        if rest.startswith(cmd):
            after_idx = len(cmd)
            if after_idx >= len(rest) or not rest[after_idx].isalpha():
                return True
    return False


def _has_only_escaped_double_quotes(text: str) -> bool:
    """Returns True if text contains `\\"` and zero unescaped `"` characters."""
    if '\\"' not in text:
        return False
    i = 0
    n = len(text)
    while i < n:
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == '"':
            return False
        i += 1
    return True


def _unescape_code(
    text: str,
    *,
    is_json: bool = False,
    is_sql: bool = False,
    allow_hash_comment: bool = False,
    allow_slash_comment: bool = False,
    force_whole_file: bool = False,
) -> str:
    core = text.rstrip("\r\n")
    trailing = text[len(core):]
    real_nl = core.count("\n")

    # Handle fully JSON-double-escaped payloads (e.g. `{\n  \"host\": \"localhost\"\n}`)
    if real_nl == 0 and ("\\n" in core or "\\r\\n" in core) and (
        _has_only_escaped_double_quotes(core) or is_json
    ):
        if _has_only_escaped_double_quotes(core):
            try:
                decoded = json.loads(f'"{core}"')
                if isinstance(decoded, str) and "\n" in decoded:
                    return decoded.replace("\r\n", "\n") + trailing
            except Exception:
                pass
        elif is_json:
            try:
                json.loads(core)
                return text  # Already valid JSON; leave untouched
            except Exception:
                pass

    def _scan(whole_file_mode: bool) -> tuple[str, int]:
        out: list[str] = []
        replaced = 0
        i = 0
        n = len(text)
        at_line_start = True

        while i < n:
            ch = text[i]

            # Triple-quoted string literals (`"""..."""` or `'''...'''`)
            if ch in ('"', "'") and text[i:i + 3] == ch * 3:
                delim = ch * 3
                end = text.find(delim, i + 3)
                if end == -1:
                    out.append(text[i:])
                    break
                out.append(text[i:end + 3])
                i = end + 3
                at_line_start = False
                continue

            # Single-quoted, double-quoted, or backtick string literals
            if ch in ('"', "'", "`"):
                quote = ch
                out.append(ch)
                i += 1
                while i < n:
                    c = text[i]
                    if c == "\\" and i + 1 < n:
                        out.append(text[i:i + 2])
                        i += 2
                        continue
                    out.append(c)
                    i += 1
                    if c == quote:
                        break
                    if c == "\n" and quote != "`":
                        break
                at_line_start = False
                continue

            # Comments (in multi-line mode, preserve literal `\n` inside comments;
            # in whole-file double-escaped mode, a line comment ends at `\n` or literal `\\n` so
            # apostrophes inside comments like `# Don't edit` never open a fake string literal)
            if allow_hash_comment and ch == "#":
                if not whole_file_mode:
                    nl = text.find("\n", i)
                    if nl == -1:
                        out.append(text[i:])
                        break
                    out.append(text[i:nl + 1])
                    i = nl + 1
                else:
                    nl = text.find("\n", i)
                    esc_nl = text.find("\\n", i)
                    esc_crlf = text.find("\\r\\n", i)
                    candidates = [p for p in (nl, esc_nl, esc_crlf) if p != -1]
                    if not candidates:
                        out.append(text[i:])
                        break
                    stop = min(candidates)
                    out.append(text[i:stop])
                    out.append("\n")
                    if stop == esc_crlf:
                        i = stop + 4
                    elif stop == esc_nl:
                        i = stop + 2
                    else:
                        i = stop + 1
                at_line_start = True
                continue
            if allow_slash_comment and ch == "/" and i + 1 < n and text[i + 1] == "/":
                if not whole_file_mode:
                    nl = text.find("\n", i)
                    if nl == -1:
                        out.append(text[i:])
                        break
                    out.append(text[i:nl + 1])
                    i = nl + 1
                else:
                    nl = text.find("\n", i)
                    esc_nl = text.find("\\n", i)
                    esc_crlf = text.find("\\r\\n", i)
                    candidates = [p for p in (nl, esc_nl, esc_crlf) if p != -1]
                    if not candidates:
                        out.append(text[i:])
                        break
                    stop = min(candidates)
                    out.append(text[i:stop])
                    out.append("\n")
                    if stop == esc_crlf:
                        i = stop + 4
                    elif stop == esc_nl:
                        i = stop + 2
                    else:
                        i = stop + 1
                at_line_start = True
                continue
            if is_sql and ch == "-" and i + 1 < n and text[i + 1] == "-":
                if not whole_file_mode:
                    nl = text.find("\n", i)
                    if nl == -1:
                        out.append(text[i:])
                        break
                    out.append(text[i:nl + 1])
                    i = nl + 1
                else:
                    nl = text.find("\n", i)
                    esc_nl = text.find("\\n", i)
                    esc_crlf = text.find("\\r\\n", i)
                    candidates = [p for p in (nl, esc_nl, esc_crlf) if p != -1]
                    if not candidates:
                        out.append(text[i:])
                        break
                    stop = min(candidates)
                    out.append(text[i:stop])
                    out.append("\n")
                    if stop == esc_crlf:
                        i = stop + 4
                    elif stop == esc_nl:
                        i = stop + 2
                    else:
                        i = stop + 1
                at_line_start = True
                continue
            if not whole_file_mode:
                if (allow_slash_comment or is_sql) and ch == "/" and i + 1 < n and text[i + 1] == "*":
                    end = text.find("*/", i + 2)
                    if end == -1:
                        out.append(text[i:])
                        break
                    out.append(text[i:end + 2])
                    i = end + 2
                    at_line_start = False
                    continue

            # Backslash sequences outside string literals (and outside comments in multi-line mode)
            if ch == "\\" and i + 1 < n:
                nxt = text[i + 1]
                if nxt == "\\":
                    out.append("\\\\")
                    i += 2
                    at_line_start = False
                    continue
                if text[i:i + 4] == "\\r\\n" and not _is_windows_drive_path(text, i):
                    out.append("\n")
                    replaced += 1
                    i += 4
                    at_line_start = True
                    continue
                if nxt == "n" and not _is_windows_drive_path(text, i):
                    out.append("\n")
                    replaced += 1
                    i += 2
                    at_line_start = True
                    continue
                if whole_file_mode and nxt == "t" and at_line_start:
                    out.append("\t")
                    replaced += 1
                    i += 2
                    continue

            out.append(ch)
            if ch == "\n":
                at_line_start = True
            elif ch not in (" ", "\t", "\r"):
                at_line_start = False
            i += 1

        return "".join(out), replaced

    # Pass 1: detect whether the whole file was serialized with literal `\n`
    if force_whole_file:
        result, _ = _scan(whole_file_mode=True)
        return result

    whole_candidate, whole_count = _scan(whole_file_mode=True)
    if whole_count == 0:
        return text
    if (real_nl == 0 and whole_count >= 1) or (real_nl <= 1 and whole_count >= 3):
        return whole_candidate

    # Pass 2: multi-line file — repair only stray literal `\n` outside strings and comments
    partial_candidate, partial_count = _scan(whole_file_mode=False)
    return partial_candidate if partial_count > 0 else text


def _unescape_env_or_ini(text: str) -> str:
    core = text.rstrip("\r\n")
    whole_file_mode = core.count("\n") <= 1
    out: list[str] = []
    i = 0
    n = len(text)

    while i < n:
        ch = text[i]

        # Skip `#` comment lines in multi-line files; in single-line double-escaped files, stop at `\n`
        if not whole_file_mode and ch == "#" and (i == 0 or text[i - 1] == "\n"):
            nl = text.find("\n", i)
            if nl == -1:
                out.append(text[i:])
                break
            out.append(text[i:nl + 1])
            i = nl + 1
            continue

        # Double-quoted values (or single-quoted values immediately after `=`)
        if ch == '"' or (ch == "'" and i > 0 and text[i - 1] in ("=", " ", "\t")):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    out.append(text[i:i + 2])
                    i += 2
                    continue
                out.append(c)
                i += 1
                if c == quote or c == "\n":
                    break
            continue

        if ch == "\\" and i + 1 < n:
            nxt = text[i + 1]
            if nxt == "\\":
                out.append("\\\\")
                i += 2
                continue
            if text[i:i + 4] == "\\r\\n" and not _is_windows_drive_path(text, i):
                out.append("\n")
                i += 4
                continue
            if nxt == "n" and not _is_windows_drive_path(text, i):
                out.append("\n")
                i += 2
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def _unescape_markdown(text: str) -> str:
    core = text.rstrip("\r\n")
    whole_file_mode = core.count("\n") <= 1
    out: list[str] = []
    i = 0
    n = len(text)
    in_fence = False
    fence_marker = ""
    fence_lang = ""
    fence_buf: list[str] = []

    while i < n:
        # Handle fenced code blocks (``` or ~~~)
        if not in_fence and text[i:i + 3] in ("```", "~~~"):
            in_fence = True
            fence_marker = text[i:i + 3]
            out.append(fence_marker)
            i += 3
            # Read info string up to real newline or (in whole_file_mode) literal `\n`
            lang_chars: list[str] = []
            while i < n:
                if text[i] == "\n":
                    out.append("".join(lang_chars) + "\n")
                    i += 1
                    break
                if whole_file_mode and text[i:i + 2] == "\\n":
                    out.append("".join(lang_chars) + "\n")
                    i += 2
                    break
                lang_chars.append(text[i])
                i += 1
            else:
                out.append("".join(lang_chars))
            fence_lang = "".join(lang_chars).strip().lower()
            fence_buf = []
            continue

        if in_fence:
            if text[i:i + 3] == fence_marker:
                raw_block = "".join(fence_buf)
                if whole_file_mode and ("\\n" in raw_block or "\\r\\n" in raw_block):
                    raw_block = _unescape_code(
                        raw_block,
                        is_json=(fence_lang == "json"),
                        is_sql=(fence_lang in ("sql", "plsql", "pgsql", "postgresql", "oracle")),
                        allow_hash_comment=(fence_lang in ("py", "python", "sh", "bash", "yaml", "yml", "env")),
                        allow_slash_comment=(fence_lang in ("js", "javascript", "ts", "typescript", "java", "go", "c", "cpp", "cs", "php")),
                        force_whole_file=True,
                    )
                out.append(raw_block)
                out.append(fence_marker)
                i += 3
                in_fence = False
                fence_marker = ""
                fence_lang = ""
                fence_buf = []
                continue
            fence_buf.append(text[i])
            i += 1
            continue

        ch = text[i]

        # Inline code span (`...`) — preserve verbatim
        if ch == "`":
            ticks = 1
            while i + ticks < n and text[i + ticks] == "`":
                ticks += 1
            delim = "`" * ticks
            end = text.find(delim, i + ticks)
            if end != -1:
                out.append(text[i:end + ticks])
                i = end + ticks
                continue

        # Inline / block LaTeX math ($...$ or $$...$$) — preserve verbatim
        # Avoid mistaking identifier-embedded $ (e.g. V$SESSION ... V$LOCK) or cross-line prose ($500\n$600) for math
        if ch == "$" and (i == 0 or (text[i - 1] != "\\" and not text[i - 1].isalnum())):
            delim = "$$" if text[i:i + 2] == "$$" else "$"
            end = text.find(delim, i + len(delim))
            if end != -1 and (delim == "$$" or ("\n" not in text[i:end] and "\\n" not in text[i:end])):
                out.append(text[i:end + len(delim)])
                i = end + len(delim)
                continue

        if ch == "\\" and i + 1 < n:
            nxt = text[i + 1]
            if nxt == "\\":
                out.append("\\\\")
                i += 2
                continue
            if text[i:i + 4] == "\\r\\n" and not _is_windows_drive_path(text, i):
                out.append("\n")
                i += 4
                continue
            if nxt == "n" and not _is_windows_drive_path(text, i) and not _is_latex_n_macro(text, i):
                out.append("\n")
                i += 2
                continue

        out.append(ch)
        i += 1

    if in_fence and fence_buf:
        out.append("".join(fence_buf))

    return "".join(out)


def normalize_llm_escaped_newlines(content: str, rel_path: str = "") -> str:
    """
    Repairs accidental LLM-emitted literal `\\n` / `\\r\\n` sequences (e.g. double-escaped
    tool-call JSON strings) into real LF newline characters while preserving genuine escape
    sequences inside string literals, comments, inline code, fenced code blocks, LaTeX math,
    and Windows drive paths.
    """
    if not content or ("\\n" not in content and "\\r\\n" not in content):
        return content

    norm_path = str(rel_path or "").replace("\\", "/").lower()
    base = os.path.basename(norm_path)
    _, ext = os.path.splitext(base)

    if ext in _MARKDOWN_EXTS:
        return _unescape_markdown(content)
    if base.startswith(".env") or base in _ENV_OR_INI_BASENAMES or ext in _ENV_OR_INI_EXTS:
        return _unescape_env_or_ini(content)

    return _unescape_code(
        content,
        is_json=(ext == ".json"),
        is_sql=(ext in _SQL_EXTS),
        allow_hash_comment=(ext in _HASH_COMMENT_EXTS or base in _HASH_COMMENT_BASENAMES or base.startswith("dockerfile")),
        allow_slash_comment=(ext in _SLASH_COMMENT_EXTS),
    )


def _count_diff_lines(before: str, after: str) -> tuple[int, int]:
    added = 0
    removed = 0
    for line in difflib.unified_diff(
        (before or "").splitlines(),
        (after or "").splitlines(),
        lineterm="",
        n=0,
    ):
        if line.startswith("+++") or line.startswith("---") or line.startswith("@@"):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1
    return added, removed


def _truncate_text(text: str, max_bytes: int = MAX_INLINE_DIFF_BYTES) -> tuple[str, bool]:
    raw = text or ""
    if len(raw.encode("utf-8", errors="ignore")) <= max_bytes:
        return raw, False
    # Safe char-slice fallback well within budget
    return raw[: max_bytes // 2] + "\n... [truncated for inline diff preview] ...", True


def emit_file_change(
    repo: str,
    rel_path: str,
    before_content: str,
    after_content: str,
    action: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Emits a structured ▌FILE_CHANGE JSON line through progress_callback_var when
    a file is created or modified. Returns the emitted payload (or None if unchanged).
    """
    norm_before = before_content or ""
    norm_after = after_content or ""
    if norm_before == norm_after and action not in ("created", "deleted"):
        return None

    inferred_action = action or ("created" if not norm_before else "modified")
    added, removed = _count_diff_lines(norm_before, norm_after)
    safe_before, before_trunc = _truncate_text(norm_before)
    safe_after, after_trunc = _truncate_text(norm_after)

    payload: Dict[str, Any] = {
        "id": uuid.uuid4().hex[:12],
        "repo": str(repo or ""),
        "path": str(rel_path or "").replace("\\", "/").lstrip("/"),
        "action": inferred_action,
        "before": safe_before,
        "after": safe_after,
        "addedLines": added,
        "removedLines": removed,
        "truncated": bool(before_trunc or after_trunc),
        "timestamp": int(time.time() * 1000),
    }

    callback = progress_callback_var.get()
    if callback:
        try:
            callback(f"{FILE_CHANGE_PREFIX} {json.dumps(payload, separators=(',', ':'))}")
        except Exception as err:
            logger.warning(f"Failed emitting file change event for {repo}/{rel_path}: {err}")
    return payload


def write_text_tracked(
    full_path: str,
    new_content: str,
    repo: str,
    rel_path: str,
    fsync: bool = False,
    sanitize_escapes: bool = True,
) -> Optional[Dict[str, Any]]:
    """
    Snapshots existing file contents (if any), repairs accidental LLM double-escaped
    literal `\\n` sequences (when sanitize_escapes=True), writes new_content to full_path,
    and emits a ▌FILE_CHANGE event with exact before/after content.
    """
    if sanitize_escapes and isinstance(new_content, str):
        normalized_content = normalize_llm_escaped_newlines(new_content, rel_path=rel_path)
        if normalized_content != new_content:
            logger.info(f"Normalized escaped literal newlines in {repo}/{rel_path}")
            new_content = normalized_content

    existed = os.path.isfile(full_path)
    before_content = ""
    if existed:
        try:
            with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
                before_content = fh.read()
        except Exception as err:
            logger.warning(f"Could not read pre-change content for {full_path}: {err}")

    parent = os.path.dirname(full_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    with open(full_path, "w", encoding="utf-8") as fh:
        fh.write(new_content)
        if fsync:
            fh.flush()
            os.fsync(fh.fileno())

    action = "modified" if existed else "created"
    return emit_file_change(repo, rel_path, before_content, new_content, action=action)


def delete_file_tracked(
    full_path: str,
    repo: str,
    rel_path: str,
) -> Optional[Dict[str, Any]]:
    """
    Snapshots existing file contents, deletes full_path from the working tree,
    and emits a ▌FILE_CHANGE event with action='deleted' so the UI can diff or revert it.
    """
    if not os.path.isfile(full_path):
        return None
    before_content = ""
    try:
        with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
            before_content = fh.read()
    except Exception as err:
        logger.warning(f"Could not read pre-delete content for {full_path}: {err}")

    os.remove(full_path)
    return emit_file_change(repo, rel_path, before_content, "", action="deleted")
