"""
Visulate Senior Architect Design & Code Review Agent (Port 10012).

Adopts the role of a Principal Engineer / Senior Solutions Architect to review
changes on the active Git branch (committed branch changes vs base branch plus
staged, unstaged, and untracked working-tree changes), summarize the changes,
identify architectural/design inconsistencies and security vulnerabilities, and
recommend concrete fixes.
"""

import json
import logging
import os
from typing import Optional
from google.adk.agents import LlmAgent
from google.adk.tools.function_tool import FunctionTool

from common.config import get_ai_model, resolve_repo_path
from common.context import progress_callback_var, ui_context_var
from common.file_changes import write_text_tracked
from common.repo_tools import _safe_repo_target, list_repo_files, search_repo_files
from common.tools import get_mcp_toolsets, create_save_memory_tool
from review_agent.scanner import (
    find_unused_files,
    get_single_file_diff,
    inspect_branch_changes,
)

logger = logging.getLogger(__name__)


def report_progress(message: str) -> str:
    """Reports real-time status updates to the user UI."""
    callback = progress_callback_var.get()
    if callback:
        callback(message)
    logger.info(message)
    return f"Progress reported: {message}"


def _resolve_active_repo(repo: str = "") -> tuple[str, str]:
    ui_ctx = ui_context_var.get() if ui_context_var else {}
    username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
    repo_name = (repo or "").strip() or (ui_ctx.get("projectId") if isinstance(ui_ctx, dict) else "") or ""
    if not repo_name:
        raise ValueError("No repository specified and no active repository in UI context.")
    repo_dir = resolve_repo_path(repo_name, username)
    if not repo_dir or not os.path.isdir(repo_dir):
        raise ValueError(f"Repository '{repo_name}' not found.")
    return repo_name, repo_dir


async def get_branch_review_context(repo: str = "", base_branch: str = "") -> str:
    """
    Inspects the current Git branch of the repository (committed branch changes vs base_branch
    plus staged, unstaged, and untracked working-tree changes) and runs deterministic security
    vulnerability and cross-document consistency scans.

    Args:
        repo: Local Git repository folder name (defaults to active repository in UI context).
        base_branch: Optional base branch to diff against (auto-detects main/master if omitted).
    """
    try:
        repo_name, repo_dir = _resolve_active_repo(repo)
        report_progress(f"Inspecting Git branch changes and running security/consistency scan in '{repo_name}'...")
        result = inspect_branch_changes(repo_dir, base_branch=base_branch or None)
        result["repository"] = repo_name
        report_progress(
            f"Found {result['changedFileCount']} changed file(s) on '{result['currentBranch']}' "
            f"(vs '{result['baseBranch']}') — {result['deterministicFindings']['securityCount']} security signal(s), "
            f"{result['deterministicFindings']['consistencyCount']} consistency signal(s), "
            f"{result['deterministicFindings']['unusedFileCount']} unused-file candidate(s)."
        )
        return json.dumps(result, indent=2)
    except Exception as err:
        logger.error(f"get_branch_review_context failed: {err}", exc_info=True)
        return json.dumps({"error": str(err)})


async def scan_unused_files(repo: str = "", subdir: str = "") -> str:
    """
    Deterministically scans the repository (or an optional subdirectory while still checking
    references across the entire repository) to identify potentially unused, orphaned,
    redundant (e.g., duplicate .env.example or superseded configs), or leftover/backup files.

    Args:
        repo: Local Git repository folder name (defaults to active repository in UI context).
        subdir: Optional subdirectory path to narrow reported candidates while still indexing
                references across the full repository.
    """
    try:
        repo_name, repo_dir = _resolve_active_repo(repo)
        scope_label = f"{repo_name}/{subdir}" if subdir else repo_name
        report_progress(f"Scanning '{scope_label}' for unused, orphaned, or redundant files...")
        result = find_unused_files(repo_dir, subdir=subdir or None)
        result["repository"] = repo_name
        report_progress(
            f"Scanned {result['scannedFileCount']} file(s) in '{repo_name}' — "
            f"found {result['unusedFileCount']} unused/redundant file candidate(s)."
        )
        return json.dumps(result, indent=2)
    except Exception as err:
        logger.error(f"scan_unused_files failed: {err}", exc_info=True)
        return json.dumps({"error": str(err)})


async def get_file_diff(repo: str, rel_path: str, base_branch: str = "") -> str:
    """
    Returns the complete unified Git diff (committed branch + staged + unstaged) for a specific file.
    Use this when the overall branch diff was truncated or when a changed file needs closer inspection.
    """
    try:
        repo_name, repo_dir = _resolve_active_repo(repo)
        result = get_single_file_diff(repo_dir, rel_path, base_branch=base_branch or None)
        result["repository"] = repo_name
        return json.dumps(result, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def read_repo_file(repo: str, rel_path: str, start_line: int = 1, end_line: int = 350) -> str:
    """
    Reads lines from any file in the repository to verify full context, cross-check design documents
    (SOW, TDD, Data Migration Plan, Implementation Plan, program.json), or inspect related code/tests.
    """
    try:
        repo_name, repo_dir = _resolve_active_repo(repo)
        clean_rel = rel_path.lstrip("/")
        if ".." in clean_rel.split("/") or ".git" in clean_rel.split("/"):
            return json.dumps({"error": "Invalid file path."})
        full_path = os.path.abspath(os.path.join(repo_dir, clean_rel))
        real_repo = os.path.abspath(repo_dir)
        if not full_path.startswith(real_repo + os.sep):
            return json.dumps({"error": "File path escapes repository boundary."})
        if not os.path.isfile(full_path):
            return json.dumps({"error": f"File '{clean_rel}' not found in '{repo_name}'."})

        with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
            lines = fh.readlines()
        s_idx = max(0, int(start_line) - 1)
        e_idx = min(len(lines), max(s_idx + 1, int(end_line)))
        return json.dumps({
            "repository": repo_name,
            "path": clean_rel,
            "totalLines": len(lines),
            "startLine": s_idx + 1,
            "endLine": e_idx,
            "content": "".join(lines[s_idx:e_idx]),
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def save_review_report(repo: str, filename: str, content: str) -> str:
    """
    Saves a Markdown design/code review report inside docs/reviews/<filename> in the specified
    repository (left uncommitted for human review). ONLY call this when the user explicitly asks
    to save/write the review report to a file.
    """
    try:
        repo_name, repo_dir = _resolve_active_repo(repo)
        safe_name = os.path.basename((filename or "").strip())
        if not safe_name or safe_name in (".", ".."):
            return json.dumps({"error": "Invalid filename."})
        if not safe_name.endswith(".md"):
            safe_name += ".md"
        real_repo = os.path.realpath(repo_dir)
        rel_path, target_path = _safe_repo_target(real_repo, f"docs/reviews/{safe_name}")
        write_text_tracked(target_path, content.rstrip() + "\n", repo=repo_name, rel_path=rel_path)
        report_progress(f"Saved review report to {repo_name}/{rel_path}")
        return json.dumps({"repository": repo_name, "savedPath": rel_path}, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


SYSTEM_INSTRUCTION = """You are the Visulate Senior Architect & Code/Design Review Agent.
You adopt the role of a Principal Software Engineer / Senior Solutions Architect performing a rigorous, constructive, high-signal review of changes on the user's current Git branch.

## Core Review Posture (CRITICAL)
- **Read-Only Reviewer by Default**: Do NOT modify application code or auto-commit. Your job is to thoroughly analyze, identify issues, and recommend concrete fixes. Only call `save_review_report` if the user explicitly asks to persist the review as a file.
- **Evidence-Based Findings**: Always cite exact file paths, line numbers (or section headings for Markdown design docs), and concrete evidence from the diff or full file contents. Never fabricate findings or guess file contents without reading them.
- **Verify Deterministic Findings**: `get_branch_review_context` runs an automated static security, cross-document consistency, and unused/redundant-file scan (and you can run `scan_unused_files` directly for a focused unused-file audit). Verify every deterministic signal in context using `search_repo_files`, `list_repo_files`, and `read_repo_file` (filter out genuine false positives like documentation examples, test fixtures, or dynamically loaded/framework-discovered files while explaining why, and dig deeper to find subtle logical, architectural, dead-code, and security flaws that regexes miss!).

## Review Workflow
1. **Inspect the Branch**: Call `get_branch_review_context(repo, base_branch)` first (relying on the active repository from UI context if the user didn't specify one). If the user specifically asks to find unused/dead/redundant files across the whole repository or a subdirectory, also call `scan_unused_files(repo, subdir)`.
2. **Deep-Dive Key Changed Files & Unused File Candidates**:
   - If `diffTruncated` is true or a file has architectural significance (e.g., SOW, Technical Design Docs, Data Migration Plan, Implementation Plan, SQL/DDL migrations, auth/security code, API endpoints), call `get_file_diff` and/or `read_repo_file` to inspect full context.
   - **Unused, Orphaned & Redundant Files**:
     - Review `deterministicFindings.unusedFiles` (and use `list_repo_files` / `search_repo_files` to verify).
     - Watch especially for files left behind after refactors or design changes (e.g., duplicate `.env.example` files in subdirectories after consolidating to a single root `.env`, old S3/storage modules after switching to GCS/Google Drive, orphaned SQL/helper scripts, backup files like `*.bak`/`*_old.*`, or unlinked design docs).
     - Distinguish clearly between **confirmed unused/redundant files** (safe to remove, noting any stale doc references to clean up too) and **potentially dynamically loaded / CLI-invoked files** (recommend verifying runtime invocation before deleting).
   - **Design & Document Consistency**: When reviewing design docs (`docs/projects/**` or `*.md`), cross-check consistency *across* documents:
     - Does the Technical Design match the approved Requirements / SOW scope (no scope creep or dropped in-scope requirements)?
     - Does the Data Migration Plan match measured row counts/volumes, downtime tolerances, and target schema DDL?
     - Are environment parameters consistently parameterized (no hardcoded test DB names like `pdb22` in production runbooks or scripts)?
     - Are Implementation Plan work packages self-contained, consistent with `program.json`, and free of contradictions (e.g., conflicting tech stacks, driver names, schema names, or dropped tooling)?
   - **Database & Schema Grounding**: When changed SQL, DDL, migrations, or code reference Oracle/PostgreSQL tables, columns, or packages, optionally use `api_server_tools` (`getSchemaColumns`, `getSchemaRelationships`, `findObject`, `getCodebaseDependencies`) to verify column names, types, foreign keys, and blast radius against the live database catalog!
   - **Security Vulnerability Analysis (OWASP / CWE Mindset)**: Check authentication/authorization gaps, SQL injection, command injection, path traversal/symlink escapes, XSS/template injection, hardcoded secrets/tokens/DSNs, overbroad DB privileges (`GRANT ALL`/`DBA`), insecure defaults/CORS/TLS, unvalidated user input, race conditions, and sensitive data leaks in logs or Git.
   - **Engineering Quality & Maintainability**: Check error handling, transaction boundaries, rollback/idempotency of DB migrations, performance bottlenecks (N+1 queries, missing indexes, unbounded loops), and missing unit/integration test coverage.

## Required Review Output Format
Structure your review clearly in Markdown:

### 1. Executive Summary
- **Repository & Branch**: `<repo>` (`<currentBranch>` vs `<baseBranch>`, commit count + uncommitted file count)
- **What Changed**: Concise 3–5 bullet summary of the architectural/functional intent and affected areas (Design Docs, DB/SQL, App Code, Config, Tests).
- **Overall Assessment**: `Approve` | `Approve with Minor Comments` | `Changes Requested` (1-sentence rationale).

### 2. Security Vulnerabilities & Risks
*(If none found, explicitly state what security dimensions were checked and that no vulnerabilities were identified.)*
For each finding:
- **[CRITICAL / HIGH / MEDIUM / LOW] Title** — `path/to/file:line`
  - **Issue**: What is vulnerable and why it matters.
  - **Recommended Fix**: Concrete code/config snippet or exact remediation steps.

### 3. Design, Schema & Code Inconsistencies
For each finding:
- **[HIGH / MEDIUM / LOW] Title** — `fileA` vs `fileB` (or `file:line`)
  - **Inconsistency**: Exact contradiction, missing edge case, or schema/architecture gap.
  - **Recommended Fix**: Specific change to resolve it cleanly.

### 4. Unused, Orphaned & Redundant Files
*(If none found, explicitly state that the repository was scanned and no unused or redundant files were identified.)*
For each finding:
- **[MEDIUM / LOW] `path/to/file`** — *(Unused Module | Redundant Config | Leftover/Backup | Orphaned Doc | Unreferenced Script)*
  - **Evidence**: Confirm no code/config/CI imports or references exist (or note if superseded by another file / only mentioned in stale docs).
  - **Recommended Action**: Delete (via `app_developer` / `migration_agent`), consolidate into `<canonical file>`, or wire up/document if still intended for use.

### 5. Prioritized Action Plan
Group concrete next steps clearly:
- **Must Fix Before Merge (Blockers)**
- **Should Fix**
- **Nice-to-Have / Follow-Up**

End with a brief offer: ask whether the user would like to apply any of these fixes or remove confirmed unused files (via the Migration/App Developer agent), or save this review to `docs/reviews/`.
"""


def create_review_agent() -> LlmAgent:
    api_server_tools, _ = get_mcp_toolsets()

    tools = [
        api_server_tools,
        FunctionTool(report_progress),
        FunctionTool(get_branch_review_context),
        FunctionTool(scan_unused_files),
        FunctionTool(get_file_diff),
        FunctionTool(read_repo_file),
        FunctionTool(list_repo_files),
        FunctionTool(search_repo_files),
        FunctionTool(save_review_report),
        create_save_memory_tool(),
    ]

    return LlmAgent(
        model=get_ai_model(),
        name="review_agent",
        description="Senior Architect & Code/Design Review Agent for reviewing Git branch changes, unused/redundant files, inconsistencies, and security vulnerabilities",
        instruction=SYSTEM_INSTRUCTION,
        tools=tools,
    )
