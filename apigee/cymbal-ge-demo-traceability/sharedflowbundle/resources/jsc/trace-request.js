/*
 * JS-Trace-Request (first step of every cymbal-ge-demo proxy's request PreFlow, via FC-Trace-Request).
 * Validates x-traceability-id, mints one when missing/invalid, and forwards the normalized value to the
 * target (credit bureau / Vertex) so downstream logs can correlate on the same id.
 * Sets: trace.id, trace.source, request.header.x-traceability-id, trace.session (optional x-traceability-session-id)
 */
(function () {
  if (context.getVariable('trace.id')) return; // already normalized in this transaction
  var n = TRACE.normalize(context.getVariable('request.header.x-traceability-id'),
    context.getVariable('system.timestamp'));
  context.setVariable('trace.id', n.id);
  context.setVariable('trace.source', n.source);
  context.setVariable('request.header.x-traceability-id', n.id);
  var ses = TRACE.session(context.getVariable('request.header.x-traceability-session-id'));
  if (ses) context.setVariable('trace.session', ses);
  else context.removeVariable('request.header.x-traceability-session-id'); // invalid values are not forwarded
})();
