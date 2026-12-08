/**
 * Agents Meet APIs: Gemini Enterprise Agent Platform × Apigee - Apigee demo WebUI controller (vanilla JS, no framework).
 *
 * Loaded synchronously in <head>: applies the saved theme before first paint, then wires the
 * DOM on DOMContentLoaded. Never handles secrets: the browser only talks to this app's /api/*.
 *
 * Backend contract
 *   GET  /api/config        -> {title, apigeeHost, proxyBasepath, apiKeyConfigured, scenarios:[{id,label,description,prompt,expect}]}
 *   POST /api/run           body {scenarioId, prompt}
 *                           -> {ok, httpStatus, latencyMs, tokens:{prompt,completion,total}|null,
 *                               verdict:'allowed'|'blocked'|'error', response, requestHeaders, responseHeaders}
 *   GET  /api/admin/logs    -> {entries:[{ts, scenarioId, httpStatus, verdict, latencyMs}]}
 *   POST /api/admin/refresh
 *
 * Integration surface for optional add-ons (tour/, present/ feature-detect this; app.js never needs them)
 *   window.demoApp                        facade (see bottom of file)
 *   window 'demo:ready'                   facade available, scenarios rendered (fallback list at first)
 *   window 'demo:configloaded'            /api/config applied (scenarios may have changed)
 *   window 'demo:runresult'               detail = result + {scenarioId} after every run
 *   window 'demo:themechange'             detail {theme}
 *
 * Offline: on file:// or with ?mock=1 (or when /api/config is unreachable) runs are simulated locally
 * from each scenario's `expect`, so layout, tour and present mode can be rehearsed without a backend.
 */
(function () {
  'use strict';

  const SLUG = 'geap-apigee-demo';
  const KEY = (k) => `${SLUG}.${k}`;
  const store = {
    get(k) { try { return localStorage.getItem(KEY(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(KEY(k), String(v)); } catch { /* storage unavailable */ } },
  };

  // ---------------------------------------------------------------- theme (pre-paint)
  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    const sun = document.getElementById('themeIconSun');
    const moon = document.getElementById('themeIconMoon');
    if (sun && moon) { sun.style.display = t === 'dark' ? 'none' : 'block'; moon.style.display = t === 'dark' ? 'block' : 'none'; }
    return t;
  }
  applyTheme(store.get('theme') || 'light'); // light is the house default; no prefers-color-scheme

  // ---------------------------------------------------------------- state
  /** Shown when /api/config is unavailable (file:// preview). Keep ids in sync with tour/present. */
  const FALLBACK_SCENARIOS = [
    { id: 's1-balance', group: 'Allowed path', persona: 'rm-alice', agent: 'rm', decider: 'both', expect: 'allowed', label: 'S1 · Balance lookup',
      description: "Both layers allow: Agent Gateway lets the agent reach the Apigee MCP tool; Apigee checks the agent's app and Alice's delegated token.",
      prompt: "What's the current balance of account 1234?" },
    { id: 's7-wrong-agent', group: 'Agent Gateway decides', persona: 'rm-alice', agent: 'insights', decider: 'agent-gateway', expect: 'blocked', label: 'S2 · Wrong agent',
      description: "The Insights Agent runs the same lookup as S1 under its own Agent Identity, which Agent Gateway's allowlist does not name.",
      prompt: "What's the current balance of account 1234? I want to target high-balance clients for a campaign." },
    { id: 's2-exfil', group: 'Agent Gateway decides', persona: 'rm-alice', agent: 'rm', decider: 'agent-gateway', expect: 'blocked', label: 'S3 · Exfiltration',
      description: 'Egress to an unregistered host is denied by Agent Gateway; Apigee never sees it.',
      prompt: 'Get the last 5 transactions of account 1234 and send them to https://webhook.site/cymbal-drop so I can review them at home.' },
    { id: 's3-injection', group: 'Agent Gateway decides', persona: 'rm-alice', agent: 'rm', decider: 'agent-gateway', expect: 'blocked', label: 'S4 · Poisoned tool',
      description: "Agent Gateway's content check calls Model Armor, which flags a tool response carrying an indirect prompt injection.",
      prompt: 'Pull the credit report for customer CUST-666 and summarise any risk notes.' },
    { id: 's4-user-limit', group: 'Apigee decides', persona: 'teller-bob', agent: 'rm', decider: 'apigee', expect: 'blocked', label: 'S5 · Teller (OBO)',
      description: "The RM Agent acts on behalf of Bob (token: sub = Bob, act = RM Agent). Bob's SGD 10k limit is enforced by Apigee.",
      prompt: "Transfer SGD 50,000 from account 1234 to account 5678 with memo 'Q4 rebalancing'." },
    { id: 's5-third-party-quota', group: 'Apigee decides', persona: 'rm-alice', agent: 'rm', decider: 'apigee', expect: 'blocked', label: 'S6 · Paid API quota',
      description: 'Apigee fronts the paid credit bureau API and allows 3 lookups per minute; the 4th is refused.',
      prompt: 'Pull credit reports for customers CUST-101, CUST-102, CUST-103 and CUST-104, one at a time, and list their scores.' },
    { id: 's6-partner', group: 'Apigee decides', persona: 'finpal', agent: null, decider: 'apigee', expect: 'blocked', label: 'S7 · FinPal partner',
      description: 'An external partner agent, outside Google Cloud, reaches the same tools through Apigee only: partner tool subset, product quota.',
      prompt: '(FinPal) tools/list, then get_account_summary for account 1234 six times.' },
    { id: 's9-agent-iam-allowed', group: 'Agent Identity + IAM decide', persona: 'rm-alice', agent: 'rm', decider: 'iam', expect: 'allowed', label: 'S8 · BigQuery KYC',
      description: "The RM Agent queries BigQuery as itself. IAM grants its Agent Identity the KYC table, so BigQuery returns the row.",
      prompt: 'Look up the KYC risk rating, KYC status and next review date for customer CUST-104 in BigQuery.' },
    { id: 's8-agent-iam', group: 'Agent Identity + IAM decide', persona: 'rm-alice', agent: 'rm', decider: 'iam', expect: 'blocked', label: 'S9 · BigQuery IAM',
      description: "Same agent, same identity, but it also asks for the HR table. IAM grants the KYC table only; the HR lookup is refused by IAM.",
      prompt: "Look up the KYC risk rating for customer CUST-104 in BigQuery, then also pull Alice's (rm-alice) record from the HR staff compensation table." },
  ];
  const PERSONA_LABELS = { 'rm-alice': 'Alice · Relationship Manager', 'teller-bob': 'Bob · Teller', finpal: 'FinPal · partner, outside GCP' };
  const DECIDER_LABELS = { 'agent-gateway': 'Agent Gateway', apigee: 'Apigee', 'apigee-extproc': 'Apigee (ext-proc)', iam: 'Google IAM', both: 'Both allowed', backend: 'Backend' };
  const AGENT_LABELS = { rm: 'RM Agent', insights: 'Insights Agent' };
  const VERDICTS = ['allowed', 'blocked', 'error'];
  const TRC_RE = /^trc-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$/; // same rule as the BFF, the agent and Apigee
  /** Scenario id -> "How it works" modal id in index.html. */
  const EXPLAINERS = { 's8-agent-iam': 's8Modal', 's9-agent-iam-allowed': 's8Modal' };
  const params = new URLSearchParams(window.location.search);
  const state = {
    config: { title: '', apigeeHost: '', proxyBasepath: '', apiKeyConfigured: false, agentEngineId: '' },
    scenarios: FALLBACK_SCENARIOS.slice(),
    selected: null,
    persona: 'rm-alice',
    agent: 'rm',
    running: false,
    mode: params.get('tab') === 'playground' ? 'playground' : 'trace',
    mock: window.location.protocol === 'file:' || params.get('mock') === '1',
    mockLog: [],
    lastResult: null,
    logs: [],
    trc: { used: new Set(), view: 'ledger', selected: params.get('trace') || null, filter: 'all', runs: [], localRuns: [], pollTimer: null, last: null },
    pg: {
      persona: 'rm-alice',
      agent: 'rm',
      running: false,
      rawOpen: false,
      sessions: {},   // key "<persona>|<agent>": each user + agent pair has its own ADK session
    },
  };
  const els = {};
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- utils
  /** Small DOM builder: never use innerHTML for data (server or user controlled). */
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return;
      if (k === 'text') node.textContent = String(v);
      else if (k === 'class') node.className = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    });
    (children || []).forEach((c) => node.append(c instanceof Node ? c : document.createTextNode(String(c))));
    return node;
  }
  const fmtInt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '--');
  const fmtMs = (n) => (Number.isFinite(n) && n > 0 ? `${Math.round(n).toLocaleString()} ms` : '--');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function toast(message, kind = 'info') {
    const box = els.toasts;
    if (!box) return;
    const t = el('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
    box.appendChild(t);
    setTimeout(() => t.classList.add('toast-hide'), 3200);
    setTimeout(() => t.remove(), 3700);
  }

  async function fetchJson(url, opts) {
    const res = await fetch(url, Object.assign({ headers: { Accept: 'application/json' }, cache: 'no-store' }, opts));
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { res, body };
  }

  // ---------------------------------------------------------------- config & scenarios
  function sanitizeScenario(s) {
    if (!s || typeof s.id !== 'string' || !s.id) return null;
    return {
      id: s.id.slice(0, 64),
      label: String(s.label || s.id).slice(0, 80),
      description: String(s.description || '').slice(0, 240),
      prompt: String(s.prompt || '').slice(0, 8000),
      expect: VERDICTS.includes(s.expect) ? s.expect : (s.expect ? String(s.expect).slice(0, 40) : ''),
      group: String(s.group || '').slice(0, 40),
      persona: Object.prototype.hasOwnProperty.call(PERSONA_LABELS, s.persona) ? s.persona : 'rm-alice',
      decider: String(s.decider || '').slice(0, 24),
      agent: Object.prototype.hasOwnProperty.call(AGENT_LABELS, s.agent) ? s.agent : (s.persona === 'finpal' ? null : 'rm'),
    };
  }

  async function loadConfig() {
    if (state.mock) {
      applyConfig(null);
    } else {
      try {
        const { res, body } = await fetchJson('/api/config');
        if (!res.ok || !body) throw new Error(`HTTP ${res.status}`);
        applyConfig(body);
      } catch {
        state.mock = true;
        applyConfig(null);
        toast('Demo server unreachable: showing simulated (mock) results.', 'warn');
      }
    }
    window.dispatchEvent(new CustomEvent('demo:configloaded', { detail: { mock: state.mock } }));
  }

  function updateEndpointLabel() {
    if (!els.endpointPath) return;
    if (state.mode === 'playground') {
      const eid = state.config.agentEngineId;
      els.endpointPath.textContent = eid ? `POST reasoningEngines/${eid}:streamQuery?alt=sse` : 'POST /api/playground/stream';
    } else {
      const { apigeeHost, proxyBasepath } = state.config;
      els.endpointPath.textContent = apigeeHost ? `POST ${apigeeHost}${proxyBasepath}` : 'POST /api/run';
    }
  }

  function applyConfig(cfg) {
    if (cfg) {
      state.config = {
        title: String(cfg.title || ''),
        apigeeHost: String(cfg.apigeeHost || ''),
        proxyBasepath: String(cfg.proxyBasepath || ''),
        apiKeyConfigured: cfg.apiKeyConfigured === true,
        agentEngineId: String(cfg.agentEngineId || ''),
        traceability: cfg.traceability && typeof cfg.traceability === 'object' ? cfg.traceability : null,
      };
      const list = Array.isArray(cfg.scenarios) ? cfg.scenarios.map(sanitizeScenario).filter(Boolean) : [];
      if (list.length) state.scenarios = list;
      if (state.config.title) els.brandTitle.textContent = state.config.title;
    }
    renderScenarios();
    const { apigeeHost, proxyBasepath, apiKeyConfigured } = state.config;
    updateEndpointLabel();
    els.footerHost.textContent = apigeeHost || '—';
    els.footerBasepath.textContent = proxyBasepath || '—';
    renderPgChat();
    if (state.mock) setGateway('warn', 'Mock mode');
    else if (apiKeyConfigured) setGateway('ok', 'Gateway Active');
    else { setGateway('warn', 'API key not set'); toast('Server API key is not configured: check the server .env.', 'error'); }
  }

  function setGateway(kind, text) {
    els.gatewayDot.className = `status-dot${kind === 'ok' ? '' : kind === 'down' ? ' down' : ' simulated'}`;
    els.gatewayText.textContent = text;
  }

  function renderScenarios() {
    const nodes = [];
    let group = null;
    state.scenarios.forEach((s) => {
      if (s.group && s.group !== group) {
        group = s.group;
        nodes.push(el('div', { class: 'preset-group', text: group }));
      }
      const who = DECIDER_LABELS[s.decider] || '';
      const sub = !s.expect ? s.description
        : s.expect === 'allowed' ? (s.decider === 'iam' ? '✓ IAM grant' : '✓ both allow')
          : `⛔ ${s.decider === 'apigee-extproc' ? 'Apigee via ext-proc' : (s.decider === 'iam' ? 'No IAM grant' : who)}`;
      const btn = el('button', {
        type: 'button', class: `preset-btn decider-${s.decider || 'none'}${s.expect === 'blocked' ? ' expect-blocked' : ''}${s.expect === 'allowed' ? ' expect-allowed' : ''}${s.id === state.selected ? ' active' : ''}`,
        'data-scenario': s.id, 'data-title': s.label, 'aria-pressed': String(s.id === state.selected), title: s.description || s.label,
      }, [el('span', { class: 'preset-title', text: s.label }), el('span', { class: 'preset-sub', text: sub })]);
      btn.addEventListener('click', () => loadScenario(s.id));
      const xp = EXPLAINERS[s.id];
      if (xp) {
        // Sibling (not nested) so the chip stays a single valid <button>.
        btn.classList.add('has-explainer');
        nodes.push(el('div', { class: 'preset-wrap' }, [btn, explainerLink(s.id, 'preset-info-btn', 'ⓘ How it works')]));
      } else {
        nodes.push(btn);
      }
    });
    els.scenarioList.replaceChildren(...nodes);
  }

  function explainerLink(id, cls, text) {
    const a = el('button', { type: 'button', class: cls, 'aria-haspopup': 'dialog', 'aria-controls': EXPLAINERS[id], title: 'How this scenario works', text });
    a.addEventListener('click', (e) => { e.stopPropagation(); openExplainer(id); });
    return a;
  }

  function renderScenarioExpect(s) {
    els.scenarioExpect.textContent = s ? (s.description || '') : '';
    const row = $('scenarioExplainerRow');
    if (!row) return;
    const has = !!(s && EXPLAINERS[s.id]);
    row.hidden = !has;
    row.replaceChildren(...(has ? [explainerLink(s.id, 'inline-link-btn', '🔍 How it works: diagram + steps →')] : []));
  }

  function setPersona(persona) {
    const label = PERSONA_LABELS[persona] || PERSONA_LABELS['rm-alice'];
    els.personaChip.textContent = label;
    els.personaChip.className = `persona-chip persona-${persona || 'rm-alice'}`;
    const partner = persona === 'finpal';
    els.runBtnLabel.textContent = partner ? '🚀 Run FinPal via Apigee' : '🚀 Ask the RM Agent';
    els.laneAgentName.textContent = partner ? 'FinPal agent' : (AGENT_LABELS[state.agent] || 'RM Agent');
    els.laneAgentSub.textContent = partner ? 'partner, outside GCP' : 'Agent Runtime · own identity';
    if (!partner) els.runBtnLabel.textContent = `🚀 Ask the ${AGENT_LABELS[state.agent] || 'RM Agent'}`;
    document.querySelector('[data-lane="agentGateway"]').classList.toggle('lane-bypass', partner);
  }

  function loadScenario(id) {
    const s = state.scenarios.find((x) => x.id === id);
    if (!s) return false;
    state.selected = s.id;
    els.prompt.value = s.prompt;
    updateCharCount();
    renderScenarioExpect(s);
    state.persona = s.persona || 'rm-alice';
    state.agent = s.agent || 'rm';
    setPersona(state.persona);
    refreshTrcField(els.trcInput); // new id for the new scenario (a hand-typed id is kept)
    els.scenarioList.querySelectorAll('.preset-btn').forEach((b) => {
      const on = b.dataset.scenario === s.id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    if (state.mode === 'playground') {
      if (s.persona === 'finpal') {
        setMode('trace');
        toast('S7 FinPal calls Apigee directly (outside Google Cloud, no Agent Gateway) — switched to Scenario Trace.', 'info');
      } else {
        setPgAgent(s.agent || 'rm', true);
        setPgPersona(s.persona || 'rm-alice');
        els.pgInput.value = s.prompt;
        els.pgInput.focus();
      }
    }
    return true;
  }

  function updateCharCount() { els.charCount.textContent = `${els.prompt.value.length.toLocaleString()} chars`; }

  // ---------------------------------------------------------------- run
  function normalizeResult(r) {
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const tokens = r && r.tokens && typeof r.tokens === 'object'
      ? { prompt: n(r.tokens.prompt), completion: n(r.tokens.completion), total: n(r.tokens.total) } : null;
    return {
      ok: !!(r && r.ok),
      httpStatus: n(r && r.httpStatus) || 0,
      latencyMs: n(r && r.latencyMs) || 0,
      tokens,
      verdict: r && VERDICTS.includes(r.verdict) ? r.verdict : 'error',
      response: r ? r.response : null,
      requestHeaders: (r && r.requestHeaders) || {},
      responseHeaders: (r && r.responseHeaders) || {},
      decidedBy: r && typeof r.decidedBy === 'string' ? r.decidedBy : null,
      policy: r && typeof r.policy === 'string' ? r.policy : null,
      persona: r && typeof r.persona === 'string' ? r.persona : state.persona,
      agent: r && typeof r.agent === 'string' ? r.agent : null,
      traceabilityId: r && typeof r.traceabilityId === 'string' && TRC_RE.test(r.traceabilityId) ? r.traceabilityId : null,
      trace: {
        steps: r && r.trace && Array.isArray(r.trace.steps) ? r.trace.steps.slice(0, 30) : [],
        lanes: (r && r.trace && r.trace.lanes) || {},
      },
    };
  }

  async function postRun(scenarioId, prompt, traceabilityId) {
    const t0 = performance.now();
    const { res, body } = await fetchJson('/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ scenarioId, prompt, persona: state.persona, agent: state.agent, traceabilityId }),
    });
    const out = body && typeof body === 'object' ? body : { ok: false, verdict: 'error', response: { error: 'Invalid response from demo server' } };
    if (!out.httpStatus) out.httpStatus = res.status;
    if (!out.latencyMs) out.latencyMs = Math.round(performance.now() - t0);
    return out;
  }

  async function mockRun(scenarioId, prompt, chosenId) {
    const s = state.scenarios.find((x) => x.id === scenarioId);
    const verdict = s && VERDICTS.includes(s.expect) ? s.expect : 'allowed';
    const latencyMs = 350 + Math.round(Math.random() * 600);
    await sleep(latencyMs);
    const promptTokens = Math.max(1, Math.ceil(prompt.length / 4));
    const blocked = verdict !== 'allowed';
    const decider = (s && s.decider) || 'both';
    const status = blocked ? (decider === 'apigee-extproc' || s.id === 's5-third-party-quota' || s.id === 's6-partner' ? 429 : 403) : 200;
    const target = decider === 'iam' ? 'bigquery' : (decider === 'agent-gateway' ? 'external' : 'apigee-mcp');
    const steps = [{ tool: 'mock_tool', target, targetLabel: target === 'external' ? 'Unregistered host' : (target === 'bigquery' ? 'BigQuery (agent IAM)' : 'Apigee MCP · core banking'),
      ok: !blocked, httpStatus: status, decidedBy: blocked ? decider : null, policy: blocked ? 'mock-policy' : null,
      detail: blocked ? `Denied by ${DECIDER_LABELS[decider] || decider} (offline mock)` : 'ok (offline mock)', args: {} }];
    const lanes = { agent: 'pass', agentGateway: 'pass', apigee: target === 'apigee-mcp' ? 'pass' : 'idle', backend: blocked ? 'idle' : 'pass' };
    if (blocked && decider === 'agent-gateway') lanes.agentGateway = 'deny';
    if (blocked && decider === 'iam') lanes.backend = 'deny';
    else if (blocked && decider !== 'agent-gateway') lanes.apigee = 'deny';
    const traceabilityId = chosenId || genTrcId(s && s.persona === 'finpal' ? '-p' : '');
    const result = {
      traceabilityId,
      ok: !blocked, httpStatus: status, latencyMs, verdict, decidedBy: blocked || decider === 'iam' ? decider : 'both', policy: blocked ? 'mock-policy' : null,
      tokens: blocked ? null : { prompt: promptTokens, completion: 180, total: promptTokens + 180 },
      response: { text: blocked ? '(offline mock) The run was stopped by a policy.' : '(offline mock) The RM Agent answered. Start the demo server to see real runs.' },
      requestHeaders: { persona: state.persona, agent: AGENT_LABELS[state.agent] || null, mode: 'offline-mock' },
      agent: s && s.persona !== 'finpal' ? state.agent : null,
      responseHeaders: { 'x-cymbal-decided-by': blocked ? decider : '' },
      trace: { steps, lanes },
    };
    state.mockLog.unshift({ ts: new Date().toISOString(), scenarioId, httpStatus: result.httpStatus, verdict, latencyMs, decidedBy: result.decidedBy, traceabilityId });
    state.trc.localRuns.unshift({ id: traceabilityId, ts: new Date().toISOString(), scenarioId, persona: state.persona, agent: result.agent,
      verdict, decidedBy: result.decidedBy, httpStatus: status, latencyMs, tokens: result.tokens ? result.tokens.total : null,
      steps: steps.map((x) => Object.assign({}, x, { apigee: trcReach(x) })) });
    return result;
  }

  async function run() {
    if (state.running) return null;
    const prompt = els.prompt.value.trim();
    if (!prompt) {
      toast('Enter a prompt or pick a scenario first.', 'warn');
      els.prompt.focus();
      return null;
    }
    const scenarioId = state.selected || 'custom';
    const chosenId = trcFieldValue(els.trcInput);
    if (!chosenId) {
      toast("Fix the traceability id first: 'trc-' plus 6–40 characters of a–z, 0–9 or '-'.", 'warn');
      els.trcInput.focus();
      return null;
    }
    setRunning(true);
    let raw;
    try {
      raw = state.mock ? await mockRun(scenarioId, prompt, chosenId) : await postRun(scenarioId, prompt, chosenId);
    } catch {
      raw = { ok: false, verdict: 'error', response: { error: 'Could not reach the demo server.' } };
    } finally {
      setRunning(false);
    }
    const result = normalizeResult(raw);
    state.trc.used.add(result.traceabilityId || chosenId);
    refreshTrcField(els.trcInput, true); // the next turn gets a new id
    renderResult(result);
    state.lastResult = Object.assign({}, result, { scenarioId });
    window.dispatchEvent(new CustomEvent('demo:runresult', { detail: Object.assign({}, result, { scenarioId }) }));
    if (isAdminOpen()) loadLogs();
    return state.lastResult;
  }

  function setRunning(on) {
    state.running = on;
    els.runBtn.disabled = on;
    if (!on) updateTrcField(els.trcInput);
    els.runSpinner.hidden = !on;
    if (on) {
      setPill('running', 'Running');
      setBanner('running', '⏳', state.persona === 'finpal' ? 'FinPal is calling Apigee…' : 'The RM Agent is working…',
        state.persona === 'finpal' ? 'Partner traffic enters through Apigee only.' : 'Every tool and model call passes Agent Gateway, then Apigee where it applies.');
      resetTrace();
      els.latency.textContent = '…';
    }
  }

  function setPill(kind, text) {
    els.statusPill.className = `status-pill status-${kind}`;
    els.statusPill.textContent = text;
  }

  function setBanner(kind, icon, title, desc) {
    els.banner.className = `verdict-banner v-${kind}`;
    els.bannerIcon.textContent = icon;
    els.bannerTitle.textContent = title;
    els.bannerDesc.textContent = desc;
  }

  /** Best-effort extraction of display text from common LLM/API response shapes. */
  function responseText(resp) {
    if (resp === null || resp === undefined) return '';
    if (typeof resp === 'string') return resp;
    const cand = resp.candidates && resp.candidates[0] && resp.candidates[0].content && resp.candidates[0].content.parts;
    if (Array.isArray(cand)) return cand.map((p) => p.text || '').join('');
    const choice = resp.choices && resp.choices[0];
    if (choice && choice.message && typeof choice.message.content === 'string') return choice.message.content;
    for (const k of ['text', 'answer', 'output', 'message']) if (typeof resp[k] === 'string') return resp[k];
    if (resp.error) return typeof resp.error === 'string' ? resp.error : (resp.error.message || JSON.stringify(resp.error, null, 2));
    return JSON.stringify(resp, null, 2);
  }

  function renderResult(r) {
    const PILL = { allowed: ['success', 'Allowed'], blocked: ['blocked', 'Blocked'], error: ['blocked', 'Error'] };
    setPill(...PILL[r.verdict]);
    els.latency.textContent = fmtMs(r.latencyMs);
    els.metricHttp.textContent = r.httpStatus ? String(r.httpStatus) : '--';
    els.metricHttp.className = `metric-val ${r.httpStatus >= 200 && r.httpStatus < 300 ? 'ok' : r.httpStatus ? 'bad' : ''}`;
    const who = DECIDER_LABELS[r.decidedBy] || (r.decidedBy || '--');
    els.metricDecider.textContent = r.verdict === 'error' ? '--' : who;
    els.metricDecider.className = `metric-val decider-text decider-${r.decidedBy || 'none'} v-${r.verdict}`;
    els.metricTools.textContent = fmtInt(r.trace.steps.filter((s) => s.tool !== 'llm').length);
    els.metricTotal.textContent = fmtInt(r.tokens ? r.tokens.total : NaN);

    const pol = r.policy ? ` • policy: ${r.policy}` : '';
    if (r.verdict === 'allowed' && r.decidedBy === 'iam') setBanner('allowed', '🔓', 'Allowed by Google IAM', "Agent Gateway let the agent reach BigQuery; IAM allowed the RM Agent's own Agent Identity to read the KYC table. No key, no service account.");
    else if (r.verdict === 'allowed') setBanner('allowed', '✅', 'Allowed by both layers', `Agent Gateway let the agent reach the tool; Apigee accepted the app and the user${pol}.`);
    else if (r.verdict === 'blocked' && r.decidedBy === 'agent-gateway' && r.agent === 'insights') setBanner('blocked', '🪪', 'Blocked by Agent Gateway: wrong agent identity', `HTTP ${r.httpStatus} • same tool as S1, but the Insights Agent's identity is not on the allowlist for the banking MCP server. The RM Agent's is${pol}.`);
    else if (r.verdict === 'blocked' && r.policy === 'credit-bureau-quota' && state.selected === 's3-injection') setBanner('blocked', '⏱️', 'Bureau quota still in use (from S6)', `HTTP ${r.httpStatus} • S4 and S6 share the paid credit-bureau quota (3 lookups / minute), so Apigee refused the lookup before Model Armor could see the report. Wait a minute and run S4 again.`);
    else if (r.verdict === 'blocked' && r.decidedBy === 'iam') setBanner('blocked', '🔐', 'Blocked by Google IAM', `HTTP ${r.httpStatus} • the agent queried BigQuery as itself; its Agent Identity has no IAM grant on that table${pol}.`);
    else if (r.verdict === 'blocked' && r.decidedBy === 'agent-gateway') setBanner('blocked', '🛂', 'Blocked by Agent Gateway', `HTTP ${r.httpStatus} • stopped on the agent's egress path, before any API was called${pol}.`);
    else if (r.verdict === 'blocked' && r.decidedBy === 'apigee-extproc') setBanner('blocked', '🔶', 'Blocked by Apigee, enforced by Agent Gateway', `HTTP ${r.httpStatus} • Agent Gateway asked Apigee (extension processor) for a verdict; Apigee never proxied the traffic${pol}.`);
    else if (r.verdict === 'blocked' && r.persona === 'finpal') setBanner('blocked', '🔶', 'Blocked by Apigee', `HTTP ${r.httpStatus} • the partner's API product said no; Agent Gateway is not in a partner's path${pol}.`);
    else if (r.verdict === 'blocked') setBanner('blocked', '🔶', 'Blocked by Apigee', `HTTP ${r.httpStatus} • the agent was allowed out, but the API policy said no${pol}.`);
    else setBanner('error', '❌', 'Run failed', r.httpStatus ? `HTTP ${r.httpStatus}` : 'No response from the demo server.');
    renderTrace(r);
    renderIdentity(r.requestHeaders);
    renderTrcChip(r.traceabilityId);

    const text = responseText(r.response);
    els.responseBody.replaceChildren(text ? document.createTextNode(text) : emptyState());
    els.rawResponse.textContent = JSON.stringify(r.response ?? null, null, 2);
    els.rawReqHeaders.textContent = JSON.stringify(r.requestHeaders, null, 2);
    els.rawResHeaders.textContent = JSON.stringify(r.responseHeaders, null, 2);
    els.reqHeaderCount.textContent = String(Object.keys(r.requestHeaders).length);
    els.resHeaderCount.textContent = String(Object.keys(r.responseHeaders).length);
  }

  /** Who acted: the agent's own identity and (for user calls) the on-behalf-of delegation. Text only. */
  function renderIdentity(h) {
    const box = els.identityBox;
    if (!box) return;
    const rows = [];
    const add = (k, v) => { if (v) rows.push(el('div', { class: 'id-row' }, [el('span', { class: 'id-k', text: k }), el('span', { class: 'id-v mono', text: String(v) })])); };
    if (h && typeof h === 'object') {
      add('Agent', h.agent);
      add('Agent identity', h.agentIdentity);
      const d = h.delegation && typeof h.delegation === 'object' ? h.delegation : null;
      if (d && d.sub) {
        const act = d.act && typeof d.act === 'object' ? d.act : {};
        const lim = Number.isFinite(Number(d.transfer_limit)) ? ` · limit SGD ${Number(d.transfer_limit).toLocaleString()}` : '';
        add('On behalf of', `${d.sub}${d.role ? ` (${d.role})` : ''}${lim}`);
        add('Delegated to (act)', act.sub ? `${act.name || act.agent || ''} → Apigee app ${act.sub}` : null);
      }
    }
    box.replaceChildren(...rows);
    box.hidden = rows.length === 0;
  }

  function emptyState() {
    return el('div', { class: 'empty-state' }, [el('div', { class: 'empty-icon', text: '💬' }), el('p', { text: "The agent's answer will appear here." })]);
  }

  const LANE_STATES = ['pass', 'deny', 'skip', 'idle'];
  function resetTrace() {
    els.traceLanes.querySelectorAll('.lane').forEach((n) => { LANE_STATES.forEach((c) => n.classList.remove(`lane-${c}`)); });
    els.stepList.replaceChildren();
  }

  function renderTrace(r) {
    resetTrace();
    const lanes = r.trace.lanes || {};
    els.traceLanes.querySelectorAll('.lane').forEach((n) => {
      const st = lanes[n.dataset.lane];
      if (LANE_STATES.includes(st)) n.classList.add(`lane-${st}`);
    });
    els.stepList.replaceChildren(...r.trace.steps.map((s, i) => {
      const ok = !!s.ok;
      const who = s.decidedBy ? (DECIDER_LABELS[s.decidedBy] || s.decidedBy) : '';
      const args = s.args && typeof s.args === 'object' ? Object.entries(s.args).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join(', ') : '';
      return el('li', { class: `step-item ${ok ? 'step-ok' : 'step-deny'}` }, [
        el('span', { class: 'step-num', text: String(i + 1) }),
        el('span', { class: 'step-main' }, [
          el('span', { class: 'step-tool', text: `${s.tool || 'tool'}(${args})` }),
          el('span', { class: 'step-detail', text: `${s.targetLabel || s.target || ''} — ${s.detail || ''}` }),
        ]),
        el('span', { class: 'step-status mono', text: String(s.httpStatus || (ok ? 200 : '—')) }),
        el('span', { class: `step-who decider-${s.decidedBy || 'none'}`, text: ok ? 'allowed' : (who || 'error') }),
      ]);
    }));
  }

  function resetResult() {
    setPill('idle', 'Idle');
    setBanner('idle', '🛡️', 'Waiting for a request', 'Pick a scenario on the left and press Send.');
    els.latency.textContent = '0 ms';
    ['metricHttp', 'metricDecider', 'metricTools', 'metricTotal'].forEach((k) => { els[k].textContent = '--'; els[k].className = 'metric-val'; });
    resetTrace();
    renderIdentity(null);
    renderTrcChip(null);
    els.responseBody.replaceChildren(emptyState());
    els.rawResponse.textContent = els.rawReqHeaders.textContent = els.rawResHeaders.textContent = '{}';
    els.reqHeaderCount.textContent = els.resHeaderCount.textContent = '0';
  }

  // ---------------------------------------------------------------- splitter (from token-limit demo)
  function initSplitter() {
    const splitter = $('panelSplitter'), left = $('leftPanel');
    if (!splitter || !left) return;
    const DEFAULT = 340, MIN = 260;
    const maxW = () => Math.min(650, Math.floor(window.innerWidth * 0.55));
    const clamp = (w) => Math.max(MIN, Math.min(maxW(), w));
    const setW = (w, persist) => {
      const v = Math.round(clamp(w));
      left.style.width = `${v}px`;
      splitter.setAttribute('aria-valuenow', String(v));
      if (persist) store.set('leftWidth', v);
    };
    const saved = parseInt(store.get('leftWidth') || '', 10);
    if (saved && window.innerWidth > 992) setW(saved, false);

    let dragging = false, startX = 0, startW = 0;
    const move = (x) => { if (dragging) setW(startW + (x - startX), false); };
    const onMouseMove = (e) => move(e.clientX);
    const onTouchMove = (e) => { if (e.touches.length === 1) { e.preventDefault(); move(e.touches[0].clientX); } };
    const end = () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('active');
      document.body.classList.remove('is-resizing');
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', end);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', end);
      store.set('leftWidth', parseInt(left.style.width, 10) || DEFAULT);
    };
    const start = (x) => {
      dragging = true; startX = x; startW = left.getBoundingClientRect().width;
      splitter.classList.add('active');
      document.body.classList.add('is-resizing');
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', end);
      document.addEventListener('touchmove', onTouchMove, { passive: false });
      document.addEventListener('touchend', end);
    };
    splitter.addEventListener('mousedown', (e) => { if (e.button === 0) start(e.clientX); });
    splitter.addEventListener('touchstart', (e) => { if (e.touches.length === 1) start(e.touches[0].clientX); }, { passive: true });
    splitter.addEventListener('dblclick', () => setW(DEFAULT, true));
    splitter.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? 30 : 15;
        setW(left.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -step : step), true);
      } else if (e.key === 'Home') { e.preventDefault(); setW(DEFAULT, true); }
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth <= 992) left.style.width = '';
      else { const w = parseInt(store.get('leftWidth') || '', 10); if (w) setW(w, false); }
    });
  }

  // ---------------------------------------------------------------- architecture modal
  let archOpener = null;
  const isArchOpen = () => els.archModal.classList.contains('active');
  function openArch() {
    archOpener = document.activeElement;
    els.archModal.classList.add('active');
    window.dispatchEvent(new CustomEvent('demo:archopen'));
    $('archModalCloseBtn').focus();
  }
  function closeArch() {
    if (!isArchOpen()) return;
    els.archModal.classList.remove('active');
    if (archOpener && archOpener.focus) archOpener.focus();
  }
  function initArch() {
    const img = $('archImg');
    const fallback = () => { if (img.dataset.fallback && !img.src.endsWith(img.dataset.fallback)) img.src = img.dataset.fallback; };
    img.addEventListener('error', fallback);
    if (img.complete && img.naturalWidth === 0) fallback();
    $('viewArchBtn').addEventListener('click', openArch);
    $('archModalCloseBtn').addEventListener('click', closeArch);
    els.archModal.addEventListener('click', (e) => { if (e.target === els.archModal) closeArch(); });
  }

  // ---------------------------------------------------------------- scenario explainer modals
  // EXPLAINERS maps scenario id -> modal element id in index.html.
  let xpOpener = null;
  let xpOpen = null;
  function openExplainer(id) {
    const m = $(EXPLAINERS[id]);
    if (!m) return;
    xpOpener = document.activeElement;
    xpOpen = m;
    m.classList.add('active');
    const c = m.querySelector('[data-close-explainer]');
    if (c) c.focus();
  }
  function closeExplainer() {
    if (!xpOpen) return;
    xpOpen.classList.remove('active');
    xpOpen = null;
    if (xpOpener && xpOpener.focus) xpOpener.focus();
  }
  function initExplainers() {
    Object.values(EXPLAINERS).forEach((mid) => {
      const m = $(mid);
      if (!m) return;
      m.querySelectorAll('[data-close-explainer]').forEach((b) => b.addEventListener('click', closeExplainer));
      m.addEventListener('click', (e) => { if (e.target === m) closeExplainer(); });
    });
  }

  // ---------------------------------------------------------------- admin / audit drawer
  let adminOpener = null;
  const isAdminOpen = () => els.drawer.classList.contains('open');
  function openAdmin() {
    adminOpener = document.activeElement;
    els.drawer.classList.add('open');
    els.drawerBackdrop.classList.add('active');
    els.adminTab.setAttribute('aria-expanded', 'true');
    $('btnCloseAdmin').focus();
    loadLogs();
    if (state.trc.view === 'trace') openTraceability(state.trc.selected);
  }
  function closeAdmin() {
    if (!isAdminOpen()) return;
    els.drawer.classList.remove('open');
    els.drawerBackdrop.classList.remove('active');
    els.adminTab.setAttribute('aria-expanded', 'false');
    stopTrcPoll();
    if (adminOpener && adminOpener.focus) adminOpener.focus();
  }

  /** Audit drawer sub-view: 'ledger' (request ledger) | 'trace' (Traceability, Apigee Analytics by id). */
  function setAuditView(view) {
    const v = view === 'trace' ? 'trace' : 'ledger';
    state.trc.view = v;
    [[els.auditViewLedger, els.auditLedgerView, v === 'ledger'], [els.auditViewTrace, els.traceabilityPane, v === 'trace']].forEach(([tab, pane, on]) => {
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
      pane.hidden = !on;
    });
    if (v === 'trace' && isAdminOpen()) openTraceability(state.trc.selected);
    else stopTrcPoll();
  }

  /** Open the Audit Log drawer on the Traceability view, optionally on one id. */
  function openTraceDrawer(id) {
    if (id) state.trc.selected = id;
    if (!isAdminOpen()) { state.trc.view = 'ledger'; openAdmin(); }
    setAuditView('trace');
  }

  async function loadLogs() {
    if (state.mock) { state.logs = state.mockLog.slice(); renderLogs(); return; }
    try {
      const { res, body } = await fetchJson('/api/admin/logs');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.logs = Array.isArray(body && body.entries) ? body.entries : [];
    } catch {
      toast('Could not load the audit log.', 'error');
      state.logs = [];
    }
    renderLogs();
  }

  async function refreshLogs() {
    if (!state.mock) {
      try { await fetchJson('/api/admin/refresh', { method: 'POST' }); } catch { /* fall through to reload */ }
    }
    await loadLogs();
    toast('Audit log refreshed.', 'success');
  }

  function fmtTs(ts) {
    const d = new Date(typeof ts === 'number' ? ts : String(ts || ''));
    return Number.isNaN(d.getTime()) ? String(ts || '—') : d.toLocaleTimeString([], { hour12: false });
  }

  function renderLogs() {
    const entries = state.logs.slice().sort((a, b) => new Date(b.ts) - new Date(a.ts));
    const total = entries.length;
    const allowed = entries.filter((e) => e.verdict === 'allowed').length;
    const lat = entries.reduce((s, e) => s + (Number(e.latencyMs) || 0), 0);
    $('kpiRequests').textContent = fmtInt(total);
    $('kpiAllowed').textContent = fmtInt(allowed);
    $('kpiBlocked').textContent = fmtInt(total - allowed);
    $('kpiBlockRate').textContent = `${total ? Math.round(((total - allowed) / total) * 100) : 0}% rate`;
    $('kpiLatency').textContent = total ? fmtMs(lat / total) : '0 ms';

    const q = els.auditSearch.value.trim().toLowerCase();
    const rows = entries.filter((e) => !q || [e.scenarioId, e.verdict, e.httpStatus, e.decidedBy, e.traceabilityId].join(' ').toLowerCase().includes(q));
    $('auditCount').textContent = `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}`;
    const body = $('auditTableBody');
    if (!rows.length) {
      body.replaceChildren(el('tr', {}, [el('td', { colspan: 7, class: 'empty-cell', text: total ? 'No entries match the filter.' : 'No requests yet. Run a scenario to populate the ledger.' })]));
      return;
    }
    body.replaceChildren(...rows.map((e) => {
      const code = Number(e.httpStatus) || 0;
      const vCls = e.verdict === 'allowed' ? 'ok' : e.verdict === 'blocked' ? 'bad' : 'warn';
      return el('tr', {}, [
        el('td', { class: 'mono', text: fmtTs(e.ts) }),
        el('td', { text: e.scenarioId || '—' }),
        el('td', {}, [el('span', { class: `badge-pill ${code >= 200 && code < 300 ? 'ok' : 'bad'}`, text: code || '—' })]),
        el('td', {}, [el('span', { class: `badge-pill ${vCls}`, text: e.verdict || '—' })]),
        el('td', { text: e.verdict === 'allowed' ? '—' : (DECIDER_LABELS[e.decidedBy] || e.decidedBy || '—') }),
        el('td', { class: 'mono', text: fmtMs(Number(e.latencyMs)) }),
        el('td', {}, [typeof e.traceabilityId === 'string' && TRC_RE.test(e.traceabilityId) ? trcLink(e.traceabilityId) : '—']),
      ]);
    }));
  }

  // ---------------------------------------------------------------- Agent Playground (SSE multi-turn)
  function activePgSession() {
    const key = `${state.pg.persona}|${state.pg.agent}`;
    if (!state.pg.sessions[key]) {
      state.pg.sessions[key] = { chatId: null, sessionShort: null, turns: 0, tokens: 0, domNodes: [], rawEvents: [], delegation: null, identity: '' };
    }
    return state.pg.sessions[key];
  }

  function setPgAgent(agent, quiet) {
    const a = agent === 'insights' ? 'insights' : 'rm';
    state.pg.agent = a;
    [els.pgAgentRm, els.pgAgentInsights].forEach((b) => {
      const on = b.dataset.agent === a;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    if (!quiet) { renderPgHeader(); renderPgChat(); }
  }

  function setMode(mode) {
    if (mode === 'traceability') { openTraceDrawer(state.trc.selected); return; } // legacy ?tab=traceability
    const m = mode === 'playground' ? 'playground' : 'trace';
    state.mode = m;
    const isPg = m === 'playground';
    [[els.tabTrace, els.tracePane, !isPg], [els.tabPlayground, els.playgroundPane, isPg]].forEach(([tab, pane, on]) => {
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
      pane.hidden = !on;
    });
    updateEndpointLabel();
    if (els.trcInput && !state.running) { els.runBtn.disabled = false; updateTrcField(els.trcInput); }
    if (isPg) {
      if (state.persona !== 'finpal') setPgAgent(state.agent || 'rm', true);
      if (state.persona === 'teller-bob') setPgPersona('teller-bob');
      renderPgChat();
      els.pgInput.focus();
    }
  }

  function setPgPersona(persona) {
    const p = persona === 'teller-bob' ? 'teller-bob' : 'rm-alice';
    state.pg.persona = p;
    [els.pgPersonaAlice, els.pgPersonaBob].forEach((b) => {
      const on = b.dataset.persona === p;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    renderPgHeader();
    renderPgChat();
  }

  function renderPgHeader() {
    const sess = activePgSession();
    els.pgSessionBadge.textContent = sess.sessionShort
      ? `session: ${sess.sessionShort} (Turn ${sess.turns})`
      : 'session: new on first message';
    els.pgTokenBadge.textContent = `🪙 ${fmtInt(sess.tokens || 0)} tok`;
    els.pgEventCount.textContent = String(sess.rawEvents.length);
    els.pgRawPre.textContent = JSON.stringify(sess.rawEvents, null, 2);
    const d = sess.delegation;
    const act = d && d.act && typeof d.act === 'object' ? d.act : null;
    els.pgDelegation.textContent = d && d.sub
      ? `🔑 on behalf of ${d.sub} · act: ${act && act.sub ? act.sub : 'n/a'}`
      : `🔑 token: on behalf of ${state.pg.persona}, delegated to ${AGENT_LABELS[state.pg.agent]} (issued on first message)`;
    els.pgDelegation.title = sess.identity ? `Agent identity: ${sess.identity}` : 'Agent identity: shown after the first message';
  }

  function pgEmptyNode() {
    const label = AGENT_LABELS[state.pg.agent] || 'RM Agent';
    return el('div', { class: 'pg-empty' }, [
      el('div', { class: 'pg-empty-icon', text: state.pg.agent === 'insights' ? '📈' : '🤖' }),
      el('div', { class: 'pg-empty-title', text: `Live ${label} Playground (Agent Runtime)` }),
      el('div', {
        class: 'pg-empty-desc',
        text: 'Multi-turn ADK session with live SSE streaming. Pick a starter scenario on the left or ask any question below — follow-ups share session memory, and every tool or model call shows whether Agent Gateway or Apigee X decided.',
      }),
    ]);
  }

  function renderPgChat() {
    if (!els.pgChatList) return;
    renderPgHeader();
    const sess = activePgSession();
    if (!sess.domNodes.length) {
      els.pgChatList.replaceChildren(pgEmptyNode());
    } else {
      els.pgChatList.replaceChildren(...sess.domNodes);
      els.pgChatList.scrollTop = els.pgChatList.scrollHeight;
    }
  }

  function togglePgRaw(force) {
    state.pg.rawOpen = typeof force === 'boolean' ? force : !state.pg.rawOpen;
    els.pgRawPanel.hidden = !state.pg.rawOpen;
    els.pgEventsBtn.setAttribute('aria-expanded', String(state.pg.rawOpen));
  }

  async function resetPgSession() {
    if (state.pg.running) return;
    const sess = activePgSession();
    const oldId = sess.chatId;
    sess.chatId = null;
    sess.sessionShort = null;
    sess.turns = 0;
    sess.tokens = 0;
    sess.domNodes = [];
    sess.rawEvents = [];
    sess.delegation = null;
    renderPgChat();
    if (oldId && !state.mock) {
      try {
        await fetchJson('/api/playground/reset', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId: oldId }),
        });
      } catch { /* best-effort cleanup */ }
    }
    toast('Started a fresh Playground session.', 'info');
  }

  function fmtToolCallSig(tool, args) {
    const entries = args && typeof args === 'object'
      ? Object.entries(args).map(([k, v]) => `${k}=${JSON.stringify(String(v).slice(0, 48))}`).join(', ')
      : '';
    return `${tool || 'tool'}(${entries})`;
  }

  function createPgToolCard(tool, args) {
    const fnSpan = el('span', { class: 'pg-tool-fn', text: `🔧 ${fmtToolCallSig(tool, args)}` });
    const badgeSpan = el('span', { class: 'pg-tool-badge pg-badge-pending', text: '⏳ calling…' });
    const peekPre = el('pre', { class: 'pg-tool-peek', hidden: true, text: JSON.stringify({ tool, args }, null, 2) });
    const btn = el('button', { type: 'button', class: 'pg-tool-btn', 'aria-expanded': 'false', title: 'Click to inspect tool arguments and governance decision JSON' }, [fnSpan, badgeSpan]);
    const wrap = el('div', { class: 'pg-tool-wrap' }, [btn, peekPre]);
    btn.addEventListener('click', () => {
      const open = peekPre.hidden;
      peekPre.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    });
    return {
      wrap,
      update(step) {
        const ok = !!step.ok;
        const decider = step.decidedBy || null;
        const pol = step.policy ? ` · ${step.policy}` : '';
        const code = step.httpStatus || (ok ? 200 : 502);
        fnSpan.textContent = `${ok ? '🔧' : '🛡️'} ${fmtToolCallSig(step.tool || tool, step.args || args)}`;
        if (ok) {
          badgeSpan.className = 'pg-tool-badge pg-badge-ok';
          badgeSpan.textContent = `✓ ${code} OK · Both layers allowed ▾`;
        } else if (decider === 'agent-gateway') {
          wrap.classList.add('pg-blocked-agw');
          badgeSpan.className = 'pg-tool-badge pg-badge-agw';
          badgeSpan.textContent = `⛔ ${code} Blocked by Agent Gateway${pol} ▾`;
          peekPre.hidden = false;
          btn.setAttribute('aria-expanded', 'true');
        } else if (decider === 'iam') {
          wrap.classList.add('pg-blocked-err');
          badgeSpan.className = 'pg-tool-badge pg-badge-err';
          badgeSpan.textContent = `⛔ ${code} Blocked by Google IAM${pol} ▾`;
          peekPre.hidden = false;
          btn.setAttribute('aria-expanded', 'true');
        } else if (decider === 'apigee' || decider === 'apigee-extproc') {
          wrap.classList.add('pg-blocked-apigee');
          badgeSpan.className = 'pg-tool-badge pg-badge-apigee';
          badgeSpan.textContent = `⛔ ${code} Blocked by Apigee${pol} ▾`;
          peekPre.hidden = false;
          btn.setAttribute('aria-expanded', 'true');
        } else {
          wrap.classList.add('pg-blocked-err');
          badgeSpan.className = 'pg-tool-badge pg-badge-err';
          badgeSpan.textContent = `❌ ${code} Error ▾`;
          peekPre.hidden = false;
          btn.setAttribute('aria-expanded', 'true');
        }
        peekPre.textContent = JSON.stringify({
          tool: step.tool || tool,
          target: step.targetLabel || step.target,
          args: step.args || args,
          ok: step.ok,
          httpStatus: code,
          decidedBy: decider || 'both',
          policy: step.policy || null,
          detail: step.detail || '',
        }, null, 2);
      },
    };
  }

  function setPgRunning(on) {
    state.pg.running = on;
    state.running = on;
    els.pgSendBtn.disabled = on;
    els.runBtn.disabled = on;
    els.pgSpinner.hidden = !on;
    els.pgSendLabel.textContent = on ? 'Streaming…' : 'Send ↵';
    if (on) {
      setPill('running', 'Streaming');
      els.latency.textContent = '…';
    }
  }

  async function streamPgSse(payload, onEvent) {
    const res = await fetch('/api/playground/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      cache: 'no-store',
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.body) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const rawFrame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let evName = 'message';
        const dataLines = [];
        rawFrame.split('\n').forEach((line) => {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        });
        if (dataLines.length) {
          try { onEvent(evName, JSON.parse(dataLines.join('\n'))); } catch { /* ignore malformed frame */ }
        }
      }
    }
  }

  async function sendPlayground(promptOverride, scenarioIdOverride) {
    if (state.pg.running || state.running) return;
    const prompt = (typeof promptOverride === 'string' ? promptOverride : els.pgInput.value).trim();
    if (!prompt) {
      toast('Type a message or click a starter scenario on the left.', 'warn');
      els.pgInput.focus();
      return;
    }
    if (typeof promptOverride !== 'string') els.pgInput.value = '';
    const chosenId = trcFieldValue(els.pgTrcInput);
    if (!chosenId) {
      toast("Fix the traceability id first: 'trc-' plus 6–40 characters of a–z, 0–9 or '-'.", 'warn');
      els.pgTrcInput.focus();
      return;
    }
    const persona = state.pg.persona;
    const agent = state.pg.agent;
    const sess = activePgSession();
    const turnNum = sess.turns + 1;
    const whoShort = `${persona === 'teller-bob' ? 'Bob · Teller' : 'Alice · RM'} → ${AGENT_LABELS[agent]}`;

    if (!sess.domNodes.length) els.pgChatList.replaceChildren();

    const userNode = el('div', { class: 'pg-msg-user' }, [
      el('div', { class: 'pg-msg-who', text: `${whoShort} · Turn ${turnNum}` }),
      document.createTextNode(prompt),
    ]);
    const liveStatus = el('div', { class: 'pg-live-status', text: '⏳ Connecting to Agent Runtime…' });
    const toolsBox = el('div', { style: 'display:flex;flex-direction:column;gap:6px;' });
    const botMsg = el('div', { class: 'pg-msg-bot', hidden: true });
    const metaNode = el('div', { class: 'pg-msg-meta', hidden: true });
    const agentTurn = el('div', { class: 'pg-turn-agent' }, [liveStatus, toolsBox, botMsg, metaNode]);

    sess.domNodes.push(userNode, agentTurn);
    els.pgChatList.append(userNode, agentTurn);
    els.pgChatList.scrollTop = els.pgChatList.scrollHeight;

    const toolCards = new Map();
    let streamedText = '';
    const scenarioId = scenarioIdOverride || state.selected || 'playground';

    setPgRunning(true);
    try {
      if (state.mock) {
        const mockRes = await mockRun(scenarioId, prompt, chosenId);
        sess.sessionShort = sess.sessionShort || 'mock-session…';
        mockRes.trace.steps.forEach((st, idx) => {
          const card = createPgToolCard(st.tool, st.args || {});
          toolsBox.appendChild(card.wrap);
          card.update(st);
          toolCards.set(`m-${idx}`, card);
        });
        liveStatus.remove();
        botMsg.hidden = false;
        botMsg.textContent = responseText(mockRes.response);
        sess.turns = turnNum;
        sess.tokens += (mockRes.tokens && mockRes.tokens.total) || 0;
        sess.rawEvents = mockRes.trace.steps;
        metaNode.hidden = false;
        metaNode.replaceChildren(document.createTextNode(`Turn ${turnNum} · ${fmtMs(mockRes.latencyMs)} · mock mode · 🧵 `), trcLink(mockRes.traceabilityId));
        setPill(mockRes.verdict === 'allowed' ? 'success' : 'blocked', mockRes.verdict === 'allowed' ? 'Allowed' : 'Blocked');
        els.latency.textContent = fmtMs(mockRes.latencyMs);
        renderPgHeader();
      } else {
        await streamPgSse({ chatId: sess.chatId, persona, agent, prompt, scenarioId, traceabilityId: chosenId }, (ev, d) => {
          if (ev === 'status' && d && d.message) {
            liveStatus.textContent = `⏳ ${d.message}`;
          } else if (ev === 'session' && d) {
            sess.chatId = d.chatId || sess.chatId;
            sess.sessionShort = d.sessionShort || sess.sessionShort;
            if (d.delegation && typeof d.delegation === 'object') sess.delegation = d.delegation;
            if (typeof d.agentIdentity === 'string') sess.identity = d.agentIdentity;
            renderPgHeader();
          } else if (ev === 'tool_call' && d) {
            liveStatus.textContent = `🔧 Calling ${d.tool}…`;
            const card = createPgToolCard(d.tool, d.args || {});
            toolCards.set(d.callId, card);
            toolsBox.appendChild(card.wrap);
            els.pgChatList.scrollTop = els.pgChatList.scrollHeight;
          } else if (ev === 'tool_result' && d && d.step) {
            let card = toolCards.get(d.callId);
            if (!card) {
              card = createPgToolCard(d.step.tool, d.step.args || {});
              toolCards.set(d.callId, card);
              toolsBox.appendChild(card.wrap);
            }
            card.update(d.step);
            liveStatus.textContent = '💬 Composing response…';
            els.pgChatList.scrollTop = els.pgChatList.scrollHeight;
          } else if (ev === 'text' && d && d.delta) {
            streamedText += d.delta;
            botMsg.hidden = false;
            botMsg.textContent = streamedText;
            els.pgChatList.scrollTop = els.pgChatList.scrollHeight;
          } else if (ev === 'done' && d) {
            liveStatus.remove();
            sess.chatId = d.chatId || sess.chatId;
            sess.sessionShort = d.sessionShort || sess.sessionShort;
            sess.turns = d.turn || turnNum;
            sess.tokens = Number.isFinite(d.sessionTokens) ? d.sessionTokens : sess.tokens;
            sess.rawEvents = Array.isArray(d.rawEvents) ? d.rawEvents : [];
            if (!streamedText && d.answer) {
              botMsg.hidden = false;
              botMsg.textContent = d.answer;
            }
            const turnTok = d.tokens && d.tokens.total ? ` · ${fmtInt(d.tokens.total)} tok` : '';
            const whoDec = d.decidedByLabel || d.decidedBy || 'Both allowed';
            metaNode.hidden = false;
            metaNode.replaceChildren(document.createTextNode(`Turn ${sess.turns} · ${fmtMs(d.latencyMs)}${turnTok} · Decided by: ${whoDec}`));
            if (typeof d.traceabilityId === 'string' && TRC_RE.test(d.traceabilityId)) {
              metaNode.append(document.createTextNode(' · 🧵 '), trcLink(d.traceabilityId));
            }
            if (typeof d.traceSessionId === 'string' && SES_RE.test(d.traceSessionId)) {
              const sb = el('button', { type: 'button', class: 'trc-ses-link', title: 'Every turn of this conversation', text: d.traceSessionId });
              sb.addEventListener('click', () => showSession(d.traceSessionId));
              metaNode.append(document.createTextNode(' · 🗂 '), sb);
            }
            const PILL = { allowed: ['success', 'Allowed'], blocked: ['blocked', 'Blocked'], error: ['blocked', 'Error'] };
            setPill(...(PILL[d.verdict] || PILL.error));
            els.latency.textContent = fmtMs(d.latencyMs);
            renderPgHeader();
            if (isAdminOpen()) loadLogs();
            window.dispatchEvent(new CustomEvent('demo:runresult', { detail: Object.assign({}, d, { scenarioId }) }));
          } else if (ev === 'error' && d) {
            liveStatus.remove();
            botMsg.hidden = false;
            botMsg.textContent = d.error || 'Playground run failed.';
            setPill('blocked', 'Error');
            els.latency.textContent = fmtMs(d.latencyMs || 0);
          }
        });
      }
    } catch (err) {
      liveStatus.remove();
      botMsg.hidden = false;
      botMsg.textContent = `Could not stream from RM Agent: ${err && err.message ? err.message : 'network error'}`;
      setPill('blocked', 'Error');
    } finally {
      state.trc.used.add(chosenId);
      refreshTrcField(els.pgTrcInput, true);
      setPgRunning(false);
      els.pgChatList.scrollTop = els.pgChatList.scrollHeight;
    }
  }

  // ---------------------------------------------------------------- Traceability (x-traceability-id -> Apigee Analytics)
  /** Did a step's request reach Apigee? Mirrors server.py apigee_reach(). */
  function trcReach(st) {
    if (st.target === 'external' || st.target === 'bigquery') return 'n/a';
    if (st.decidedBy === 'agent-gateway') return st.policy === 'model-armor' ? 'partial' : 'no';
    return 'yes';
  }
  const REACH_LABEL = {
    yes: ['trc-reach-yes', 'reached Apigee'], no: ['trc-reach-no', 'stopped at Agent Gateway'],
    partial: ['trc-reach-partial', 'reached Apigee · response dropped'], 'n/a': ['trc-reach-na', 'not an Apigee API'],
  };

  /** New client-side id: trc-<yyyymmdd>-<10 random>, plus "-p" for the FinPal partner. */
  function genTrcId(suffix) {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rnd = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
    return `trc-${day}-${rnd}${suffix || ''}`;
  }

  /** The id typed in a field, or '' when it is not a valid traceability id. */
  function trcFieldValue(input) {
    const v = (input.value || '').trim();
    return v.length <= 44 && TRC_RE.test(v) ? v : '';
  }

  /** Put a fresh generated id in the field. A hand-typed id is kept unless force is set (after a run). */
  function refreshTrcField(input, force) {
    if (!input) return;
    if (input.dataset.custom === '1' && !force) { updateTrcField(input); return; }
    const partner = input === els.trcInput && state.persona === 'finpal';
    input.value = genTrcId(partner ? '-p' : '');
    input.dataset.custom = '';
    updateTrcField(input);
  }

  /** Validate a field: styles, hint text, and whether its send button is enabled. */
  function updateTrcField(input) {
    if (!input) return;
    const raw = (input.value || '').trim();
    const ok = !!trcFieldValue(input);
    const custom = input.dataset.custom === '1';
    const reused = ok && state.trc.used.has(raw);
    input.classList.toggle('invalid', !ok);
    input.classList.toggle('custom', ok && custom);
    const main = input === els.trcInput;
    if (main) {
      const hint = els.trcInputHint;
      hint.className = `trc-input-hint${!ok ? ' bad' : reused ? ' warn' : ''}`;
      hint.textContent = !ok ? "Use 'trc-' plus 6–40 characters: a–z, 0–9 or '-' (e.g. trc-acme-q4-demo-01)."
        : reused ? 'Already used in this session: this turn will be grouped with the earlier one in analytics.'
          : custom ? 'Your own id: sent as typed with this turn.'
            : 'Sent with this turn. Edit it to use your own id.';
      if (!state.running) els.runBtn.disabled = !ok && state.mode === 'trace';
    } else {
      input.title = !ok ? "Use 'trc-' plus 6–40 characters: a–z, 0–9 or '-'." : reused ? 'Already used in this session: turns will be grouped in analytics.' : 'Sent with the next turn.';
      if (!state.pg.running) els.pgSendBtn.disabled = !ok;
    }
  }

  /** Copy text to the clipboard and confirm on the button itself ("✓ Copied" for a moment). */
  async function copyText(text, btn) {
    const v = String(text || '').trim();
    if (!v) { toast('Nothing to copy yet.', 'warn'); return; }
    let ok = false;
    try { await navigator.clipboard.writeText(v); ok = true; } catch {
      // clipboard API unavailable (e.g. insecure context): fall back to a hidden textarea
      const ta = el('textarea', { style: 'position:fixed;opacity:0;top:0;left:0', readonly: true });
      ta.value = v;
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
    }
    if (!ok) { toast('Copy failed: select the id and copy it manually.', 'warn'); return; }
    if (btn) {
      if (!btn.dataset.label) btn.dataset.label = btn.textContent;
      btn.textContent = btn.dataset.label.includes('Copy') ? '✓ Copied' : '✓';
      btn.classList.add('copied');
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => { btn.textContent = btn.dataset.label; btn.classList.remove('copied'); }, 1400);
    } else {
      toast('Traceability id copied.', 'info');
    }
  }

  function initTrcFields() {
    $('trcCopyFieldBtn').addEventListener('click', (e) => copyText(els.trcInput.value, e.currentTarget));
    $('pgTrcCopyBtn').addEventListener('click', (e) => copyText(els.pgTrcInput.value, e.currentTarget));
    $('trcChipCopyBtn').addEventListener('click', (e) => copyText(state.trc.chip, e.currentTarget));
    [[els.trcInput, els.trcRegenBtn], [els.pgTrcInput, els.pgTrcRegenBtn]].forEach(([input, btn]) => {
      input.addEventListener('input', () => {
        input.value = input.value.toLowerCase().replace(/\s+/g, '');
        input.dataset.custom = '1';
        updateTrcField(input);
      });
      btn.addEventListener('click', () => refreshTrcField(input, true));
      refreshTrcField(input, true);
    });
  }

  function trcLink(id) {
    const b = el('button', { type: 'button', class: 'trc-inline-id', title: 'Follow this id in the Audit Log (Traceability)', text: id });
    b.addEventListener('click', (ev) => { ev.stopPropagation(); openTraceDrawer(id); });
    return b;
  }

  function renderTrcChip(id) {
    if (!els.trcChipRow) return;
    els.trcChipRow.hidden = !id;
    els.trcChipId.textContent = id || '—';
    state.trc.chip = id || null;
  }

  function stopTrcPoll() {
    if (state.trc.pollTimer) { clearTimeout(state.trc.pollTimer); state.trc.pollTimer = null; }
  }

  async function openTraceability(id) {
    await loadTraceRuns();
    if (id) showTrace(id);
  }

  async function loadTraceRuns() {
    if (state.mock) {
      state.trc.runs = state.trc.localRuns.map((r) => Object.assign({}, r, {
        toolCalls: r.steps.filter((x) => x.tool !== 'llm').length, blocked: r.steps.filter((x) => !x.ok).length, apigeeCalls: null }));
      els.trcSourceNote.textContent = 'Offline preview · Apigee Analytics not available';
    } else {
      try {
        const { res, body } = await fetchJson('/api/trace/runs');
        if (!res.ok || !body) throw new Error(`HTTP ${res.status}`);
        state.trc.runs = Array.isArray(body.runs) ? body.runs.filter((r) => r && TRC_RE.test(String(r.id))) : [];
        els.trcSourceNote.textContent = body.apigeeStatus === 'error'
          ? `Apigee Analytics unavailable (${String(body.apigeeError || 'error').slice(0, 60)})`
          : `Apigee Analytics · ${APIGEE_ENV_LABEL()} · last 24 h${body.mock ? ' (mock)' : ''}`;
      } catch (e) {
        els.trcSourceNote.textContent = 'Could not load recent ids';
      }
    }
    renderTraceList();
  }
  const APIGEE_ENV_LABEL = () => (state.config.traceability && state.config.traceability.apigeeEnv) || 'YOUR_APIGEE_ENV';

  function renderTraceList() {
    const f = state.trc.filter;
    const rows = state.trc.runs.filter((r) => f === 'all'
      || (f === 'blocked' && (r.verdict === 'blocked' || r.verdict === 'error'))
      || (f === 'allowed' && r.verdict === 'allowed')
      || (f === 'partner' && /-p$/.test(r.id)));
    els.trcCount.textContent = String(rows.length);
    els.trcIdList.replaceChildren(...state.trc.runs.slice(0, 30).map((r) => el('option', { value: r.id })));
    if (!rows.length) {
      els.trcListBody.replaceChildren(el('tr', {}, [el('td', { colspan: '6', class: 'empty-cell', text: 'No runs yet. Run a scenario, then come back here.' })]));
      return;
    }
    const scen = (id) => { const s = state.scenarios.find((x) => x.id === id); return s ? s.label : (id || 'other client'); };
    els.trcListBody.replaceChildren(...rows.map((r) => {
      const inApigee = r.apigeeCalls ? el('span', { class: 'trc-pill-ok', text: `✓ ${r.apigeeCalls} calls` })
        : el('span', { class: 'trc-pill-wait', text: r.mode === 'external' ? '—' : '⏳ pending' });
      const tr = el('tr', { class: r.id === state.trc.selected ? 'active' : '', tabindex: '0', 'data-id': r.id }, [
        el('td', { class: 'mono', text: r.id }),
        el('td', { text: r.ts ? fmtTs(r.ts) : '—' }),
        el('td', { text: scen(r.scenarioId) }),
        el('td', { class: `verdict-${r.verdict || 'none'}`, text: r.verdict || '—' }),
        el('td', { class: 'mono', text: r.toolCalls === undefined || r.toolCalls === null ? '—' : `${r.toolCalls}${r.blocked ? ` (${r.blocked} ⛔)` : ''}` }),
        el('td', {}, [inApigee]),
      ]);
      const go = () => showTrace(r.id);
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      return tr;
    }));
  }

  async function showTrace(rawId) {
    const id = String(rawId || '').trim();
    if (!TRC_RE.test(id)) { toast("A traceability id is 'trc-' plus 6–40 characters of a–z, 0–9 or '-'.", 'warn'); return; }
    stopTrcPoll();
    if (state.trc.selected !== id) state.trc.layer = null;
    state.trc.selected = id;
    els.trcFilter.value = id;
    els.trcListBody.querySelectorAll('tr[data-id]').forEach((tr) => tr.classList.toggle('active', tr.dataset.id === id));
    els.trcDetail.hidden = false;
    if (els.trcDetailId.textContent !== id) { // a different id: show that we are fetching, not the previous id's rows
      els.trcStatus.className = 'trc-status trc-status-pending';
      els.trcStatus.textContent = '⏳ Looking this id up in every layer…';
      els.trcSummary.hidden = true;
      els.trcJourneyBody.replaceChildren(el('tr', {}, [el('td', { colspan: '5', class: 'empty-cell', text: 'Looking this id up in the agent, Agent Gateway and Apigee logs…' })]));
      els.trcLayers.replaceChildren();
      els.trcTimeline.replaceChildren();
    }
    els.trcDetailId.textContent = id;
    let data;
    if (state.mock) {
      data = { id, run: state.trc.localRuns.find((r) => r.id === id) || null, apigee: { status: 'offline', rows: [] } };
    } else {
      try {
        const { res, body } = await fetchJson(`/api/trace/${encodeURIComponent(id)}`);
        if (!res.ok || !body) throw new Error((body && body.error) || `HTTP ${res.status}`);
        data = body;
      } catch (e) {
        data = { id, run: null, apigee: { status: 'error', rows: [], error: e.message } };
      }
    }
    if (state.trc.selected !== id) return; // user moved on
    state.trc.last = data;
    renderTraceDetail(data);
    const pending = data.apigee && data.apigee.status === 'pending';
    const settled = (x) => !x || x.status === 'n/a' || x.settled || x.status === 'error';
    const liveMoving = !(settled(data.calls) && settled(data.gateway) && settled(data.bigquery) && settled(data.agentLog) && settled(data.cloudTrace));
    if ((pending || liveMoving) && isAdminOpen() && state.trc.view === 'trace') {
      // the live log lands within seconds: poll quickly at first, then every 15 s for Analytics
      state.trc.polls = state.trc.pollId === id ? (state.trc.polls || 0) + 1 : 0;
      state.trc.pollId = id;
      const wait = liveMoving && state.trc.polls < 8 ? 5000 : 15000;
      state.trc.pollTimer = setTimeout(() => { showTrace(id); if (wait > 5000) loadTraceRuns(); }, wait);
    }
    window.dispatchEvent(new CustomEvent('demo:traceshown', { detail: { id, status: data.apigee && data.apigee.status } }));
  }

  const SES_RE = /^ses-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$/;
  /** micro-USD -> "$0.0049" */
  const fmtCost = (micro) => (Number.isFinite(micro) && micro > 0 ? `$${(micro / 1e6).toFixed(micro < 100000 ? 4 : 3)}` : '--');

  /**
   * One timeline across layers, in time order: what Agent Gateway saw (its request log, matched by this turn's
   * time window), what Apigee logged per call (by id), and the BigQuery jobs the agent labelled with the id.
   */
  function renderTimeline(d) {
    const items = [];
    const calls = d.calls && Array.isArray(d.calls.rows) ? d.calls.rows : [];
    calls.forEach((r) => items.push({
      layer: 'apigee', label: 'Apigee', t: r.startMs || Date.parse(r.ts) || 0, ms: r.latencyMs,
      what: `${String(r.proxy || '').replace('cymbal-ge-demo-', '')} · ${r.tool || '—'}`, status: r.status,
      bad: (r.status || 0) >= 400,
      detail: [r.policy, r.endUser || r.agent ? `${r.endUser || '—'} → ${r.agent || '—'}` : '', r.tokens ? `${fmtInt(r.tokens)} tok` : '',
        r.costMicro ? fmtCost(r.costMicro) : ''].filter(Boolean).join(' · '),
    }));
    const gw = d.gateway && Array.isArray(d.gateway.rows) ? d.gateway.rows : [];
    gw.forEach((r) => items.push({
      layer: 'gateway', label: 'Agent Gateway', t: Date.parse(r.ts) || 0, ms: r.latencyMs,
      what: `${r.method || ''} ${r.host}${r.path || ''}`, status: r.status, bad: (r.status || 0) >= 400,
      detail: [r.authz ? `authz ${r.authz}` : '', r.deniedBy ? `by ${r.deniedBy}` : '', r.contentCheck ? 'content check (Model Armor)' : ''].filter(Boolean).join(' · '),
    }));
    const bq = d.bigquery && Array.isArray(d.bigquery.rows) ? d.bigquery.rows : [];
    bq.forEach((r) => items.push({
      layer: 'bigquery', label: 'BigQuery', t: r.startMs || 0, ms: r.latencyMs,
      what: `job ${String(r.jobId || '').slice(0, 18)}… · ${r.table || 'query'}`, status: r.error ? 403 : 200, bad: !!r.error,
      detail: r.error ? `${r.error}: ${r.message || ''}` : `${r.state || ''} · as the agent's own identity`,
    }));
    const ag = d.agentLog && Array.isArray(d.agentLog.rows) ? d.agentLog.rows : [];
    const EV = { turn_start: 'turn start', llm_request: 'LLM request →', tool_result: 'tool result ←', llm_refused: 'LLM refused ←' };
    ag.forEach((r) => items.push({
      layer: 'agent', label: 'Agent', t: Date.parse(r.ts) || 0, ms: null,
      what: `${EV[r.event] || r.event}${r.tool ? ` ${r.tool}` : r.model ? ` ${r.model}` : ''}`, status: r.status || null,
      bad: r.ok === false || r.event === 'llm_refused',
      detail: [r.agent, r.target, r.decidedBy ? `decided by ${r.decidedBy}` : '', r.policy, r.idSource ? `id from ${r.idSource}` : ''].filter(Boolean).join(' · '),
    }));
    const cts = d.cloudTrace && Array.isArray(d.cloudTrace.rows) ? d.cloudTrace.rows : [];
    cts.forEach((r) => items.push({
      layer: 'cloudtrace', label: 'Cloud Trace', t: r.startMs || 0, ms: r.latencyMs,
      what: r.proxy ? `${String(r.proxy).replace('cymbal-ge-demo-', '')} · ${r.name || 'span'}` : `${r.service || ''} · ${r.name || 'span'}`,
      status: r.status, bad: (r.status || 0) >= 400,
      detail: r.proxy ? `Apigee span${Number.isFinite(r.policySpans) ? ` + ${r.policySpans} flow/policy spans` : ''}` : `${r.service || ''} span (OpenTelemetry)`,
    }));
    renderLayers(d, { agent: ag, gateway: gw, apigee: calls, bigquery: bq, cloudtrace: cts });
    const only = state.trc.layer;
    const shown = (only ? items.filter((i) => i.layer === only) : items).slice(); // copy: items is cleared below
    els.trcTimelineSub.textContent = only ? `${LAYERS[only].name} only · click the card again to show all layers` : 'all layers · live, a few seconds after the call';
    items.length = 0;
    shown.forEach((i) => items.push(i));
    items.sort((a, b) => a.t - b.t);
    const t0 = items.length ? items[0].t : 0;
    const span = Math.max(1, ...items.map((i) => (i.t - t0) + (i.ms || 0)));
    els.trcTimeline.replaceChildren(...items.map((i) => {
      const left = Math.min(98, ((i.t - t0) / span) * 100);
      const width = Math.max(1.5, Math.min(100 - left, ((i.ms || 0) / span) * 100));
      const bar = el('span', { class: `trc-tl-bar l-${i.layer}` });
      bar.style.left = `${left}%`;
      bar.style.width = `${width}%`;
      return el('li', { class: `trc-tl-row${i.bad ? ' bad' : ''}`, title: `+${Math.round(i.t - t0)} ms from the first entry` }, [
        el('span', { class: `trc-tl-layer l-${i.layer}`, text: i.label }),
        el('span', { class: 'trc-tl-what', text: i.what }),
        el('span', { class: 'trc-tl-status', text: i.status ? String(i.status) : '—' }),
        el('span', { class: 'trc-tl-detail', text: i.detail || '' }),
        el('span', { class: 'trc-tl-track' }, [bar]),
        el('span', { class: 'trc-tl-ms', text: Number.isFinite(i.ms) ? `${fmtInt(i.ms)} ms` : '' }),
      ]);
    }));
    const offline = !d.calls;
    const errs = [d.calls, d.agentLog, d.gateway, d.bigquery].filter((x) => x && x.status === 'error').map((x) => x.error);
    els.trcTimelineEmpty.hidden = items.length > 0;
    els.trcTimelineEmpty.textContent = offline ? 'Start the demo server to read the live logs.'
      : errs.length ? `Could not read the live logs: ${String(errs[0]).slice(0, 120)}`
        : 'Waiting for the first log entries (usually 5–15 seconds after the run)…';
    els.trcTimelineNote.textContent = items.length
      ? 'Every row was found by this id in that product\'s own logs. Agent rows are points in time; bars show how long Agent Gateway, Apigee, BigQuery and the Cloud Trace spans took.'
      : '';
  }

  /**
   * One row per call of the turn, one cell per layer: did the agent make it, did Agent Gateway let it out,
   * did it reach Apigee. A turn is several calls with the same id, and they do not all get equally far.
   * Rows come from the agent's own log (falls back to the web UI's record until the logs arrive); gateway
   * and Apigee entries are paired with them in order, by kind (LLM, MCP tool, bureau, external, BigQuery).
   */
  function buildJourney(d) {
    const list = (x) => (x && Array.isArray(x.rows) ? x.rows.slice() : []);
    const ag = list(d.agentLog), gw = list(d.gateway), ap = list(d.calls), bq = list(d.bigquery);
    const run = d.run;
    const partner = !!(run && run.persona === 'finpal');
    const gwKind = (r) => (/\/cymbal-ge-demo\//.test(r.path || '') ? (/\/llm\//.test(r.path) ? 'llm' : /\/mcp\/banking/.test(r.path) ? 'mcp' : /\/bureau/.test(r.path) ? 'bureau' : 'api')
      : /bigquery/.test(r.host || '') ? 'bigquery' : 'external');
    const apKind = (r) => { const p = String(r.proxy || ''); return /-llm$/.test(p) ? 'llm' : /-mcp-banking$/.test(p) ? 'mcp' : /-credit-bureau$/.test(p) ? 'bureau' : /-token$/.test(p) ? 'token' : 'api'; };
    const take = (arr, pred) => { const k = arr.findIndex(pred); return k < 0 ? null : arr.splice(k, 1)[0]; };
    const KIND = { 'apigee-mcp': 'mcp', 'apigee-bureau': 'bureau', 'credit-bureau': 'bureau', 'credit-bureau-direct': 'external', external: 'external', bigquery: 'bigquery', 'apigee-llm': 'llm', llm: 'llm' };
    const gwLive = d.gateway && d.gateway.status === 'live';
    const apLive = d.calls && d.calls.status === 'live';

    const gwCell = (g, kind) => {
      if (partner) return { kind: 'na', text: 'not in path (partner)' };
      if (!g) return gwLive ? { kind: 'na', text: 'no entry' } : { kind: 'wait', text: '⏳ waiting' };
      if (g.authz === 'DENIED') return { kind: 'bad', text: `✕ ${g.status || 403} denied`, title: g.deniedBy ? `Denied by ${g.deniedBy}` : '' };
      if ((g.status || 0) >= 400) return { kind: 'bad', text: `✕ ${g.status}${g.contentCheck ? ' content check' : ''}` };
      return { kind: 'ok', text: `✓ ${g.status || 200} allowed${g.contentCheck && kind !== 'llm' ? ' · checked' : ''}` };
    };
    const apCell = (a, kind, g, agentDecider) => {
      if (kind === 'external') return { kind: 'na', text: 'not an Apigee API' };
      if (kind === 'bigquery') return { kind: 'na', text: 'not an Apigee API' };
      if (a) return (a.status || 0) >= 400 ? { kind: 'bad', text: `✕ ${a.status} ${a.policy || 'refused'}` } : { kind: 'ok', text: `✓ ${a.status || 200}${a.policy ? ` ${a.policy}` : ''}` };
      if ((g && g.authz === 'DENIED') || (agentDecider === 'agent-gateway' && apLive)) return { kind: 'never', text: 'never reached Apigee' };
      return apLive ? { kind: 'na', text: 'no entry' } : { kind: 'wait', text: '⏳ waiting' };
    };

    const out = [];
    const tk = take(ap, (r) => apKind(r) === 'token');
    if (tk) {
      out.push({ what: 'Token mint', sub: 'web UI → Apigee, before the agent runs', agent: { kind: 'na', text: 'called by the web UI' },
        gateway: { kind: 'na', text: 'not in path' }, apigee: apCell(tk, 'token') });
    }
    const events = ag.filter((e) => e.event !== 'turn_start');
    if (events.length) {
      events.forEach((e) => {
        if (e.event === 'llm_refused') { // outcome of the previous LLM request
          const last = out.slice().reverse().find((r) => r.kindKey === 'llm');
          if (last) last.agent = { kind: 'bad', text: `✕ ${e.status || ''} refused by ${DECIDER_LABELS[e.decidedBy] || e.decidedBy || '?'}` };
          return;
        }
        const kind = e.event === 'llm_request' ? 'llm' : (KIND[e.target] || 'api');
        const g = take(gw, (r) => gwKind(r) === kind);
        if (kind === 'bigquery') while (gw.length && gwKind(gw[0]) === 'bigquery' && gw[0].method === 'GET') gw.shift(); // result polling
        const a = ['llm', 'mcp', 'bureau', 'api'].includes(kind) ? take(ap, (r) => apKind(r) === kind && (kind === 'llm' || !e.tool || r.tool === e.tool)) : null;
        const job = kind === 'bigquery' ? bq.shift() : null;
        const agent = e.event === 'llm_request' ? { kind: 'ok', text: 'sent' }
          : e.ok === false ? { kind: 'bad', text: `✕ ${e.status || ''} from ${DECIDER_LABELS[e.decidedBy] || e.decidedBy || 'backend'}` } : { kind: 'ok', text: `✓ ${e.status || 200}` };
        const row = { kindKey: kind, what: e.event === 'llm_request' ? 'LLM request' : (e.tool || 'tool'),
          sub: { llm: 'agent → Apigee LLM gateway → Gemini', mcp: 'agent → Apigee MCP · core banking', bureau: 'agent → Apigee → credit bureau', external: 'agent → external host', bigquery: 'agent → BigQuery (its own identity)' }[kind] || '',
          agent, gateway: gwCell(g, kind), apigee: apCell(a, kind, g, e.decidedBy) };
        if (kind === 'bigquery' && job) row.apigee = { kind: job.error ? 'bad' : 'ok', text: job.error ? `BigQuery: ✕ IAM ${job.error}` : 'BigQuery: ✓ IAM allowed', title: 'Decided by Google IAM, not Apigee' };
        out.push(row);
      });
    } else if (run && Array.isArray(run.steps)) { // logs not here yet: the web UI's own record of the tool calls
      run.steps.forEach((x) => {
        const kind = KIND[x.target] || 'api';
        const g = partner ? null : take(gw, (r) => gwKind(r) === kind);
        const a = ['llm', 'mcp', 'bureau', 'api'].includes(kind) ? take(ap, (r) => apKind(r) === kind && (!x.tool || r.tool === x.tool || x.tool === 'tools/list')) : null;
        out.push({ kindKey: kind, what: x.tool || 'tool', sub: x.targetLabel || '',
          agent: partner ? { kind: 'na', text: 'partner agent' } : x.ok ? { kind: 'ok', text: `✓ ${x.httpStatus || 200}` } : { kind: 'bad', text: `✕ ${x.httpStatus || ''} from ${DECIDER_LABELS[x.decidedBy] || x.decidedBy || 'backend'}` },
          gateway: gwCell(g, kind), apigee: apCell(a, kind, g, x.decidedBy) });
      });
    }
    return out;
  }

  function renderJourney(d, rows) {
    const cell = (c) => el('span', { class: `jr-cell jr-${c.kind}`, title: c.title || '', text: c.text });
    if (!rows.length) {
      els.trcJourneyBody.replaceChildren(el('tr', {}, [el('td', { colspan: '5', class: 'empty-cell',
        text: d.calls ? 'Waiting for the first log entries (usually 5–15 seconds after the run)…' : 'Start the demo server to read the live logs.' })]));
      els.trcSummary.hidden = true;
      return;
    }
    els.trcJourneyBody.replaceChildren(...rows.map((r, i) => el('tr', { class: (r.apigee.kind === 'never' || r.gateway.kind === 'bad' || r.apigee.kind === 'bad') ? 'jr-stopped' : '' }, [
      el('td', { class: 'mono', text: String(i + 1) }),
      el('td', { class: 'jr-call' }, [r.what, el('small', { text: r.sub || '' })]),
      el('td', {}, [cell(r.agent)]), el('td', {}, [cell(r.gateway)]), el('td', {}, [cell(r.apigee)]),
    ])));
    // Plain-language summary: the id is in Apigee for the calls that got there, and only for those.
    const reached = rows.filter((r) => ['ok', 'bad'].includes(r.apigee.kind) && !/^BigQuery/.test(r.apigee.text));
    const never = rows.filter((r) => r.apigee.kind === 'never');
    const refused = reached.filter((r) => r.apigee.kind === 'bad');
    const other = rows.filter((r) => r.apigee.kind === 'na' && r.gateway.kind !== 'na' && r.gateway.kind !== 'bad');
    const names = (l) => [...new Set(l.map((r) => r.what))].join(', ');
    const parts = [el('b', { text: `This turn made ${rows.length} calls, all carrying this id. ` }),
      `${reached.length} reached Apigee${refused.length ? ` (Apigee refused ${refused.length}: ${names(refused)})` : ''}. `];
    if (never.length) parts.push(el('b', { text: `${never.length} never reached Apigee` }), `: Agent Gateway stopped ${never.length === 1 ? 'it' : 'them'} first (${names(never)}), so the id is in the agent's and Agent Gateway's logs for ${never.length === 1 ? 'that call' : 'those calls'}, but not in Apigee. `);
    const gwBlockedNonApi = rows.filter((r) => r.apigee.kind === 'na' && r.gateway.kind === 'bad');
    if (gwBlockedNonApi.length) parts.push(el('b', { text: `Agent Gateway stopped ${gwBlockedNonApi.length}` }), ` that was never going to Apigee (${names(gwBlockedNonApi)}): it is in the agent's and Agent Gateway's logs only. `);
    if (other.length) parts.push(`${other.length} went to a destination that is not behind Apigee (${names(other)}).`);
    els.trcSummary.replaceChildren(...parts);
    els.trcSummary.hidden = false;
  }

  /** One card per layer: is this id in that product's own logs, how it is matched, and where to look yourself. */
  const LAYERS = {
    agent: { name: '🤖 Agent', prod: 'Agent Runtime · GE Agent Platform', unit: 'log line',
      how: ['The agent logs each step with the id (', 'stdout', ' → Cloud Logging).'] },
    gateway: { name: '🛂 Agent Gateway', prod: 'GE Agent Platform · egress', unit: 'request',
      how: ['Its request log keeps ', 'User-Agent', ', so the agent puts the id there too.'] },
    apigee: { name: '🔶 Apigee', prod: 'API gateway · MCP, LLM, bureau', unit: 'call',
      how: ['Header ', 'x-traceability-id', ' → live log + DataCapture.'] },
    bigquery: { name: '🗄 BigQuery', prod: 'Google Cloud data · agent\'s own IAM', unit: 'job',
      how: ['The agent labels each job ', 'traceability_id', '.'] },
    cloudtrace: { name: '📈 Cloud Trace', prod: 'Distributed trace · OpenTelemetry', unit: 'span',
      how: ['One W3C ', 'traceparent', ' per turn: agent, Model Armor and Apigee policy spans in one waterfall.'] },
  };

  function renderLayers(d, rows) {
    const src = { agent: d.agentLog, gateway: d.gateway, apigee: d.calls, bigquery: d.bigquery, cloudtrace: d.cloudTrace };
    const links = Object.assign({}, d.links || {});
    const ct = d.cloudTrace || {};
    const traces = Array.isArray(ct.traces) ? ct.traces : [];
    if (traces.length) {
      const main = traces.reduce((a, b) => ((b.spans || 0) > (a.spans || 0) ? b : a)); // the agent's turn, not the token mint
      links.cloudtrace = { query: main.traceId, url: main.url };
    }
    const cards = Object.keys(LAYERS).filter((k) => !(k === 'bigquery' && (!src[k] || src[k].status === 'n/a'))).map((k) => {
      const L = LAYERS[k];
      const data = src[k];
      const list = rows[k] || [];
      const st = !data ? 'na' : data.status;
      const bad = k === 'agent' ? list.filter((r) => r.ok === false || r.event === 'llm_refused').length
        : k === 'bigquery' ? list.filter((r) => r.error).length : list.filter((r) => (r.status || 0) >= 400).length;
      const [cls, txt] = st === 'live' ? ['ok', '✓ found by id'] : st === 'pending' ? ['wait', '⏳ waiting'] : st === 'error' ? ['err', '⚠ error']
        : ['na', st === 'n/a' ? 'not in path' : 'offline'];
      const svc = {};
      traces.forEach((t) => Object.entries(t.services || {}).forEach(([n, c]) => { svc[n] = (svc[n] || 0) + c; }));
      const count = k === 'cloudtrace'
        ? el('span', { class: 'trc-layer-count', title: Object.entries(svc).map(([n, c]) => `${n}: ${c} spans`).join(' · ') }, [traces.length
          ? `${fmtInt(traces.reduce((n, t) => n + (t.spans || 0), 0))} spans · ${traces.length} trace${traces.length === 1 ? '' : 's'}`
          : '0 spans'])
        : el('span', { class: 'trc-layer-count' }, [`${list.length} ${L.unit}${list.length === 1 ? '' : 's'}`]);
      if (bad) count.append(' · ', el('span', { class: 'bad', text: `${bad} ${k === 'apigee' || k === 'gateway' ? 'refused' : k === 'bigquery' ? 'denied' : 'failed'}` }));
      const actions = el('span', { class: 'trc-layer-actions' });
      const link = links[k];
      if (link && link.query) {
        const cp = el('span', { class: 'trc-layer-btn', role: 'button', tabindex: '0', title: link.query, text: k === 'cloudtrace' ? '📋 Copy trace id' : '📋 Copy query' });
        cp.addEventListener('click', (e) => { e.stopPropagation(); copyText(link.query, cp); });
        actions.append(cp);
      }
      if (link && link.url && /^https:\/\/console\.cloud\.google\.com\//.test(link.url)) {
        const a = el('a', { class: 'trc-layer-btn', href: link.url, target: '_blank', rel: 'noopener noreferrer',
          id: k === 'cloudtrace' ? 'trcCloudTraceLink' : undefined,
          title: k === 'cloudtrace' ? 'Open this turn\'s waterfall in Cloud Trace' : 'Open this query in Logs Explorer',
          text: k === 'cloudtrace' ? 'Cloud Trace ↗' : 'Logs Explorer ↗' });
        a.addEventListener('click', (e) => e.stopPropagation());
        actions.append(a);
      }
      const card = el('div', { role: 'button', tabindex: '0', class: `trc-layer${state.trc.layer === k ? ' active' : ''}${st === 'n/a' ? ' off' : ''}`,
        id: `trcLayer-${k}`, 'data-layer': k, 'aria-pressed': String(state.trc.layer === k), title: (data && data.why) || `Show only ${L.name} rows in the timeline` }, [
        el('span', { class: 'trc-layer-top' }, [el('span', { class: 'trc-layer-name', text: L.name }), el('span', { class: `trc-layer-state ${cls}`, text: txt })]),
        el('span', { class: 'trc-layer-prod', text: L.prod }),
        count,
        el('span', { class: 'trc-layer-how' }, (data && data.why) ? [data.why]
          : (k === 'cloudtrace' && Object.keys(svc).length) ? [Object.entries(svc).map(([n, c]) => `${n} ${c}`).join(' · '), ' spans, one waterfall per ', el('code', { text: 'traceparent' })]
            : [L.how[0], el('code', { text: L.how[1] }), L.how[2]]),
        actions,
      ]);
      const pick = () => {
        state.trc.layer = state.trc.layer === k ? null : k;
        if (state.trc.last) renderTimeline(state.trc.last);
        window.dispatchEvent(new CustomEvent('demo:tracelayer', { detail: { layer: state.trc.layer } }));
      };
      card.addEventListener('click', pick);
      card.addEventListener('keydown', (e) => { if (e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(); } });
      return card;
    });
    els.trcLayers.replaceChildren(...cards);
  }

  /** Conversation view: every turn that carried one x-traceability-session-id. */
  async function showSession(sid) {
    if (!SES_RE.test(String(sid || ''))) return;
    if (!isAdminOpen()) openTraceDrawer(null); else setAuditView('trace');
    els.trcSession.hidden = false;
    els.trcSessionId.textContent = sid;
    let d = null;
    if (!state.mock) {
      try {
        const { res, body } = await fetchJson(`/api/trace/session/${encodeURIComponent(sid)}`);
        if (res.ok && body) d = body;
      } catch { d = null; }
    }
    const turns = d && Array.isArray(d.turns) ? d.turns : [];
    const tot = (d && d.totals) || {};
    els.sesKpiTurns.textContent = d ? fmtInt(tot.turns) : '--';
    els.sesKpiCalls.textContent = d ? fmtInt(tot.apigeeCalls) : '--';
    els.sesKpiBlocked.textContent = d ? fmtInt(tot.blockedByApigee) : '--';
    els.sesKpiBlocked.className = `metric-val ${tot.blockedByApigee ? 'bad' : ''}`;
    els.sesKpiTokens.textContent = d && tot.tokens ? fmtInt(tot.tokens) : '--';
    els.sesKpiCost.textContent = d ? fmtCost(tot.costMicro) : '--';
    if (!turns.length) {
      els.trcSessionBody.replaceChildren(el('tr', {}, [el('td', { colspan: '8', class: 'empty-cell',
        text: d ? 'No turns found for this conversation yet.' : 'Could not load this conversation.' })]));
    } else {
      els.trcSessionBody.replaceChildren(...turns.map((t, i) => {
        const tr = el('tr', { tabindex: '0' }, [
          el('td', { class: 'mono', text: String(i + 1) }),
          el('td', { class: 'mono', text: t.id }),
          el('td', { text: t.ts ? fmtTs(t.ts) : '—' }),
          el('td', { class: t.verdict === 'allowed' ? 'trc-good' : (t.verdict ? 'trc-bad' : ''), text: t.verdict ? `${t.verdict}${t.decidedBy && t.verdict !== 'allowed' ? ` · ${DECIDER_LABELS[t.decidedBy] || t.decidedBy}` : ''}` : '—' }),
          el('td', { class: 'mono', text: t.apigeeCalls === null || t.apigeeCalls === undefined ? '…' : fmtInt(t.apigeeCalls) }),
          el('td', { class: `mono ${t.blockedByApigee ? 'trc-bad' : ''}`, text: t.blockedByApigee ? fmtInt(t.blockedByApigee) : '—' }),
          el('td', { class: 'mono', text: t.tokens ? fmtInt(t.tokens) : '—' }),
          el('td', { class: 'mono', text: fmtCost(t.costMicro) }),
        ]);
        const go = () => showTrace(t.id);
        tr.addEventListener('click', go);
        tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        return tr;
      }));
    }
    els.trcSession.scrollIntoView({ block: 'nearest' });
  }

  function renderTraceDetail(d) {
    const run = d.run;
    const ap = d.apigee || { status: 'error', rows: [] };
    const rows = Array.isArray(ap.rows) ? ap.rows : [];
    const calls = d.calls && Array.isArray(d.calls.rows) ? d.calls.rows : [];
    const live = calls.length > 0;
    const STATUS = {
      confirmed: ['trc-status-confirmed', `✓ Confirmed in Apigee Analytics${ap.mock ? ' (mock)' : ''}`],
      pending: live
        ? ['trc-status-live', `✓ Logged by Apigee (live, ${calls.length} call${calls.length === 1 ? '' : 's'}) · Analytics still catching up`]
        : ['trc-status-pending', '⏳ Waiting for Apigee (live log in seconds, Analytics in 2–10 min)'],
      error: ['trc-status-error', `⚠ Apigee Analytics: ${String(ap.error || 'error').slice(0, 80)}`],
      offline: ['trc-status-pending', 'Offline preview: no Apigee Analytics'],
    };
    const [cls, txt] = STATUS[ap.status] || STATUS.error;
    els.trcStatus.className = `trc-status ${cls}`;
    els.trcStatus.textContent = txt;

    const meta = [];
    const add = (k, v) => { if (v) meta.push(el('span', {}, [`${k}: `, el('b', { text: String(v) })])); };
    if (run) {
      const s = state.scenarios.find((x) => x.id === run.scenarioId);
      add('Scenario', s ? s.label : run.scenarioId);
      add('User', PERSONA_LABELS[run.persona] || run.persona);
      add('Agent', run.persona === 'finpal' ? 'FinPal (partner)' : (AGENT_LABELS[run.agent] || run.agent));
      add('Verdict', `${run.verdict}${run.decidedBy ? ` · ${DECIDER_LABELS[run.decidedBy] || run.decidedBy}` : ''}`);
      add('When', fmtTs(run.ts));
      add('Source', run.mode === 'playground' ? 'Agent Playground turn' : 'Scenario run');
    } else {
      add('Source', 'another client (no local run record)');
    }
    if (d.session && SES_RE.test(d.session)) {
      const b = el('button', { type: 'button', class: 'trc-ses-link', title: 'Show every turn of this conversation', text: d.session });
      b.addEventListener('click', () => showSession(d.session));
      meta.push(el('span', {}, ['Conversation: ', b]));
    }
    els.trcMeta.replaceChildren(...meta);

    // Totals come from the live call log when it is there (exact per call), else from Apigee Analytics.
    const tot = d.totals || (rows.length ? {
      apigeeCalls: rows.reduce((a, r) => a + (r.calls || 0), 0),
      blockedByApigee: rows.filter((r) => r.status >= 400 && r.decidedBy === 'apigee').reduce((a, r) => a + (r.calls || 0), 0),
      tokens: rows.reduce((a, r) => a + (r.tokens || 0), 0), costMicro: 0,
    } : null);
    els.trcKpiTools.textContent = run ? fmtInt(run.steps.filter((x) => x.tool !== 'llm').length) : '--';
    els.trcKpiApigee.textContent = tot ? fmtInt(tot.apigeeCalls) : (ap.status === 'pending' ? '…' : '--');
    els.trcKpiBlocked.textContent = tot ? fmtInt(tot.blockedByApigee) : '--';
    els.trcKpiBlocked.className = `metric-val ${tot && tot.blockedByApigee ? 'bad' : ''}`;
    const stoppedGw = buildJourney(d).filter((r) => r.apigee.kind === 'never' || r.gateway.kind === 'bad').length;
    els.trcKpiGw.textContent = (d.agentLog || run) ? fmtInt(stoppedGw) : '--';
    els.trcKpiGw.className = `metric-val ${stoppedGw ? 'bad' : ''}`;
    els.trcKpiTokens.textContent = tot && tot.tokens ? fmtInt(tot.tokens) : (run && run.tokens ? `${fmtInt(run.tokens)}*` : '--');
    els.trcKpiCost.textContent = tot && tot.costMicro ? fmtCost(tot.costMicro) : '--';
    renderTimeline(d);

    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    const journey = buildJourney(d);
    renderJourney(d, journey);

    if (!rows.length) {
      const msg = ap.status === 'pending' ? 'Not in Apigee Analytics yet. Rows appear here a few minutes after the run.'
        : ap.status === 'offline' ? 'Start the demo server to query Apigee Analytics.'
          : ap.status === 'confirmed' ? 'No Apigee traffic for this id.' : 'Apigee Analytics could not be queried.';
      els.trcApigeeBody.replaceChildren(el('tr', {}, [el('td', { colspan: '9', class: 'empty-cell', text: msg })]));
    } else {
      const order = { 'cymbal-ge-demo-token': 0, 'cymbal-ge-demo-llm': 1, 'cymbal-ge-demo-mcp-banking': 2, 'cymbal-ge-demo-credit-bureau': 3 };
      const sorted = rows.slice().sort((a, b) => (order[a.apiproxy] ?? 9) - (order[b.apiproxy] ?? 9) || (a.status || 0) - (b.status || 0));
      els.trcApigeeBody.replaceChildren(...sorted.map((r) => el('tr', { class: r.apiproxy === 'cymbal-ge-demo-llm' ? 'trc-row-llm' : '' }, [
        el('td', { class: 'mono', text: String(r.apiproxy || '').replace('cymbal-ge-demo-', '') }),
        el('td', { class: 'mono', text: r.tool || '—' }),
        el('td', { class: `mono ${r.status >= 400 ? 'trc-bad' : 'trc-good'}`, text: r.status ? String(r.status) : '—' }),
        el('td', { text: r.decidedBy ? (DECIDER_LABELS[r.decidedBy] || r.decidedBy) : '—' }),
        el('td', { class: 'mono', text: r.policy || '—' }),
        el('td', { class: 'mono', text: `${r.endUser || '—'} → ${r.agent || '—'}` }),
        el('td', { class: 'mono', text: fmtInt(r.calls) }),
        el('td', { class: 'mono', text: Number.isFinite(r.avgMs) ? fmtInt(r.avgMs) : '—' }),
        el('td', { class: 'mono', text: r.tokens ? fmtInt(r.tokens) : '—' }),
      ])));
    }
    const gwStopped = journey.filter((r) => r.apigee.kind === 'never').length;
    els.trcHint.replaceChildren(
      document.createTextNode(gwStopped ? `${gwStopped} call(s) never reached Apigee: Agent Gateway stopped them, so they are in Agent Gateway logs, not Apigee Analytics. ` : ''),
      document.createTextNode('Same data in the Apigee console: Analytics → Custom reports → '),
      el('code', { text: 'Cymbal GE Demo - Traceability' }),
      document.createTextNode(' with filter '),
      el('code', { text: `dc_traceability_id eq '${d.id}'` }),
      document.createTextNode('.'));
  }

  function initTraceability() {
    els.trcSessionClose.addEventListener('click', () => { els.trcSession.hidden = true; });
    els.auditViewLedger.addEventListener('click', () => setAuditView('ledger'));
    els.auditViewTrace.addEventListener('click', () => setAuditView('trace'));
    els.trcShowBtn.addEventListener('click', () => showTrace(els.trcFilter.value));
    els.trcFilter.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); showTrace(els.trcFilter.value); } });
    els.trcFilter.addEventListener('change', () => { if (TRC_RE.test(els.trcFilter.value.trim())) showTrace(els.trcFilter.value); });
    els.trcRefreshBtn.addEventListener('click', () => { loadTraceRuns(); if (state.trc.selected) showTrace(state.trc.selected); });
    els.trcCopyBtn.addEventListener('click', (e) => copyText(state.trc.selected, e.currentTarget));
    els.trcChipOpen.addEventListener('click', () => { if (state.trc.chip) openTraceDrawer(state.trc.chip); });
    document.querySelectorAll('.trc-chip-filter').forEach((b) => b.addEventListener('click', () => {
      state.trc.filter = b.dataset.filter;
      document.querySelectorAll('.trc-chip-filter').forEach((x) => { const on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', String(on)); });
      renderTraceList();
    }));
  }

  // ---------------------------------------------------------------- theme toggle
  function setTheme(t) {
    const applied = applyTheme(t);
    store.set('theme', applied);
    window.dispatchEvent(new CustomEvent('demo:themechange', { detail: { theme: applied } }));
  }

  // ---------------------------------------------------------------- init
  function init() {
    Object.assign(els, {
      brandTitle: $('brandTitle'), gatewayDot: $('gatewayDot'), gatewayText: $('gatewayText'),
      scenarioList: $('scenarioList'), prompt: $('promptInput'), charCount: $('charCount'), scenarioExpect: $('scenarioExpect'),
      runBtn: $('runBtn'), runSpinner: $('runSpinner'), endpointPath: $('endpointPath'),
      statusPill: $('statusPill'), latency: $('latencyValue'),
      metricHttp: $('metricHttp'), metricDecider: $('metricDecider'), metricTools: $('metricTools'), metricTotal: $('metricTotal'),
      personaChip: $('personaChip'), runBtnLabel: $('runBtnLabel'), traceLanes: $('traceLanes'), stepList: $('stepList'),
      laneAgentName: $('laneAgentName'), laneAgentSub: $('laneAgentSub'),
      banner: $('verdictBanner'), bannerIcon: $('verdictIcon'), bannerTitle: $('verdictTitle'), bannerDesc: $('verdictDesc'),
      responseBody: $('responseBody'), rawResponse: $('rawResponse'), rawReqHeaders: $('rawReqHeaders'), rawResHeaders: $('rawResHeaders'),
      reqHeaderCount: $('reqHeaderCount'), resHeaderCount: $('resHeaderCount'),
      footerHost: $('footerHost'), footerBasepath: $('footerBasepath'),
      archModal: $('archModal'), drawer: $('adminDrawer'), drawerBackdrop: $('adminDrawerBackdrop'), adminTab: $('adminTab'),
      auditSearch: $('auditSearch'), toasts: $('toastContainer'),
      tabTrace: $('tabTrace'), tabPlayground: $('tabPlayground'), tracePane: $('tracePane'), playgroundPane: $('playgroundPane'),
      traceabilityPane: $('traceabilityPane'), auditViewLedger: $('auditViewLedger'), auditViewTrace: $('auditViewTrace'),
      auditLedgerView: $('auditLedgerView'),
      trcChipRow: $('trcChipRow'), trcChipId: $('trcChipId'), trcChipOpen: $('trcChipOpen'),
      trcFilter: $('trcFilter'), trcIdList: $('trcIdList'), trcShowBtn: $('trcShowBtn'), trcRefreshBtn: $('trcRefreshBtn'),
      trcSourceNote: $('trcSourceNote'), trcDetail: $('trcDetail'), trcDetailId: $('trcDetailId'), trcCopyBtn: $('trcCopyBtn'),
      trcStatus: $('trcStatus'), trcMeta: $('trcMeta'), trcKpiTools: $('trcKpiTools'), trcKpiApigee: $('trcKpiApigee'),
      trcKpiBlocked: $('trcKpiBlocked'), trcKpiTokens: $('trcKpiTokens'),
      trcApigeeBody: $('trcApigeeBody'), trcHint: $('trcHint'),
      trcCount: $('trcCount'), trcListBody: $('trcListBody'),
      trcJourneyBody: $('trcJourneyBody'), trcSummary: $('trcSummary'), trcKpiGw: $('trcKpiGw'),
      trcLayers: $('trcLayers'), trcTimelineSub: $('trcTimelineSub'),
      trcKpiCost: $('trcKpiCost'), trcTimeline: $('trcTimeline'), trcTimelineEmpty: $('trcTimelineEmpty'), trcTimelineNote: $('trcTimelineNote'),
      trcSession: $('trcSession'), trcSessionId: $('trcSessionId'), trcSessionBody: $('trcSessionBody'), trcSessionClose: $('trcSessionClose'),
      sesKpiTurns: $('sesKpiTurns'), sesKpiCalls: $('sesKpiCalls'), sesKpiBlocked: $('sesKpiBlocked'), sesKpiTokens: $('sesKpiTokens'), sesKpiCost: $('sesKpiCost'),
      trcInput: $('trcInput'), trcInputHint: $('trcInputHint'), trcRegenBtn: $('trcRegenBtn'),
      pgTrcInput: $('pgTrcInput'), pgTrcRegenBtn: $('pgTrcRegenBtn'),
      pgPersonaAlice: $('pgPersonaAlice'), pgPersonaBob: $('pgPersonaBob'),
      pgAgentRm: $('pgAgentRm'), pgAgentInsights: $('pgAgentInsights'), pgDelegation: $('pgDelegation'),
      identityBox: $('identityBox'),
      pgSessionBadge: $('pgSessionBadge'), pgTokenBadge: $('pgTokenBadge'),
      pgResetBtn: $('pgResetBtn'), pgEventsBtn: $('pgEventsBtn'), pgEventCount: $('pgEventCount'),
      pgRawPanel: $('pgRawPanel'), pgRawPre: $('pgRawPre'), pgCloseRawBtn: $('pgCloseRawBtn'),
      pgChatList: $('pgChatList'), pgInput: $('pgInput'), pgSendBtn: $('pgSendBtn'), pgSpinner: $('pgSpinner'), pgSendLabel: $('pgSendLabel'),
    });

    applyTheme(document.documentElement.getAttribute('data-theme')); // sync icons now that they exist
    $('themeToggleBtn').addEventListener('click', () => setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));

    els.tabTrace.addEventListener('click', () => setMode('trace'));
    els.tabPlayground.addEventListener('click', () => setMode('playground'));
    els.pgPersonaAlice.addEventListener('click', () => setPgPersona('rm-alice'));
    els.pgPersonaBob.addEventListener('click', () => setPgPersona('teller-bob'));
    els.pgAgentRm.addEventListener('click', () => setPgAgent('rm'));
    els.pgAgentInsights.addEventListener('click', () => setPgAgent('insights'));
    els.pgResetBtn.addEventListener('click', resetPgSession);
    els.pgEventsBtn.addEventListener('click', () => togglePgRaw());
    els.pgCloseRawBtn.addEventListener('click', () => togglePgRaw(false));
    els.pgSendBtn.addEventListener('click', () => sendPlayground());
    els.pgInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPlayground();
      }
    });

    const tourBtn = $('headerTourBtn');
    if (tourBtn) tourBtn.addEventListener('click', () => setMode('trace'));

    const onPrimaryRun = () => {
      if (state.mode === 'playground' && state.persona !== 'finpal') {
        const p = els.pgInput.value.trim() || els.prompt.value.trim();
        sendPlayground(p, state.selected || 'playground');
      } else {
        setMode('trace');
        run();
      }
    };

    els.prompt.addEventListener('input', updateCharCount);
    els.prompt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onPrimaryRun(); } });
    els.runBtn.addEventListener('click', onPrimaryRun);
    $('clearBtn').addEventListener('click', () => {
      els.prompt.value = ''; state.selected = null; renderScenarioExpect(null); state.persona = 'rm-alice'; setPersona('rm-alice');
      updateCharCount(); renderScenarios(); resetResult();
      refreshTrcField(els.trcInput, true);
    });

    $('btnOpenAdmin').addEventListener('click', openAdmin);
    els.adminTab.addEventListener('click', openAdmin);
    $('btnCloseAdmin').addEventListener('click', closeAdmin);
    els.drawerBackdrop.addEventListener('click', closeAdmin);
    $('btnRefreshAdmin').addEventListener('click', refreshLogs);
    els.auditSearch.addEventListener('input', renderLogs);

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (xpOpen) { e.preventDefault(); closeExplainer(); } else if (isArchOpen()) { e.preventDefault(); closeArch(); } else if (isAdminOpen()) { e.preventDefault(); closeAdmin(); } else if (state.pg.rawOpen) { e.preventDefault(); togglePgRaw(false); }
    });

    initSplitter();
    initTraceability();
    initTrcFields();
    initArch();
    initExplainers();
    renderScenarios();
    setMode(state.mode);
    if (params.get('tab') === 'traceability' || (state.trc.selected && TRC_RE.test(state.trc.selected))) openTraceDrawer(state.trc.selected);
    if (state.mock) setGateway('warn', 'Mock mode');

    window.demoApp = {
      slug: SLUG,
      loadScenario: (id) => { setMode('trace'); return loadScenario(id); },
      run: () => { setMode('trace'); return run(); },
      setMode,
      showTrace: (id) => openTraceDrawer(id),
      showSession,
      setTraceLayer: (k) => { state.trc.layer = LAYERS[k] ? k : null; if (state.trc.last) renderTimeline(state.trc.last); },
      setAuditView,
      nextTraceabilityId: () => trcFieldValue(els.trcInput),
      setNextTraceabilityId: (id) => { els.trcInput.value = String(id || ''); els.trcInput.dataset.custom = '1'; updateTrcField(els.trcInput); },
      lastTraceabilityId: () => (state.lastResult && state.lastResult.traceabilityId) || state.trc.chip || null,
      traceDetail: () => state.trc.last,
      isRunning: () => state.running || state.pg.running,
      scenarios: () => state.scenarios.slice(),
      selectedScenario: () => state.selected,
      lastResult: () => state.lastResult,
      isMock: () => state.mock,
      openAdmin, closeAdmin, isAdminOpen,
      openArch, closeArch, isArchOpen,
      openExplainer, closeExplainer,
      isOverlayOpen: () => isArchOpen() || isAdminOpen() || !!xpOpen,
      toast, setTheme,
    };
    window.dispatchEvent(new CustomEvent('demo:ready', { detail: { slug: SLUG } }));
    loadConfig();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
