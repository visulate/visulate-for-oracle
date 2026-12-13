import json
import subprocess
import pytest

from common.context import progress_callback_var, ui_context_var
from common.repo_tools import (
    delete_repo_files,
    format_repo_context_preamble,
    get_repo_status,
    list_repo_files,
    read_repo_file,
    rename_repo_file,
    search_repo_files,
)
from app_developer.agent import save_source_files


def _init_git_repo(repo_dir):
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=repo_dir, check=True, capture_output=True)
    (repo_dir / "README.md").write_text("# Demo App\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "initial commit"], cwd=repo_dir, check=True, capture_output=True)


@pytest.mark.asyncio
async def test_app_developer_repo_tools_awareness_search_rename_and_delete(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")

    repo_dir = tmp_path / "visulate"
    _init_git_repo(repo_dir)

    # Simulate files created by earlier parallel work packages (uncommitted)
    (repo_dir / "etl").mkdir()
    (repo_dir / "etl" / ".env.etl").write_text("S3_BUCKET=old-bucket\nDB_PASS=secret\n", encoding="utf-8")
    (repo_dir / "api").mkdir()
    (repo_dir / "api" / ".env.api").write_text("S3_BUCKET=old-bucket\nAPI_PORT=3000\n", encoding="utf-8")

    events = []
    ctx_tok = ui_context_var.set({"projectId": "visulate"})
    cb_tok = progress_callback_var.set(lambda msg: events.append(msg))
    try:
        # 1. Live preamble & get_repo_status immediately see uncommitted files from parallel tasks
        preamble = format_repo_context_preamble("visulate")
        assert "etl/.env.etl" in preamble
        assert "api/.env.api" in preamble
        assert "initial commit" in preamble

        status = json.loads(await get_repo_status())
        assert status["branch"] == "main"
        assert status["uncommittedCount"] == 2

        # 2. Search across repo finds S3_BUCKET in both files
        search_res = json.loads(await search_repo_files("S3_BUCKET"))
        assert search_res["matchCount"] == 2
        found_paths = {m["path"] for m in search_res["matches"]}
        assert found_paths == {"etl/.env.etl", "api/.env.api"}

        # 3. Read file & list files
        listing = json.loads(await list_repo_files())
        assert "etl/.env.etl" in listing["files"]
        content = json.loads(await read_repo_file("etl/.env.etl"))
        assert "S3_BUCKET=old-bucket" in content["content"]

        # 4. Save consolidated config files via app_developer.save_source_files (emits tracked diff!)
        save_res = await save_source_files(
            [
                {"filename": ".env.example", "content": "DB_PASS=<secret>\n"},
                {"filename": "config/app.config.json", "content": '{"storageProvider":"google_drive"}\n'},
            ],
            description="Consolidate env and config",
        )
        assert "config/app.config.json" in save_res
        assert (repo_dir / "config" / "app.config.json").is_file()

        # 5. Rename file cleanly
        ren_res = json.loads(await rename_repo_file("config/app.config.json", "config/settings.json"))
        assert ren_res["success"] is True
        assert (repo_dir / "config" / "settings.json").is_file()
        assert not (repo_dir / "config" / "app.config.json").exists()

        # 6. Delete redundant earlier files cleanly & emit tracked DEL diff events
        del_res = json.loads(await delete_repo_files(["etl/.env.etl", "api/.env.api", ".git/config"]))
        assert set(del_res["deletedFiles"]) == {"etl/.env.etl", "api/.env.api"}
        assert len(del_res["rejected"]) == 1  # .git/config rejected
        assert not (repo_dir / "etl" / ".env.etl").exists()
        assert not (repo_dir / "api" / ".env.api").exists()
    finally:
        ui_context_var.reset(ctx_tok)
        progress_callback_var.reset(cb_tok)

    # Verify tracked FILE_CHANGE events include created and deleted actions
    file_change_payloads = [
        json.loads(e.split("▌FILE_CHANGE:", 1)[1].strip())
        for e in events
        if e.startswith("▌FILE_CHANGE:")
    ]
    actions_by_path = {(p["path"], p["action"]) for p in file_change_payloads}
    assert (".env.example", "created") in actions_by_path
    assert ("etl/.env.etl", "deleted") in actions_by_path
    assert ("api/.env.api", "deleted") in actions_by_path


def test_normalize_llm_escaped_newlines_repairs_code_docs_env_and_preserves_valid_strings():
    from common.file_changes import normalize_llm_escaped_newlines

    # 1. Whole-file double-escaped Python preserves genuine `\n` inside string literals
    raw_py = '# Header comment\\nimport os\\n\\ndef greet():\\n    return "Hello\\nWorld"\\n'
    fixed_py = normalize_llm_escaped_newlines(raw_py, "src/app.py")
    assert fixed_py == '# Header comment\nimport os\n\ndef greet():\n    return "Hello\\nWorld"\n'
    compile(fixed_py, "src/app.py", "exec")  # Must be 100% valid Python!

    # 2. Single-line valid code with `\n` ONLY inside quotes must NOT be modified
    valid_one_liner = 'print("line1\\nline2\\nline3")\n'
    assert normalize_llm_escaped_newlines(valid_one_liner, "src/one.py") == valid_one_liner

    # 3. Multi-line Python file with `\n` inside comments and strings must stay untouched,
    #    while stray `\n` between statements is fixed
    mixed_py = (
        '# Keep literal \\n in comments intact\n'
        'MSG = "keep\\nme"\n'
        'a = 1\\nb = 2\n'
    )
    fixed_mixed = normalize_llm_escaped_newlines(mixed_py, "src/mixed.py")
    assert fixed_mixed == (
        '# Keep literal \\n in comments intact\n'
        'MSG = "keep\\nme"\n'
        'a = 1\nb = 2\n'
    )
    compile(fixed_mixed, "src/mixed.py", "exec")

    # 4. Double-escaped JSON with escaped quotes
    raw_json = '{\\n  \\"host\\": \\"localhost\\",\\n  \\"port\\": 5432\\n}'
    fixed_json = normalize_llm_escaped_newlines(raw_json, "config/app.json")
    assert json.loads(fixed_json) == {"host": "localhost", "port": 5432}
    assert "\n" in fixed_json

    # 5. Partial stray `\n` in SQL preserves `\n` inside SQL string literals & `--` comments
    raw_sql = (
        "-- Note about \\n in comments\n"
        "INSERT INTO notes VALUES ('line1\\nline2');\\nINSERT INTO notes VALUES ('ok');\n"
    )
    fixed_sql = normalize_llm_escaped_newlines(raw_sql, "db/seed.sql")
    assert fixed_sql == (
        "-- Note about \\n in comments\n"
        "INSERT INTO notes VALUES ('line1\\nline2');\nINSERT INTO notes VALUES ('ok');\n"
    )

    # 6. Double-escaped .env file (including apostrophe in comment)
    raw_env = "# User's DB config\\nDB_HOST=localhost\\nDB_PORT=5432\\n"
    fixed_env = normalize_llm_escaped_newlines(raw_env, ".env.example")
    assert fixed_env == "# User's DB config\nDB_HOST=localhost\nDB_PORT=5432\n"

    # 7. Markdown with apostrophes, fenced code block, inline code, and LaTeX math
    raw_md = (
        "# Setup Guide\\nDon't forget `\\n` or $\\neq$.\\n\\n"
        "```python\\nimport os\\nprint(\"hi\\n\")\\n```\\n"
    )
    fixed_md = normalize_llm_escaped_newlines(raw_md, "docs/04-install-guide.md")
    assert fixed_md == (
        "# Setup Guide\nDon't forget `\\n` or $\\neq$.\n\n"
        "```python\nimport os\nprint(\"hi\\n\")\n```\n"
    )

    # 8. Windows drive paths must NOT be split on `\n`
    win_cfg = "DATA_DIR=C:\\new_data\\notes\n"
    assert normalize_llm_escaped_newlines(win_cfg, "config/win.ini") == win_cfg


@pytest.mark.asyncio
async def test_save_source_files_sanitizes_escaped_newlines_on_disk(tmp_path, monkeypatch):
    repo_dir = tmp_path / "app-repo"
    repo_dir.mkdir()
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")

    ctx_tok = ui_context_var.set({"projectId": "app-repo"})
    try:
        res = await save_source_files(
            files=[{
                "filename": "src/loader.py",
                "content": 'import json\\n\\ndef load():\\n    return "a\\nb"\\n',
            }],
            description="Write loader",
        )
        assert "src/loader.py" in res
    finally:
        ui_context_var.reset(ctx_tok)

    written = (repo_dir / "src" / "loader.py").read_text(encoding="utf-8")
    assert written == 'import json\n\ndef load():\n    return "a\\nb"\n'
    compile(written, "src/loader.py", "exec")


@pytest.mark.asyncio
async def test_surgical_edit_validation_diff_and_verification_runner(tmp_path, monkeypatch):
    from common.repo_tools import (
        edit_repo_file,
        validate_repo_files,
        get_repo_diff,
        run_repo_verification,
    )

    repo_dir = tmp_path / "verify-app"
    _init_git_repo(repo_dir)

    (repo_dir / "calc.py").write_text(
        "def add(a, b):\n    return a - b\n\ndef keep_me():\n    return 42\n",
        encoding="utf-8",
    )
    (repo_dir / "test_calc.py").write_text(
        "from calc import add, keep_me\n\n"
        "def test_add():\n    assert add(2, 3) == 5\n\n"
        "def test_keep_me():\n    assert keep_me() == 42\n",
        encoding="utf-8",
    )
    (repo_dir / "bad.sql").write_text(
        "CREATE TABLE t (id INT\n",  # missing closing paren
        encoding="utf-8",
    )
    (repo_dir / "bad.json").write_text('{"a": 1, }\n', encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=repo_dir, check=True, capture_output=True)

    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")

    ctx_tok = ui_context_var.set({"projectId": "verify-app"})
    try:
        # 1. Verification fails before surgical fix
        import os as _os
        import sys as _sys
        py_bin = _os.path.basename(_sys.executable)
        fail_pytest = json.loads(await run_repo_verification("pytest -q"))
        if "error" in fail_pytest and "not installed" in fail_pytest["error"]:
            fail_pytest = json.loads(await run_repo_verification(f"{py_bin} -m pytest -q"))
        assert fail_pytest["passed"] is False
        assert "assert -1 == 5" in fail_pytest["stdout"]

        # 2. Ambiguous / missing target in edit_repo_file fails atomically without writing
        miss_res = json.loads(await edit_repo_file("calc.py", [{"target": "nonexistent_line", "replacement": "x"}]))
        assert "error" in miss_res
        assert "return a - b" in (repo_dir / "calc.py").read_text(encoding="utf-8")

        # 3. Syntax error introduced by edit is flagged immediately in validationErrors
        bad_edit = json.loads(await edit_repo_file("calc.py", [{"target": "return a - b", "replacement": "return a +"}]))
        assert bad_edit["syntaxValid"] is False
        assert len(bad_edit["validationErrors"]) == 1
        assert bad_edit["validationErrors"][0]["validator"] == "python_ast"

        # 4. Fix surgically — untouched `keep_me()` stays byte-for-byte intact
        good_edit = json.loads(await edit_repo_file("calc.py", [{"target": "return a +", "replacement": "return a + b"}]))
        assert good_edit["syntaxValid"] is True
        assert good_edit["validationErrors"] == []
        assert "def keep_me():\n    return 42\n" in (repo_dir / "calc.py").read_text(encoding="utf-8")

        # 5. Re-run verification -> now PASSES!
        pass_pytest = json.loads(await run_repo_verification("pytest -q"))
        if "error" in pass_pytest and "not installed" in pass_pytest["error"]:
            pass_pytest = json.loads(await run_repo_verification(f"{py_bin} -m pytest -q"))
        assert pass_pytest["passed"] is True
        assert pass_pytest["exitCode"] == 0

        # 6. get_repo_diff shows exact minimal hunk
        diff_res = json.loads(await get_repo_diff(paths=["calc.py"]))
        assert diff_res["hasDiff"] is True
        assert "-    return a - b" in diff_res["diff"]
        assert "+    return a + b" in diff_res["diff"]

        # 7. validate_repo_files detects broken SQL & JSON
        val_res = json.loads(await validate_repo_files(["calc.py", "bad.sql", "bad.json"]))
        assert val_res["valid"] is False
        validators = {e["validator"] for e in val_res["errors"]}
        assert "sql_lexical" in validators
        assert "json" in validators

        # 8. Security guardrails: shell injection & destructive commands blocked; server mode disabled by default
        blocked_shell = json.loads(await run_repo_verification("pytest -q; rm -rf /"))
        assert "error" in blocked_shell
        blocked_cmd = json.loads(await run_repo_verification("rm -rf calc.py"))
        assert "error" in blocked_cmd
        blocked_py = json.loads(await run_repo_verification("python3 -c 'print(1)'"))
        assert "error" in blocked_py

        monkeypatch.setenv("GIT_MODE", "server")
        monkeypatch.delenv("ENABLE_AGENT_TEST_RUNNER", raising=False)
        server_blocked = json.loads(await run_repo_verification("pytest -q"))
        assert "error" in server_blocked
        assert "GIT_MODE=server" in server_blocked["error"]
    finally:
        ui_context_var.reset(ctx_tok)

    # 9. Both coding agents register the new tools and use the default Gemini 4 Neon model
    from unittest.mock import MagicMock, patch
    from app_developer.agent import create_app_developer_agent
    from migration_agent.agent import create_migration_agent

    with patch("app_developer.agent.get_mcp_toolsets", return_value=(MagicMock(), MagicMock())), \
         patch("migration_agent.agent.get_mcp_toolsets", return_value=(MagicMock(), MagicMock())):
        dev_agent = create_app_developer_agent()
        mig_agent = create_migration_agent()
        for ag in (dev_agent, mig_agent):
            assert ag.model == "gemini-4-neon"
            t_names = [getattr(t, "name", "") for t in ag.tools]
            assert "edit_repo_file" in t_names
            assert "validate_repo_files" in t_names
            assert "get_repo_diff" in t_names
            assert "run_repo_verification" in t_names


@pytest.mark.asyncio
async def test_symlink_and_traversal_blocked_in_migration_and_review_writers(tmp_path, monkeypatch):
    import os
    from migration_agent.agent import write_implementation_files
    from review_agent.agent import save_review_report

    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    outside_file = outside_dir / "secret.txt"
    outside_file.write_text("original", encoding="utf-8")

    repos_root = tmp_path / "repos"
    repo_dir = repos_root / "guard-repo"
    _init_git_repo(repo_dir)

    # Symlink file & symlinked parent directory escaping repo
    os.symlink(str(outside_file), str(repo_dir / "linked.py"))
    os.symlink(str(outside_dir), str(repo_dir / "linked_dir"))
    (repo_dir / "docs").mkdir()
    os.symlink(str(outside_dir), str(repo_dir / "docs" / "reviews"))

    monkeypatch.setenv("GIT_REPOS_DIR", str(repos_root))
    monkeypatch.setenv("GIT_MODE", "local")

    ctx_tok = ui_context_var.set({"projectId": "guard-repo"})
    try:
        res = json.loads(await write_implementation_files(
            "guard-repo",
            [
                {"filename": "linked.py", "content": "pwned = True\n"},
                {"filename": "linked_dir/escape.py", "content": "pwned = True\n"},
                {"filename": "../outside/escape2.py", "content": "pwned = True\n"},
                {"filename": "safe.py", "content": "x = 1\n"},
            ],
        ))
        assert res["savedFiles"] == ["safe.py"]
        assert len(res.get("rejectedFiles", [])) == 3
        assert outside_file.read_text(encoding="utf-8") == "original"
        assert not (outside_dir / "escape.py").exists()
        assert not (outside_dir / "escape2.py").exists()

        rev_res = json.loads(await save_review_report("guard-repo", "audit.md", "# Report"))
        assert "error" in rev_res
        assert not (outside_dir / "audit.md").exists()
    finally:
        ui_context_var.reset(ctx_tok)


def test_get_ai_model_selects_vertex_and_override_models(monkeypatch):
    from common.config import get_ai_model, DEFAULT_GEMINI_API_MODEL, DEFAULT_VERTEX_AI_MODEL

    for var in ("VISULATE_AI_MODEL", "GEMINI_MODEL", "MODEL", "GOOGLE_GENAI_USE_VERTEXAI", "VERTEX_AI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_API_KEY", "GOOGLE_AI_KEY"):
        monkeypatch.delenv(var, raising=False)

    # Default AI Studio / API key mode
    monkeypatch.setenv("GOOGLE_API_KEY", "test-key")
    assert get_ai_model() == DEFAULT_GEMINI_API_MODEL
    assert get_ai_model() == "gemini-4-neon"

    # Vertex AI mode also defaults to gemini-4-neon
    monkeypatch.setenv("GOOGLE_GENAI_USE_VERTEXAI", "true")
    assert get_ai_model() == DEFAULT_VERTEX_AI_MODEL
    assert get_ai_model() == "gemini-4-neon"

    # Explicit env var overrides take precedence (VISULATE_AI_MODEL > GEMINI_MODEL > MODEL)
    monkeypatch.setenv("MODEL", "gemini-2.5-flash")
    assert get_ai_model() == "gemini-2.5-flash"
    monkeypatch.setenv("GEMINI_MODEL", "gemini-3.8-flash")
    assert get_ai_model() == "gemini-3.8-flash"
    monkeypatch.setenv("VISULATE_AI_MODEL", "gemini-custom-model")
    assert get_ai_model() == "gemini-custom-model"


@pytest.mark.asyncio
async def test_code_review_security_and_logic_regressions(tmp_path, monkeypatch):
    import json
    import os
    from common.repo_tools import _safe_repo_target, _validate_verification_argv, run_repo_verification
    from common.jobs import JobRegistry
    from common.context import cancelled_sessions, ui_context_var
    from common.file_changes import normalize_llm_escaped_newlines
    from migration_agent.engine import OracleToPostgresAdapter
    from review_agent.scanner import _scan_added_lines_in_diff, _check_design_consistency

    # 1. Internal symlink to .git must be rejected by _safe_repo_target
    repo_dir = tmp_path / "sec-repo"
    (repo_dir / ".git" / "hooks").mkdir(parents=True)
    (repo_dir / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    os.symlink(str(repo_dir / ".git"), str(repo_dir / "link_git"))
    with pytest.raises(ValueError):
        _safe_repo_target(str(repo_dir), "link_git/config")
    with pytest.raises(ValueError):
        _safe_repo_target(str(repo_dir), "link_git/hooks/post-checkout")

    # 2. run_repo_verification blocks make --eval, ${}, absolute/.. paths, and strips secrets from env
    ok, _, _ = _validate_verification_argv(["make", "--eval=${shell id}", "test"], str(repo_dir))
    assert ok is False
    ok, _, _ = _validate_verification_argv(["make", "SHELL=/bin/sh", "test"], str(repo_dir))
    assert ok is False
    ok, _, _ = _validate_verification_argv(["python3", "-m", "json.tool", "/etc/passwd"], str(repo_dir))
    assert ok is False
    ok, _, _ = _validate_verification_argv(["pytest", "../other_user/test.py"], str(repo_dir))
    assert ok is False

    # Env secret stripping verification via real subprocess
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")
    monkeypatch.setenv("GOOGLE_API_KEY", "SUPER_SECRET_TEST_KEY_12345")
    (repo_dir / "test_env_leak.py").write_text(
        "import os\ndef test_no_secret():\n    assert 'GOOGLE_API_KEY' not in os.environ\n",
        encoding="utf-8",
    )
    tok = ui_context_var.set({"projectId": "sec-repo"})
    try:
        import sys
        # Use PATH pytest or python3 -m pytest
        res = json.loads(await run_repo_verification("python3 -m pytest test_env_leak.py -q"))
        assert res.get("passed") is True, f"Expected env secret to be stripped: {res}"
    finally:
        ui_context_var.reset(tok)

    # 3. BackgroundJob._record_file_change reconciles action transitions & create_job clears cancelled_sessions
    reg = JobRegistry()
    j1 = reg.create_job("sess-reusable")
    reg.cancel_job(j1.job_id)
    assert "sess-reusable" in cancelled_sessions
    j2 = reg.create_job("sess-reusable")
    assert "sess-reusable" not in cancelled_sessions

    j2._record_file_change({"repo": "r", "path": "temp.py", "action": "created", "before": "", "after": "x=1\n"})
    j2._record_file_change({"repo": "r", "path": "temp.py", "action": "deleted", "before": "x=1\n", "after": ""})
    assert all(fc["path"] != "temp.py" for fc in j2.file_changes)

    j2._record_file_change({"repo": "r", "path": "app.py", "action": "modified", "before": "a=1\n", "after": "a=2\n"})
    j2._record_file_change({"repo": "r", "path": "app.py", "action": "deleted", "before": "a=2\n", "after": ""})
    app_fc = next(fc for fc in j2.file_changes if fc["path"] == "app.py")
    assert app_fc["action"] == "deleted"

    # 4. normalize_llm_escaped_newlines handles comment apostrophes & V$SESSION dollar pairs
    code_with_apostrophe = "# Don't edit this\\nimport os\\nprint('ok')\\n"
    fixed_code = normalize_llm_escaped_newlines(code_with_apostrophe, "script.py")
    assert "\nimport os\n" in fixed_code

    md_with_dollars = "# Views\\nCheck V$SESSION and V$LOCK status\\nNext line\\n"
    fixed_md = normalize_llm_escaped_newlines(md_with_dollars, "notes.md")
    assert "\nCheck V$SESSION and V$LOCK status\nNext line\n" in fixed_md

    # 5. DDL generator preserves DEFAULT 'USER', qualifies REFERENCES with schema, and preserves DATA_SCALE=0
    adapter = OracleToPostgresAdapter()
    ddl_res = adapter.generate_target_ddl(
        table_name="AUDIT_LOG",
        columns=[
            {"COLUMN_NAME": "ID", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 0, "NULLABLE": "N"},
            {"COLUMN_NAME": "ROLE_NAME", "DATA_TYPE": "VARCHAR2", "DATA_LENGTH": 30, "NULLABLE": "N", "DATA_DEFAULT": "'USER'"},
            {"COLUMN_NAME": "CREATED_BY", "DATA_TYPE": "VARCHAR2", "DATA_LENGTH": 30, "NULLABLE": "N", "DATA_DEFAULT": "USER"},
        ],
        constraints=[
            {"CONSTRAINT_NAME": "FK_TENANT", "CONSTRAINT_TYPE": "R", "columns": ["ID"], "ref_table": "TENANTS", "ref_columns": ["ID"]},
        ],
        indexes=[],
        schema_name="APP_SCHEMA",
    )
    ddl_sql = ddl_res["ddl"]
    assert "DEFAULT 'USER'" in ddl_sql
    assert "DEFAULT CURRENT_USER" in ddl_sql
    assert "REFERENCES app_schema.tenants (id)" in ddl_sql
    assert "id integer" in ddl_sql.lower() or "id bigint" in ddl_sql.lower()

    # 6. Scanner diff parser resets current_file on +++ /dev/null and blocks program.json traversal
    diff_sample = (
        "diff --git a/good.py b/good.py\n"
        "+++ b/good.py\n"
        "@@ -1,1 +1,1 @@\n"
        "+x = 1\n"
        "diff --git a/old.py b/old.py\n"
        "--- a/old.py\n"
        "+++ /dev/null\n"
        "@@ -1,1 +0,0 @@\n"
        "-eval(user_input)\n"
    )
    assert _scan_added_lines_in_diff(diff_sample) == []

    proj_dir = repo_dir / "docs" / "projects" / "demo"
    proj_dir.mkdir(parents=True)
    (proj_dir / "program.json").write_text(
        json.dumps({"gates": {"requirements": {"docPath": "/etc/passwd", "status": "draft"}}}),
        encoding="utf-8",
    )
    issues = _check_design_consistency(str(repo_dir), [])
    assert any(i["rule"] == "MISSING_MANIFEST_DOC" for i in issues)


@pytest.mark.asyncio
async def test_copilot_pr_review_regressions(tmp_path, monkeypatch):
    import json
    import os
    import stat
    from common.jobs import dedupe_root_synthesis_text
    from common.repo_tools import rename_repo_file
    from common.context import ui_context_var
    from migration_agent.agent import _read_manifest
    from migration_agent.engine import OracleToPostgresAdapter, OracleLiftShiftAdapter

    # 1. Partially overlapping synthesis with new conclusions must be preserved
    streamed = (
        "### Executive Summary\n"
        "The RNTMGR2 schema manages residential rental properties, leases, tenants, and billing ledgers.\n"
        "- PR_PROPERTIES stores property metadata and ownership.\n"
    )
    with_blocker = (
        streamed
        + "\n### Critical Migration Blocker\n"
        + "Table PR_DOCUMENTS contains a LONG RAW column that requires manual binary migration before cutover.\n"
    )
    assert dedupe_root_synthesis_text(with_blocker, streamed) == with_blocker

    # 2. Symlinked program.json must be rejected by _read_manifest
    outside_json = tmp_path / "secret.json"
    outside_json.write_text('{"secret": true}', encoding="utf-8")
    proj_dir = tmp_path / "repo" / "docs" / "projects" / "demo"
    proj_dir.mkdir(parents=True)
    os.symlink(str(outside_json), str(proj_dir / "program.json"))
    with pytest.raises(ValueError):
        _read_manifest(str(proj_dir))

    # 3. DDL: normalize CHECK identifiers, exclude PK-backed indexes, preserve FK ref_owner & ref_columns
    adapter = OracleToPostgresAdapter()
    ddl = adapter.generate_target_ddl(
        table_name="ORDER_ITEMS",
        schema_name="app",
        columns=[
            {"COLUMN_NAME": "ITEM_ID", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 0, "NULLABLE": "N"},
            {"COLUMN_NAME": "PARENT_ID", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 0, "NULLABLE": "N"},
            {"COLUMN_NAME": "PRICE", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 2, "NULLABLE": "N"},
            {"COLUMN_NAME": "STATUS", "DATA_TYPE": "VARCHAR2", "DATA_LENGTH": 20, "NULLABLE": "N"},
        ],
        constraints=[
            {"CONSTRAINT_NAME": "PK_ORDER_ITEMS", "CONSTRAINT_TYPE": "P", "columns": ["ITEM_ID"]},
            {
                "CONSTRAINT_NAME": "FK_ORDER_PARENT",
                "CONSTRAINT_TYPE": "R",
                "columns": ["PARENT_ID"],
                "ref_owner": "CORE",
                "ref_table": "ORDERS",
                "ref_columns": ["ID"],
            },
            {
                "CONSTRAINT_NAME": "CHK_PRICE_STATUS",
                "CONSTRAINT_TYPE": "C",
                "search_condition": "\"PRICE\" >= 0 AND \"STATUS\" IN ('OPEN', '\"QUOTED\"')",
            },
        ],
        indexes=[
            {"INDEX_NAME": "PK_ORDER_ITEMS", "UNIQUENESS": "UNIQUE", "columns": ["ITEM_ID"]},
            {"INDEX_NAME": "IDX_ORDER_ITEMS_PARENT", "UNIQUENESS": "NONUNIQUE", "columns": ["PARENT_ID"]},
        ],
    )["ddl"]
    assert "REFERENCES core.orders (id)" in ddl
    assert "CHECK (price >= 0 AND status IN ('OPEN', '\"QUOTED\"'))" in ddl
    assert "CREATE UNIQUE INDEX pk_order_items" not in ddl
    assert "CREATE INDEX idx_order_items_parent" in ddl

    # 4. OracleLiftShiftAdapter rejects unsupported Oracle DDL generation explicitly
    with pytest.raises(NotImplementedError):
        OracleLiftShiftAdapter().generate_target_ddl(table_name="T", columns=[])

    # 5. rename_repo_file preserves raw binary bytes and executable permissions
    bin_repo = tmp_path / "bin-repo"
    bin_repo.mkdir()
    src_bin = bin_repo / "tool.bin"
    raw_payload = b"\x89PNG\r\n\x1a\n\x00\xff\xfe\xfdexecutable"
    src_bin.write_bytes(raw_payload)
    os.chmod(src_bin, 0o755)

    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")
    tok = ui_context_var.set({"projectId": "bin-repo"})
    try:
        res = json.loads(await rename_repo_file("tool.bin", "moved/tool.bin"))
        assert res.get("success") is True
    finally:
        ui_context_var.reset(tok)

    dst_bin = bin_repo / "moved" / "tool.bin"
    assert not src_bin.exists()
    assert dst_bin.read_bytes() == raw_payload
    assert stat.S_IMODE(dst_bin.stat().st_mode) & 0o111 == 0o111
