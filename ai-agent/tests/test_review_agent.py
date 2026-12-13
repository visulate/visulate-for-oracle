import json
import os
import subprocess
from unittest.mock import MagicMock, patch
import pytest

from review_agent.scanner import (
    find_unused_files,
    get_single_file_diff,
    inspect_branch_changes,
)
from review_agent.agent import (
    create_review_agent,
    get_branch_review_context,
    save_review_report,
    scan_unused_files,
)


def _git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


def _init_sample_repo(tmp_path):
    repo_dir = tmp_path / "sample-app"
    repo_dir.mkdir()
    _git(repo_dir, "init", "-b", "main")
    _git(repo_dir, "config", "user.email", "dev@example.com")
    _git(repo_dir, "config", "user.name", "Dev User")
    (repo_dir / "README.md").write_text("# Sample App\n", encoding="utf-8")
    _git(repo_dir, "add", "README.md")
    _git(repo_dir, "commit", "-m", "initial commit")

    # Create feature branch with committed + uncommitted + untracked changes
    _git(repo_dir, "checkout", "-b", "feat/modernize-auth")

    # 1. Committed Python file with SQL injection + hardcoded password + shell=True
    (repo_dir / "src").mkdir()
    (repo_dir / "src" / "auth.py").write_text(
        'import subprocess\n'
        'DB_PASSWORD = "SuperSecretProdPassword123"\n'
        'def get_user(cursor, username):\n'
        '    cursor.execute(f"SELECT * FROM users WHERE name = {username}")\n'
        'def ping(host):\n'
        '    subprocess.run(f"ping -c 1 {host}", shell=True)\n',
        encoding="utf-8",
    )
    _git(repo_dir, "add", "src/auth.py")
    _git(repo_dir, "commit", "-m", "add auth module")

    # 2. Uncommitted SQL migration with GRANT ALL and DROP TABLE without IF EXISTS
    (repo_dir / "db").mkdir()
    (repo_dir / "db" / "01_mig.sql").write_text(
        "DROP TABLE legacy_users;\nGRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO app_user;\n",
        encoding="utf-8",
    )

    # 3. Design doc + program.json inconsistency + broken link
    proj_dir = repo_dir / "docs" / "projects" / "demo"
    proj_dir.mkdir(parents=True)
    (proj_dir / "01-requirements-sow.md").write_text(
        "---\nstatus: draft\n---\n# SOW\nSee [Missing TDD](02-designs/missing.md).\n",
        encoding="utf-8",
    )
    (proj_dir / "program.json").write_text(
        json.dumps({
            "slug": "demo",
            "gates": {
                "requirements": {
                    "status": "approved",
                    "docPath": "docs/projects/demo/01-requirements-sow.md",
                }
            },
            "workPackages": [
                {"id": "wp-01", "designDoc": "docs/projects/demo/02-designs/missing.md"}
            ],
        }),
        encoding="utf-8",
    )
    return repo_dir


def test_scanner_detects_branch_commits_security_and_design_inconsistencies(tmp_path):
    repo_dir = _init_sample_repo(tmp_path)
    report = inspect_branch_changes(str(repo_dir))

    assert report["currentBranch"] == "feat/modernize-auth"
    assert report["baseBranch"] == "main"
    assert report["commitCount"] == 1
    assert report["changedFileCount"] == 4

    sec_rules = {f["rule"] for f in report["deterministicFindings"]["securityFindings"]}
    assert "HARDCODED_PASSWORD" in sec_rules
    assert "SQL_INJECTION_CONCAT" in sec_rules
    assert "COMMAND_INJECTION_SHELL" in sec_rules
    assert "OVERBROAD_DB_PRIVILEGE" in sec_rules
    assert "DESTRUCTIVE_SQL_UNCONDITIONAL" in sec_rules

    con_rules = {f["rule"] for f in report["deterministicFindings"]["consistencyFindings"]}
    assert "BROKEN_DOC_LINK" in con_rules
    assert "GATE_FRONTMATTER_MISMATCH" in con_rules
    assert "MISSING_WORK_PACKAGE_REF" in con_rules

    single = get_single_file_diff(str(repo_dir), "src/auth.py")
    assert "SuperSecretProdPassword123" in single["diff"]


@pytest.mark.asyncio
async def test_review_agent_tools_and_root_agent_registration(tmp_path, monkeypatch):
    _init_sample_repo(tmp_path)
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")

    ctx_res = json.loads(await get_branch_review_context("sample-app"))
    assert ctx_res["repository"] == "sample-app"
    assert ctx_res["deterministicFindings"]["securityCount"] >= 5
    assert ctx_res["deterministicFindings"]["consistencyCount"] >= 3

    saved = json.loads(await save_review_report("sample-app", "branch-review.md", "# Branch Review\n\nLooks good."))
    assert saved["savedPath"] == "docs/reviews/branch-review.md"
    assert os.path.isfile(tmp_path / "sample-app" / "docs" / "reviews" / "branch-review.md")

    with patch("review_agent.agent.get_mcp_toolsets", return_value=(MagicMock(), MagicMock())):
        rev_agent = create_review_agent()
        tool_names = [getattr(t, "name", "") for t in rev_agent.tools]
        assert "get_branch_review_context" in tool_names
        assert "scan_unused_files" in tool_names
        assert "get_file_diff" in tool_names
        assert "read_repo_file" in tool_names
        assert "list_repo_files" in tool_names
        assert "search_repo_files" in tool_names
        assert "save_review_report" in tool_names
        assert "save_memory_record" in tool_names

    from root_agent.agent import create_root_agent
    root = create_root_agent()
    assert "delegate_to_review_agent" in root.instruction
    assert any("review_agent" in getattr(t, "name", "") for t in root.tools)


@pytest.mark.asyncio
async def test_unused_file_scanner_distinguishes_used_vs_unused_and_redundant_files(tmp_path, monkeypatch):
    repo_dir = tmp_path / "modern-app"
    repo_dir.mkdir()
    _git(repo_dir, "init", "-b", "main")
    _git(repo_dir, "config", "user.email", "dev@example.com")
    _git(repo_dir, "config", "user.name", "Dev User")

    # Root README documents active CLI script and linked design doc
    (repo_dir / "README.md").write_text(
        "# Modern App\nRun `python scripts/migrate_cli.py`.\n"
        "See [Storage Design](docs/projects/demo/02-designs/storage.md).\n",
        encoding="utf-8",
    )
    (repo_dir / ".env.example").write_text("DB_PASSWORD=\n", encoding="utf-8")

    # Active code & config
    (repo_dir / "config").mkdir()
    (repo_dir / "config" / "app.json").write_text('{"provider": "gcs"}\n', encoding="utf-8")
    (repo_dir / "config" / "app.json.bak").write_text('{"provider": "s3"}\n', encoding="utf-8")

    (repo_dir / "src" / "storage").mkdir(parents=True)
    (repo_dir / "src" / "storage" / "__init__.py").write_text("", encoding="utf-8")
    (repo_dir / "src" / "storage" / "helpers.py").write_text("def fmt(x): return str(x)\n", encoding="utf-8")
    (repo_dir / "src" / "storage" / "gcs_uploader.py").write_text(
        "from .helpers import fmt\n\ndef upload(name):\n    return fmt(name)\n",
        encoding="utf-8",
    )
    # Unused old S3 module left behind after refactor
    (repo_dir / "src" / "storage" / "s3_uploader.py").write_text(
        "def upload_s3(name):\n    return name\n",
        encoding="utf-8",
    )
    # File mentioned only in docs, never imported by code
    (repo_dir / "src" / "legacy_s3_client.py").write_text("def connect(): pass\n", encoding="utf-8")
    (repo_dir / "src" / "main.py").write_text(
        'import json\nfrom src.storage.gcs_uploader import upload\n'
        'CFG = json.load(open("config/app.json"))\n',
        encoding="utf-8",
    )

    # Angular-style component with relative template & style URLs (all used via app.ts)
    (repo_dir / "ui").mkdir()
    (repo_dir / "ui" / "app.ts").write_text("import { WidgetComponent } from './widget.component';\n", encoding="utf-8")
    (repo_dir / "ui" / "widget.component.ts").write_text(
        "@Component({ templateUrl: './widget.component.html', styleUrls: ['./widget.component.css'] })\n"
        "export class WidgetComponent {}\n",
        encoding="utf-8",
    )
    (repo_dir / "ui" / "widget.component.html").write_text("<div>ok</div>\n", encoding="utf-8")
    (repo_dir / "ui" / "widget.component.css").write_text(".x { color: red; }\n", encoding="utf-8")

    # Referenced SQL vs unreferenced standalone scripts
    (repo_dir / "sql").mkdir()
    (repo_dir / "sql" / "seed.sql").write_text("SELECT 1;\n", encoding="utf-8")
    (repo_dir / "scripts").mkdir()
    (repo_dir / "scripts" / "migrate_cli.py").write_text(
        '#!/usr/bin/env python3\n'
        'SQL_FILE = "sql/seed.sql"\n'
        'if __name__ == "__main__":\n    print(SQL_FILE)\n',
        encoding="utf-8",
    )
    (repo_dir / "scripts" / "ad_hoc_runner.py").write_text(
        '#!/usr/bin/env python3\nprint("obsolete")\n',
        encoding="utf-8",
    )

    # Redundant nested .env.example files left over from parallel work packages
    (repo_dir / "schema").mkdir()
    (repo_dir / "schema" / ".env.example").write_text("OLD_VAR=\n", encoding="utf-8")
    (repo_dir / "data_migration").mkdir()
    (repo_dir / "data_migration" / ".env.example").write_text("OLD_S3_BUCKET=\n", encoding="utf-8")

    # Project docs: canonical + linked + orphaned
    designs_dir = repo_dir / "docs" / "projects" / "demo" / "02-designs"
    designs_dir.mkdir(parents=True)
    (repo_dir / "docs" / "projects" / "demo" / "04-install-guide.md").write_text(
        "# Install Guide\nLegacy note referencing `src/legacy_s3_client.py` and `.env.example`.\n",
        encoding="utf-8",
    )
    (designs_dir / "storage.md").write_text("# GCS Storage\n", encoding="utf-8")
    (designs_dir / "abandoned-s3.md").write_text("# Old S3 Design\n", encoding="utf-8")

    _git(repo_dir, "add", ".")
    _git(repo_dir, "commit", "-m", "seed repo")

    res = find_unused_files(str(repo_dir))
    by_file = {f["file"]: f for f in res["unusedFiles"]}

    # Must NOT flag genuinely used / entrypoint / canonical files
    for used_path in [
        "README.md",
        ".env.example",
        "config/app.json",
        "src/main.py",
        "src/storage/gcs_uploader.py",
        "src/storage/helpers.py",
        "ui/widget.component.ts",
        "ui/widget.component.html",
        "ui/widget.component.css",
        "sql/seed.sql",
        "scripts/migrate_cli.py",
        "docs/projects/demo/04-install-guide.md",
        "docs/projects/demo/02-designs/storage.md",
    ]:
        assert used_path not in by_file, f"Unexpectedly flagged used file: {used_path}"

    # Must flag unused, redundant, leftover, doc-only, and orphaned files
    assert by_file["src/storage/s3_uploader.py"]["rule"] == "UNUSED_FILE"
    assert by_file["config/app.json.bak"]["rule"] == "BACKUP_OR_LEFTOVER_FILE"
    assert by_file["schema/.env.example"]["rule"] == "REDUNDANT_CONFIG_FILE"
    assert by_file["data_migration/.env.example"]["rule"] == "REDUNDANT_CONFIG_FILE"
    assert by_file["src/legacy_s3_client.py"]["rule"] == "DOC_ONLY_REFERENCED_FILE"
    assert by_file["docs/projects/demo/02-designs/abandoned-s3.md"]["rule"] == "ORPHANED_DOCUMENT"
    assert by_file["scripts/ad_hoc_runner.py"]["rule"] == "UNREFERENCED_ENTRYPOINT"

    # Subdir scan via async tool still respects cross-repo imports from src/main.py
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")
    sub_res = json.loads(await scan_unused_files("modern-app", subdir="src/storage"))
    sub_files = {f["file"] for f in sub_res["unusedFiles"]}
    assert "src/storage/s3_uploader.py" in sub_files
    assert "src/storage/gcs_uploader.py" not in sub_files
    assert "src/storage/helpers.py" not in sub_files
