// Deliberately omits HttpResponseStream.from(): RIE then emits no prelude, which is the case under
// test.

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  responseStream.setContentType('text/event-stream');
  responseStream.write(`data: ${JSON.stringify({ hello: 'world' })}\n\n`);
  responseStream.write(`data: ${JSON.stringify({ count: 2 })}\n\n`);
  responseStream.end();
});
