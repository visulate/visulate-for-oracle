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
