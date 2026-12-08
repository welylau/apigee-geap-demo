"""Traceability id for one agent turn (x-traceability-id).

Contract (docs/DESIGN.md "Traceability"):
  * Format  "trc-" + 6-40 chars of [a-z0-9-] (starts and ends with a letter or digit), e.g.
            trc-20261207-7kq2m9x4ab (auto-generated: date + 10 random) or trc-acme-q4-demo-01 (typed by a user).
            Auto-generated partner ids end in "-p", ids minted by Apigee end in "-g".
  * Scope   one user turn: every LLM call and tool call the agent makes while answering one prompt
  * Origin  the client (web UI BFF) sends it per turn as ADK state_delta {"traceability_id": ...};
            if the client sent none (or re-used the previous turn's id) the agent mints one itself.
  * Wire    HTTP header x-traceability-id on every outbound call (Apigee LLM / MCP / bureau proxies,
            webhook), BigQuery job label traceability_id. Apigee echoes it back and records it with
            DataCapture (dc_traceability_id), which the dashboard filters on.
"""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import time
from typing import Any

HEADER = "x-traceability-id"
SESSION_HEADER = "x-traceability-session-id"   # optional: groups the turns of one conversation (ses-...)
SESSION_KEY = "traceability_session_id"        # ADK session state, set once by the client at session create
SESSION_RE = re.compile(r"^ses-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$")
STATE_KEY = "traceability_id"
_LAST_KEY = "traceability_last_turn"
ID_RE = re.compile(r"^trc-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$")  # keep in sync with Apigee trace-lib.js and the BFF
ECHO_RE = ID_RE  # what Apigee may echo back (client id, or an Apigee-minted "-g" id)
MAX_LEN = 44
_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"


BASE_USER_AGENT = "cymbal-rm-agent/1.0"


def user_agent(tid: str) -> str:
    """User-Agent carrying the id: Agent Gateway's request log records User-Agent (not custom headers),
    so this is what makes a gateway log entry searchable by traceability id."""
    return f"{BASE_USER_AGENT} traceability-id/{tid}" if is_valid(tid) else BASE_USER_AGENT


def emit(event: str, ctx: Any = None, tid: str = "", **fields: Any) -> None:
    """One JSON line on stdout per agent step. Agent Runtime ships stdout to Cloud Logging
    (aiplatform.googleapis.com/reasoning_engine_stdout), where the line is found by its traceability id.
    Never put prompts, answers, tokens or keys in here: ids, tool names, targets and outcomes only."""
    tid = tid or current(ctx)
    if not tid:
        return
    line = {"cymbal_trace": 1, "event": event, "traceability_id": tid}
    sid = session(ctx)
    if sid:
        line["session_id"] = sid
    line.update({k: v for k, v in fields.items() if v is not None and v != ""})
    try:
        print(json.dumps(line, default=str), flush=True)
    except Exception:  # pylint: disable=broad-except
        pass  # logging must never break a tool call


def mint(suffix: str = "") -> str:
    day = time.strftime("%Y%m%d", time.gmtime())
    return f"trc-{day}-{''.join(secrets.choice(_ALPHABET) for _ in range(10))}{suffix}"


def is_valid(value: Any) -> bool:
    return isinstance(value, str) and len(value) <= MAX_LEN and bool(ID_RE.fullmatch(value))


def begin_turn(callback_context: Any) -> None:
    """before_agent_callback: fix the id for this turn (client-supplied or agent-minted)."""
    state = callback_context.state
    tid = state.get(STATE_KEY)
    if not is_valid(tid) or tid == state.get(_LAST_KEY):
        tid = mint()
        state[STATE_KEY] = tid
        state["traceability_source"] = "agent"
    else:
        state["traceability_source"] = "client"
    state[_LAST_KEY] = tid
    tp = traceparent(callback_context, tid)
    emit("turn_start", callback_context, id_source=state["traceability_source"],
         agent=getattr(callback_context, "agent_name", None), cloud_trace_id=tp.split("-")[1] if tp else None)
    return None


def current(ctx: Any) -> str:
    """Id of the running turn from a ToolContext / CallbackContext (empty when unknown)."""
    try:
        tid = ctx.state.get(STATE_KEY) if ctx is not None else None
    except Exception:  # pylint: disable=broad-except
        tid = None
    return tid if is_valid(tid) else ""


def session(ctx: Any) -> str:
    """Conversation-level id from session state (empty when the client did not set one)."""
    try:
        sid = ctx.state.get(SESSION_KEY) if ctx is not None else None
    except Exception:  # pylint: disable=broad-except
        sid = None
    return sid if isinstance(sid, str) and len(sid) <= MAX_LEN and SESSION_RE.fullmatch(sid) else ""


def trace_id_for(tid: str) -> str:
    """Cloud Trace / W3C trace id derived from the traceability id (32 hex): the same turn always maps to the
    same trace, so the web UI can link "trc-..." to its Cloud Trace waterfall without any lookup."""
    return hashlib.sha256(tid.encode()).hexdigest()[:32]


def traceparent(ctx: Any = None, tid: str = "") -> str:
    """W3C traceparent for one outbound call, always sampled (flags 01) so Apigee distributed trace records it.
    Inside an active OpenTelemetry span (Agent Runtime telemetry on) the call joins that span's trace;
    otherwise the trace id is derived from the traceability id."""
    tid = tid or current(ctx)
    trace_hex = ""
    try:
        from opentelemetry import trace as ot  # pylint: disable=import-outside-toplevel
        sc = ot.get_current_span().get_span_context()
        if sc.is_valid:
            trace_hex = format(sc.trace_id, "032x")
    except Exception:  # pylint: disable=broad-except
        trace_hex = ""
    if not trace_hex:
        if not tid:
            return ""
        trace_hex = trace_id_for(tid)
    return f"00-{trace_hex}-{secrets.token_hex(8)}-01"


def headers(ctx: Any) -> dict[str, str]:
    tid, sid = current(ctx), session(ctx)
    out = {HEADER: tid} if tid else {}
    if sid:
        out[SESSION_HEADER] = sid
    tp = traceparent(ctx, tid)
    if tp:
        out["traceparent"] = tp
    return out
