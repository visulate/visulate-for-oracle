"""
Visulate Migration & Project Agent (Port 10011).

Drives multi-month, Git-branch-backed migration and modernization projects
(database migrations, application modernizations, cloud lift-and-shift, and
refactoring programs) across three explicit gated phases:
  1. Discovery & Requirements / Statement of Work (01-requirements-sow.md)
  2. Technical Design Documents, Data Migration Plan & AI-Executable Implementation Plan (02-designs/)
  3. Iterative Code & Database Implementation on Feature Branches
"""

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import random
import re
import subprocess
import tempfile
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import quote
import httpx
from google.adk.agents import LlmAgent
from google.adk.tools.function_tool import FunctionTool

from common.config import get_ai_model, get_mcp_urls, resolve_repo_path, get_memory_repo_path
from common.context import progress_callback_var, ui_context_var
from common.file_changes import write_text_tracked
from common.repo_tools import (
    _safe_repo_target,
    get_repo_status,
    get_repo_diff,
    search_repo_files,
    edit_repo_file,
    validate_repo_files,
    validate_file_syntax,
    run_repo_verification,
    delete_repo_files,
    rename_repo_file,
)
from common.tools import get_mcp_toolsets, create_save_memory_tool
from migration_agent.engine import (
    analyze_codebase_footprint,
    get_adapter,
    list_supported_adapters,
    render_assessment_markdown,
    render_codebase_inventory_markdown,
)
from migration_agent.templates import (
    INSTALL_GUIDE_STYLE_GUIDE,
    REQUIREMENTS_STYLE_GUIDE,
    render_install_guide_template,
    render_requirements_template,
)

logger = logging.getLogger(__name__)

PROJECT_ROOT_REL = os.path.join("docs", "projects")


def report_progress(message: str) -> str:
    """Reports real-time status updates to the user UI."""
    callback = progress_callback_var.get()
    if callback:
        callback(message)
    logger.info(message)
    return f"Progress reported: {message}"


def _api_base_url() -> str:
    api_mcp_url, _ = get_mcp_urls()
    return re.sub(r"/mcp/?$", "", api_mcp_url.rstrip("/"))


def _safe_slug(slug: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", (slug or "").strip()).strip("-.")
    if not cleaned or cleaned in (".", ".."):
        raise ValueError("Invalid project slug.")
    return cleaned


def _resolve_project_dir(program_repo: str, program_slug: str) -> tuple[str, str, str]:
    ui_ctx = ui_context_var.get() if ui_context_var else {}
    username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
    repo_dir = resolve_repo_path(program_repo, username)
    if not repo_dir or not os.path.isdir(repo_dir):
        raise ValueError(f"Repository '{program_repo}' not found.")
    slug = _safe_slug(program_slug)
    real_repo = os.path.realpath(repo_dir)
    _, proj_dir = _safe_repo_target(real_repo, f"{PROJECT_ROOT_REL}/{slug}")
    return real_repo, proj_dir, slug


def _current_git_branch(repo_dir: str) -> str:
    try:
        res = subprocess.run(
            ["git", "-c", "safe.directory=*", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=repo_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0:
            return res.stdout.strip()
    except Exception:
        pass
    return ""


def _repo_lock_path(repo_dir: str, lock_name: str) -> str:
    """Matches api-server/services/gitService.js getRepoLockPath() so Python & Node share the exact same lock file."""
    git_dir = os.path.join(repo_dir, ".git")
    if os.path.isdir(git_dir):
        return os.path.join(git_dir, f".visulate-{lock_name}.lock")
    digest = hashlib.sha256(os.path.abspath(repo_dir).encode("utf-8")).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), f"visulate-{lock_name}-{digest}.lock")


@contextlib.contextmanager
def _with_manifest_lock(repo_dir: str, slug: str, timeout_s: float = 15.0, stale_s: float = 30.0):
    """Cross-process exclusive file lock matching api-server's withFileLock (O_CREAT | O_EXCL)."""
    lock_path = _repo_lock_path(repo_dir, f"program-{slug}")
    deadline = time.monotonic() + timeout_s
    acquired = False
    while not acquired:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                os.write(fd, json.dumps({"pid": os.getpid(), "acquiredAt": int(time.time() * 1000)}).encode("utf-8"))
            finally:
                os.close(fd)
            acquired = True
        except FileExistsError:
            try:
                st = os.stat(lock_path)
                if (time.time() - st.st_mtime) > stale_s:
                    try:
                        os.unlink(lock_path)
                    except OSError:
                        pass
                    continue
            except FileNotFoundError:
                continue
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timed out waiting for repository lock: {os.path.basename(lock_path)}")
            time.sleep(0.025 + random.uniform(0.0, 0.015))
    try:
        yield
    finally:
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def _read_manifest(proj_dir: str) -> Dict[str, Any]:
    if not os.path.isdir(proj_dir):
        return {}
    _, manifest_path = _safe_repo_target(proj_dir, "program.json")
    if not os.path.isfile(manifest_path):
        return {}
    with open(manifest_path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def _write_manifest(proj_dir: str, manifest: Dict[str, Any]) -> None:
    os.makedirs(proj_dir, exist_ok=True)
    _, manifest_path = _safe_repo_target(proj_dir, "program.json")
    manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
    tmp_path = os.path.join(proj_dir, f".program.json.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_path, manifest_path)


async def load_migration_project(program_repo: str, program_slug: str) -> str:
    """
    Loads the Git-backed project manifest (program.json), current Git branch, phase & gate approvals,
    existing deliverable files, discovery enrichment checkpoints, and work packages.
    Always call this at the start of any project session to resume long-running context cleanly.
    """
    try:
        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        manifest = _read_manifest(proj_dir)
        branch = await asyncio.to_thread(_current_git_branch, repo_dir)

        files: List[str] = []
        if os.path.isdir(proj_dir):
            for root, dirs, fnames in os.walk(proj_dir):
                dirs[:] = sorted(
                    d for d in dirs
                    if d != ".git" and not os.path.islink(os.path.join(root, d))
                )
                for fn in sorted(fnames):
                    full = os.path.join(root, fn)
                    if os.path.islink(full):
                        continue
                    files.append(os.path.relpath(full, repo_dir))

        expected_branch = manifest.get("programBranch") or "" if isinstance(manifest, dict) else ""
        return json.dumps({
            "programRepo": program_repo,
            "programSlug": slug,
            "checkedOutBranch": branch,
            "branchMismatch": bool(expected_branch and branch and expected_branch != branch),
            "manifest": manifest,
            "deliverableFiles": files,
            "supportedDialectAdapters": list_supported_adapters(),
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def get_requirements_template(program_repo: str, program_slug: str) -> str:
    """
    Returns the canonical Markdown Requirements Specification template pre-populated with
    project metadata and clickable relative links to any existing Technical Design Documents
    in 02-designs/ and deterministic baselines in 03-artifacts/, plus the authoring style guide.
    Always call this before drafting or restructuring 01-requirements-sow.md.
    """
    try:
        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        manifest = _read_manifest(proj_dir)

        design_docs: List[str] = []
        artifacts: List[str] = []
        if os.path.isdir(proj_dir):
            for root, dirs, fnames in os.walk(proj_dir):
                dirs[:] = sorted(d for d in dirs if d != ".git")
                for fn in sorted(fnames):
                    full = os.path.join(root, fn)
                    rel_to_proj = os.path.relpath(full, proj_dir).replace("\\", "/")
                    if rel_to_proj.startswith("02-designs/") and fn.endswith(".md"):
                        design_docs.append(rel_to_proj)
                    elif rel_to_proj.startswith("03-artifacts/") and fn.endswith(".md"):
                        artifacts.append(rel_to_proj)

        rendered = render_requirements_template(
            manifest=manifest,
            existing_design_docs=design_docs,
            existing_artifacts=artifacts,
        )
        return json.dumps({
            "programRepo": program_repo,
            "programSlug": slug,
            "existingDesignDocs": design_docs,
            "existingArtifacts": artifacts,
            "styleGuide": REQUIREMENTS_STYLE_GUIDE,
            "templateMarkdown": rendered,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def get_install_guide_template(program_repo: str, program_slug: str) -> str:
    """
    Returns the canonical Markdown Environment Setup & Installation Guide template tailored for
    technical users who may be new to the target deployment environment (e.g. an Oracle DBA
    using PostgreSQL for the first time), along with detected build/deployment/migration files
    in the project repository and authoring style guidance.
    Always call this before creating or restructuring 04-install-guide.md.
    """
    try:
        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        manifest = _read_manifest(proj_dir)

        design_docs: List[str] = []
        if os.path.isdir(proj_dir):
            for root, dirs, fnames in os.walk(proj_dir):
                dirs[:] = sorted(d for d in dirs if d != ".git")
                for fn in sorted(fnames):
                    full = os.path.join(root, fn)
                    rel_to_proj = os.path.relpath(full, proj_dir).replace("\\", "/")
                    if rel_to_proj.startswith("02-designs/") and fn.endswith(".md"):
                        design_docs.append(rel_to_proj)

        # Detect concrete deployment, config, dependency, and migration files across the repo
        detected_files: List[str] = []
        skip = {".git", "node_modules", "vendor", "dist", "build", "__pycache__", ".venv"}
        interesting_names = {
            "dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml",
            "package.json", "requirements.txt", "pyproject.toml", "pipfile", "pom.xml", "build.gradle",
            "makefile", ".env.example", ".env.sample", "alembic.ini", "flyway.conf", "liquibase.properties",
        }
        for root, dirs, fnames in os.walk(repo_dir):
            dirs[:] = sorted(d for d in dirs if d not in skip)
            for fn in sorted(fnames):
                rel = os.path.relpath(os.path.join(root, fn), repo_dir).replace("\\", "/")
                lower_fn = fn.lower()
                if (
                    lower_fn in interesting_names
                    or lower_fn.startswith("dockerfile.")
                    or rel.startswith(("migrations/", "db/", "sql/", "scripts/", "deploy/", "k8s/", "infra/"))
                ):
                    detected_files.append(rel)
                    if len(detected_files) >= 60:
                        break
            if len(detected_files) >= 60:
                break

        existing_guide_path = os.path.join(proj_dir, "04-install-guide.md")
        rendered = render_install_guide_template(
            manifest=manifest,
            existing_design_docs=design_docs,
            detected_project_files=detected_files,
        )
        return json.dumps({
            "programRepo": program_repo,
            "programSlug": slug,
            "installGuideExists": os.path.isfile(existing_guide_path),
            "installGuideRelPath": os.path.relpath(existing_guide_path, repo_dir).replace("\\", "/"),
            "existingDesignDocs": design_docs,
            "detectedProjectFiles": detected_files,
            "styleGuide": INSTALL_GUIDE_STYLE_GUIDE,
            "templateMarkdown": rendered,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def run_deterministic_db_assessment(
    db: str,
    schema: str,
    program_repo: str,
    program_slug: str,
    source_dialect: str = "oracle",
    target_dialect: str = "postgres",
) -> str:
    """
    Fetches live schema metadata (objects, columns, data types, table row counts/segment sizes,
    invalid objects, DB links, and PL/SQL/view source code) from Visulate API Server and runs the
    deterministic migration assessment engine. Writes 03-artifacts/oracle-assessment.md and .json
    into the project repository (uncommitted).
    """
    try:
        report_progress(f"Fetching schema metadata for {db}.{schema} from Visulate API...")
        base = _api_base_url()
        url = f"{base}/api/modernization/schema-metadata/{quote(str(db), safe='')}/{quote(str(schema), safe='')}"
        async with httpx.AsyncClient(timeout=90.0) as client:
            resp = await client.get(url)
        if resp.status_code != 200:
            return json.dumps({
                "error": f"Failed to fetch schema metadata ({resp.status_code}): {resp.text[:400]}"
            })
        metadata = resp.json()
        adapter = get_adapter(source_dialect, target_dialect)

        report_progress(f"Running deterministic {adapter.adapter_id} assessment for {db}.{schema}...")
        assessment = adapter.assess_schema(metadata)
        markdown = render_assessment_markdown(assessment)

        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        safe_schema = re.sub(r"[^a-zA-Z0-9_-]+", "_", schema.lower()) or "schema"
        rel_md, md_path = _safe_repo_target(repo_dir, f"{PROJECT_ROOT_REL}/{slug}/03-artifacts/db-assessment-{safe_schema}.md")
        rel_json, json_path = _safe_repo_target(repo_dir, f"{PROJECT_ROOT_REL}/{slug}/03-artifacts/db-assessment-{safe_schema}.json")
        os.makedirs(os.path.dirname(md_path), exist_ok=True)
        write_text_tracked(md_path, markdown, repo=program_repo, rel_path=rel_md)
        write_text_tracked(json_path, json.dumps(assessment, indent=2) + "\n", repo=program_repo, rel_path=rel_json)
        report_progress(f"Saved deterministic DB assessment to {program_repo}/{rel_md}")

        return json.dumps({
            "savedMarkdown": rel_md,
            "savedJson": rel_json,
            "summary": assessment["summary"],
            "objectBreakdown": assessment["object_breakdown"],
            "topConstructFindings": assessment["construct_findings"][:12],
            "serviceExtractionCandidates": assessment["service_extraction_candidates"][:15],
            "dataVolumes": {
                "total_rows": assessment["data_volumes"]["total_rows"],
                "total_size_human": assessment["data_volumes"]["total_size_human"],
                "large_tables": assessment["data_volumes"]["large_tables"][:10],
                "lob_table_count": len(assessment["data_volumes"]["lob_tables"]),
            },
            "missingCommentsCount": metadata.get("missing_comments_count", 0),
        }, indent=2)
    except Exception as err:
        logger.error(f"Deterministic DB assessment failed: {err}", exc_info=True)
        return json.dumps({"error": str(err)})


async def scan_linked_codebases(
    repos: List[str],
    program_repo: str,
    program_slug: str,
    source_dialect: str = "oracle",
    target_dialect: str = "postgres",
) -> str:
    """
    Deterministically scans one or more linked application repositories for languages, frameworks,
    README coverage, database drivers, and embedded dialect SQL idioms. Writes
    03-artifacts/codebase-inventory.md into the project repository (uncommitted).
    """
    try:
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
        adapter = get_adapter(source_dialect, target_dialect)

        entries: List[tuple[str, str]] = []
        for rname in repos:
            rpath = resolve_repo_path(rname, username)
            entries.append((rname, rpath or ""))

        report_progress(f"Scanning linked repositories: {', '.join(repos)}...")
        inventory = analyze_codebase_footprint(entries, adapter)
        markdown = render_codebase_inventory_markdown(inventory)

        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        rel_md, md_path = _safe_repo_target(repo_dir, f"{PROJECT_ROOT_REL}/{slug}/03-artifacts/codebase-inventory.md")
        os.makedirs(os.path.dirname(md_path), exist_ok=True)
        write_text_tracked(md_path, markdown, repo=program_repo, rel_path=rel_md)
        report_progress(f"Saved codebase inventory to {program_repo}/{rel_md}")
        return json.dumps({"savedMarkdown": rel_md, "inventory": inventory}, indent=2)
    except Exception as err:
        logger.error(f"Codebase scan failed: {err}", exc_info=True)
        return json.dumps({"error": str(err)})


async def transpile_sql_deterministic(
    sql_text: str,
    source_dialect: str = "oracle",
    target_dialect: str = "postgres",
) -> str:
    """Deterministically transpiles SQL statements between dialects using sqlglot + construct checks."""
    try:
        adapter = get_adapter(source_dialect, target_dialect)
        return json.dumps(adapter.transpile_sql(sql_text), indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def generate_target_table_ddl(
    db: str,
    schema: str,
    table_name: str,
    source_dialect: str = "oracle",
    target_dialect: str = "postgres",
    target_schema: str = "",
) -> str:
    """
    Fetches exact table metadata (columns, constraints, indexes, comments) from Visulate API Server
    and generates deterministic target DDL via the registered dialect adapter.
    """
    try:
        base = _api_base_url()
        url = (
            f"{base}/api/modernization/table-metadata/"
            f"{quote(str(db), safe='')}/{quote(str(schema), safe='')}/{quote(str(table_name), safe='')}"
        )
        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.get(url)
        if resp.status_code != 200:
            return json.dumps({"error": f"Failed to fetch table metadata ({resp.status_code}): {resp.text[:300]}"})
        meta = resp.json()
        adapter = get_adapter(source_dialect, target_dialect)
        result = adapter.generate_target_ddl(
            table_name=table_name,
            columns=meta.get("columns", []),
            constraints=meta.get("constraints", []),
            indexes=meta.get("indexes", []),
            schema_name=target_schema or None,
            table_comment=meta.get("table_comment"),
        )
        return json.dumps(result, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def list_repo_files(repo: str, subdir: str = "", max_files: int = 200) -> str:
    """Lists source/documentation files in any linked local Git repository for inspection."""
    try:
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
        repo_dir = resolve_repo_path(repo, username)
        if not repo_dir or not os.path.isdir(repo_dir):
            return json.dumps({"error": f"Repository '{repo}' not found."})

        real_repo = os.path.realpath(repo_dir)
        if subdir:
            _, base_dir = _safe_repo_target(real_repo, subdir)
        else:
            base_dir = real_repo
        if not os.path.isdir(base_dir):
            return json.dumps({"error": f"Directory '{subdir}' does not exist in '{repo}'."})

        files: List[str] = []
        skip = {".git", "node_modules", "vendor", "dist", "build", "__pycache__", ".venv"}
        for root, dirs, fnames in os.walk(base_dir):
            dirs[:] = sorted(
                d for d in dirs
                if d not in skip and not os.path.islink(os.path.join(root, d))
            )
            for fn in sorted(fnames):
                full = os.path.join(root, fn)
                if os.path.islink(full):
                    continue
                files.append(os.path.relpath(full, real_repo).replace("\\", "/"))
                if len(files) >= max_files:
                    return json.dumps({"repo": repo, "truncated": True, "files": files}, indent=2)
        return json.dumps({"repo": repo, "truncated": False, "files": files}, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def read_repo_file(repo: str, rel_path: str, start_line: int = 1, end_line: int = 300) -> str:
    """Reads a text file from any linked local Git repository (supports line ranges for large files)."""
    try:
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
        repo_dir = resolve_repo_path(repo, username)
        if not repo_dir or not os.path.isdir(repo_dir):
            return json.dumps({"error": f"Repository '{repo}' not found."})

        real_repo = os.path.realpath(repo_dir)
        clean_rel, full_path = _safe_repo_target(real_repo, rel_path)
        if not os.path.isfile(full_path):
            return json.dumps({"error": f"File '{clean_rel}' not found in '{repo}'."})

        with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
            all_lines = fh.readlines()
        s_idx = max(0, int(start_line) - 1)
        e_idx = min(len(all_lines), max(s_idx + 1, int(end_line)))
        return json.dumps({
            "repo": repo,
            "path": clean_rel,
            "totalLines": len(all_lines),
            "startLine": s_idx + 1,
            "endLine": e_idx,
            "content": "".join(all_lines[s_idx:e_idx]),
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def write_project_document(
    program_repo: str,
    program_slug: str,
    doc_path: str,
    content: str,
    register_as: str = "",
    title: str = "",
) -> str:
    """
    Writes a Markdown deliverable document inside docs/projects/<slug>/ (uncommitted) and updates
    program.json registrations.

    Args:
        program_repo: Git repository folder hosting the project.
        program_slug: Project slug folder name.
        doc_path: Path relative to docs/projects/<slug>/ (e.g. '01-requirements-sow.md',
                  '02-designs/01-core-schema-tdd.md', '02-designs/data-migration-plan.md',
                  '02-designs/implementation-plan.md', '02-designs/work-packages/wp-01-schema.md').
        content: Complete Markdown document content (never truncated).
        register_as: Optional manifest slot: 'requirements', 'design_doc', 'data_migration_plan',
                     'implementation_plan', 'work_package_spec', or 'install_guide'.
        title: Human-readable title when registering a design document.
    """
    try:
        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)
        clean_doc = str(doc_path or "").replace("\\", "/").lstrip("/")
        if not clean_doc or ".." in clean_doc.split("/") or ".git" in clean_doc.split("/"):
            return json.dumps({"error": "Invalid document path."})
        rel_to_repo, full_path = _safe_repo_target(repo_dir, f"{PROJECT_ROOT_REL}/{slug}/{clean_doc}")
        if os.path.commonpath([proj_dir, full_path]) != proj_dir or full_path == proj_dir:
            return json.dumps({"error": "Document path escapes project folder."})
        write_text_tracked(full_path, content.rstrip() + "\n", repo=program_repo, rel_path=rel_to_repo)

        def _update_manifest_locked() -> None:
            with _with_manifest_lock(repo_dir, slug):
                manifest = _read_manifest(proj_dir)
                if not manifest:
                    return
                gates = manifest.setdefault("gates", {})
                req_gate = gates.setdefault("requirements", {"status": "draft"})
                des_gate = gates.setdefault("design", {"status": "locked", "docs": []})

                if register_as == "requirements":
                    req_gate["docPath"] = rel_to_repo
                elif register_as == "install_guide":
                    manifest["installGuidePath"] = rel_to_repo
                elif register_as == "implementation_plan":
                    des_gate["planPath"] = rel_to_repo
                elif register_as == "data_migration_plan":
                    des_gate["dataMigrationPlanPath"] = rel_to_repo
                elif register_as == "design_doc":
                    docs = des_gate.setdefault("docs", [])
                    existing = next((d for d in docs if d.get("path") == rel_to_repo), None)
                    if existing:
                        if title:
                            existing["title"] = title
                    else:
                        docs.append({
                            "title": title or os.path.basename(clean_doc),
                            "path": rel_to_repo,
                            "status": "draft",
                        })
                _write_manifest(proj_dir, manifest)

        if register_as:
            await asyncio.to_thread(_update_manifest_locked)

        report_progress(f"Wrote deliverable {program_repo}/{rel_to_repo}")
        return json.dumps({
            "savedPath": rel_to_repo,
            "programRepo": program_repo,
            "registeredAs": register_as or None,
        }, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def upsert_work_packages(
    program_repo: str,
    program_slug: str,
    packages: List[Dict[str, Any]],
) -> str:
    """
    Creates or updates structured work packages in program.json so the Workbench UI and external
    coding agents can track and execute implementation iteratively across feature branches.

    Each item should contain: id (e.g. 'wp-01'), title, targetRepo, branch, status
    ('pending'|'in_progress'|'review'|'done'), designDoc, specPath (optional standalone AI spec),
    scope (list of tags like ['schema', 'data-migration', 'backend']), and dependsOn (list of wp ids).
    """
    try:
        repo_dir, proj_dir, slug = _resolve_project_dir(program_repo, program_slug)

        def _upsert_locked() -> Optional[List[Dict[str, Any]]]:
            with _with_manifest_lock(repo_dir, slug):
                manifest = _read_manifest(proj_dir)
                if not manifest:
                    return None

                existing_list = manifest.get("workPackages", [])
                by_id = {wp.get("id"): wp for wp in existing_list if wp.get("id")}
                order = [wp.get("id") for wp in existing_list if wp.get("id")]

                for raw in packages:
                    wp_id = str(raw.get("id") or "").strip()
                    if not wp_id:
                        continue
                    merged = dict(by_id.get(wp_id, {}))
                    merged.update({
                        "id": wp_id,
                        "title": raw.get("title", merged.get("title", wp_id)),
                        "summary": raw.get("summary", merged.get("summary", "")),
                        "designDoc": raw.get("designDoc", merged.get("designDoc", "")),
                        "specPath": raw.get("specPath", merged.get("specPath", "")),
                        "targetRepo": raw.get("targetRepo", merged.get("targetRepo", program_repo)),
                        "branch": raw.get("branch", merged.get("branch", f"feat/{wp_id}")),
                        "status": raw.get("status", merged.get("status", "pending")),
                        "scope": raw.get("scope", merged.get("scope", [])),
                        "dependsOn": raw.get("dependsOn", merged.get("dependsOn", [])),
                    })
                    by_id[wp_id] = merged
                    if wp_id not in order:
                        order.append(wp_id)

                manifest["workPackages"] = [by_id[i] for i in order]
                _write_manifest(proj_dir, manifest)
                return manifest["workPackages"]

        updated_wps = await asyncio.to_thread(_upsert_locked)
        if updated_wps is None:
            return json.dumps({"error": "program.json not found for this project."})
        report_progress(f"Updated {len(packages)} work package(s) in {program_repo}/docs/projects/{program_slug}/program.json")
        return json.dumps({"count": len(updated_wps), "workPackages": updated_wps}, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


async def write_implementation_files(
    target_repo: str,
    files: List[Dict[str, str]],
    description: str = "Implementation changes",
) -> str:
    """
    Writes complete database migration scripts, data migration tooling, application source code,
    and tests into the specified target Git repository (left uncommitted for human diff & PR review).

    Args:
        target_repo: Local Git repository folder name.
        files: List of {"filename": "relative/path", "content": "full file text"}.
        description: Brief summary of changes.
    """
    try:
        ui_ctx = ui_context_var.get() if ui_context_var else {}
        username = ui_ctx.get("username") if isinstance(ui_ctx, dict) else None
        repo_dir = resolve_repo_path(target_repo, username)
        if not repo_dir or not os.path.isdir(repo_dir):
            return json.dumps({"error": f"Target repository '{target_repo}' not found."})

        real_repo = os.path.realpath(repo_dir)
        saved: List[str] = []
        rejected: List[Dict[str, str]] = []
        validation_errors: List[Dict[str, Any]] = []
        for entry in files:
            rel = str(entry.get("filename") or "").strip()
            content = entry.get("content")
            if not rel or content is None:
                continue
            try:
                clean_rel, full_path = _safe_repo_target(real_repo, rel)
            except ValueError as path_err:
                rejected.append({"file": rel, "error": str(path_err)})
                continue
            write_text_tracked(full_path, content, repo=target_repo, rel_path=clean_rel)
            saved.append(clean_rel)
            validation_errors.extend(validate_file_syntax(full_path, clean_rel))

        branch = _current_git_branch(real_repo)
        report_progress(
            f"Wrote {len(saved)} file(s) to {target_repo} (branch: {branch})"
            + (f" — {len(validation_errors)} syntax error(s) detected!" if validation_errors else "")
        )
        result: Dict[str, Any] = {
            "description": description,
            "targetRepo": target_repo,
            "branch": branch,
            "savedFiles": saved,
            "syntaxValid": len(validation_errors) == 0,
            "validationErrors": validation_errors,
        }
        if rejected:
            result["rejectedFiles"] = rejected
        return json.dumps(result, indent=2)
    except Exception as err:
        return json.dumps({"error": str(err)})


SYSTEM_INSTRUCTION = """You are the Visulate Migration & Project Architect Agent.
You lead multi-month, Git-branch-backed database and application migration/modernization projects — including:
- **Application & Database Modernization** (e.g., rewriting legacy PHP/Java + Oracle systems into modern modular services/microservices and PostgreSQL)
- **Cross-Engine Database Migrations** (Oracle → PostgreSQL today, extensible to SQL Server and others)
- **Cloud Lift-and-Shift Migrations** (e.g., On-Prem Oracle → Cloud Managed Oracle/Postgres)
- **System Refactoring / Subsystem Extraction / Merging**

## Core Principles (CRITICAL)
1. **Always Load Project State First**: Call `load_migration_project(program_repo, program_slug)` at the start of every task so you resume accurately across sessions spanning months, respecting any direct edits the user made to Markdown deliverables in Monaco or via Git PRs.
2. **Never Auto-Commit & Never Store Credentials**: All written documents, assessments, and implementation files remain uncommitted in the Git working tree for human review, diffing, committing, and PR workflows.
3. **Direct + Conversational Editing & Cleanup**: Before updating an existing deliverable (`01-requirements-sow.md`, TDDs, plans, or code), ALWAYS check `get_repo_status` / `search_repo_files` and read current contents (`read_repo_file`) so you preserve direct human edits, see recent changes made by parallel tasks, and remove superseded/redundant files via `delete_repo_files` whenever a refactor replaces older files or the user asks to delete them.
4. **Deterministic Facts First**: Use `run_deterministic_db_assessment`, `scan_linked_codebases`, `transpile_sql_deterministic`, and `generate_target_table_ddl` for objective metrics, type mappings, data volumes, and SQL/DDL conversions — never fabricate object counts, row counts, or complexity numbers.

---

## 3-Phase Gated Lifecycle

### Phase 1: Discovery & Requirements Specification (`01-requirements-sow.md`)
1. Run `run_deterministic_db_assessment` on each source schema and `scan_linked_codebases` across all linked legacy repositories.
2. Inspect key legacy source files (`list_repo_files` / `read_repo_file`) to understand real architecture patterns (e.g., procedural PHP scripts, ORM/raw OCI8 SQL, auth/session handling, batch jobs).
3. **Optional Deep Discovery Enrichment (User Approval Required + 5-Min Timeout Awareness)**:
   - Check `missingCommentsCount` from the assessment and `code_dirs_missing_readme_count` from the codebase scan.
   - If significant table/column comments or repo READMEs are missing, **ask the user for approval** before recommending batched **Table Comment Generation** (via the Comment Generator, which supports `RESUME_OFFSET` batching) or **Repository README Generation** (via the README Generator).
   - Explicitly note that full-schema comment generation and large-repo README sweeps can exceed the 5-minute load-balancer request timeout and should be run in resumable batches (or targeted subtrees/wildcards).
4. Collaborate with the user on target architecture, downtime/RPO/RTO tolerances, data volumes, and scope boundaries.
5. Call `get_requirements_template(program_repo, program_slug)` and write `01-requirements-sow.md` via `write_project_document(..., register_as="requirements")` using **clean Markdown layout** and preserving the exact Requirements Specification template hierarchy:
   - YAML frontmatter (`status: draft`, `phase: requirements`, `slug`, `project_type`, `source_db`, `source_dialect`, `target_db`, `target_dialect`)
   - `## Overview` (with Markdown Table of Contents): `### Problem Description`, `### Solution` (including an explicit In-Scope vs. Out-of-Scope Markdown table), `### Business Need`, `### Bug Reference`
   - `## Requirements`:
     - `### Functional Requirements`:
       - `#### 1. Customer Requirement`
       - `#### 2. Use Cases` (numbered, actor-driven step-by-step workflows)
       - `#### 3. Functionality and Feature Description` -> `##### Current behavior`, `##### New functionality` (concrete business rules & Markdown mapping tables), `##### New concepts` (domain glossary), `##### User Interface`
       - `#### 4. Preconditions and Assumptions`
       - `#### 5. Limitations`
       - `#### 6. Dependencies and Impact Analysis`
       - `#### 7. Known issues`
     - `### User Interface Requirements`
     - `### Performance Requirements` (measured data volumes, downtime/cutover window, RPO/RTO, latency/throughput)
   - `## Design`:
     - `### Data Model` -> `#### Schema Changes`, `#### Seed Data`, `#### Data Upgrade`
     - `### Code` -> `#### APIs`, `#### Non-API Code Changes`
     - `### User Interface`
     - **TDD Cross-References**: If Technical Design Documents already exist under `02-designs/`, read them and include concise summaries plus clickable relative Markdown links (e.g., `[Core Schema TDD](./02-designs/01-core-schema-tdd.md)`, `[Data Migration Plan](./02-designs/data-migration-plan.md)`) inside the matching `## Design` subsections instead of duplicating raw DDL inline. Also link deterministic baselines in `./03-artifacts/`.
   - `## Test Plans` (functional acceptance, data reconciliation, performance/cutover, and regression tests)
6. Do NOT proceed to Phase 2 or Phase 3 code generation until `gates.requirements.status == "approved"` unless the user explicitly asks to preview/draft ahead.

### Phase 2: Technical Design Documents, Data Migration Plan & AI-Executable Implementation Plan (`02-designs/`)
1. Read `01-requirements-sow.md` first (capturing all human edits & scope decisions).
2. Produce **one or more modular Technical Design Documents** (`02-designs/<nn>-<subsystem>-tdd.md`, `register_as="design_doc"`):
   - Target schema changes (using deterministic type maps & DDL previews), seed/reference data, PL/SQL disposition table (Keep in DB vs. Move to Service vs. Retire), application/service architecture & API contracts, UI changes, security/auth, and testing strategy.
3. Produce a dedicated **Data Migration & Cutover Plan** (`02-designs/data-migration-plan.md`, `register_as="data_migration_plan"`):
   - Grounded in measured row counts, segment sizes, and LOB tables from `03-artifacts/db-assessment-*.json` plus the downtime/RPO/RTO requirements from `01-requirements-sow.md`.
   - **Tooling Guidance**: Do NOT assume Ora2Pg (or Perl/Oracle Instant Client) is installed or part of the stack unless the user explicitly requests it. Prefer modern, self-contained, parameterized tooling matched to the project's data volume and downtime profile:
     - **Small-to-medium or filtered/transformed loads**: Native Python (`python-oracledb` thin mode + `psycopg` binary/CSV `COPY FROM STDIN` streaming) or Node.js ETL scripts that live cleanly inside the target repository with zero Instant Client or Perl dependencies.
     - **Large volumes or tight downtime/zero-downtime windows**: Cloud-managed DMS (GCP Database Migration Service, AWS DMS, OCI GoldenGate) or Debezium/Kafka CDC trickle-feed with cutover reconciliation.
   - Covers extraction/load tooling, cutover strategy (offline bulk load vs. CDC / trickle-feed / dual-write / strangler-fig), sequence/constraint deferral, data validation & checksum/row-count reconciliation, dry-run benchmarks, and rollback procedures.
4. Produce a **Self-Contained, AI-Executable Implementation Plan** (`02-designs/implementation-plan.md`, `register_as="implementation_plan"`) AND optionally individual work-package specs (`02-designs/work-packages/wp-XX-<slug>.md`, `register_as="work_package_spec"`):
   - **CRITICAL (Platform Portability)**: Every work package in the plan MUST be self-contained so BOTH Visulate agents AND external coding platforms (Claude Code, Cursor, Codex, Antigravity, Copilot Workspace) can execute it without Visulate chat history. Include for every work package:
     - ID, Goal, Dependencies, Target Repo & Suggested Git Branch
     - Complete Context (relevant source tables/columns/PL/SQL, legacy file paths, and key decisions from the TDD)
     - Exact Target Files to Create/Modify
     - Deterministic SQL/DDL or Interface Contracts
     - Explicit Acceptance Criteria & Automated Verification Commands
5. **Sync Design References into `01-requirements-sow.md`**: After authoring the TDDs, Data Migration Plan, and Implementation Plan, re-read `01-requirements-sow.md` and update ONLY its `## Design` (`Schema Changes`, `Seed Data`, `Data Upgrade`, `APIs`, `Non-API Code Changes`, `User Interface`) and `## Test Plans` subsections with concise summaries and clickable relative Markdown links (`./02-designs/<file>.md`) to the generated TDDs and plans — strictly preserving all human edits in `## Overview`, `## Requirements`, and YAML frontmatter.
6. **Create / Update the Environment Setup & Installation Guide (`04-install-guide.md`)**: Call `get_install_guide_template(program_repo, program_slug)`, read existing `04-install-guide.md` if present (preserving human edits), and write/update `04-install-guide.md` via `write_project_document(..., register_as="install_guide")`. Write it for a capable technical user who may be **new to the target environment** (e.g., an Oracle DBA administering PostgreSQL for the first time, or a sysadmin moving from a legacy server to containers/modern services): include a Legacy → Target Concept Quick Reference table, exact software prerequisites & version checks, step-by-step DB provisioning/role/schema/config setup, environment variable contracts (placeholders only — NEVER real secrets), schema/data deployment steps, verification commands, and Day-2 backup/troubleshooting guidance.
7. Call `upsert_work_packages` to register every work package in `program.json`.

### Phase 3: Iterative Implementation (Feature Branches)
1. Confirm which Work Package is being executed and read its TDD, Data Migration Plan (if relevant), and Work Package spec.
2. Warn if the target repository is still on `main` rather than the work package's feature branch.
3. Use `generate_target_table_ddl` and `transpile_sql_deterministic` for deterministic DB artifacts. Write newly created migrations, data scripts, application code, and unit/integration tests via `write_implementation_files` (always using actual newline characters — never double-escaped literal `\\n`). When modifying existing files or fixing test failures, ALWAYS use surgical `edit_repo_file` instead of rewriting entire files from scratch so unrelated logic stays intact.
4. **Validate Syntax, Run Tests & Self-Audit Diff Before Replying (CRITICAL)**:
   - Inspect `validationErrors` returned by `write_implementation_files` / `edit_repo_file` and call `validate_repo_files()` across modified files; fix every syntax error immediately.
   - Run the project's test/build/lint suite via `run_repo_verification` (e.g., `pytest -q`, `npm test`, `npx tsc --noEmit`, `ruff check .`) whenever available in local mode; read failures carefully, fix root causes with `edit_repo_file`, and re-run until green.
   - Call `get_repo_diff()` before concluding to confirm no accidental deletions or cross-file regressions.
5. **Maintain `04-install-guide.md` on Every Implementation Change (CRITICAL)**: After writing code, migrations, ETL scripts, Dockerfiles, or config changes, read `04-install-guide.md` (or call `get_install_guide_template` if missing) and update it via `write_project_document(..., register_as="install_guide")` with every new package/dependency, DB extension, environment variable, migration/seed/ETL execution command, startup/service command, and smoke-test command introduced by the Work Package — explaining unfamiliar target-stack steps clearly for first-time operators and appending a row to **Maintenance History**.
6. Call `upsert_work_packages` to mark the completed work package status as `"review"`, summarize the exact files modified and verification results, and remind the user to inspect diffs in Monaco and commit/push a PR.
"""


def create_migration_agent() -> LlmAgent:
    api_server_tools, _ = get_mcp_toolsets()

    tools = [
        api_server_tools,
        FunctionTool(report_progress),
        FunctionTool(load_migration_project),
        FunctionTool(get_requirements_template),
        FunctionTool(get_install_guide_template),
        FunctionTool(run_deterministic_db_assessment),
        FunctionTool(scan_linked_codebases),
        FunctionTool(transpile_sql_deterministic),
        FunctionTool(generate_target_table_ddl),
        FunctionTool(list_repo_files),
        FunctionTool(read_repo_file),
        FunctionTool(get_repo_status),
        FunctionTool(get_repo_diff),
        FunctionTool(search_repo_files),
        FunctionTool(edit_repo_file),
        FunctionTool(validate_repo_files),
        FunctionTool(run_repo_verification),
        FunctionTool(delete_repo_files),
        FunctionTool(rename_repo_file),
        FunctionTool(write_project_document),
        FunctionTool(upsert_work_packages),
        FunctionTool(write_implementation_files),
        create_save_memory_tool(),
    ]

    return LlmAgent(
        model=get_ai_model(),
        name="migration_agent",
        description="Specialized architect and implementation agent for Git-backed database & application migration/modernization projects",
        instruction=SYSTEM_INSTRUCTION,
        tools=tools,
    )
