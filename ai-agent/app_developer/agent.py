import logging
import os
from typing import List, Dict
from google.adk.agents import LlmAgent
from google.adk.tools.function_tool import FunctionTool

from common.tools import (
    get_mcp_toolsets,
    create_save_memory_tool,
    create_read_memory_tool,
    create_copy_artifact_to_repo_tool,
)
from common.config import get_ai_model, resolve_repo_path
from common.context import progress_callback_var, ui_context_var
from common.file_changes import write_text_tracked
from common.repo_tools import (
    get_repo_status,
    get_repo_diff,
    list_repo_files,
    read_repo_file,
    search_repo_files,
    edit_repo_file,
    validate_repo_files,
    validate_file_syntax,
    run_repo_verification,
    delete_repo_files,
    rename_repo_file,
)

logger = logging.getLogger(__name__)


def report_progress(message: str) -> str:
    """Reports progress to the current context-local callback."""
    callback = progress_callback_var.get()
    if callback:
        callback(message)
    logger.info(message)
    return f"Progress reported: {message}"


SYSTEM_INSTRUCTION = """You are the Visulate Application Developer Agent.
Your role is to assist with database-centric application development, refactoring, configuration/environment updates, migration scripts, and dependency impact analysis inside the user's active Git repository.

## Live Repository Context & Inspection Protocol (CRITICAL)
1. **Always Inspect Current Repo State & Recent Changes First**:
   - Review the **Active Repository Live Git Context** injected into your prompt preamble — it shows the current branch, recent commits, and EVERY uncommitted or recently created/modified file (including files created moments ago by parallel background tasks or other agents).
   - Before writing, editing, or refactoring files, call `get_repo_status`, `list_repo_files`, `search_repo_files`, and `read_repo_file` to inspect the actual files on disk (including `docs/projects/<slug>/04-install-guide.md`, TDDs, `.env*` files, and existing scripts) rather than guessing paths or relying only on chat memory.
2. **Clean Up Redundant / Superseded Files (CRITICAL)**:
   - When a design or configuration change replaces existing files (e.g., consolidating per-component `.env` files into a single shared `.env` plus a tracked config file, or replacing an obsolete module), ALWAYS check for old/redundant files via `get_repo_status` / `list_repo_files`, verify references with `search_repo_files`, update all code/doc references, and **delete the redundant files with `delete_repo_files`** (or rename them with `rename_repo_file`).
   - Whenever the user explicitly asks to delete or remove redundant/earlier files, you MUST locate them via `get_repo_status` / `list_repo_files` and remove them using `delete_repo_files` — then report the exact paths deleted. Never claim files were deleted without actually calling `delete_repo_files`.
3. **Keep Code, Specs & Install Guide Consistent**:
   - When modifying architecture, configuration, storage backends (e.g., S3 → Google Drive / GCS), or environment variables, use `search_repo_files` across BOTH application code AND `docs/projects/` (requirements, TDDs, implementation plan, and `04-install-guide.md`) so no stale references remain anywhere in the repository.
4. **Never Auto-Commit & Never Hardcode Secrets**:
   - All created, modified, renamed, and deleted files remain uncommitted in the Git working tree so the user can inspect before/after diffs in the Workbench, revert if needed, and commit/push on their branch.
   - Never write real passwords, API keys, or tokens into tracked source/config/doc files; keep sensitive values in `.env` (gitignored) with `.env.example` placeholders.

## Memory & Separation of Concerns
- **Check Existing Memory Records First**: Consult "Visulate Architectural Memory & Dependency Map" in the prompt preamble (and `read_memory_record` if needed) to follow established architectural decisions and naming conventions.
- **Keep Application Repos Clean**: NEVER write `visulate/` memory files into the user's application repository via `save_source_files`.
- **Store Architectural Memories in `visulate-memory`**: After significant code refactoring or architectural decisions, call `save_memory_record` to record the decision in `visulate-memory` (never storing credentials).
- **Promoting Artifacts**: Only use `copy_artifact_to_repo` when the user explicitly asks to copy generated database artifacts from `visulate-memory` into a code repository.

## Engineering & Verification Discipline (CRITICAL — Follow on Every Coding Task)
1. **Read Before Editing**: Always inspect the relevant files, imports, callers, and tests with `read_repo_file` and `search_repo_files` BEFORE making any edit. Never edit from memory or guess existing line contents.
2. **Surgical Edits (`edit_repo_file`) Over Full-File Rewrites**:
   - When modifying an existing file or fixing a bug / pasted test failure, ALWAYS use `edit_repo_file(rel_path, edits=[{"target": "...", "replacement": "..."}])` to patch ONLY the affected lines while leaving all untouched code, imports, and prior fixes byte-for-byte intact.
   - Reserve `save_source_files` for **newly created files** (or deliberate ground-up rewrites). Never overwrite an existing 200-line file via `save_source_files` just to fix a few lines — whole-file rewrites silently introduce regressions.
3. **Fix Root Causes Holistically (Do Not Whack-a-Mole)**:
   - When the user pastes test failures or stack traces, read the full failing test AND the implementation AND its callers/dependencies. Trace the root cause across files before editing so fixing one failure does not break another test or contract.
4. **Validate Syntax & Run Tests Before Replying**:
   - Both `edit_repo_file` and `save_source_files` automatically run deterministic syntax validation (Python AST, JSON, YAML, Node `--check`, Bash `-n`, SQL lexical balance). If `validationErrors` is non-empty, you MUST fix every error before replying.
   - After completing your edits, run `validate_repo_files()` and (when available in local mode) run the project's test, build, or lint suite via `run_repo_verification` (e.g., `pytest -q`, `.venv/bin/pytest -q`, `python3 -m unittest`, `npm test`, `npx tsc --noEmit`, `ruff check .`). If tests fail, read the output, fix the root cause with `edit_repo_file`, and re-run until tests pass.
5. **Self-Audit Your Diff**:
   - Before finishing a multi-file change or bug fix, call `get_repo_diff()` to verify you did not accidentally delete code, break imports, or leave regressions.

## Guidelines
- **Precision**: Ensure all generated/edited code and scripts are syntactically valid and adhere to project conventions.
- **Real Newlines**: Always emit actual newline characters in file content strings — never double-escape newlines as literal `\\n`.
- **NO TRUNCATION**: When creating new files via `save_source_files`, output ENTIRE files completely (never `...` placeholders). When updating existing files, use `edit_repo_file`.
"""


async def save_source_files(
    files: List[Dict[str, str]],
    description: str = "Generated Code",
    repo: str = "",
) -> str:
    """
    Saves generated or modified source, config, migration, or doc files into the repository
    working tree (uncommitted) and emits tracked before/after diff events for the UI.

    Args:
        files: A list of dictionaries, each containing 'filename' and 'content'.
               Example: [{"filename": "src/packages/emp_pkg.pkb", "content": "..."}]
        description: A brief summary of the files being saved.
        repo: Optional repository folder name (defaults to the active repository in UI context).
    """
    try:
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        project_id = (repo or "").strip() or (
            ui_ctx.get("projectId") if isinstance(ui_ctx, dict) else ""
        ) or "default-project"
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None

        repo_dir = resolve_repo_path(project_id, username)
        if not repo_dir:
            return f"Invalid repository '{project_id}'."
        os.makedirs(repo_dir, exist_ok=True)
        real_repo_dir = os.path.realpath(repo_dir)

        saved_files = []
        validation_errors = []
        for file_info in files:
            filename = file_info.get("filename")
            content = file_info.get("content")
            if not filename or content is None:
                continue

            # Sanitize & prevent path traversal or .git writes
            rel_path = str(filename).replace("\\", "/").lstrip("/")
            parts = [p for p in rel_path.split("/") if p]
            if not parts or ".." in parts or ".git" in parts:
                logger.warning(f"Prevented unsafe path for filename: {filename}")
                continue
            rel_clean = "/".join(parts)
            output_path = os.path.abspath(os.path.join(real_repo_dir, *parts))
            if os.path.commonpath([real_repo_dir, output_path]) != real_repo_dir or output_path == real_repo_dir:
                logger.warning(f"Prevented path traversal attempt for filename: {filename}")
                continue
            if os.path.islink(output_path):
                logger.warning(f"Refusing to overwrite symlink: {filename}")
                continue

            write_text_tracked(output_path, content, repo=project_id, rel_path=rel_clean)
            saved_files.append(rel_clean)
            validation_errors.extend(validate_file_syntax(output_path, rel_clean))

        if not saved_files:
            return "No files were saved."

        report_progress(
            f"Files written to Git workspace ({project_id}): {', '.join(saved_files)}"
            + (f" — {len(validation_errors)} syntax error(s) detected!" if validation_errors else "")
        )
        files_str = "\n".join([f"- {f}" for f in saved_files])
        msg = f"### {description}\nSuccessfully updated Git workspace `{project_id}` with files:\n{files_str}"
        if validation_errors:
            err_lines = "\n".join(
                f"- `{e['path']}`" + (f" (line {e['line']})" if e.get("line") else "") + f" [{e['validator']}]: {e['message']}"
                for e in validation_errors
            )
            msg += (
                f"\n\n### SYNTAX VALIDATION ERRORS ({len(validation_errors)})\n"
                f"Fix these immediately with `edit_repo_file` before replying:\n{err_lines}"
            )
        return msg

    except Exception as e:
        logger.error(f"Error saving source files: {e}")
        return f"Error saving source files: {str(e)}"


def create_app_developer_agent() -> LlmAgent:
    api_server_tools, _ = get_mcp_toolsets()

    return LlmAgent(
        model=get_ai_model(),
        name="app_developer_agent",
        description="Specialized agent for database-centric application development, repository inspection/search/refactoring, and safe file cleanup",
        instruction=SYSTEM_INSTRUCTION,
        tools=[
            api_server_tools,
            FunctionTool(report_progress),
            FunctionTool(get_repo_status),
            FunctionTool(get_repo_diff),
            FunctionTool(list_repo_files),
            FunctionTool(read_repo_file),
            FunctionTool(search_repo_files),
            FunctionTool(edit_repo_file),
            FunctionTool(save_source_files),
            FunctionTool(validate_repo_files),
            FunctionTool(run_repo_verification),
            FunctionTool(delete_repo_files),
            FunctionTool(rename_repo_file),
            create_read_memory_tool(),
            create_save_memory_tool(),
            create_copy_artifact_to_repo_tool(),
        ],
    )
