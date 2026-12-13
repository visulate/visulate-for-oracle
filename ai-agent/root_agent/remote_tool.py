import logging
import codecs
import httpx
import json
import asyncio
import uuid
from typing import Dict, Any
from google.adk.tools.function_tool import FunctionTool
from common.config import get_ai_background_timeout
from common.context import progress_callback_var, stream_callback_var, session_id_var, auth_token_var, ui_context_var, db_credentials_var

logger = logging.getLogger(__name__)

def create_remote_delegate_tool(agent_name: str, endpoint_url: str) -> FunctionTool:
    """Creates a tool that delegates to a remote agent service and relays progress."""

    async def _delegate(message: str) -> str:
        """Sends a request to a specialized sub-agent and relays its progress updates."""
        # Get session ID and auth token from context
        session_id = session_id_var.get() or "default"
        auth_token = auth_token_var.get()
        db_credentials = db_credentials_var.get()
        ui_context = ui_context_var.get() or {}

        # Ensure context has the latest auth info
        if auth_token:
            ui_context["authToken"] = auth_token
        if db_credentials:
            ui_context["dbCredentials"] = db_credentials

        # Generate a unique sub-session ID to avoid "stale session" conflicts
        # with the root agent in the shared database.
        sub_session_id = f"{session_id}_{agent_name}_{uuid.uuid4().hex[:8]}"

        logger.info(f"Delegating to {agent_name} at {endpoint_url} (Parent Session: {session_id}, Sub-Session: {sub_session_id})")
        # Mask sensitive context data for logging
        masked_context = {k: (v if v is None or k not in ['authToken', 'dbCredentials'] else '***') for k, v in ui_context.items()}
        logger.info(f"Context passed to sub-agent: {masked_context}")

        full_response = []
        progress_callback = progress_callback_var.get()
        stream_callback = stream_callback_var.get()

        try:
            async with httpx.AsyncClient(timeout=None) as client:
                async with client.stream(
                    "POST",
                    f"{endpoint_url}/agent/generate",
                    json={
                        "message": message,
                        "session_id": sub_session_id,
                        "browser_session_id": session_id,
                        "context": ui_context,
                        "timeout_seconds": get_ai_background_timeout()
                    }
                ) as response:
                    response.raise_for_status()
                    line_buffer = ""
                    utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                    async for chunk in response.aiter_bytes():
                        if not chunk:
                            continue

                        chunk_str = utf8_decoder.decode(chunk, final=False)
                        if not chunk_str:
                            continue

                        # Filter out keep-alive heartbeat chunks (single spaces) even while buffering a marker line
                        if chunk_str == " ":
                            continue

                        # Buffer control marker lines (▌STATUS:, ▌FILE_CHANGE:, ▌ERROR:, ▌SUCCESS:)
                        # so large payloads (e.g. ▌FILE_CHANGE JSON diffs) are never split across chunks.
                        if line_buffer or "▌" in chunk_str:
                            line_buffer += chunk_str
                            if "\n" not in line_buffer:
                                continue
                            lines = line_buffer.split('\n')
                            line_buffer = lines.pop()
                            for line in lines:
                                if line.startswith("▌FILE_CHANGE:"):
                                    if progress_callback:
                                        progress_callback(line.strip())
                                elif line.startswith("▌"):
                                    logger.info(f"Relaying progress from {agent_name}: {line.strip()}")
                                    if progress_callback:
                                        clean_msg = line.replace("▌STATUS: ", "").replace("▌ERROR: ", "").replace("▌SUCCESS: ", "").strip()
                                        progress_callback(clean_msg)

                                    # Capture errors and success markers (like download links) in the return value
                                    # so the LLM is aware of the final status and deliverables.
                                    if "▌ERROR:" in line or "▌SUCCESS:" in line:
                                        full_response.append(line + "\n")
                                else:
                                    full_response.append(line + "\n")
                                    if stream_callback:
                                        try:
                                            stream_callback(line + "\n")
                                        except Exception as cb_err:
                                            logger.warning(f"stream_callback error (ignored): {cb_err}")
                        else:
                            full_response.append(chunk_str)
                            if stream_callback:
                                try:
                                    stream_callback(chunk_str)
                                except Exception as cb_err:
                                    logger.warning(f"stream_callback error (ignored): {cb_err}")

                    tail_str = utf8_decoder.decode(b"", final=True)
                    if tail_str:
                        line_buffer += tail_str

                    # Flush any trailing buffered line at EOF
                    if line_buffer:
                        if line_buffer.startswith("▌FILE_CHANGE:"):
                            if progress_callback:
                                progress_callback(line_buffer.strip())
                        elif line_buffer.startswith("▌"):
                            if progress_callback:
                                clean_msg = line_buffer.replace("▌STATUS: ", "").replace("▌ERROR: ", "").replace("▌SUCCESS: ", "").strip()
                                progress_callback(clean_msg)
                            if "▌ERROR:" in line_buffer or "▌SUCCESS:" in line_buffer:
                                full_response.append(line_buffer + "\n")
                        elif line_buffer.strip():
                            full_response.append(line_buffer)
                            if stream_callback:
                                try:
                                    stream_callback(line_buffer)
                                except Exception as cb_err:
                                    logger.warning(f"stream_callback error (ignored): {cb_err}")

        except Exception as e:
            error_msg = f"Error calling {agent_name}: {str(e)}"
            logger.error(error_msg)
            return error_msg

        final_result = "".join(full_response).strip()
        logger.info(f"Received final response from {agent_name} (length: {len(final_result)})")
        return f"[THE FOLLOWING RESPONSE HAS ALREADY BEEN STREAMED TO THE USER IN REAL-TIME. DO NOT REPEAT OR SUMMARIZE IT. ONLY CONFIRM COMPLETION OR ANSWER FOLLOW-UP QUESTIONS]:\n{final_result}"

    # Give the tool a descriptive name based on the agent it calls
    _delegate.__name__ = f"delegate_to_{agent_name}"
    _delegate.__doc__ = f"Delegates complex tasks to the {agent_name}. Use this for specialized processing."

    return FunctionTool(_delegate)
