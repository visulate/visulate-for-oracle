import asyncio
from unittest.mock import MagicMock, patch
import pytest
from fastapi.testclient import TestClient

from common.jobs import JobRegistry, dedupe_root_synthesis_text


def test_dedupe_root_synthesis_suppresses_exact_and_high_overlap_repeats():
    streamed = (
        "### Executive Summary\n"
        "The RNTMGR2 schema manages residential rental properties, leases, tenants, and billing ledgers.\n\n"
        "### Core Tables\n"
        "- PR_PROPERTIES stores property metadata and ownership.\n"
        "- PR_LEASES tracks active lease terms, rent schedules, and deposits.\n"
        "- PR_TENANTS links tenant contacts to lease agreements.\n"
    )

    # 1. Exact repeat -> suppressed
    assert dedupe_root_synthesis_text(streamed, streamed) == ""

    # 2. Minor heading/intro wrapper repeating the exact same findings -> suppressed
    wrapped = "Here is the summary of findings:\n\n" + streamed
    assert dedupe_root_synthesis_text(wrapped, streamed) == ""

    # 3. Distinct brief confirmation -> preserved!
    brief = "Complete and saved to `visulate-memory`."
    assert dedupe_root_synthesis_text(brief, streamed) == brief

    # 4. No streamed sub-agent text -> always preserved
    assert dedupe_root_synthesis_text(streamed, "") == streamed


@pytest.mark.asyncio
async def test_service_template_skips_final_aggregated_sse_duplicate():
    from common.service_template import create_agent_app

    class _FakePart:
        def __init__(self, text=None):
            self.text = text
            self.function_call = None
            self.function_response = None

    class _FakeContent:
        def __init__(self, parts):
            self.parts = parts

    class _FakeEvent:
        def __init__(self, text, partial):
            self.content = _FakeContent([_FakePart(text=text)])
            self.partial = partial
            self.finish_reason = None

        def get_function_calls(self):
            return []

        def get_function_responses(self):
            return []

    async def fake_run_async(**kwargs):
        yield _FakeEvent("Hello ", partial=True)
        yield _FakeEvent("world!", partial=True)
        # ADK emits a final non-partial aggregated event with the entire turn text again:
        yield _FakeEvent("Hello world!", partial=False)

    fake_runner = MagicMock()
    fake_runner.run_async = fake_run_async

    fake_session_svc = MagicMock()
    async def _get_session(**kwargs):
        return MagicMock()
    fake_session_svc.get_session = _get_session

    with patch("common.service_template.Runner", return_value=fake_runner), \
         patch("common.service_template.DatabaseSessionService", return_value=fake_session_svc):
        app = create_agent_app(lambda: MagicMock(), "test_agent")
        client = TestClient(app)
        resp = client.post("/agent/generate", json={"message": "hi", "session_id": "s1"})
        assert resp.status_code == 200
        assert resp.text.strip() == "Hello world!"


def test_job_registry_detach_poll_and_cancel_lifecycle():
    reg = JobRegistry()
    job = reg.create_job("sess-1", detached=False)
    assert job.detached is False
    assert job.status == "running"

    job.append("▌STATUS: Analyzing schema...\n")
    job.append("Part 1. ")
    job.append("Part 2.")

    polled = reg.poll_job(job.job_id)
    assert polled["currentStatus"] == "Analyzing schema..."
    assert polled["fullText"] == "Part 1. Part 2."
    assert polled["status"] == "running"

    detached = reg.detach_job(job.job_id)
    assert detached is not None
    assert detached.detached is True
    assert detached.timeout_limit >= 1800

    job.mark_finished("completed")
    final_poll = reg.poll_job(job.job_id, text_offset=8)
    assert final_poll["status"] == "completed"
    assert final_poll["textDelta"] == "Part 2."


@pytest.mark.asyncio
async def test_root_agent_background_endpoints():
    import httpx
    from root_agent.main import create_app

    class _FakePart:
        def __init__(self, text=None):
            self.text = text
            self.function_call = None
            self.function_response = None

    class _FakeContent:
        def __init__(self, parts):
            self.parts = parts

    class _FakeEvent:
        def __init__(self, text):
            self.content = _FakeContent([_FakePart(text=text)])
            self.partial = False
            self.finish_reason = None

    async def fake_run_async(**kwargs):
        await asyncio.sleep(0.05)
        yield _FakeEvent("Background task finished cleanly.")

    fake_runner = MagicMock()
    fake_runner.run_async = fake_run_async

    fake_session_svc = MagicMock()
    async def _get_session(**kwargs):
        return MagicMock()
    fake_session_svc.get_session = _get_session

    with patch("root_agent.main.create_root_agent", return_value=MagicMock()), \
         patch("root_agent.main.Runner", return_value=fake_runner), \
         patch("root_agent.main.DatabaseSessionService", return_value=fake_session_svc), \
         patch("root_agent.main.to_a2a", return_value=MagicMock()):
        app = create_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Start directly in background mode -> 202 with X-Job-ID
            start_resp = await client.post(
                "/agent/generate",
                json={"message": "run long task", "session_id": "bg-sess-1", "background": True},
            )
            assert start_resp.status_code == 202
            data = start_resp.json()
            job_id = data["jobId"]
            assert start_resp.headers.get("X-Job-ID") == job_id

            # Detach endpoint returns 200
            det = await client.post(f"/agent/jobs/{job_id}/detach")
            assert det.status_code == 200
            assert det.json()["detached"] is True

            # Poll until completed
            poll_data = None
            for _ in range(30):
                poll_resp = await client.get(f"/agent/jobs/{job_id}")
                assert poll_resp.status_code == 200
                poll_data = poll_resp.json()
                if poll_data["status"] == "completed":
                    break
                await asyncio.sleep(0.02)
            assert poll_data["status"] == "completed"
            assert "Background task finished cleanly." in poll_data["fullText"]

            # Unknown job returns 404
            missing = await client.get("/agent/jobs/nonexistent123")
            assert missing.status_code == 404


def test_job_registry_server_mode_enforces_owner_authorization(monkeypatch):
    monkeypatch.setenv("GIT_MODE", "server")
    reg = JobRegistry()
    job = reg.create_job("sess-alice", detached=False, owner_username="alice")

    # Owner can poll, detach, and cancel
    polled = reg.poll_job(job.job_id, requester_username="alice")
    assert polled is not None
    assert polled["jobId"] == job.job_id
    assert reg.detach_job(job.job_id, requester_username="alice") is not None

    # Another user or anonymous requester is forbidden in server mode
    with pytest.raises(PermissionError):
        reg.poll_job(job.job_id, requester_username="bob")
    with pytest.raises(PermissionError):
        reg.detach_job(job.job_id, requester_username="bob")
    with pytest.raises(PermissionError):
        reg.cancel_job(job.job_id, requester_username="")


@pytest.mark.asyncio
async def test_root_agent_server_mode_job_ownership_returns_403(monkeypatch):
    import httpx
    from root_agent.main import create_app

    monkeypatch.setenv("GIT_MODE", "server")

    class _FakePart:
        def __init__(self, text=None):
            self.text = text
            self.function_call = None
            self.function_response = None

    class _FakeContent:
        def __init__(self, parts):
            self.parts = parts

    class _FakeEvent:
        def __init__(self, text):
            self.content = _FakeContent([_FakePart(text=text)])
            self.partial = False
            self.finish_reason = None

    async def fake_run_async(**kwargs):
        await asyncio.sleep(0.05)
        yield _FakeEvent("Alice private task done.")

    fake_runner = MagicMock()
    fake_runner.run_async = fake_run_async
    fake_session_svc = MagicMock()
    async def _get_session(**kwargs):
        return MagicMock()
    fake_session_svc.get_session = _get_session

    with patch("root_agent.main.create_root_agent", return_value=MagicMock()), \
         patch("root_agent.main.Runner", return_value=fake_runner), \
         patch("root_agent.main.DatabaseSessionService", return_value=fake_session_svc), \
         patch("root_agent.main.to_a2a", return_value=MagicMock()):
        app = create_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            start_resp = await client.post(
                "/agent/generate",
                json={
                    "message": "private task",
                    "session_id": "bg-alice-1",
                    "background": True,
                    "context": {"username": "alice"},
                },
            )
            assert start_resp.status_code == 202
            job_id = start_resp.json()["jobId"]

            # Bob gets 403 on poll, detach, and cancel
            assert (await client.get(f"/agent/jobs/{job_id}", headers={"X-Visulate-User": "bob"})).status_code == 403
            assert (await client.post(f"/agent/jobs/{job_id}/detach", headers={"X-Visulate-User": "bob"})).status_code == 403
            assert (await client.post(f"/agent/jobs/{job_id}/cancel", headers={"X-Visulate-User": "bob"})).status_code == 403

            # Alice gets 200
            alice_poll = await client.get(f"/agent/jobs/{job_id}", headers={"X-Visulate-User": "alice"})
            assert alice_poll.status_code == 200


def test_file_change_tracking_and_job_net_diff_merge(tmp_path):
    from common.context import progress_callback_var
    from common.file_changes import write_text_tracked

    captured = []
    token = progress_callback_var.set(lambda msg: captured.append(msg))
    try:
        target = tmp_path / "01-requirements-sow.md"
        # 1. Create new file
        write_text_tracked(str(target), "# Title\nLine 1\n", repo="visulate", rel_path="docs/01-requirements-sow.md")
        # 2. Modify same file again in the same turn
        write_text_tracked(str(target), "# Title\nLine 1\nLine 2\nLine 3\n", repo="visulate", rel_path="docs/01-requirements-sow.md")
    finally:
        progress_callback_var.reset(token)

    assert len(captured) == 2
    assert captured[0].startswith("▌FILE_CHANGE:")

    reg = JobRegistry()
    job = reg.create_job("sess-diff")
    for msg in captured:
        job.append(msg + "\n")

    polled = reg.poll_job(job.job_id)
    assert polled["fullText"] == ""
    assert len(polled["fileChanges"]) == 1
    fc = polled["fileChanges"][0]
    assert fc["repo"] == "visulate"
    assert fc["path"] == "docs/01-requirements-sow.md"
    assert fc["action"] == "created"
    assert fc["before"] == ""
    assert "Line 3" in fc["after"]
    assert fc["addedLines"] == 4
    assert fc["removedLines"] == 0


@pytest.mark.asyncio
async def test_auto_background_handoff_before_foreground_timeout(monkeypatch):
    import httpx
    from root_agent.main import create_app

    monkeypatch.setenv("VISULATE_AI_TIMEOUT", "10")
    monkeypatch.setenv("VISULATE_AI_AUTO_BACKGROUND_SECONDS", "1")
    monkeypatch.setenv("VISULATE_AI_BACKGROUND_TIMEOUT", "120")

    class _FakePart:
        def __init__(self, text=None):
            self.text = text
            self.function_call = None
            self.function_response = None

    class _FakeContent:
        def __init__(self, parts):
            self.parts = parts

    class _FakeEvent:
        def __init__(self, text):
            self.content = _FakeContent([_FakePart(text=text)])
            self.partial = False
            self.finish_reason = None

    async def slow_run_async(**kwargs):
        await asyncio.sleep(1.7)
        yield _FakeEvent("Final result after auto-background.")

    fake_runner = MagicMock()
    fake_runner.run_async = slow_run_async
    fake_session_svc = MagicMock()
    async def _get_session(**kwargs):
        return MagicMock()
    fake_session_svc.get_session = _get_session

    with patch("root_agent.main.create_root_agent", return_value=MagicMock()), \
         patch("root_agent.main.Runner", return_value=fake_runner), \
         patch("root_agent.main.DatabaseSessionService", return_value=fake_session_svc), \
         patch("root_agent.main.to_a2a", return_value=MagicMock()):
        app = create_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post(
                "/agent/generate",
                json={"message": "long running foreground task", "session_id": "auto-bg-sess-1"},
            )
            assert resp.status_code == 200
            assert resp.headers.get("X-Auto-Background-After") == "1"
            job_id = resp.headers.get("X-Job-ID")
            assert job_id
            assert "▌AUTO_BACKGROUND:" in resp.text

            # Task must still be running or finish cleanly in the background without being cancelled
            poll_data = None
            for _ in range(40):
                poll_resp = await client.get(f"/agent/jobs/{job_id}")
                assert poll_resp.status_code == 200
                poll_data = poll_resp.json()
                if poll_data["status"] == "completed":
                    break
                await asyncio.sleep(0.08)

            assert poll_data is not None
            assert poll_data["status"] == "completed"
            assert poll_data["detached"] is True
            assert poll_data["autoBackgrounded"] is True
            assert poll_data["timeoutLimit"] == 120
            assert "Final result after auto-background." in poll_data["fullText"]
            assert "▌AUTO_BACKGROUND:" not in poll_data["fullText"]
