"""
Background job registry and deterministic stream deduplication helpers for Visulate AI agents.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from common.config import get_ai_background_timeout, get_ai_timeout
from common.file_changes import _count_diff_lines


def _normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "")).strip().lower()


def dedupe_root_synthesis_text(candidate_text: str, streamed_text: str) -> str:
    """
    Deterministically suppresses root-agent synthesis prose when a delegated sub-agent
    already streamed the same content to the user in real time.

    Returns "" if `candidate_text` is a word-for-word echo or high-overlap restatement
    of `streamed_text`; otherwise returns `candidate_text`.
    """
    if not candidate_text or not candidate_text.strip():
        return ""
    if not streamed_text or not streamed_text.strip():
        return candidate_text

    norm_cand = _normalize_ws(candidate_text)
    norm_streamed = _normalize_ws(streamed_text)

    # 1. Exact or substring repeat of already-streamed sub-agent text
    if norm_cand in norm_streamed:
        return ""

    # 2. Candidate wraps the full already-streamed response with only a short intro/outro wrapper
    #    (preserve candidate if it appends substantial new conclusions/findings)
    if len(norm_streamed) >= 80 and norm_streamed in norm_cand:
        extra_chars = len(norm_cand) - len(norm_streamed)
        if extra_chars < 80:
            return ""
        return candidate_text

    # 3. Line/sentence-level overlap check for paraphrased/lightly-edited full repeats
    #    Only suppress when virtually all significant lines are already present (no substantial new conclusions).
    cand_lines = [
        _normalize_ws(re.sub(r"^[#>*\-\d.\s`]+", "", line))
        for line in candidate_text.splitlines()
    ]
    significant_lines = [ln for ln in cand_lines if len(ln) >= 28]
    if significant_lines:
        unmatched = [ln for ln in significant_lines if ln not in norm_streamed]
        matched_ratio = (len(significant_lines) - len(unmatched)) / len(significant_lines)
        unmatched_chars = sum(len(ln) for ln in unmatched)
        if matched_ratio >= 0.75 and unmatched_chars < 80:
            return ""

    # 4. Word-shingle (6-gram) overlap check for multi-paragraph repeats with minor reformatting
    cand_words = norm_cand.split()
    streamed_words = norm_streamed.split()
    if len(cand_words) >= 25 and len(streamed_words) >= 25:
        streamed_shingles = {
            " ".join(streamed_words[i:i + 6]) for i in range(len(streamed_words) - 5)
        }
        cand_shingles = [
            " ".join(cand_words[i:i + 6]) for i in range(len(cand_words) - 5)
        ]
        if cand_shingles:
            overlap = sum(1 for s in cand_shingles if s in streamed_shingles) / len(cand_shingles)
            if overlap >= 0.75 and len(norm_cand) <= len(norm_streamed) * 1.15:
                return ""

    return candidate_text


@dataclass
class BackgroundJob:
    job_id: str
    session_id: str
    timeout_limit: int
    owner_username: Optional[str] = None
    status: str = "running"  # running | completed | failed | cancelled
    detached: bool = False
    auto_backgrounded: bool = False
    auto_background_chunk_index: Optional[int] = None
    started_at: float = field(default_factory=time.time)
    finished_at: Optional[float] = None
    current_status: Optional[str] = None
    error: Optional[str] = None
    raw_chunks: List[str] = field(default_factory=list)
    text_parts: List[str] = field(default_factory=list)
    file_changes: List[Dict[str, Any]] = field(default_factory=list)
    task: Optional[asyncio.Task] = None
    timeout_triggered: bool = False
    _event: asyncio.Event = field(default_factory=asyncio.Event, repr=False)

    def _record_file_change(self, payload: Dict[str, Any]) -> None:
        repo = payload.get("repo", "")
        path = payload.get("path", "")
        if not path:
            return
        new_action = payload.get("action")
        for idx, existing in enumerate(self.file_changes):
            if existing.get("repo") == repo and existing.get("path") == path:
                orig_action = existing.get("action")
                # Reconcile net action across multiple mutations to the same file
                if orig_action == "created" and new_action == "deleted":
                    self.file_changes.pop(idx)
                    return
                if orig_action == "modified" and new_action == "deleted":
                    existing["action"] = "deleted"
                elif orig_action == "deleted" and new_action in ("created", "modified"):
                    if existing.get("before", "") == payload.get("after", ""):
                        self.file_changes.pop(idx)
                        return
                    existing["action"] = "modified"

                # Preserve earliest 'before' snapshot and merge latest 'after' for true net diff
                existing["after"] = payload.get("after", existing.get("after", ""))
                existing["timestamp"] = payload.get("timestamp", existing.get("timestamp"))
                existing["truncated"] = bool(existing.get("truncated") or payload.get("truncated"))
                added, removed = _count_diff_lines(existing.get("before", ""), existing.get("after", ""))
                existing["addedLines"] = added
                existing["removedLines"] = removed
                return
        self.file_changes.append(payload)

    def append(self, chunk: str) -> None:
        if chunk is None:
            return
        self.raw_chunks.append(chunk)
        # Extract status/error/file_change/auto_background markers cleanly while accumulating clean assistant text
        if (
            "▌STATUS:" in chunk
            or "▌ERROR:" in chunk
            or "▌FILE_CHANGE:" in chunk
            or "▌AUTO_BACKGROUND:" in chunk
        ):
            for line in chunk.splitlines(keepends=True):
                if "▌AUTO_BACKGROUND:" in line:
                    continue
                if "▌FILE_CHANGE:" in line:
                    raw_json = line.split("▌FILE_CHANGE:", 1)[1].strip()
                    try:
                        parsed = json.loads(raw_json)
                        if isinstance(parsed, dict):
                            self._record_file_change(parsed)
                    except Exception:
                        pass
                elif "▌STATUS:" in line:
                    clean = line.replace("▌STATUS:", "").strip()
                    if clean:
                        self.current_status = clean
                elif "▌ERROR:" in line:
                    err = line.replace("▌ERROR:", "").strip()
                    if err:
                        self.error = err
                elif line.strip():
                    self.text_parts.append(line)
        else:
            self.text_parts.append(chunk)
        self._event.set()

    def mark_finished(self, status: str = "completed", error: Optional[str] = None) -> None:
        if self.status == "running":
            self.status = status
        if error:
            self.error = error
        self.finished_at = time.time()
        self._event.set()

    @property
    def full_text(self) -> str:
        return "".join(self.text_parts)

    @property
    def is_done(self) -> bool:
        return self.status in ("completed", "failed", "cancelled")

    async def wait_for_update(self, timeout: float = 1.0) -> bool:
        self._event.clear()
        try:
            await asyncio.wait_for(self._event.wait(), timeout=timeout)
            return True
        except asyncio.TimeoutError:
            return False


class JobRegistry:
    """In-memory registry for streaming and background-detached agent jobs."""

    def __init__(self, retention_seconds: int = 3600, max_jobs: int = 200):
        self._jobs: Dict[str, BackgroundJob] = {}
        self._retention_seconds = retention_seconds
        self._max_jobs = max_jobs

    def create_job(
        self,
        session_id: str,
        detached: bool = False,
        owner_username: Optional[str] = None,
    ) -> BackgroundJob:
        self._prune()
        # Clear any prior cancellation mark so a cancelled turn does not poison future turns of this session
        from common.context import cancelled_sessions
        cancelled_sessions.discard(session_id)
        job_id = uuid.uuid4().hex
        timeout_limit = get_ai_background_timeout() if detached else get_ai_timeout()
        job = BackgroundJob(
            job_id=job_id,
            session_id=session_id,
            timeout_limit=timeout_limit,
            owner_username=owner_username,
            detached=detached,
        )
        self._jobs[job_id] = job
        return job

    def get_job(self, job_id: str) -> Optional[BackgroundJob]:
        return self._jobs.get(job_id)

    def authorize_job(self, job_id: str, requester_username: Optional[str] = None) -> Optional[BackgroundJob]:
        """
        Returns the job if it exists and the requester is permitted to access it.
        In GIT_MODE=server, enforces owner_username matching (raises PermissionError on mismatch).
        """
        job = self._jobs.get(job_id)
        if not job:
            return None
        git_mode = (os.getenv("GIT_MODE") or "local").lower()
        if git_mode == "server" and job.owner_username:
            if not requester_username or requester_username != job.owner_username:
                raise PermissionError("Forbidden: job belongs to a different user.")
        return job

    def detach_job(self, job_id: str, requester_username: Optional[str] = None) -> Optional[BackgroundJob]:
        job = self.authorize_job(job_id, requester_username)
        if not job:
            return None
        job.detached = True
        job.timeout_limit = max(job.timeout_limit, get_ai_background_timeout())
        job._event.set()
        return job

    def auto_background_job(self, job_id: str, elapsed_seconds: int) -> Optional[BackgroundJob]:
        """
        Automatically transitions a long-running foreground streaming job into background mode
        prior to the foreground HTTP timeout, extending its timeout ceiling and emitting a
        ▌AUTO_BACKGROUND control marker so the UI seamlessly hands off to the Background Tasks tray.
        """
        job = self._jobs.get(job_id)
        if not job or job.is_done:
            return job
        job.detached = True
        job.auto_backgrounded = True
        job.timeout_limit = max(job.timeout_limit, get_ai_background_timeout())
        payload = json.dumps({
            "jobId": job.job_id,
            "elapsedSeconds": max(0, int(elapsed_seconds)),
            "timeoutLimit": job.timeout_limit,
        })
        job.append(f"▌AUTO_BACKGROUND: {payload}\n")
        job.auto_background_chunk_index = len(job.raw_chunks) - 1
        job._event.set()
        return job

    def cancel_job(self, job_id: str, requester_username: Optional[str] = None) -> Optional[BackgroundJob]:
        job = self.authorize_job(job_id, requester_username)
        if not job:
            return None
        from common.context import cancelled_sessions
        cancelled_sessions.add(job.session_id)
        job.status = "cancelled"
        job.finished_at = time.time()
        if job.task and not job.task.done():
            job.task.cancel()
        job._event.set()
        return job

    def poll_job(
        self,
        job_id: str,
        text_offset: Optional[int] = None,
        requester_username: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        self._prune()
        job = self.authorize_job(job_id, requester_username)
        if not job:
            return None
        full = job.full_text
        elapsed = int((job.finished_at or time.time()) - job.started_at)
        payload: Dict[str, Any] = {
            "jobId": job.job_id,
            "sessionId": job.session_id,
            "status": job.status,
            "detached": job.detached,
            "autoBackgrounded": job.auto_backgrounded,
            "timeoutLimit": job.timeout_limit,
            "currentStatus": job.current_status,
            "error": job.error,
            "textLength": len(full),
            "elapsedSeconds": max(0, elapsed),
            "fileChanges": list(job.file_changes),
        }
        if text_offset is not None and text_offset >= 0:
            payload["textDelta"] = full[text_offset:]
        payload["fullText"] = full
        return payload

    def _prune(self) -> None:
        now = time.time()
        expired = [
            jid for jid, j in self._jobs.items()
            if j.is_done and j.finished_at and (now - j.finished_at) > self._retention_seconds
        ]
        for jid in expired:
            self._jobs.pop(jid, None)

        if len(self._jobs) > self._max_jobs:
            finished_sorted = sorted(
                (j for j in self._jobs.values() if j.is_done),
                key=lambda j: j.finished_at or j.started_at,
            )
            for j in finished_sorted[: len(self._jobs) - self._max_jobs]:
                self._jobs.pop(j.job_id, None)
