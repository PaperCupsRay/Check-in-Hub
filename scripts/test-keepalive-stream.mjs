import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readKeepaliveModelResponse } from '../src/keepalive-diagnostics.js';
import { runKeepaliveAttempt } from '../src/keepalive.js';
const channel = { type: 'sub2api', baseUrl: 'https://synthetic.test', auth: { keepaliveToken: 'synthetic-secret' },
  options: { keepaliveProtocol: 'responses', keepaliveModel: 'fixture', keepaliveMessage: 'private prompt' } };
const result = { object: 'response', id: 'fixture-id', status: 'completed', output: [] };
const encode = text => new TextEncoder().encode(text);
const frame = (type, response = result) => `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`;
const headers = { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request' };
const read = (stream, options = {}) => readKeepaliveModelResponse(new Response(stream, { headers }), channel,
  { responsesStream: true, idleTimeoutMs: 1000, ...options });
function chunks(bytes, finish = true, onCancel = () => {}) {
  let index = 0;
  return new ReadableStream({ pull(controller) {
    if (index < bytes.length) controller.enqueue(bytes[index++]);
    else if (finish) controller.close();
  }, cancel: onCancel });
}

test('terminal SSE is decoded at every byte boundary for LF, CRLF and CR and cancels an open socket', async () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    let cancelled = false;
    const wire = frame('response.completed', { ...result, output: [{ text: '模型文本不会保留' }] }).replaceAll('\n', newline);
    const stream = chunks([...encode(wire)].map(byte => new Uint8Array([byte])), false, () => { cancelled = true; });
    const parsed = await read(stream);
    assert.equal(parsed.payload?.status, 'completed');
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
    assert.doesNotMatch(JSON.stringify(parsed), /模型文本/);
  }
});

test('multiline data, event-name fallback, response.done and an EOF without newline work', async () => {
  const multiline = `: PING\r\nevent: response.done\r\ndata: {"response":\r\ndata: ${JSON.stringify(result)}}\r\n\r\n`;
  assert.equal((await read(chunks([encode(multiline)]))).payload?.status, 'completed');
  const eof = frame('response.completed').trimEnd();
  assert.equal((await read(chunks([encode(eof)]))).payload?.status, 'completed');
});

test('completed and token-capped terminal responses succeed; done, partial output and failed status never imply success', async () => {
  for (const [wire, expected] of [
    [frame('response.done'), true],
    [frame('response.incomplete', { ...result, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), true],
    [frame('response.incomplete', { ...result, status: 'incomplete', incomplete_details: { reason: 'content_filter' } }), false],
    [frame('response.done', { ...result, status: 'failed' }), false],
    ['data: [DONE]\n\n', false],
    ['data: {"type":"response.output_text.delta","delta":"transient output"}\n\ndata: [DONE]\n\n', false],
  ]) {
    let calls = 0;
    const parsed = await runKeepaliveAttempt(channel, { manual: true, request: async () => {
      calls++; return new Response(wire, { headers });
    } });
    assert.equal(parsed.ok, expected); assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(parsed), /transient output/);
  }
});

test('Sub2API/New API error envelopes end an open stream immediately with sanitized details', async () => {
  for (const payload of [
    { type: 'error', code: 'server_is_overloaded', message: 'Busy synthetic-secret private prompt' },
    { error: { code: 'upstream_error', message: 'Busy synthetic-secret private prompt' } },
    { type: 'response.failed', response: { error: { code: 'capacity', message: 'Busy synthetic-secret private prompt' } } },
    { type: 'response.cancelled', response: { status: 'cancelled' } },
  ]) {
    let cancelled = false;
    const parsed = await read(chunks([encode(`data: ${JSON.stringify(payload)}\n\n`)], false, () => { cancelled = true; }));
    assert.equal(parsed.streamFailure, true); assert.equal(cancelled, true);
    assert.ok(parsed.payload?.error?.message);
    assert.equal(parsed.errorResponse.requestId, 'fixture-request');
    assert.doesNotMatch(parsed.errorResponse.body, /synthetic-secret|private prompt/);
  }
});

test('heartbeats reset the idle budget throughout a longer stream', async () => {
  let timer, step = 0, cancelled = false;
  const stream = new ReadableStream({ start(controller) {
    timer = setInterval(() => {
      controller.enqueue(encode(step++ < 6 ? ': keepalive\n\n' : frame('response.completed')));
      if (step === 7) clearInterval(timer);
    }, 30);
  }, cancel() { cancelled = true; clearInterval(timer); } });
  const start = Date.now();
  const parsed = await read(stream, { idleTimeoutMs: 150 });
  assert.equal(parsed.payload?.status, 'completed'); assert.equal(cancelled, true);
  assert.ok(Date.now() - start >= 180);
});

test('idle streams stop and retain only metadata, even when cancellation never resolves', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(encode(': keepalive\n\ndata: {"type":"response.created"}\n\n'));
  }, cancel() { cancelled = true; return new Promise(() => {}); } });
  const parsed = await read(stream, { idleTimeoutMs: 20 });
  assert.equal(cancelled, true); assert.equal(parsed.streamFailure, true);
  assert.match(parsed.errorResponse.body, /idle for 20ms/);
  assert.match(parsed.errorResponse.body, /Heartbeats: 1/);
  assert.match(parsed.errorResponse.body, /response.created/);
  assert.equal(stream.locked, false);
});

test('total deadline cancels a heartbeat-only stream without allowing another inference', async () => {
  const stop = new AbortController(); let timer, cancelled = false;
  const stream = new ReadableStream({ start(controller) {
    timer = setInterval(() => controller.enqueue(encode(': PING\n\n')), 5);
  }, cancel() { cancelled = true; clearInterval(timer); } });
  const deadline = setTimeout(() => stop.abort(new DOMException('Total deadline exceeded', 'TimeoutError')), 30);
  try {
    const parsed = await read(stream, { signal: stop.signal });
    assert.equal(parsed.streamFailure, true); assert.equal(cancelled, true);
    assert.match(parsed.errorResponse.body, /Total deadline exceeded/);
  } finally { clearTimeout(deadline); clearInterval(timer); }
});

test('oversized and malformed SSE fail boundedly without retaining model text', async () => {
  let cancelled = false;
  const huge = await read(chunks([encode('x'.repeat(1024 * 1024 + 1))], false, () => { cancelled = true; }));
  assert.equal(cancelled, true); assert.match(huge.errorResponse.body, /inspection limit/);
  const malformed = await read(chunks([encode('data: not-json\n\ndata: {"type":"response.output_text.delta","delta":"transient output"}\n\n')]));
  assert.equal(malformed.streamFailure, true); assert.match(malformed.errorResponse.body, /Malformed events: 1/);
  assert.doesNotMatch(malformed.errorResponse.body, /transient output/);
});
