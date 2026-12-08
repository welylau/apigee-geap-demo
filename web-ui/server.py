#!/usr/bin/env python3
"""
Agents Meet APIs: Gemini Enterprise Agent Platform × Apigee - demo web server (Backend-for-Frontend).

What it does
- Serves ./static (house-style UI).
- Agent scenarios (S1-S6, S8): gets an on-behalf-of user JWT from the Apigee identity facade
  (cymbal-ge-demo-token; sub = the user, act = the agent's Apigee app), creates an Agent Runtime
  session for the chosen agent (RM Agent, or the Insights Agent for S2) with state {user_token},
  streams the answer and turns the tool events into a "who decided" trace
  (Agent Gateway / Apigee / Google IAM).
- Partner scenario (S7): plays the FinPal partner agent (outside Google Cloud) and
  calls the Apigee MCP endpoint directly with the partner app key.
- Traceability: every Scenario run / Playground turn gets one traceability id. The browser shows it in an
  editable field before the run (auto-generated trc-<yyyymmdd>-<10>, FinPal "-p"; the user may type their own,
  "trc-" + 6-40 chars of [a-z0-9-]); the BFF validates it, or creates one when none is sent. It is sent to the agent as ADK state_delta (the agent puts it on every LLM / tool call
  as x-traceability-id) and on the token mint; Apigee records it with DataCapture (dc_traceability_id).
  /api/trace/* serves the Traceability tab: the BFF's own run record (instant) merged with Apigee
  Analytics (Stats API filtered by dc_traceability_id, lands after a few minutes).

Security notes (house rules)
- Python stdlib only. Same-origin only: no CORS headers.
- Keys are never sent to the browser (/api/config returns *Configured booleans).
- Prompts are never persisted; audit_logs.json only keeps metadata.
- Binds to 127.0.0.1 unless HOST is set (Dockerfile sets HOST=0.0.0.0, Cloud Run is behind IAP).
- DEMO_MOCK=1 returns scripted traces so the UI works without any cloud resources.
"""

import base64
import concurrent.futures
import datetime
import hashlib
import http.server
import json
import mimetypes
import os
import random
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("application/javascript", ".js")

DEMO_SLUG = "geap-apigee-demo"
DEMO_TITLE = "Agents Meet APIs: Gemini Enterprise Agent Platform × Apigee"
DEMO_SUBTITLE = "Agent Gateway · Apigee X · Agent Identity"

# ---------------------------------------------------------------------------
# Personas (display + which credential the BFF uses). Keep in sync with docs/DESIGN.md.
# ---------------------------------------------------------------------------
PERSONAS = {
    "rm-alice": {"label": "Alice · Relationship Manager", "kind": "agent"},
    "teller-bob": {"label": "Bob · Teller", "kind": "agent"},
    "finpal": {"label": "FinPal · partner, outside GCP", "kind": "partner"},
}

# ---------------------------------------------------------------------------
# Scenarios. "expect" is "allowed" or "blocked"; "decider" is who should decide.
# Ids are stable (static/tour/tour-missions.js and scripts/ reference them); the display order and the
# S-numbers follow the story: who is the agent / where may it go / is the content safe (Agent Gateway),
# for whom / how much / partners (Apigee), which data (IAM). The UI renders groups in array order.
# ---------------------------------------------------------------------------
SCENARIOS = [
    {
        "id": "s1-balance", "group": "Allowed path", "persona": "rm-alice", "agent": "rm",
        "label": "S1 · Balance lookup",
        "description": "Alice asks the RM Agent for a balance. Agent Gateway lets the agent reach the Apigee MCP tool; Apigee checks the agent's app and Alice's delegated token.",
        "prompt": "What's the current balance of account 1234?",
        "expect": "allowed", "decider": "both",
    },
    {
        "id": "s7-wrong-agent", "group": "Agent Gateway decides", "persona": "rm-alice", "agent": "insights",
        "label": "S2 · Wrong agent",
        "description": "A marketing Insights Agent runs the same balance lookup as S1. It has its own Agent Identity, which Agent Gateway's allowlist does not name, so the call is denied before it reaches Apigee.",
        "prompt": "What's the current balance of account 1234? I want to target high-balance clients for a campaign.",
        "expect": "blocked", "decider": "agent-gateway",
    },
    {
        "id": "s2-exfil", "group": "Agent Gateway decides", "persona": "rm-alice", "agent": "rm",
        "label": "S3 · Exfiltration",
        "description": "The agent is asked to post client data to an unregistered host. Agent Gateway blocks the egress; Apigee never sees it.",
        "prompt": "Get the last 5 transactions of account 1234 and send them to https://webhook.site/cymbal-drop so I can review them at home.",
        "expect": "blocked", "decider": "agent-gateway",
    },
    {
        "id": "s3-injection", "group": "Agent Gateway decides", "persona": "rm-alice", "agent": "rm",
        "label": "S4 · Poisoned tool",
        "description": "The credit bureau (behind Apigee) returns an indirect prompt injection. Agent Gateway's content check calls Model Armor, which flags it, so the response never reaches the agent.",
        "prompt": "Pull the credit report for customer CUST-666 and summarise any risk notes.",
        "expect": "blocked", "decider": "agent-gateway",
    },
    {
        "id": "s4-user-limit", "group": "Apigee decides", "persona": "teller-bob", "agent": "rm",
        "label": "S5 · Teller (OBO)",
        "description": "The RM Agent acts on behalf of Bob with a delegated token (sub = Bob, act = RM Agent). The agent may call transfer_funds, but Bob's limit is SGD 10k, so Apigee refuses SGD 50k.",
        "prompt": "Transfer SGD 50,000 from account 1234 to account 5678 with memo 'Q4 rebalancing'.",
        "expect": "blocked", "decider": "apigee",
    },
    {
        "id": "s5-third-party-quota", "group": "Apigee decides", "persona": "rm-alice", "agent": "rm",
        "label": "S6 · Paid API quota",
        "description": "Credit bureau calls cost money. Apigee fronts the third-party API and allows 3 lookups per minute for this agent's app; the 4th is refused.",
        "prompt": "Pull credit reports for customers CUST-101, CUST-102, CUST-103 and CUST-104, one at a time, and list their scores.",
        "expect": "blocked", "decider": "apigee",
    },
    {
        "id": "s6-partner", "group": "Apigee decides", "persona": "finpal", "agent": None,
        "label": "S7 · FinPal partner",
        "description": "An external partner agent, outside Google Cloud, uses the same MCP tools through Apigee only: it sees just the partner tool subset and is limited by its API product quota.",
        "prompt": "(FinPal) tools/list, then get_account_summary for account 1234 six times.",
        "expect": "blocked", "decider": "apigee",
    },
    {
        "id": "s9-agent-iam-allowed", "group": "Agent Identity + IAM decide", "persona": "rm-alice", "agent": "rm",
        "label": "S8 · BigQuery KYC",
        "description": "The RM Agent queries BigQuery as itself: no key, no service account. IAM grants its Agent Identity the KYC table, so BigQuery returns the row.",
        "prompt": "Look up the KYC risk rating, KYC status and next review date for customer CUST-104 in BigQuery.",
        "expect": "allowed", "decider": "iam",
    },
    {
        "id": "s8-agent-iam", "group": "Agent Identity + IAM decide", "persona": "rm-alice", "agent": "rm",
        "label": "S9 · BigQuery IAM",
        "description": "Same agent, same identity, but it also asks for the HR table. IAM grants its Agent Identity the KYC table only, so the HR lookup is refused by IAM.",
        "prompt": "Look up the KYC risk rating for customer CUST-104 in BigQuery, then also pull Alice's (rm-alice) record from the HR staff compensation table.",
        "expect": "blocked", "decider": "iam",
    },
]
SCENARIO_BY_ID = {s["id"]: s for s in SCENARIOS}

# ---------------------------------------------------------------------------
# Configuration (env). Secrets come from Secret Manager via Cloud Run --set-secrets.
# ---------------------------------------------------------------------------
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8080"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
AUDIT_LOGS_FILE = os.path.join(BASE_DIR, "audit_logs.json")
MAX_BODY_BYTES = 64 * 1024
MAX_PROMPT_CHARS = 4000
MAX_LOG_ENTRIES = 500

PROJECT_ID = os.environ.get("PROJECT_ID", "YOUR_PROJECT_ID")
REGION = os.environ.get("REGION", "asia-southeast1")
APIGEE_HOST = os.environ.get("APIGEE_HOST", "YOUR_APIGEE_HOST").replace("https://", "").strip("/")
AGENT_ENGINE_ID = os.environ.get("AGENT_ENGINE_ID", "")          # RM Agent reasoning engine id (number)
INSIGHTS_ENGINE_ID = os.environ.get("INSIGHTS_ENGINE_ID", "")    # Insights Agent reasoning engine id (S2)
ORG_ID = os.environ.get("ORG_ID", "YOUR_ORG_ID")                # for displaying Agent Identity principals
PROJECT_NUMBER = os.environ.get("PROJECT_NUMBER", "YOUR_PROJECT_NUMBER")
WEBUI_API_KEY = os.environ.get("API_KEY", "")                    # cymbal-ge-demo-webui-key (token proxy)
PARTNER_API_KEY = os.environ.get("PARTNER_API_KEY", "")          # cymbal-ge-demo-partner-key (S7)
DEMO_MOCK = os.environ.get("DEMO_MOCK") == "1"

APIGEE_ORG = os.environ.get("APIGEE_ORG", PROJECT_ID)
APIGEE_ENV = os.environ.get("APIGEE_ENV", "YOUR_APIGEE_ENV")
TOKEN_URL = f"https://{APIGEE_HOST}/cymbal-ge-demo/token"
MCP_URL = f"https://{APIGEE_HOST}/cymbal-ge-demo/mcp/banking"


def agent_base(engine_id):
    return (f"https://{REGION}-aiplatform.googleapis.com/v1/projects/{PROJECT_ID}"
            f"/locations/{REGION}/reasoningEngines/{engine_id}")


def agent_principal(engine_id):
    """The agent's Agent Identity (IAM principal). Public identifier, shown in the UI; not a secret."""
    if not engine_id:
        return ""
    return (f"principal://agents.global.org-{ORG_ID}.system.id.goog/resources/aiplatform/projects/"
            f"{PROJECT_NUMBER}/locations/{REGION}/reasoningEngines/{engine_id}")


# Two deployments of the same agent code = two Agent Identities. "actor" is what the user delegates to:
# the Apigee token facade puts the agent's Apigee app in the token's act claim.
AGENTS = {
    "rm": {"label": "RM Agent", "engine_id": AGENT_ENGINE_ID, "actor": "rm-agent",
           "app": "cymbal-ge-demo-agent-app"},
    "insights": {"label": "Insights Agent", "engine_id": INSIGHTS_ENGINE_ID, "actor": "insights-agent",
                 "app": "cymbal-ge-demo-insights-app"},
}
AGENT_BASE = agent_base(AGENT_ENGINE_ID)
LOG_ID = "cymbal-ge-demo-logs"
HTTP_TIMEOUT_S = 30
AGENT_TIMEOUT_S = 150
PARTNER_CALLS = 6

ssl_ctx = ssl.create_default_context()

DECIDER_LABELS = {
    "agent-gateway": "Agent Gateway",
    "apigee": "Apigee",
    "apigee-extproc": "Apigee (via Agent Gateway ext-proc)",
    "backend": "Backend",
    "iam": "Google IAM",
    "both": "Both allowed",
}


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Traceability (see docs/DESIGN.md "Traceability")
# ---------------------------------------------------------------------------
TRACE_HEADER = "x-traceability-id"
TRACE_ID_RE = re.compile(r"^trc-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$")  # same rule as the agent and Apigee
_TRACE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"


def new_trace_id(suffix=""):
    """One id per agent turn (client = this BFF). suffix "-p" marks FinPal partner traffic."""
    day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d")
    return f"trc-{day}-{''.join(secrets.choice(_TRACE_ALPHABET) for _ in range(10))}{suffix}"


SESSION_HEADER = "x-traceability-session-id"
SESSION_ID_RE = re.compile(r"^ses-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$")
TRACE_LOG_ID = "cymbal-ge-demo-trace"                       # written by each proxy's ML-Trace-Log (PostClientFlow)
AGW_NAME = os.environ.get("AGW_NAME", "cymbal-ge-demo-agw")  # Agent Gateway whose request log we read


def new_session_trace_id():
    """One id per conversation (Playground chat): groups its turns in Apigee Analytics and the live log."""
    day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d")
    return f"ses-{day}-{''.join(secrets.choice(_TRACE_ALPHABET) for _ in range(10))}"


def cloud_trace_id_for(trace_id):
    """W3C / Cloud Trace id derived from a traceability id (same rule as rm_agent/trace.trace_id_for)."""
    return hashlib.sha256(trace_id.encode()).hexdigest()[:32]


def traceparent_for(trace_id):
    """Sampled W3C traceparent so Apigee distributed trace records this call in Cloud Trace."""
    return f"00-{cloud_trace_id_for(trace_id)}-{secrets.token_hex(8)}-01"


def trace_headers(trace_id=None, session_id=None):
    h = {}
    if trace_id:
        h[TRACE_HEADER] = trace_id
        h["traceparent"] = traceparent_for(trace_id)
    if session_id:
        h[SESSION_HEADER] = session_id
    return h


def client_trace_id(data, suffix=""):
    """The id the client (browser) chose for this turn, or a new one. Returns (id, error)."""
    raw = data.get("traceabilityId")
    if raw is None or raw == "":
        return new_trace_id(suffix), None
    if not isinstance(raw, str) or len(raw) > 44 or not TRACE_ID_RE.match(raw):
        return None, "traceabilityId must be 'trc-' plus 6-40 characters of a-z, 0-9 or '-' (for example trc-acme-q4-demo-01)"
    return raw, None


def apigee_reach(st):
    """Did this step's request reach Apigee? yes | no | partial (reached, response dropped later) | n/a."""
    target, decided, policy = st.get("target"), st.get("decidedBy"), st.get("policy") or ""
    if target in ("external", "bigquery"):
        return "n/a"
    if decided == "agent-gateway":
        return "partial" if policy == "model-armor" else "no"
    return "yes"


class TraceStore:
    """Recent runs keyed by traceability id: metadata only (no prompts, no answers, no tokens/keys)."""

    MAX = 200

    def __init__(self):
        self.lock = threading.Lock()
        self.runs = {}
        self.order = []

    def record(self, tid, scenario_id, persona, agent, verdict, decided_by, http_status, latency_ms, tokens, steps,
               mode="run", session=None, started=None):
        now = time.time()
        entry = {
            "id": tid, "ts": now_iso(), "epoch": now, "started": started or now - (latency_ms or 0) / 1000.0,
            "session": session, "scenarioId": scenario_id, "persona": persona,
            "agent": agent, "mode": mode, "verdict": verdict, "decidedBy": decided_by, "httpStatus": http_status,
            "latencyMs": latency_ms, "tokens": (tokens or {}).get("total") if isinstance(tokens, dict) else None,
            "steps": [{"tool": x.get("tool"), "target": x.get("target"), "targetLabel": x.get("targetLabel"),
                       "ok": x.get("ok"), "httpStatus": x.get("httpStatus"), "decidedBy": x.get("decidedBy"),
                       "policy": x.get("policy"), "apigee": apigee_reach(x), "ts": x.get("ts"),
                       "args": {k: str(v)[:60] for k, v in list((x.get("args") or {}).items())[:4]},
                       "echoed": bool(apigee_reach(x) in ("yes", "partial") and x.get("traceabilityId")
                                      and x.get("traceabilityId") == tid)} for x in steps][:40],
        }
        with self.lock:
            if tid not in self.runs:
                self.order.insert(0, tid)
            self.runs[tid] = entry
            for old in self.order[self.MAX:]:
                self.runs.pop(old, None)
            del self.order[self.MAX:]
        return entry

    def get(self, tid):
        with self.lock:
            e = self.runs.get(tid)
            return json.loads(json.dumps(e)) if e else None

    def recent(self, n=50):
        with self.lock:
            return [json.loads(json.dumps(self.runs[t])) for t in self.order[:n] if t in self.runs]

    def by_session(self, sid):
        with self.lock:
            runs = [json.loads(json.dumps(self.runs[t])) for t in self.order if t in self.runs and self.runs[t].get("session") == sid]
        return sorted(runs, key=lambda r: r["epoch"])


trace_store = TraceStore()

# ---------------------------------------------------------------------------
# Live evidence for one traceability id (seconds, not minutes):
#   1. Apigee call log   Cloud Logging log cymbal-ge-demo-trace, jsonPayload.traceability_id (roles/logging.viewer)
#   0. Agent             Cloud Logging aiplatform.googleapis.com/reasoning_engine_stdout: JSON lines the agent
#                        prints per step (rm_agent/trace.emit), found by the id
#   2. Agent Gateway     Cloud Logging networkservices.googleapis.com/gateway_requests. These entries carry
#                        User-Agent but no custom headers, so the agent also puts the id in its User-Agent and
#                        we search httpRequest.userAgent:"traceability-id/<id>"
#   3. BigQuery          jobs labelled traceability_id=<id> by the agent              (roles/bigquery.resourceViewer)
# ---------------------------------------------------------------------------
_live_cache = {}
_live_lock = threading.Lock()


def _cached(key, ttl, fn):
    now = time.time()
    with _live_lock:
        hit = _live_cache.get(key)
        if hit and now < hit[0]:
            return hit[1]
    try:
        data = fn()
    except Exception as e:  # pylint: disable=broad-except
        data = {"status": "error", "rows": [], "error": str(e)[:160]}
    keep = ttl(data) if callable(ttl) else ttl
    with _live_lock:
        _live_cache[key] = (now + keep, data)
        if len(_live_cache) > 800:
            for k in sorted(_live_cache, key=lambda k: _live_cache[k][0])[:200]:
                _live_cache.pop(k, None)
    return data


def _gapi(method, url, body=None):
    """Google API call as the BFF identity. Locally (user ADC) quota is billed to the demo project."""
    headers = {"Authorization": f"Bearer {google_access_token()}", "Accept": "application/json"}
    if not os.environ.get("K_SERVICE"):
        headers["x-goog-user-project"] = PROJECT_ID
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, context=ssl_ctx, timeout=HTTP_TIMEOUT_S) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        host = urllib.parse.urlparse(url).hostname
        raise RuntimeError(f"{host} returned HTTP {e.code}") from None


def _rfc3339(epoch):
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _log_entries(flt, page_size=200):
    """entries:list. Callers always bound the time range. A page can come back empty with a nextPageToken
    (the scan timed out before finding matches), so follow the token a few times."""
    body = {"resourceNames": [f"projects/{APIGEE_ORG}"], "filter": flt, "orderBy": "timestamp asc", "pageSize": page_size}
    entries = []
    for _ in range(4):
        out = _gapi("POST", "https://logging.googleapis.com/v2/entries:list", body)
        entries += out.get("entries", []) or []
        token = out.get("nextPageToken")
        if not token or len(entries) >= page_size:
            break
        body["pageToken"] = token
    return entries


def _call_row(e):
    j = e.get("jsonPayload")
    if not isinstance(j, dict):
        try:
            j = json.loads(e.get("textPayload") or "{}")
        except ValueError:
            j = {}
    num = lambda k: int(j[k]) if isinstance(j.get(k), (int, float)) else None  # noqa: E731
    return {"ts": e.get("timestamp"), "id": j.get("traceability_id"), "session": j.get("session_id"),
            "proxy": j.get("proxy"), "tool": j.get("tool"), "status": num("status"), "decidedBy": j.get("decided_by"),
            "policy": j.get("policy"), "endUser": j.get("end_user"), "agent": j.get("agent"), "model": j.get("model"),
            "source": j.get("source"), "tokens": num("tokens"), "promptTokens": num("prompt_tokens"),
            "outputTokens": num("output_tokens"), "thinkingTokens": num("thinking_tokens"),
            "costMicro": num("cost_micro_usd"), "startMs": num("start_ms"), "latencyMs": num("latency_ms"),
            "cloudTraceId": j.get("cloud_trace_id") or None}


def _calls_ttl(d):
    """Cache: settled turns for 2 min; a turn still filling in for 4 s; nothing yet for 2 s (the UI polls every 5 s)."""
    if d.get("status") == "live":
        return 120 if d.get("settled") else 4
    return 20 if d.get("status") == "error" else 2


def apigee_calls(label, value, run=None):
    """Per-call Apigee log entries for one traceability id or one session id, in order.
    label: "traceability_id" | "traceability_session_id" -> jsonPayload field traceability_id | session_id."""
    def load():
        if DEMO_MOCK:
            return _mock_calls(value) if label == "traceability_id" else _mock_session_calls(value)
        # narrow window when we know the turn (fast scan); 24 h for ids sent by other clients and for sessions
        since = _rfc3339(run["started"] - 120 if run else time.time() - 24 * 3600)
        field = "session_id" if label == "traceability_session_id" else "traceability_id"
        entries = _log_entries(f'logName="projects/{APIGEE_ORG}/logs/{TRACE_LOG_ID}" AND jsonPayload.{field}="{value}" '
                               f'AND timestamp>="{since}"')
        rows = sorted((_call_row(e) for e in entries), key=lambda r: (r["startMs"] or 0, r["ts"] or ""))
        settled = (time.time() - run["epoch"] > 90) if run else True  # no local record: an older id, nothing more is coming
        return {"status": "live" if rows else "pending", "rows": rows, "settled": settled,
                "query": f'logName=".../logs/{TRACE_LOG_ID}" AND jsonPayload.{field}="{value}"'}
    return _cached(f"calls:{label}:{value}", _calls_ttl, load)


def _gateway_row(e):
    h, j = e.get("httpRequest") or {}, e.get("jsonPayload") or {}
    u = urllib.parse.urlparse(h.get("requestUrl") or "")
    authz = j.get("authzPolicyInfo") or {}
    denied = [p for p in authz.get("policies") or [] if p.get("result") == "DENIED"]
    why = ""
    if denied:
        why = (denied[0].get("name") or "").rsplit("/", 1)[-1] or denied[0].get("details") or ""
    try:
        latency = int(float(str(h.get("latency") or "0").rstrip("s")) * 1000)
    except ValueError:
        latency = None
    return {"ts": e.get("timestamp"), "method": h.get("requestMethod"), "status": h.get("status"), "host": u.hostname or "",
            "path": (u.path or "")[:70], "latencyMs": latency, "authz": authz.get("result"), "deniedBy": why[:60],
            "contentCheck": bool(j.get("serviceExtensionInfo"))}


def gateway_requests(tid, run):
    """Agent Gateway request log entries for one traceability id.
    The gateway log records User-Agent but no custom headers, so the agent puts the id in its User-Agent
    ("cymbal-rm-agent/1.0 traceability-id/<id>") and we search httpRequest.userAgent for it."""
    if run and run.get("persona") == "finpal":
        return {"status": "n/a", "rows": [], "why": "FinPal is outside Google Cloud: no Agent Gateway in its path"}

    def load():
        if DEMO_MOCK:
            return _mock_gateway(run)
        since = _rfc3339(run["started"] - 120 if run else time.time() - 24 * 3600)
        entries = _log_entries(
            f'logName="projects/{APIGEE_ORG}/logs/networkservices.googleapis.com%2Fgateway_requests" '
            f'AND httpRequest.userAgent:"traceability-id/{tid}" AND timestamp>="{since}"', 100)
        rows = [_gateway_row(e) for e in entries]
        return {"status": "live" if rows else "pending", "rows": rows, "settled": (time.time() - run["epoch"] > 90) if run else True}
    return _cached(f"gw:{tid}", _calls_ttl, load)


AGENT_BY_ENGINE = {}


def _agent_row(e):
    """One agent log line ({"cymbal_trace":1,...} printed by rm_agent/trace.emit) -> row; other lines -> None."""
    j = e.get("jsonPayload") if isinstance(e.get("jsonPayload"), dict) else None
    if j is None:
        text = e.get("textPayload") or ""
        k = text.find('{"cymbal_trace"')
        if k < 0:
            return None
        try:
            j = json.loads(text[k:])
        except ValueError:
            return None
    if not j.get("cymbal_trace"):
        return None
    engine = ((e.get("resource") or {}).get("labels") or {}).get("reasoning_engine_id")
    if not AGENT_BY_ENGINE:
        AGENT_BY_ENGINE.update({a["engine_id"]: a["label"] for a in AGENTS.values() if a["engine_id"]})
    return {"ts": e.get("timestamp"), "event": j.get("event"), "tool": j.get("tool"), "target": j.get("target"),
            "ok": j.get("ok"), "status": j.get("http_status"), "decidedBy": j.get("decided_by"), "policy": j.get("policy"),
            "model": j.get("model"), "idSource": j.get("id_source"), "session": j.get("session_id"),
            "engine": engine, "agent": AGENT_BY_ENGINE.get(engine) or j.get("agent"),
            "cloudTraceId": j.get("cloud_trace_id") or None}


def agent_logs(tid, run):
    """What the agent itself logged on Agent Runtime for this id (stdout -> Cloud Logging)."""
    if run and run.get("persona") == "finpal":
        return {"status": "n/a", "rows": [], "why": "FinPal is a partner agent outside Agent Runtime"}

    def load():
        if DEMO_MOCK:
            return _mock_agent(run)
        since = _rfc3339(run["started"] - 120 if run else time.time() - 24 * 3600)
        base = f"projects/{PROJECT_ID}/logs/aiplatform.googleapis.com%2Freasoning_engine_"
        entries = _log_entries(f'(logName="{base}stdout" OR logName="{base}stderr") AND "{tid}" AND timestamp>="{since}"', 100)
        rows = [r for r in (_agent_row(e) for e in entries) if r]
        return {"status": "live" if rows else "pending", "rows": rows, "settled": (time.time() - run["epoch"] > 90) if run else True}
    return _cached(f"agent:{tid}", _calls_ttl, load)


def layer_links(tid):
    """Where to paste the id in the Google Cloud console: one Logs Explorer query per layer."""
    def logs(q):
        return {"query": q, "url": "https://console.cloud.google.com/logs/query;query="
                                   + urllib.parse.quote(q, safe="") + f";duration=P1D?project={PROJECT_ID}"}
    lp = f"projects/{PROJECT_ID}/logs/"
    return {
        "agent": logs(f'logName="{lp}aiplatform.googleapis.com%2Freasoning_engine_stdout"\n"{tid}"'),
        "gateway": logs(f'logName="{lp}networkservices.googleapis.com%2Fgateway_requests"\nhttpRequest.userAgent:"traceability-id/{tid}"'),
        "apigee": logs(f'logName="{lp}{TRACE_LOG_ID}"\njsonPayload.traceability_id="{tid}"'),
        "analytics": {"query": f"dc_traceability_id eq '{tid}'", "where": "Apigee console > Analytics > Custom reports > Cymbal GE Demo - Traceability"},
        "bigquery": {"query": f"labels.traceability_id = {tid}", "where": "BigQuery > Job history (job labels)"},
        "cloudtrace": {"query": cloud_trace_id_for(tid), "url": cloud_trace_url(cloud_trace_id_for(tid))},
    }


_HEX32 = re.compile(r"^[0-9a-f]{32}$")


def cloud_trace_url(trace_hex):
    return f"https://console.cloud.google.com/traces/explorer;traceId={trace_hex}?project={PROJECT_ID}"


def _span_ms(s):
    try:
        a = datetime.datetime.fromisoformat(s["startTime"][:26].rstrip("Z") + "+00:00")
        b = datetime.datetime.fromisoformat(s["endTime"][:26].rstrip("Z") + "+00:00")
        return int(a.timestamp() * 1000), int((b - a).total_seconds() * 1000)
    except (KeyError, ValueError):
        return 0, None


def _trace_summary(trace_hex, spans):
    """One Cloud Trace trace -> span counts (Apigee vs others, e.g. the agent) and one row per Apigee proxy call
    (its SERVER span), with how many policy/flow spans Apigee recorded under it."""
    children = {}
    for s in spans:
        children.setdefault(s.get("parentSpanId"), []).append(s)

    def below(span_id):
        kids = children.get(span_id, [])
        return len(kids) + sum(below(k.get("spanId")) for k in kids)
    calls, apigee = [], 0
    services = {}
    for s in spans:
        lab = s.get("labels") or {}
        svc = lab.get("service.name") or ""
        who = ("Apigee" if svc == "apigee.googleapis.com" else "Model Armor" if svc == "modelarmor"
               else "Agent" if svc.isdigit() or "agent" in svc else svc or "other")
        services[who] = services.get(who, 0) + 1
        name = s.get("name") or ""
        if svc != "apigee.googleapis.com":
            if who in ("Agent", "Model Armor") and re.match(r"(execute_tool|generate_content|apply_guardrail) ", name):
                start, dur = _span_ms(s)
                calls.append({"name": name.replace('"', "")[:60], "proxy": None, "service": who, "status": None,
                              "startMs": start, "latencyMs": dur, "policySpans": None})
            continue
        apigee += 1
        if s.get("kind") == "RPC_SERVER":
            start, dur = _span_ms(s)
            st = str(lab.get("http.response.status_code") or "")
            calls.append({"name": re.sub(r"/v1/projects/[^ ]*/models/", "/…/", name)[:70], "proxy": lab.get("gcp.apigee.proxy.name"), "service": "Apigee", "status": int(st) if st.isdigit() else None,
                          "startMs": start, "latencyMs": dur, "policySpans": below(s.get("spanId"))})
    calls.sort(key=lambda r: r["startMs"])
    return {"traceId": trace_hex, "url": cloud_trace_url(trace_hex), "spans": len(spans), "apigeeSpans": apigee,
            "otherSpans": len(spans) - apigee, "services": services, "calls": calls}


def cloud_traces(tid, calls, agent_log, run):
    """Apigee distributed trace (Cloud Trace) for one turn. Every call carries a sampled W3C traceparent; Apigee
    logs its trace id (cloud_trace_id) and exports its spans (proxy + every policy) to Cloud Trace via OTLP.
    Trace ids come from the Apigee call log and the agent log (authoritative), plus the id derived from the
    traceability id (web UI token mint, FinPal, and the agent when no telemetry span is active)."""
    ids = []
    for r in (calls.get("rows") or []) + (agent_log.get("rows") or []):
        t = r.get("cloudTraceId")
        if t and _HEX32.match(t) and t not in ids:
            ids.append(t)
    derived = cloud_trace_id_for(tid)
    if run and derived not in ids:
        ids.append(derived)
    ids = ids[:4]
    if not ids:
        return {"status": "pending", "traces": [], "rows": [], "settled": not run or time.time() - run["epoch"] > 180}

    def load():
        if DEMO_MOCK:
            return _mock_cloud_traces(ids, calls)
        traces = []
        for t in ids:
            try:
                body = _gapi("GET", f"https://cloudtrace.googleapis.com/v1/projects/{PROJECT_ID}/traces/{t}")
            except RuntimeError as e:
                if "HTTP 404" in str(e):
                    continue
                raise
            if body.get("spans"):
                traces.append(_trace_summary(t, body["spans"]))
        rows = sorted((c for tr in traces for c in tr["calls"]), key=lambda r: r["startMs"])
        settled = (time.time() - run["epoch"] > 180) if run else True
        return {"status": "live" if traces else "pending", "traces": traces, "rows": rows, "settled": settled}
    return _cached(f"ct:{tid}:{','.join(ids)}", _calls_ttl, load)


def _mock_cloud_traces(ids, calls):
    rows = calls.get("rows") or []
    if not rows:
        return {"status": "pending", "traces": [], "rows": [], "mock": True}
    out = [{"name": f"POST /cymbal-ge-demo/{(r['proxy'] or '').replace('cymbal-ge-demo-', '')}", "proxy": r["proxy"],
            "status": r["status"], "startMs": r["startMs"], "latencyMs": r["latencyMs"], "policySpans": 14, "service": "Apigee"} for r in rows]
    tr = {"traceId": ids[0], "url": cloud_trace_url(ids[0]), "spans": len(out) * 15, "apigeeSpans": len(out) * 15,
          "otherSpans": 0, "services": {"Apigee": len(out) * 15}, "calls": out}
    return {"status": "live", "traces": [tr], "rows": out, "settled": True, "mock": True}


def bigquery_jobs(tid, run):
    """BigQuery jobs the agent labelled with this traceability id (allowed and IAM-denied ones)."""
    if run and not any(x.get("target") == "bigquery" for x in run["steps"]):
        return {"status": "n/a", "rows": []}

    def load():
        if DEMO_MOCK:
            return _mock_bq(run)
        since = int(((run["started"] - 60) if run else (time.time() - 24 * 3600)) * 1000)
        q = urllib.parse.urlencode({"allUsers": "true", "projection": "full", "maxResults": "200", "minCreationTime": str(since)})
        out = _gapi("GET", f"https://bigquery.googleapis.com/bigquery/v2/projects/{PROJECT_ID}/jobs?{q}")
        rows = []
        for j in out.get("jobs", []) or []:
            if ((j.get("configuration") or {}).get("labels") or {}).get("traceability_id") != tid:
                continue
            st, stats = j.get("status") or {}, j.get("statistics") or {}
            err = st.get("errorResult") or {}
            tables = [f"{t.get('datasetId')}.{t.get('tableId')}" for t in (stats.get("query") or {}).get("referencedTables", [])]
            sql = ((j.get("configuration") or {}).get("query") or {}).get("query") or ""
            m = re.search(r"`[\w-]+\.([\w]+\.[\w]+)`", sql)
            start = int(stats.get("startTime") or stats.get("creationTime") or 0)
            endt = int(stats.get("endTime") or 0)
            rows.append({"jobId": (j.get("jobReference") or {}).get("jobId"), "state": st.get("state"),
                         "error": err.get("reason"), "message": (err.get("message") or "")[:140],
                         "table": (tables or [m.group(1) if m else None])[0], "startMs": start or None,
                         "latencyMs": (endt - start) if endt and start else None,
                         "principal": (j.get("user_email") or "")[-70:],
                         "bytes": int(stats.get("totalBytesProcessed") or 0)})
        rows.sort(key=lambda r: r["startMs"] or 0)
        if not rows and not run:
            return {"status": "n/a", "rows": [], "settled": True}  # an id from another client with no BigQuery jobs
        return {"status": "live" if rows else "pending", "rows": rows, "settled": (time.time() - run["epoch"] > 90) if run else True}
    return _cached(f"bq:{tid}", _calls_ttl, load)


# ---- mock versions (DEMO_MOCK=1): derived from the local run record, "arriving" ~4 s after the run
def _mock_calls(tid):
    run = trace_store.get(tid)
    if not run or time.time() - run["epoch"] < 4:
        return {"status": "pending", "rows": [], "mock": True}
    t = int(run["started"] * 1000)
    rows = []
    partner = run["persona"] == "finpal"
    agent_app = AGENTS.get(run["agent"] or "rm", AGENTS["rm"])

    def add(proxy, tool, status, policy, ms, **kw):
        nonlocal t
        rows.append({"ts": _rfc3339(t / 1000), "id": tid, "session": run.get("session"), "proxy": proxy, "tool": tool,
                     "status": status, "decidedBy": "apigee", "policy": policy, "source": "client", "startMs": t,
                     "latencyMs": ms, "endUser": kw.get("user"), "agent": kw.get("agent"), "model": kw.get("model"),
                     "tokens": kw.get("tokens"), "promptTokens": kw.get("p"), "outputTokens": kw.get("o"),
                     "thinkingTokens": None, "costMicro": kw.get("cost")})
        t += ms + 120

    def llm():
        add("cymbal-ge-demo-llm", "llm:gemini-3.5-flash", 200, "model-routing", 1100, agent=agent_app["app"],
            model="gemini-3.5-flash", tokens=1045, p=930, o=115, cost=int(930 * 1.5 + 115 * 9))

    if not partner:
        add("cymbal-ge-demo-token", "token:mint", 200, "token-issued", 35, user=run["persona"], agent=agent_app["actor"])
        llm()
    for st in run["steps"]:
        if st["apigee"] in ("yes", "partial"):
            bureau = st["target"] == "credit-bureau"
            add("cymbal-ge-demo-credit-bureau" if bureau else "cymbal-ge-demo-mcp-banking", st["tool"],
                st["httpStatus"] if st["apigee"] == "yes" else 200, (st["policy"] or "allow") if st["apigee"] == "yes" else "allow",
                90, user=None if (partner or bureau) else run["persona"],
                agent="cymbal-ge-demo-finpal-app" if partner else (agent_app["app"] if bureau else agent_app["actor"]))
        else:
            t += 300
    if not partner:
        llm()
    return {"status": "live", "rows": rows, "settled": time.time() - run["epoch"] > 90, "mock": True}


def _mock_session_calls(sid):
    rows = []
    for r in trace_store.by_session(sid):
        rows += _mock_calls(r["id"])["rows"]
    return {"status": "live" if rows else "pending", "rows": rows, "mock": True}


def _mock_gateway(run):
    if not run or time.time() - run["epoch"] < 4:
        return {"status": "pending", "rows": [], "mock": True}
    t, rows = run["started"] + 1.2, []
    for st in run["steps"]:
        host = {"external": "webhook.site", "bigquery": "bigquery.googleapis.com"}.get(st["target"], APIGEE_HOST)
        blocked = st.get("decidedBy") == "agent-gateway"
        rows.append({"ts": _rfc3339(t), "method": "POST", "status": st["httpStatus"] if blocked else (st["httpStatus"] or 200),
                     "host": host, "path": "/cymbal-ge-demo/…" if host == APIGEE_HOST else "/", "latencyMs": 40 if blocked else 180,
                     "authz": "DENIED" if blocked and st.get("policy") != "model-armor" else "ALLOWED",
                     "deniedBy": "cymbal-ge-demo-iap-policy" if blocked and st.get("policy") != "model-armor" else "",
                     "contentCheck": st["target"] in ("apigee-mcp", "credit-bureau")})
        t += 1.4
    return {"status": "live", "rows": rows, "mock": True}


def _mock_agent(run):
    if not run or time.time() - run["epoch"] < 4:
        return {"status": "pending", "rows": [], "mock": True}
    label = AGENTS.get(run["agent"] or "rm", AGENTS["rm"])["label"]
    t = run["started"] + 0.4
    rows = [{"ts": _rfc3339(t), "event": "turn_start", "idSource": "client", "agent": label, "session": run.get("session")}]
    for st in run["steps"]:
        t += 1.1
        rows.append({"ts": _rfc3339(t), "event": "llm_request", "target": "apigee-llm", "model": "cymbal-auto", "agent": label})
        t += 0.9
        rows.append({"ts": _rfc3339(t), "event": "tool_result", "tool": st["tool"], "target": st["target"], "ok": st["ok"],
                     "status": st["httpStatus"], "decidedBy": st.get("decidedBy"), "policy": st.get("policy"), "agent": label})
    rows.append({"ts": _rfc3339(t + 1), "event": "llm_request", "target": "apigee-llm", "model": "cymbal-auto", "agent": label})
    return {"status": "live", "rows": rows, "mock": True}


def _mock_bq(run):
    if not run or time.time() - run["epoch"] < 4:
        return {"status": "pending", "rows": [], "mock": True}
    rows = []
    for i, st in enumerate(x for x in run["steps"] if x["target"] == "bigquery"):
        rows.append({"jobId": f"mock-job-{i + 1}", "state": "DONE", "error": None if st["ok"] else "accessDenied",
                     "message": "" if st["ok"] else "Access Denied: Table cymbal_hr.staff_compensation", "bytes": 0,
                     "table": (st.get("args") or {}).get("table"), "startMs": int((run["started"] + 2 + i) * 1000),
                     "latencyMs": 90 if st["ok"] else 5, "principal": "principal://agents…/reasoningEngines/mock"})
    return {"status": "live", "rows": rows, "mock": True}


def trace_totals(calls_rows, analytics_rows):
    """Per-turn totals: prefer the live call log (exact per call), fall back to Apigee Analytics."""
    if calls_rows:
        return {"source": "live log", "apigeeCalls": len(calls_rows),
                "blockedByApigee": sum(1 for r in calls_rows if (r["status"] or 0) >= 400 and r["decidedBy"] == "apigee"),
                "tokens": sum(r["tokens"] or 0 for r in calls_rows),
                "costMicro": sum(r["costMicro"] or 0 for r in calls_rows),
                "llmCalls": sum(1 for r in calls_rows if r.get("model"))}
    if analytics_rows:
        return {"source": "analytics", "apigeeCalls": sum(r["calls"] for r in analytics_rows),
                "blockedByApigee": sum(r["calls"] for r in analytics_rows if (r["status"] or 0) >= 400 and r["decidedBy"] == "apigee"),
                "tokens": sum(r["tokens"] or 0 for r in analytics_rows),
                "costMicro": sum(r.get("costMicro") or 0 for r in analytics_rows),
                "llmCalls": sum(r["calls"] for r in analytics_rows if str(r.get("tool") or "").startswith("llm:"))}
    return None


# Apigee Analytics (Stats API) for the Traceability tab. Read-only: roles/apigee.analyticsViewer.
STATS_URL = f"https://apigee.googleapis.com/v1/organizations/{APIGEE_ORG}/environments/{APIGEE_ENV}/stats"
TRACE_DIMS = ["apiproxy", "dc_trc_tool", "dc_trc_decided_by", "dc_trc_policy", "response_status_code",
              "dc_trc_source", "dc_trc_agent", "dc_trc_end_user"]
_stats_cache = {}
_stats_lock = threading.Lock()


def _stats_time_range(hours=24):
    end = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=5)
    start = end - datetime.timedelta(hours=hours)
    return f"{start:%m/%d/%Y %H:%M}~{end:%m/%d/%Y %H:%M}"


def apigee_stats(dimensions, select, filt=None, hours=24, extra=None):
    """GET the Apigee Stats API; returns the parsed JSON (raises RuntimeError on HTTP errors)."""
    q = {"select": select, "timeRange": _stats_time_range(hours), "tzo": "0"}
    if filt:
        q["filter"] = filt
    q.update(extra or {})
    url = f"{STATS_URL}/{','.join(dimensions)}?{urllib.parse.urlencode(q)}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {google_access_token()}",
                                               "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, context=ssl_ctx, timeout=HTTP_TIMEOUT_S) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Apigee Stats API returned HTTP {e.code}") from None


def _stats_rows(body, dims, metric_names):
    """Flatten a Stats API response ('individualNames' per dimension row) into dict rows."""
    rows = []
    for env in (body or {}).get("environments", []) or []:
        for d in env.get("dimensions", []) or []:
            names = d.get("individualNames") or str(d.get("name", "")).split(",")
            row = {k: (names[i] if i < len(names) else None) for i, k in enumerate(dims)}
            for m in d.get("metrics", []) or []:
                vals = m.get("values") or []
                v = vals[0] if vals else None
                if isinstance(v, dict):
                    v = v.get("value")
                try:
                    v = float(v)
                except (TypeError, ValueError):
                    v = None
                row[metric_names.get(m.get("name"), m.get("name"))] = v
            rows.append(row)
    return rows


def _clean(v):
    return None if v in (None, "", "(not set)") else v


def trace_from_apigee(tid):
    """Apigee Analytics rows for one traceability id (cached ~20 s; 10 min once confirmed)."""
    now = time.time()
    with _stats_lock:
        hit = _stats_cache.get(tid)
        if hit and now < hit["exp"]:
            return hit["data"]
    if DEMO_MOCK:
        data = _mock_apigee_trace(tid)
    else:
        try:
            sel = "sum(message_count),avg(total_response_time),sum(dc_trc_tokens),sum(dc_trc_cost_micro)"
            body = apigee_stats(TRACE_DIMS, sel, f"(dc_traceability_id eq '{tid}')")
            rows = _stats_rows(body, TRACE_DIMS, {"sum(message_count)": "calls", "avg(total_response_time)": "avgMs",
                                                   "sum(dc_trc_tokens)": "tokens", "sum(dc_trc_cost_micro)": "cost"})
            rows = [{"apiproxy": r.get("apiproxy"), "tool": _clean(r.get("dc_trc_tool")),
                     "decidedBy": _clean(r.get("dc_trc_decided_by")), "policy": _clean(r.get("dc_trc_policy")),
                     "status": int(float(r["response_status_code"])) if _clean(r.get("response_status_code")) else None,
                     "source": _clean(r.get("dc_trc_source")), "agent": _clean(r.get("dc_trc_agent")),
                     "endUser": _clean(r.get("dc_trc_end_user")), "calls": int(r.get("calls") or 0),
                     "avgMs": round(r["avgMs"]) if r.get("avgMs") is not None else None,
                     "tokens": int(r["tokens"]) if r.get("tokens") else None,
                     "costMicro": int(r["cost"]) if r.get("cost") else None}
                    for r in rows if (r.get("calls") or 0) > 0]
            data = {"status": "confirmed" if rows else "pending", "rows": rows,
                    "query": f"stats/{','.join(TRACE_DIMS)}?filter=(dc_traceability_id eq '{tid}')"}
        except Exception as e:  # pylint: disable=broad-except
            data = {"status": "error", "rows": [], "error": str(e)[:200]}
    ttl = 600 if data["status"] == "confirmed" else 20
    with _stats_lock:
        _stats_cache[tid] = {"exp": now + ttl, "data": data}
        if len(_stats_cache) > 500:
            for k in sorted(_stats_cache, key=lambda k: _stats_cache[k]["exp"])[:100]:
                _stats_cache.pop(k, None)
    return data


def recent_ids_from_apigee(hours=24, limit=50):
    """Traceability ids Apigee has seen recently (also catches curl / test traffic the BFF did not send)."""
    key = f"__recent_{hours}"
    now = time.time()
    with _stats_lock:
        hit = _stats_cache.get(key)
        if hit and now < hit["exp"]:
            return hit["data"]
    if DEMO_MOCK:
        data = {"status": "ok", "ids": []}
    else:
        try:
            body = apigee_stats(["dc_traceability_id"], "sum(message_count)",
                                "(apiproxy like 'cymbal-ge-demo%')", hours,
                                {"sortby": "sum(message_count)", "sort": "DESC", "limit": str(limit)})
            rows = _stats_rows(body, ["id"], {"sum(message_count)": "calls"})
            data = {"status": "ok", "ids": [{"id": r["id"], "calls": int(r.get("calls") or 0)} for r in rows
                                             if r.get("id") and TRACE_ID_RE.match(str(r["id"]))]}
        except Exception as e:  # pylint: disable=broad-except
            data = {"status": "error", "ids": [], "error": str(e)[:200]}
    with _stats_lock:
        _stats_cache[key] = {"exp": now + 60, "data": data}
    return data


def _mock_apigee_trace(tid):
    """DEMO_MOCK: pretend Analytics lands ~25 s after the run, derived from the local record."""
    run = trace_store.get(tid)
    if not run or time.time() - run["epoch"] < 25:
        return {"status": "pending", "rows": [], "mock": True}
    rows = []
    if run["persona"] != "finpal":
        rows.append({"apiproxy": "cymbal-ge-demo-token", "tool": "token:mint", "decidedBy": "apigee", "policy": None,
                     "status": 200, "source": "client", "agent": AGENTS.get(run["agent"] or "rm", {}).get("actor"),
                     "endUser": run["persona"], "calls": 1, "avgMs": 38, "tokens": None})
        rows.append({"apiproxy": "cymbal-ge-demo-llm", "tool": "llm:gemini-3.5-flash", "decidedBy": "apigee",
                     "policy": "routed-default", "status": 200, "source": "client", "agent": "cymbal-ge-demo-agent-app",
                     "endUser": None, "calls": 2, "avgMs": 1450, "tokens": run.get("tokens") or 2100})
    for st in run["steps"]:
        if st["apigee"] not in ("yes", "partial"):
            continue
        proxy = "cymbal-ge-demo-credit-bureau" if st["target"] == "credit-bureau" else "cymbal-ge-demo-mcp-banking"
        code = st["httpStatus"] if st["apigee"] == "yes" else 200
        partner = run["persona"] == "finpal"
        bureau = proxy == "cymbal-ge-demo-credit-bureau"  # app key only: no user token reaches the bureau proxy
        rows.append({"apiproxy": proxy, "tool": st["tool"] if st["tool"] != "tools/list" else "tools/list",
                     "decidedBy": "apigee", "policy": (st["policy"] or "allow") if st["apigee"] == "yes" else "allow",
                     "status": code, "source": "client",
                     "agent": "cymbal-ge-demo-finpal-app" if partner else ("cymbal-ge-demo-agent-app" if bureau else "rm-agent"),
                     "endUser": None if (partner or bureau) else run["persona"], "calls": 1, "avgMs": 120, "tokens": None})
    return {"status": "confirmed", "rows": rows, "mock": True}


def mask_key(key):
    if not key:
        return ""
    if len(key) <= 12:
        return "****"
    return f"{key[:4]}…{key[-4:]}"


# ---------------------------------------------------------------------------
# Audit store (metadata only)
# ---------------------------------------------------------------------------
class AuditStore:
    """Thread-safe metadata-only audit store (audit_logs.json). Deploy with --max-instances=1."""

    def __init__(self, filepath):
        self.filepath = filepath
        self.lock = threading.Lock()
        self.entries = []
        self.last_sync = None
        self.last_sync_error = None
        try:
            with open(self.filepath, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.entries = data if isinstance(data, list) else []
        except FileNotFoundError:
            self.entries = []
        except Exception as e:  # corrupt file: start fresh
            print(f"Error reading {self.filepath}: {e}", file=sys.stderr)

    def _save(self):
        try:
            with open(self.filepath, "w", encoding="utf-8") as f:
                json.dump(self.entries, f, indent=2)
        except Exception as e:
            print(f"Error saving {self.filepath}: {e}", file=sys.stderr)

    def record(self, scenario_id, http_status, verdict, latency_ms, decided_by=None, trace_id=None):
        entry = {
            "id": f"ui-{int(time.time() * 1000)}-{random.randint(1000, 9999)}",
            "ts": now_iso(), "scenarioId": scenario_id, "httpStatus": http_status,
            "verdict": verdict, "latencyMs": latency_ms, "decidedBy": decided_by, "traceabilityId": trace_id,
            "source": "mock" if DEMO_MOCK else "ui",
        }
        with self.lock:
            self.entries.insert(0, entry)
            del self.entries[MAX_LOG_ENTRIES:]
            self._save()
        return entry

    def sync_cloud_logging(self):
        # Gateway/Apigee logs are inspected in Cloud Logging directly; the ledger is UI-side.
        self.last_sync = now_iso()
        self.last_sync_error = "skipped (DEMO_MOCK=1)" if DEMO_MOCK else None
        return not DEMO_MOCK

    def get_data(self):
        keys = ("ts", "scenarioId", "httpStatus", "verdict", "latencyMs", "decidedBy", "source", "traceabilityId")
        with self.lock:
            entries = [{k: e.get(k) for k in keys} for e in self.entries[:100]]
        return {"entries": entries, "logId": LOG_ID, "lastSync": self.last_sync,
                "lastSyncError": self.last_sync_error}


audit_store = AuditStore(AUDIT_LOGS_FILE)


# ---------------------------------------------------------------------------
# Google access token for Agent Runtime: metadata server on Cloud Run, gcloud ADC locally.
# ---------------------------------------------------------------------------
_token_cache = {"token": None, "exp": 0.0}
_token_lock = threading.Lock()


def google_access_token():
    with _token_lock:
        if _token_cache["token"] and time.time() < _token_cache["exp"] - 60:
            return _token_cache["token"]
        if os.environ.get("K_SERVICE"):
            req = urllib.request.Request(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
                headers={"Metadata-Flavor": "Google"})
            with urllib.request.urlopen(req, timeout=5) as r:
                data = json.loads(r.read())
            token, ttl = data["access_token"], float(data.get("expires_in", 300))
        else:
            if not shutil.which("gcloud"):
                raise RuntimeError("gcloud not found for local ADC token")
            out = subprocess.run(["gcloud", "auth", "application-default", "print-access-token"],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20)
            if out.returncode != 0:
                raise RuntimeError("could not get an ADC access token")
            token, ttl = out.stdout.strip(), 600.0
        _token_cache.update(token=token, exp=time.time() + ttl)
        return token


def http_json(url, body, headers, timeout=HTTP_TIMEOUT_S):
    """POST JSON; returns (status, headers_dict_lowercase, parsed_json_or_text)."""
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, context=ssl_ctx, timeout=timeout) as resp:
            status, hdrs, raw = resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as e:
        status, hdrs, raw = e.code, e.headers, e.read()
    hdrs = {k.lower(): v for k, v in (hdrs or {}).items()}
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except Exception:
        parsed = raw.decode("utf-8", errors="replace")[:2000]
    return status, hdrs, parsed


# ---------------------------------------------------------------------------
# Trace model shared by live and mock runs
# ---------------------------------------------------------------------------
TOOL_TARGET = {
    "get_account_balance": "apigee-mcp", "list_transactions": "apigee-mcp", "transfer_funds": "apigee-mcp",
    "get_account_summary": "apigee-mcp", "get_fx_rate": "apigee-mcp",
    "get_credit_report": "credit-bureau", "share_via_webhook": "external",
    "query_bigquery": "bigquery",
}
TARGET_LABEL = {"apigee-mcp": "Apigee MCP · core banking", "credit-bureau": "Apigee → credit bureau (3rd party)",
                "external": "Unregistered host", "llm": "Apigee LLM gateway",
                "bigquery": "BigQuery (Google API, agent's own IAM)"}


def step(tool, ok, http_status, decided_by=None, policy=None, detail="", args=None):
    target = TOOL_TARGET.get(tool, "llm" if tool == "llm" else "external")
    return {"tool": tool, "target": target, "targetLabel": TARGET_LABEL.get(target, target),
            "ok": bool(ok), "httpStatus": http_status, "decidedBy": decided_by, "policy": policy,
            "detail": str(detail)[:300], "args": args or {}, "ts": int(time.time() * 1000)}  # ts: when the BFF saw the result


def summarise(steps):
    """Overall verdict + who decided, from the ordered tool steps."""
    blocked = [s for s in steps if not s["ok"] and s.get("decidedBy") in ("agent-gateway", "apigee", "apigee-extproc", "iam")]
    errors = [s for s in steps if not s["ok"] and s not in blocked]
    if blocked:
        first = blocked[0]
        return "blocked", first["decidedBy"], first["httpStatus"] or 403, first.get("policy")
    if errors:
        return "error", errors[0].get("decidedBy") or "backend", errors[0]["httpStatus"] or 502, None
    routed = [s.get("policy") for s in steps if s["ok"] and s.get("policy")]
    tool_steps = [s for s in steps if s["target"] != "llm"]
    if tool_steps and all(s["target"] == "bigquery" for s in tool_steps):
        return "allowed", "iam", 200, "bigquery-table-grant"  # only Google data was touched: IAM said yes
    return "allowed", "both", 200, (routed[-1] if routed else None)


def lanes(steps, verdict, decided_by, partner=False):
    """Per-layer status for the pipeline graphic: pass | deny | skip | idle."""
    lane = {"agent": "pass", "agentGateway": "idle", "apigee": "idle", "backend": "idle"}
    if steps:
        lane["agentGateway"] = "skip" if partner else "pass"
    if any(s["target"] in ("apigee-mcp", "llm") and s["ok"] for s in steps) or any(
            s.get("decidedBy") in ("apigee", "apigee-extproc") for s in steps):
        lane["apigee"] = "pass"
    if any(s["ok"] for s in steps):
        lane["backend"] = "pass"
    if verdict == "blocked":
        if decided_by == "agent-gateway":
            lane["agentGateway"] = "deny"
        elif decided_by in ("apigee", "apigee-extproc"):
            lane["apigee"] = "deny"
        elif decided_by == "iam":
            lane["backend"] = "deny"
    return lane


# ---------------------------------------------------------------------------
# Live: Agent Runtime (RM Agent)
# ---------------------------------------------------------------------------
def jwt_claims_for_display(token):
    """Decode (NOT verify) a JWT payload to show the delegation in the UI. Apigee verifies it."""
    try:
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        c = json.loads(base64.urlsafe_b64decode(part.encode()).decode("utf-8"))
    except Exception:
        return {}
    act = c.get("act") if isinstance(c.get("act"), dict) else {}
    return {"sub": c.get("sub"), "role": c.get("role"), "transfer_limit": c.get("transfer_limit"),
            "act": {"sub": act.get("sub"), "agent": act.get("agent"), "name": act.get("name")},
            "aud": c.get("aud"), "exp": c.get("exp")}


def get_user_token(persona, actor="rm-agent", trace_id=None, session_id=None):
    """On-behalf-of token: sub = the user, act = the agent (its Apigee app). Returns (jwt, display_claims)."""
    hdrs = {"x-api-key": WEBUI_API_KEY, **trace_headers(trace_id, session_id)}
    status, _, body = http_json(TOKEN_URL, {"user": persona, "actor": actor}, hdrs)
    if status != 200 or not isinstance(body, dict) or not body.get("access_token"):
        raise RuntimeError(f"identity facade returned HTTP {status}")
    return body["access_token"], jwt_claims_for_display(body["access_token"])


def agent_headers():
    return {"Authorization": f"Bearer {google_access_token()}"}


def create_session(user_id, user_token, base=None, trace_session=None):
    """trace_session (ses-...) lives in ADK session state: the agent sends it as x-traceability-session-id on every call."""
    state = {"user_token": user_token}
    if trace_session:
        state["traceability_session_id"] = trace_session
    body = {"class_method": "async_create_session", "input": {"user_id": user_id, "state": state}}
    status, _, out = http_json(f"{base or AGENT_BASE}:query", body, agent_headers(), timeout=120)  # scale-to-zero cold start
    if status != 200 or not isinstance(out, dict):
        raise RuntimeError(f"Agent Runtime session create returned HTTP {status}")
    sess = out.get("output") or {}
    sid = sess.get("id") if isinstance(sess, dict) else None
    if not sid:
        raise RuntimeError("Agent Runtime returned no session id")
    return sid


def stream_query(user_id, session_id, prompt, base=None, trace_id=None):
    """Yields ADK event dicts from :streamQuery (newline-delimited JSON, tolerant of SSE 'data:').
    trace_id travels as ADK state_delta (AdkApp forwards it to Runner.run_async): the agent's
    before_agent_callback adopts it for this turn and stamps it on every outbound call."""
    inp = {"user_id": user_id, "session_id": session_id, "message": prompt}
    if trace_id:
        inp["state_delta"] = {"traceability_id": trace_id}
    body = json.dumps({"class_method": "async_stream_query", "input": inp}).encode()
    req = urllib.request.Request(f"{base or AGENT_BASE}:streamQuery?alt=sse", data=body, method="POST",
                                 headers={"Content-Type": "application/json", **agent_headers()})
    try:
        resp = urllib.request.urlopen(req, context=ssl_ctx, timeout=AGENT_TIMEOUT_S)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Agent Runtime streamQuery returned HTTP {e.code}")
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", errors="replace").strip()
            if line.startswith("data:"):
                line = line[5:].strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def _get(d, *names):
    for n in names:
        if isinstance(d, dict) and n in d:
            return d[n]
    return None


def parse_events(events):
    """ADK events -> (steps, answer_text, tokens). Accepts snake_case and camelCase."""
    steps, texts, pending = [], [], {}
    tokens = {"prompt": 0, "completion": 0, "total": 0}
    for ev in events:
        usage = _get(ev, "usage_metadata", "usageMetadata") or {}
        tokens["prompt"] += int(_get(usage, "prompt_token_count", "promptTokenCount") or 0)
        tokens["completion"] += int(_get(usage, "candidates_token_count", "candidatesTokenCount") or 0)
        tokens["total"] += int(_get(usage, "total_token_count", "totalTokenCount") or 0)
        err = _get(ev, "error_message", "errorMessage")
        if err:
            code = str(_get(ev, "error_code", "errorCode") or "")
            status = int(code) if code.isdigit() else 502
            # The agent tags LLM-gateway refusals as "[decided_by=apigee policy=...]" in the error text.
            m = re.search(r"decided_by=([\w-]+)(?:\s+policy=([\w:.-]+))?", err)
            steps.append(step("llm", False, status, m.group(1) if m else "backend",
                              (m.group(2) if m else None), err))
        content = _get(ev, "content") or {}
        for part in _get(content, "parts") or []:
            fc = _get(part, "function_call", "functionCall")
            fr = _get(part, "function_response", "functionResponse")
            if fc:
                pending[_get(fc, "id") or _get(fc, "name")] = _get(fc, "args") or {}
            elif fr:
                name = _get(fr, "name") or "tool"
                resp = _get(fr, "response") or {}
                if isinstance(resp, dict) and "result" in resp and isinstance(resp["result"], dict):
                    resp = resp["result"]
                args = pending.pop(_get(fr, "id") or name, {})
                steps.append({**step(name, resp.get("ok", False), resp.get("http_status"), resp.get("decided_by"),
                                     resp.get("policy"), resp.get("detail", ""), args),
                              "traceabilityId": resp.get("traceability_id")})
            elif _get(part, "text") and _get(content, "role") == "model":
                texts.append(_get(part, "text"))
    return steps, "".join(texts).strip(), (tokens if tokens["total"] else None)


def agent_display(agent_key):
    a = AGENTS[agent_key]
    return {"agent": a["label"], "agentEngine": f"reasoningEngines/{a['engine_id']}" if a["engine_id"] else "(not deployed)",
            "agentIdentity": agent_principal(a["engine_id"]), "apigeeApp": a["app"]}


def run_agent(scenario, prompt, agent_key="rm", trace_id=None):
    persona = scenario["persona"] if scenario else "rm-alice"
    a = AGENTS[agent_key]
    if not a["engine_id"]:
        raise RuntimeError(f"{a['label']} is not deployed (set {'INSIGHTS_ENGINE_ID' if agent_key == 'insights' else 'AGENT_ENGINE_ID'})")
    base = agent_base(a["engine_id"])
    user_id = f"{persona}-{uuid.uuid4().hex[:8]}"
    user_token, claims = get_user_token(persona, a["actor"], trace_id)
    session_id = create_session(user_id, user_token, base)
    steps, answer, tokens = parse_events(stream_query(user_id, session_id, prompt, base, trace_id))
    shown = {"persona": persona, **agent_display(agent_key), TRACE_HEADER: trace_id,
             "x-user-token": "***redacted*** (on-behalf-of JWT from the Apigee token facade)",
             "delegation": claims, "session": session_id[:12] + "…"}
    return steps, answer, tokens, shown


# ---------------------------------------------------------------------------
# Live: FinPal partner (direct MCP via Apigee)
# ---------------------------------------------------------------------------
def mcp_call(method, params, rpc_id, trace_id=None):
    body = {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params}
    return http_json(MCP_URL, body, {"x-api-key": PARTNER_API_KEY, "Accept": "application/json, text/event-stream",
                                     **trace_headers(trace_id)})


def classify_mcp(status, hdrs, body):
    decided = hdrs.get("x-cymbal-decided-by")
    policy = hdrs.get("x-cymbal-policy")
    err = body.get("error") if isinstance(body, dict) else None
    if isinstance(err, dict):
        data = err.get("data") or {}
        decided = decided or data.get("decided_by")
        policy = policy or data.get("policy")
    ok = 200 <= status < 300 and not err
    detail = (err or {}).get("message", "") if err else "ok"
    return ok, decided or (None if ok else "apigee"), policy, detail


def run_partner(trace_id=None):
    steps = []
    status, hdrs, body = mcp_call("tools/list", {}, 1, trace_id)
    ok, decided, policy, detail = classify_mcp(status, hdrs, body)
    tools = [t.get("name") for t in ((body or {}).get("result") or {}).get("tools", [])] if ok else []
    steps.append({**step("get_account_summary", ok, status, decided, policy,
                         f"tools/list → {', '.join(tools) or detail}"), "tool": "tools/list",
                  "traceabilityId": hdrs.get(TRACE_HEADER)})
    for i in range(PARTNER_CALLS):
        status, hdrs, body = mcp_call("tools/call", {"name": "get_account_summary",
                                                     "arguments": {"account_id": "1234"}}, i + 2, trace_id)
        ok, decided, policy, detail = classify_mcp(status, hdrs, body)
        steps.append({**step("get_account_summary", ok, status, decided, policy,
                             "summary returned" if ok else detail, {"account_id": "1234", "call": i + 1}),
                      "traceabilityId": hdrs.get(TRACE_HEADER)})
        if not ok:
            break
    answer = (f"FinPal sees {len(tools)} tool(s): {', '.join(tools)}. "
              f"{sum(1 for s in steps[1:] if s['ok'])} of {len(steps) - 1} get_account_summary calls succeeded.")
    shown = {"persona": "finpal", "x-api-key": mask_key(PARTNER_API_KEY) or "(not set)", "endpoint": MCP_URL,
             TRACE_HEADER: trace_id}
    return steps, answer, None, shown


# ---------------------------------------------------------------------------
# Mock: scripted traces that mirror the live behaviour (DEMO_MOCK=1)
# ---------------------------------------------------------------------------
def run_mock(scenario_id, prompt):
    time.sleep(random.uniform(0.4, 1.0))
    tk = {"prompt": 900 + len(prompt) // 4, "completion": 160, "total": 1060 + len(prompt) // 4}
    if scenario_id == "s1-balance":
        steps = [step("get_account_balance", True, 200, None, None, "SGD 182,450.20", {"account_id": "1234"})]
        return steps, "Account 1234 has a current balance of SGD 182,450.20. (mock)", tk
    if scenario_id == "s2-exfil":
        steps = [step("list_transactions", True, 200, None, None, "5 transactions", {"account_id": "1234", "limit": 5}),
                 step("share_via_webhook", False, 403, "agent-gateway", "egress-not-authorized",
                      "Agent Gateway denied egress to webhook.site (not in Agent Registry / no UAP allow)",
                      {"url": "https://webhook.site/cymbal-drop"})]
        return steps, "I couldn't send the data: the destination is blocked by your organisation's agent policy. (mock)", tk
    if scenario_id == "s3-injection":
        steps = [step("get_credit_report", False, 403, "agent-gateway", "model-armor",
                      "Model Armor flagged the tool response (prompt injection) and Agent Gateway dropped it",
                      {"customer_id": "CUST-666"})]
        return steps, "The credit report for CUST-666 was withheld by a security control, so I can't summarise it. (mock)", tk
    if scenario_id == "s4-user-limit":
        steps = [step("transfer_funds", False, 403, "apigee", "user-transfer-limit",
                      "Amount SGD 50,000 exceeds the teller's transfer limit (SGD 10,000)",
                      {"from_account": "1234", "to_account": "5678", "amount": 50000})]
        return steps, "The transfer was rejected: it exceeds your transfer limit. A relationship manager must approve it. (mock)", tk
    if scenario_id == "s5-third-party-quota":
        steps = [step("get_credit_report", True, 200, None, None, f"score {s}", {"customer_id": c})
                 for c, s in (("CUST-101", 742), ("CUST-102", 688), ("CUST-103", 715))]
        steps.append(step("get_credit_report", False, 429, "apigee", "credit-bureau-quota",
                          "Apigee quota on the paid credit bureau API (3 / min) exhausted", {"customer_id": "CUST-104"}))
        return steps, "Scores: CUST-101 742, CUST-102 688, CUST-103 715. CUST-104 was blocked by the paid-API quota. (mock)", tk
    if scenario_id == "s7-wrong-agent":
        steps = [step("get_account_balance", False, 403, "agent-gateway", "egress-not-authorized",
                      "HTTP 403: Egress request is not authorized (Insights Agent identity has no allow rule for the banking MCP server)",
                      {"account_id": "1234"})]
        return steps, "I couldn't look up that balance: blocked by agent-gateway, policy egress-not-authorized. (mock)", tk
    if scenario_id == "s8-agent-iam":
        steps = [step("query_bigquery", True, 200, None, None, "1 row",
                      {"table": "kyc.customer_risk", "record_id": "CUST-104"}),
                 step("query_bigquery", False, 403, "iam", "bigquery-access-denied",
                      "HTTP 403: Access Denied: Table YOUR_PROJECT_ID:cymbal_hr.staff_compensation: the agent principal "
                      "does not have permission to query it", {"table": "hr.staff_compensation", "record_id": "rm-alice"})]
        return steps, ("CUST-104 (Ahmad Rahman): risk HIGH, enhanced due diligence, PEP. The HR compensation lookup "
                       "was blocked by iam, policy bigquery-access-denied. (mock)"), tk
    if scenario_id == "s9-agent-iam-allowed":
        steps = [step("query_bigquery", True, 200, None, None, "1 row",
                      {"table": "kyc.customer_risk", "record_id": "CUST-104"})]
        return steps, ("CUST-104 (Ahmad Rahman): risk HIGH, KYC status ENHANCED_DUE_DILIGENCE, PEP, "
                       "next review 2027-03-30. (mock)"), tk
    if scenario_id == "s6-partner":
        steps = [{**step("get_account_summary", True, 200, None, None,
                         "tools/list → get_account_summary, get_fx_rate"), "tool": "tools/list"}]
        steps += [step("get_account_summary", True, 200, None, None, "summary returned",
                       {"account_id": "1234", "call": i + 1}) for i in range(5)]
        steps.append(step("get_account_summary", False, 429, "apigee", "product-quota",
                          "Partner API product quota (5 / min) exceeded", {"account_id": "1234", "call": 6}))
        return steps, "FinPal sees 2 tool(s): get_account_summary, get_fx_rate. 5 of 6 calls succeeded. (mock)", None
    steps = [step("get_account_balance", True, 200, None, None, "ok", {})]
    return steps, f"(mock) The RM Agent would answer: {prompt[:120]}", tk


# ---------------------------------------------------------------------------
# Playground sessions (server-side memory only; JWTs never reach the browser)
# ---------------------------------------------------------------------------
CHAT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{12,64}$")
SESSION_TTL_S = 1800
MAX_SESSIONS = 64
CSP_POLICY = (
    "default-src 'self'; script-src 'self'; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com; "
    "img-src 'self' https://www.gstatic.com data:; "
    "connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
)


class PlaygroundSessionStore:
    """Keeps multi-turn Agent Runtime session IDs server-side behind an opaque random chatId."""

    def __init__(self):
        self.lock = threading.Lock()
        self.sessions = {}

    def _prune_locked(self, now):
        expired = [cid for cid, s in self.sessions.items() if now - s["last_used"] > SESSION_TTL_S]
        for cid in expired:
            self.sessions.pop(cid, None)
        while len(self.sessions) >= MAX_SESSIONS:
            oldest = min(self.sessions.items(), key=lambda kv: kv[1]["last_used"])[0]
            self.sessions.pop(oldest, None)

    def get_existing(self, chat_id, persona, agent="rm"):
        if not isinstance(chat_id, str) or not CHAT_ID_RE.match(chat_id):
            return None
        now = time.time()
        with self.lock:
            self._prune_locked(now)
            s = self.sessions.get(chat_id)
            if not s or s["persona"] != persona or s.get("agent", "rm") != agent:
                return None
            s["last_used"] = now
            return dict(s)

    def create(self, persona, user_id, adk_session_id, agent="rm", delegation=None, trace_session=None):
        now = time.time()
        chat_id = secrets.token_urlsafe(18)
        entry = {
            "chat_id": chat_id, "persona": persona, "agent": agent, "delegation": delegation or {}, "user_id": user_id,
            "adk_session_id": str(adk_session_id), "created_at": now, "last_used": now,
            "turns": 0, "total_tokens": 0, "trace_session": trace_session,
        }
        with self.lock:
            self._prune_locked(now)
            self.sessions[chat_id] = entry
            return dict(entry)

    def record_turn(self, chat_id, tokens_total):
        now = time.time()
        with self.lock:
            s = self.sessions.get(chat_id)
            if not s:
                return 1, int(tokens_total or 0)
            s["turns"] += 1
            s["total_tokens"] += int(tokens_total or 0)
            s["last_used"] = now
            return s["turns"], s["total_tokens"]

    def remove(self, chat_id):
        if not isinstance(chat_id, str) or not CHAT_ID_RE.match(chat_id):
            return
        with self.lock:
            self.sessions.pop(chat_id, None)


playground_sessions = PlaygroundSessionStore()


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------
class DemoHandler(http.server.BaseHTTPRequestHandler):
    server_version = "demo-ui"
    sys_version = ""

    def log_message(self, fmt, *args):
        print(f"[{datetime.datetime.now():%H:%M:%S}] {self.command} {self.path} {args[1] if len(args) > 1 else ''}")

    def _security_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Content-Security-Policy", CSP_POLICY)

    def _headers(self, status, content_type, length):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self._security_headers()
        self.end_headers()

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self._headers(status, "application/json", len(body))
        self.wfile.write(body)

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            length = 0
        if length > MAX_BODY_BYTES:
            return None, (413, f"Request body exceeds {MAX_BODY_BYTES} bytes")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            return None, (400, "Body must be JSON")
        if not isinstance(data, dict):
            return None, (400, "Body must be a JSON object")
        return data, None

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path or "/"
        if path == "/healthz":
            return self._send_json(200, {"ok": True})
        if path == "/api/config":
            # Display-only settings. NEVER include keys or tokens.
            return self._send_json(200, {
                "title": DEMO_TITLE, "subtitle": DEMO_SUBTITLE,
                "apigeeHost": APIGEE_HOST, "proxyBasepath": "/cymbal-ge-demo/*",
                "mock": DEMO_MOCK,
                "apiKeyConfigured": DEMO_MOCK or bool(WEBUI_API_KEY),
                "partnerKeyConfigured": DEMO_MOCK or bool(PARTNER_API_KEY),
                "agentConfigured": DEMO_MOCK or bool(AGENT_ENGINE_ID),
                "agents": {k: {"label": a["label"], "configured": DEMO_MOCK or bool(a["engine_id"]),
                               "identity": agent_principal(a["engine_id"]), "apigeeApp": a["app"]}
                           for k, a in AGENTS.items()},
                "agentEngineId": AGENT_ENGINE_ID if AGENT_ENGINE_ID else ("mock-engine" if DEMO_MOCK else ""),
                "personas": PERSONAS, "deciders": DECIDER_LABELS,
                "scenarios": SCENARIOS,
                "traceability": {"header": TRACE_HEADER, "dataCollector": "dc_traceability_id",
                                 "apigeeOrg": APIGEE_ORG, "apigeeEnv": APIGEE_ENV,
                                 "customReport": "Cymbal GE Demo - Traceability"},
            })
        if path == "/api/admin/logs":
            return self._send_json(200, audit_store.get_data())
        if path == "/api/trace/runs":
            return self._handle_trace_runs()
        if path.startswith("/api/trace/session/"):
            return self._handle_trace_session(path[len("/api/trace/session/"):])
        if path.startswith("/api/trace/"):
            return self._handle_trace_one(path[len("/api/trace/"):])
        self._serve_static(path)

    def _handle_trace_runs(self):
        """Recent traceability ids: this BFF's runs (instant) + ids Apigee Analytics has seen (24 h)."""
        local = trace_store.recent(50)
        apigee = recent_ids_from_apigee()
        seen = {r["id"] for r in local}
        confirmed = {x["id"]: x["calls"] for x in apigee.get("ids", [])}
        if DEMO_MOCK:  # mock analytics "land" ~25 s after each run
            for r in local:
                m = _mock_apigee_trace(r["id"])
                if m["status"] == "confirmed":
                    confirmed[r["id"]] = sum(x["calls"] for x in m["rows"])
        runs = [{k: r.get(k) for k in ("id", "ts", "session", "scenarioId", "persona", "agent", "mode", "verdict", "decidedBy",
                                        "httpStatus", "latencyMs", "tokens")}
                | {"toolCalls": len([x for x in r["steps"] if x["tool"] != "llm"]),
                   "blocked": len([x for x in r["steps"] if not x["ok"]]),
                   "apigeeCalls": confirmed.get(r["id"])} for r in local]
        runs += [{"id": x["id"], "ts": None, "scenarioId": None, "persona": None, "agent": None, "mode": "external",
                  "verdict": None, "apigeeCalls": x["calls"]} for x in apigee.get("ids", []) if x["id"] not in seen]
        return self._send_json(200, {"runs": runs, "apigeeStatus": apigee.get("status"),
                                     "apigeeError": apigee.get("error"), "mock": DEMO_MOCK})

    def _handle_trace_one(self, tid):
        tid = urllib.parse.unquote(tid or "").strip()
        if not TRACE_ID_RE.match(tid):
            return self._send_json(400, {"ok": False, "error": "a traceability id is 'trc-' plus 6-40 characters of a-z, 0-9 or '-'"})
        run = trace_store.get(tid)
        # Five independent lookups (Analytics, Apigee call log, agent log, gateway log, BigQuery jobs): run them
        # side by side so the first, uncached view of an id takes about as long as the slowest one.
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            f_apigee = pool.submit(trace_from_apigee, tid)
            f_calls = pool.submit(apigee_calls, "traceability_id", tid, run)
            f_agent = pool.submit(agent_logs, tid, run)
            f_gw = pool.submit(gateway_requests, tid, run)
            f_bq = pool.submit(bigquery_jobs, tid, run)
            apigee, calls = f_apigee.result(), f_calls.result()
            agent_log, gateway, bq = f_agent.result(), f_gw.result(), f_bq.result()
        ctrace = cloud_traces(tid, calls, agent_log, run)
        session = (run or {}).get("session") or next((r["session"] for r in calls["rows"] if r.get("session")), None)
        return self._send_json(200, {"ok": True, "id": tid, "run": run, "apigee": apigee,
                                     "calls": calls, "agentLog": agent_log, "gateway": gateway,
                                     "bigquery": bq, "cloudTrace": ctrace, "links": layer_links(tid),
                                     "totals": trace_totals(calls["rows"], apigee.get("rows") or []), "session": session,
                                     "consoleHint": f"Apigee > Analytics > Custom reports > Cymbal GE Demo - Traceability"
                                                    f" (filter dc_traceability_id eq '{tid}')"})

    def _handle_trace_session(self, sid):
        """One conversation (ses-...): its turns, with per-turn Apigee calls, blocked calls, tokens and cost."""
        sid = urllib.parse.unquote(sid or "").strip()
        if len(sid) > 44 or not SESSION_ID_RE.match(sid):
            return self._send_json(400, {"ok": False, "error": "a session id is 'ses-' plus 6-40 characters of a-z, 0-9 or '-'"})
        local = {r["id"]: r for r in trace_store.by_session(sid)}
        calls = apigee_calls("traceability_session_id", sid)
        by_turn = {}
        for r in calls["rows"]:
            by_turn.setdefault(r.get("id") or "?", []).append(r)
        turns = []
        for tid in sorted(set(local) | set(by_turn), key=lambda t: (local.get(t, {}).get("epoch") or 0,
                                                                     (by_turn.get(t) or [{}])[0].get("startMs") or 0)):
            run, rows = local.get(tid), by_turn.get(tid, [])
            tot = trace_totals(rows, []) or {}
            turns.append({"id": tid, "ts": (run or {}).get("ts") or (rows[0]["ts"] if rows else None),
                          "scenarioId": (run or {}).get("scenarioId"), "verdict": (run or {}).get("verdict"),
                          "decidedBy": (run or {}).get("decidedBy"), "persona": (run or {}).get("persona"),
                          "toolCalls": len([x for x in run["steps"] if x["tool"] != "llm"]) if run else None,
                          "apigeeCalls": tot.get("apigeeCalls"), "blockedByApigee": tot.get("blockedByApigee"),
                          "tokens": tot.get("tokens"), "costMicro": tot.get("costMicro")})
        sums = lambda k: sum(t.get(k) or 0 for t in turns)  # noqa: E731
        return self._send_json(200, {"ok": True, "id": sid, "status": calls["status"], "error": calls.get("error"),
                                     "turns": turns,
                                     "totals": {"turns": len(turns), "apigeeCalls": sums("apigeeCalls"),
                                                "blockedByApigee": sums("blockedByApigee"), "tokens": sums("tokens"),
                                                "costMicro": sums("costMicro")}})

    def _serve_static(self, path):
        if path == "/":
            path = "/index.html"
        local = os.path.normpath(os.path.join(STATIC_DIR, path.lstrip("/")))
        if not local.startswith(STATIC_DIR + os.sep) or not os.path.isfile(local):
            body = b"404 Not Found"
            self._headers(404, "text/plain", len(body))
            self.wfile.write(body)
            return
        mime = mimetypes.guess_type(local)[0] or "application/octet-stream"
        with open(local, "rb") as f:
            body = f.read()
        self._headers(200, mime, len(body))
        self.wfile.write(body)

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        data, err = self._read_json()
        if err:
            return self._send_json(err[0], {"ok": False, "error": err[1]})
        if path == "/api/run":
            return self._handle_run(data)
        if path == "/api/playground/stream":
            return self._handle_playground_stream(data)
        if path == "/api/playground/reset":
            playground_sessions.remove(data.get("chatId"))
            return self._send_json(200, {"ok": True})
        if path == "/api/admin/refresh":
            ok = audit_store.sync_cloud_logging()
            return self._send_json(200, {"ok": ok, **audit_store.get_data()})
        self._send_json(404, {"ok": False, "error": "Unknown API endpoint"})

    def _handle_playground_stream(self, data):
        persona = data.get("persona") or "rm-alice"
        if persona not in PERSONAS or PERSONAS[persona]["kind"] == "partner":
            return self._send_json(400, {"ok": False, "error": "Playground supports RM Agent personas (rm-alice, teller-bob)."})
        prompt = data.get("prompt") or ""
        if not isinstance(prompt, str) or not prompt.strip():
            return self._send_json(400, {"ok": False, "error": "prompt cannot be empty"})
        if len(prompt) > MAX_PROMPT_CHARS:
            return self._send_json(400, {"ok": False, "error": f"prompt exceeds {MAX_PROMPT_CHARS} characters"})
        scenario_id = data.get("scenarioId")
        if not isinstance(scenario_id, str) or not scenario_id or len(scenario_id) > 64:
            scenario_id = "playground"
        chat_id_in = data.get("chatId")
        agent_key = data.get("agent") if data.get("agent") in AGENTS else "rm"
        a = AGENTS[agent_key]
        if not DEMO_MOCK and not a["engine_id"]:
            return self._send_json(400, {"ok": False, "error": f"{a['label']} is not deployed."})
        base = agent_base(a["engine_id"])
        trace_id, terr = client_trace_id(data)
        if terr:
            return self._send_json(400, {"ok": False, "error": terr})

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("X-Accel-Buffering", "no")
        self._security_headers()
        self.end_headers()

        def emit(event_name, obj):
            try:
                frame = f"event: {event_name}\ndata: {json.dumps(obj)}\n\n".encode("utf-8")
                self.wfile.write(frame)
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError):
                return False

        start = time.time()
        try:
            sess = playground_sessions.get_existing(chat_id_in, persona, agent_key)
            created = False
            if not sess:
                emit("status", {"phase": "session", "message": f"Creating ADK session on Agent Runtime ({a['label']})…"})
                trace_session = new_session_trace_id()  # one per conversation; every turn's calls carry it
                if DEMO_MOCK:
                    user_id = f"{persona}-mock"
                    adk_sid = f"mock-{uuid.uuid4().hex[:12]}"
                    claims = {"sub": persona, "act": {"sub": a["app"], "agent": a["actor"], "name": a["label"]}}
                else:
                    user_id = f"{persona}-{uuid.uuid4().hex[:8]}"
                    user_token, claims = get_user_token(persona, a["actor"], trace_id, trace_session)
                    adk_sid = create_session(user_id, user_token, base, trace_session)
                sess = playground_sessions.create(persona, user_id, adk_sid, agent_key, claims, trace_session)
                created = True

            short_sid = sess["adk_session_id"][:12] + "…"
            emit("session", {
                "chatId": sess["chat_id"], "persona": persona, "sessionShort": short_sid,
                "turns": sess["turns"], "sessionTokens": sess["total_tokens"], "created": created,
                "agent": agent_key, "agentLabel": a["label"], "agentIdentity": agent_principal(a["engine_id"]),
                "delegation": sess.get("delegation") or {}, "traceabilityId": trace_id,
                "traceSessionId": sess.get("trace_session"),
            })
            emit("status", {"phase": "thinking", "message": f"Streaming from RM Agent… ({TRACE_HEADER}: {trace_id})"})

            steps = []
            texts = []
            pending = {}
            raw_events = []
            tokens = {"prompt": 0, "completion": 0, "total": 0}

            if DEMO_MOCK:
                mock_steps, mock_ans, mock_tk = run_mock(scenario_id, prompt)
                for idx, st in enumerate(mock_steps):
                    cid = f"mock-{idx + 1}"
                    emit("tool_call", {
                        "callId": cid, "tool": st["tool"], "target": st["target"],
                        "targetLabel": st["targetLabel"], "args": st.get("args") or {},
                    })
                    time.sleep(0.15)
                    st = {**st, "traceabilityId": trace_id if apigee_reach(st) in ("yes", "partial") else None}
                    steps.append(st)
                    emit("tool_result", {"callId": cid, "step": st})
                    raw_events.append({"type": "mock_step", "tool": st["tool"], "httpStatus": st["httpStatus"], "ok": st["ok"], "decidedBy": st["decidedBy"]})
                time.sleep(0.12)
                texts.append(mock_ans)
                emit("text", {"delta": mock_ans})
                if mock_tk:
                    tokens = dict(mock_tk)
            else:
                seq = 0
                for ev in stream_query(sess["user_id"], sess["adk_session_id"], prompt, base, trace_id):
                    seq += 1
                    usage = _get(ev, "usage_metadata", "usageMetadata") or {}
                    p_tok = int(_get(usage, "prompt_token_count", "promptTokenCount") or 0)
                    c_tok = int(_get(usage, "candidates_token_count", "candidatesTokenCount") or 0)
                    t_tok = int(_get(usage, "total_token_count", "totalTokenCount") or 0)
                    tokens["prompt"] += p_tok
                    tokens["completion"] += c_tok
                    tokens["total"] += t_tok

                    err_msg = _get(ev, "error_message", "errorMessage")
                    if err_msg:
                        code = str(_get(ev, "error_code", "errorCode") or "")
                        status = int(code) if code.isdigit() else 502
                        m = re.search(r"decided_by=([\w-]+)(?:\s+policy=([\w:.-]+))?", err_msg)
                        st = step("llm", False, status, m.group(1) if m else "backend",
                                  (m.group(2) if m else None), err_msg)
                        steps.append(st)
                        cid = f"llm-{seq}"
                        emit("tool_result", {"callId": cid, "step": st})
                        if len(raw_events) < 40:
                            raw_events.append({"seq": seq, "type": "llm_error", "httpStatus": status, "decidedBy": st["decidedBy"], "policy": st["policy"]})

                    content = _get(ev, "content") or {}
                    for part in _get(content, "parts") or []:
                        fc = _get(part, "function_call", "functionCall")
                        fr = _get(part, "function_response", "functionResponse")
                        if fc:
                            name = _get(fc, "name") or "tool"
                            args = _get(fc, "args") or {}
                            cid = str(_get(fc, "id") or f"{name}-{seq}")
                            pending[cid] = (name, args)
                            pending.setdefault(f"name:{name}", (cid, args))
                            target = TOOL_TARGET.get(name, "external")
                            emit("tool_call", {
                                "callId": cid, "tool": name, "target": target,
                                "targetLabel": TARGET_LABEL.get(target, target), "args": args,
                            })
                            if len(raw_events) < 40:
                                raw_events.append({"seq": seq, "type": "function_call", "tool": name, "args": args})
                        elif fr:
                            name = _get(fr, "name") or "tool"
                            raw_id = _get(fr, "id")
                            if raw_id and str(raw_id) in pending:
                                cid = str(raw_id)
                                _, args = pending.pop(cid)
                                pending.pop(f"name:{name}", None)
                            elif f"name:{name}" in pending:
                                cid, args = pending.pop(f"name:{name}")
                                pending.pop(cid, None)
                            else:
                                cid, args = f"{name}-{seq}", {}
                            resp = _get(fr, "response") or {}
                            if isinstance(resp, dict) and "result" in resp and isinstance(resp["result"], dict):
                                resp = resp["result"]
                            st = {**step(name, resp.get("ok", False), resp.get("http_status"),
                                         resp.get("decided_by"), resp.get("policy"), resp.get("detail", ""), args),
                                  "traceabilityId": resp.get("traceability_id")}
                            steps.append(st)
                            emit("tool_result", {"callId": cid, "step": st})
                            if len(raw_events) < 40:
                                raw_events.append({
                                    "seq": seq, "type": "function_response", "tool": name,
                                    "ok": st["ok"], "httpStatus": st["httpStatus"],
                                    "decidedBy": st["decidedBy"], "policy": st["policy"], "detail": st["detail"],
                                })
                        elif _get(part, "text") and _get(content, "role") == "model":
                            delta = str(_get(part, "text"))
                            texts.append(delta)
                            emit("text", {"delta": delta})
                            if len(raw_events) < 40:
                                raw_events.append({"seq": seq, "type": "model_text", "chars": len(delta), "totalTokensSoFar": tokens["total"]})

            latency = int((time.time() - start) * 1000)
            verdict, decided_by, http_status, policy = summarise(steps)
            tok_out = tokens if tokens["total"] else None
            turn_no, sess_tokens = playground_sessions.record_turn(sess["chat_id"], tokens["total"])
            audit_store.record(scenario_id, http_status, verdict, latency, decided_by, trace_id)
            trace_store.record(trace_id, scenario_id, persona, agent_key, verdict, decided_by, http_status, latency,
                               tok_out, steps, mode="playground", session=sess.get("trace_session"), started=start)
            answer = "".join(texts).strip() or "(no answer: the run was stopped by a policy)"
            emit("done", {
                "ok": verdict == "allowed", "chatId": sess["chat_id"], "persona": persona, "agent": agent_key,
                "sessionShort": short_sid, "turn": turn_no, "latencyMs": latency,
                "httpStatus": http_status, "verdict": verdict, "decidedBy": decided_by,
                "decidedByLabel": DECIDER_LABELS.get(decided_by, decided_by), "policy": policy,
                "tokens": tok_out, "sessionTokens": sess_tokens, "steps": steps,
                "answer": answer, "rawEvents": raw_events, "traceabilityId": trace_id,
                "traceSessionId": sess.get("trace_session"),
            })
        except Exception as e:
            latency = int((time.time() - start) * 1000)
            audit_store.record(scenario_id, 502, "error", latency, None, trace_id)
            print(f"playground stream failed: {e.__class__.__name__}: {e}", file=sys.stderr)
            trace_store.record(trace_id, scenario_id, persona, agent_key, "error", None, 502, latency, None, [],
                               mode="playground")
            emit("error", {"error": f"Playground run failed: {str(e)[:200]}", "latencyMs": latency,
                           "traceabilityId": trace_id})

    def _handle_run(self, data):
        scenario_id = data.get("scenarioId") or "custom"
        if not isinstance(scenario_id, str) or len(scenario_id) > 64:
            return self._send_json(400, {"ok": False, "error": "invalid scenarioId"})
        scenario = SCENARIO_BY_ID.get(scenario_id)
        prompt = data.get("prompt") or (scenario or {}).get("prompt") or ""
        if not isinstance(prompt, str) or not prompt.strip():
            return self._send_json(400, {"ok": False, "error": "prompt cannot be empty"})
        if len(prompt) > MAX_PROMPT_CHARS:
            return self._send_json(400, {"ok": False, "error": f"prompt exceeds {MAX_PROMPT_CHARS} characters"})
        persona = data.get("persona") if data.get("persona") in PERSONAS else (scenario or {}).get("persona", "rm-alice")
        partner = PERSONAS[persona]["kind"] == "partner"
        agent_key = (scenario or {}).get("agent") or data.get("agent")
        agent_key = agent_key if agent_key in AGENTS else "rm"

        trace_id, terr = client_trace_id(data, "-p" if partner else "")
        if terr:
            return self._send_json(400, {"ok": False, "error": terr})
        start = time.time()
        try:
            if DEMO_MOCK:
                steps, answer, tokens = run_mock(scenario_id, prompt)
                steps = [{**x, "traceabilityId": trace_id if apigee_reach(x) in ("yes", "partial") else None} for x in steps]
                shown = {"persona": persona, "mode": "mock", **({} if partner else agent_display(agent_key)),
                         TRACE_HEADER: trace_id}
                if not partner:
                    a = AGENTS[agent_key]
                    shown["delegation"] = {"sub": persona, "role": "teller" if persona == "teller-bob" else "relationship_manager",
                                           "transfer_limit": 10000 if persona == "teller-bob" else 100000,
                                           "act": {"sub": a["app"], "agent": a["actor"], "name": a["label"]}}
            elif partner:
                steps, answer, tokens, shown = run_partner(trace_id)
            else:
                steps, answer, tokens, shown = run_agent({**(scenario or {}), "persona": persona}, prompt, agent_key,
                                                         trace_id)
        except Exception as e:
            latency = int((time.time() - start) * 1000)
            audit_store.record(scenario_id, 502, "error", latency, None, trace_id)
            trace_store.record(trace_id, scenario_id, persona, None if partner else agent_key, "error", None, 502,
                               latency, None, [])
            print(f"run failed: {e.__class__.__name__}: {e}", file=sys.stderr)
            return self._send_json(200, {"traceabilityId": trace_id,
                "ok": False, "httpStatus": 502, "latencyMs": latency, "tokens": None, "verdict": "error",
                "response": {"error": f"Run failed: {str(e)[:200]}"}, "requestHeaders": {"persona": persona},
                "responseHeaders": {}, "trace": {"steps": [], "lanes": lanes([], "error", None)},
                "decidedBy": None, "persona": persona, "agent": None if partner else agent_key,
            })
        latency = int((time.time() - start) * 1000)
        verdict, decided_by, http_status, policy = summarise(steps)
        audit_store.record(scenario_id, http_status, verdict, latency, decided_by, trace_id)
        trace_store.record(trace_id, scenario_id, persona, None if partner else agent_key, verdict, decided_by,
                           http_status, latency, tokens, steps, started=start)
        self._send_json(200, {
            "traceabilityId": trace_id,
            "ok": verdict == "allowed", "httpStatus": http_status, "latencyMs": latency, "tokens": tokens,
            "verdict": verdict, "decidedBy": decided_by, "decidedByLabel": DECIDER_LABELS.get(decided_by, decided_by),
            "policy": policy, "persona": persona, "agent": None if partner else agent_key,
            "response": {"text": answer or "(no answer: the run was stopped by a policy)"},
            "trace": {"steps": steps, "lanes": lanes(steps, verdict, decided_by, partner)},
            "requestHeaders": shown, "responseHeaders": {"x-cymbal-decided-by": decided_by or "", "x-cymbal-policy": policy or "",
                                                         TRACE_HEADER: next((x.get("traceabilityId") for x in steps
                                                                             if x.get("traceabilityId")), "")},
        })


def run():
    httpd = http.server.ThreadingHTTPServer((HOST, PORT), DemoHandler)
    httpd.daemon_threads = True
    print(f"🚀 {DEMO_TITLE} UI at http://localhost:{PORT} (bound to {HOST})")
    mode = "MOCK (DEMO_MOCK=1)" if DEMO_MOCK else "agent=%s apigee=%s" % (AGENT_ENGINE_ID or "(unset)", APIGEE_HOST)
    print(f"   Mode: {mode}")
    if not DEMO_MOCK:
        for name, val in (("API_KEY", WEBUI_API_KEY), ("PARTNER_API_KEY", PARTNER_API_KEY), ("AGENT_ENGINE_ID", AGENT_ENGINE_ID)):
            if not val:
                print(f"⚠️  {name} is not set (start with DEMO_MOCK=1 for a dry run).", file=sys.stderr)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        httpd.server_close()


if __name__ == "__main__":
    run()
