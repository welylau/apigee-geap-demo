/*
 * TRACE: pure helpers for the cymbal-ge-demo-traceability shared flow (no Apigee context access here,
 * so apigee/tests/run-tests.js can require() it directly).
 *
 * Contract (docs/DESIGN.md "Traceability"):
 *   - Callers send   x-traceability-id: "trc-" + 6-40 chars of [a-z0-9-] (starts/ends with a letter or digit)
 *     e.g. trc-20261207-7kq2m9x4ab (auto-generated)   trc-acme-q4-demo-01 (typed by a user)
 *          trc-20261207-7kq2m9x4ab-p (auto-generated for the FinPal partner)
 *   - Missing  -> Apigee mints trc-<yyyymmdd>-<10>-g, source "gateway"
 *   - Invalid  -> Apigee mints a new one,             source "invalid" (the raw value is never stored:
 *                 no header injection into analytics, bounded cardinality)
 */
var TRACE = (function () {
  var ID_RE = /^trc-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$/;
  var MAX_LEN = 44;
  // Optional second id that groups the turns of one conversation: x-traceability-session-id: ses-...
  var SESSION_RE = /^ses-[a-z0-9][a-z0-9-]{4,38}[a-z0-9]$/;
  var ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var MAX_LABEL = 64;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function yyyymmdd(ms) {
    var d = new Date(Number(ms) || Date.now());
    return String(d.getUTCFullYear()) + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  }

  function randomChars(n, rnd) {
    var r = typeof rnd === 'function' ? rnd : Math.random;
    var s = '';
    for (var i = 0; i < n; i++) s += ALPHABET.charAt(Math.floor(r() * ALPHABET.length) % ALPHABET.length);
    return s;
  }

  function mint(nowMs, rnd) {
    return 'trc-' + yyyymmdd(nowMs) + '-' + randomChars(10, rnd) + '-g';
  }

  /** raw header value -> {id, source: client|gateway|invalid} */
  function normalize(raw, nowMs, rnd) {
    var v = raw === null || raw === undefined ? '' : String(raw).trim();
    if (v === '') return { id: mint(nowMs, rnd), source: 'gateway' };
    if (v.length <= MAX_LEN && ID_RE.test(v)) return { id: v, source: 'client' };
    return { id: mint(nowMs, rnd), source: 'invalid' };
  }

  /** Valid session id or '' (never minted: a call without a session simply has none). */
  function session(raw) {
    var v = raw === null || raw === undefined ? '' : String(raw).trim();
    return v.length <= MAX_LEN && SESSION_RE.test(v) ? v : '';
  }

  /** One structured log line per call (Cloud Logging, near real time). Empty values are dropped. */
  function logLine(o) {
    var out = {};
    for (var k in o) {
      if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== null && o[k] !== undefined && o[k] !== '') out[k] = o[k];
    }
    return JSON.stringify(out);
  }

  /** W3C traceparent -> 32-hex trace id ('' when absent or malformed). Links the log line to Cloud Trace. */
  function traceIdOf(tp) {
    var m = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(String(tp || '').trim());
    return m && !/^0+$/.test(m[1]) ? m[1] : '';
  }

  function int(v) {
    var n = parseInt(v, 10);
    return isFinite(n) && n >= 0 ? n : null;
  }

  /** Safe short label for analytics dimensions: [A-Za-z0-9_.:@/-], max 64 chars, '' when empty. */
  function label(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[^A-Za-z0-9_.:@\/-]/g, '_').substring(0, MAX_LABEL);
  }

  /** Agent actor from the RFC 8693 act claim (JSON string or object) or the calling app. */
  function actor(actClaim, cymbalActor, appName) {
    if (cymbalActor) return label(cymbalActor);
    if (actClaim) {
      var a = actClaim;
      if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = null; } }
      if (a && typeof a === 'object' && (a.agent || a.sub)) return label(a.agent || a.sub);
    }
    return label(appName);
  }

  /** What the call did: MCP tool name, llm:<model>, or a fixed operation. */
  function operation(o) {
    if (o.mcpTool) return label(o.mcpTool);
    if (o.bureauTool) return label(o.bureauTool);
    if (o.model) return label('llm:' + o.model);
    if (o.method) return label(o.method);
    if (o.proxy === 'cymbal-ge-demo-token') return 'token:mint';
    return '';
  }

  function tokens(v) {
    var n = parseInt(v, 10);
    return isFinite(n) && n >= 0 ? String(n) : null;
  }

  return { ID_RE: ID_RE, SESSION_RE: SESSION_RE, session: session, logLine: logLine, int: int, traceIdOf: traceIdOf, normalize: normalize, mint: mint, label: label, actor: actor, operation: operation,
           tokens: tokens, yyyymmdd: yyyymmdd };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = TRACE;
