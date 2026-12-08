/*
 * JS-Trace-Response (response PostFlow AND DefaultFaultRules, via FC-Trace-Response).
 * Echoes x-traceability-id and prepares the trace.dc.* variables for DC-Traceability. Runs the capture at
 * most once per transaction (a target fault can reach both the target and the proxy fault rules).
 * The decision is read from the x-cymbal-decided-by / x-cymbal-policy response headers that every
 * cymbal-ge-demo response already carries (success, Apigee rejection, or bureau pass-through).
 * Never reads or changes the response body (the credit bureau body must stay untouched for Model Armor).
 */
(function () {
  var id = context.getVariable('trace.id');
  if (!id) { // request phase did not run (fault before the first step): mint now
    var n = TRACE.normalize(context.getVariable('request.header.x-traceability-id'),
      context.getVariable('system.timestamp'));
    id = n.id;
    context.setVariable('trace.id', id);
    context.setVariable('trace.source', n.source);
  }
  // message.* = the message being returned: the response in PostFlow, the error message in a fault rule
  // (verified in a debug session: response.header.* set inside a DefaultFaultRule is not sent back).
  context.setVariable('message.header.x-traceability-id', id);
  context.setVariable('response.header.x-traceability-id', id);
  if (context.getVariable('trace.captured') === 'true') {
    context.setVariable('trace.capture_now', 'false');
    return;
  }
  context.setVariable('trace.captured', 'true');
  context.setVariable('trace.capture_now', 'true');

  // Empty values stay unset so analytics shows "(not set)" instead of an empty string.
  function put(name, v) { if (v !== null && v !== undefined && v !== '') context.setVariable(name, v); }
  var J = 'jwt.JWT-Verify-UserToken.decoded.claim.';
  // Fault rules build the error message in message.* (response.* is unset there; seen in a debug session).
  function first(names) {
    for (var i = 0; i < names.length; i++) {
      var v = context.getVariable(names[i]);
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return null;
  }
  var decided = first(['message.header.x-cymbal-decided-by', 'response.header.x-cymbal-decided-by', 'error.header.x-cymbal-decided-by']);
  var status = Number(first(['message.status.code', 'response.status.code', 'error.status.code'])) || 0;
  put('trace.dc.decided_by', TRACE.label(decided || (status >= 400 ? 'apigee' : 'allowed')));
  put('trace.dc.policy', TRACE.label(first(['message.header.x-cymbal-policy', 'response.header.x-cymbal-policy',
    'error.header.x-cymbal-policy']) || ''));
  put('trace.dc.tool', TRACE.operation({
    mcpTool: context.getVariable('mcp.tool'),
    bureauTool: context.getVariable('bureau.tool'),
    model: context.getVariable('ai.upstream_model'),
    method: context.getVariable('mcp.method') || context.getVariable('bureau.method'),
    proxy: context.getVariable('apiproxy.name')
  }));
  put('trace.dc.end_user', TRACE.label(context.getVariable('mcp.user_sub') ||
    context.getVariable(J + 'sub') || context.getVariable('cymbal.sub') || ''));
  put('trace.dc.agent', TRACE.actor(context.getVariable(J + 'act'), context.getVariable('cymbal.actor'),
    context.getVariable('verifyapikey.VA-VerifyKey.app.name')));
  var t = TRACE.tokens(context.getVariable('ai.usage.total'));
  put('trace.dc.tokens', t);
  var ses = context.getVariable('trace.session');
  put('trace.dc.session', ses);
  var cost = TRACE.int(context.getVariable('ai.cost_micro'));
  if (cost !== null) put('trace.dc.cost_micro', String(cost));

  // One log line per call for the proxy's PostClientFlow MessageLogging (ML-Trace-Log): Cloud Logging shows
  // the call within seconds, in order, while Apigee Analytics is still catching up.
  var start = Number(context.getVariable('client.received.start.timestamp')) || 0;
  var now = Number(context.getVariable('system.timestamp')) || 0;
  context.setVariable('trace.log_json', TRACE.logLine({
    traceability_id: id,
    session_id: ses,
    source: context.getVariable('trace.source'),
    proxy: context.getVariable('apiproxy.name'),
    tool: context.getVariable('trace.dc.tool'),
    status: status,
    decided_by: context.getVariable('trace.dc.decided_by'),
    policy: context.getVariable('trace.dc.policy'),
    end_user: context.getVariable('trace.dc.end_user'),
    agent: context.getVariable('trace.dc.agent'),
    model: context.getVariable('ai.upstream_model'),
    tokens: TRACE.int(t),
    prompt_tokens: TRACE.int(context.getVariable('ai.usage.prompt')),
    output_tokens: TRACE.int(context.getVariable('ai.usage.output')),
    thinking_tokens: TRACE.int(context.getVariable('ai.usage.thinking')),
    cost_micro_usd: cost,
    start_ms: start || null,
    latency_ms: start && now >= start ? now - start : null,
    message_id: context.getVariable('messageid'),
    cloud_trace_id: TRACE.traceIdOf(context.getVariable('request.header.traceparent'))
  }));
})();
