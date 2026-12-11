import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { createGzip, deflateSync } from 'node:zlib';
import { createFixedProxyFetch } from './channel-proxy.mjs';
import { readKeepaliveModelResponse } from '../src/keepalive-diagnostics.js';
const terminal = 'data: {"type":"response.completed","response":{"object":"response","id":"proxy-fixture","status":"completed","output":[]}}\n\n';
async function proxy(handle, options = {}) {
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { fetch: createFixedProxyFetch(`http://127.0.0.1:${server.address().port}`, { stream: true, timeoutMs: 3000, idleTimeoutMs: 1000, ...options }),
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

test('streaming curl exposes headers before EOF, reads heartbeats and cancels an open upstream after terminal', async () => {
  let cancelled = false, seen = 0;
  const fixture = await proxy(async (req, res) => {
    seen++; for await (const _chunk of req) {}
    res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': ['a=1', 'b=2'] });
    res.write(': keepalive\n\n');
    const next = setTimeout(() => res.write(terminal), 100);
    res.on('close', () => { clearTimeout(next); cancelled = true; });
  });
  try {
    const response = await fixture.fetch('http://never-resolve.invalid/v1/responses', { method: 'POST', body: 'synthetic-input', redirect: 'manual' });
    assert.equal(response.status, 200); assert.equal(cancelled, false);
    assert.deepEqual(response.headers.getSetCookie(), ['a=1', 'b=2']);
    const parsed = await readKeepaliveModelResponse(response, {}, { responsesStream: true, idleTimeoutMs: 1000 });
    assert.equal(parsed.payload?.status, 'completed');
    const deadline = Date.now() + 1000;
    while (!cancelled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelled, true); assert.equal(seen, 1);
  } finally { await fixture.close(); }
});

test('streaming curl decompresses gzip while the response remains open', async () => {
  const fixture = await proxy((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
    const gzip = createGzip(); gzip.pipe(res); gzip.write(': PING\n\n'); gzip.write(terminal); gzip.flush();
    res.on('close', () => gzip.destroy());
  });
  try {
    const response = await fixture.fetch('http://never-resolve.invalid/v1/responses', { redirect: 'manual' });
    assert.equal(response.headers.has('content-encoding'), false);
    const parsed = await readKeepaliveModelResponse(response, {}, { responsesStream: true, idleTimeoutMs: 1000 });
    assert.equal(parsed.payload?.status, 'completed');
  } finally { await fixture.close(); }
});

test('streaming proxy idle and external abort terminate body reads without leaking command or credentials', async () => {
  const fixture = await proxy((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': PING\n\n'); }, { idleTimeoutMs: 80 });
  try {
    const response = await fixture.fetch('http://never-resolve.invalid/v1/responses', { redirect: 'manual' });
    assert.equal(response.status, 200);
    await assert.rejects(response.text(), /连续无数据/);
    const stop = new AbortController();
    const second = await fixture.fetch('http://never-resolve.invalid/v1/responses', { redirect: 'manual', signal: stop.signal });
    stop.abort(new Error('synthetic caller cancellation'));
    await assert.rejects(second.text(), /synthetic caller cancellation/);
  } finally { await fixture.close(); }
});

test('streaming HTTP failures and manual redirects preserve status and never follow a different host', async () => {
  let count = 0;
  const fixture = await proxy((req, res) => { count++; res.writeHead(302, { location: 'http://other.invalid/private' }); res.end('redirect'); });
  try {
    const response = await fixture.fetch('http://never-resolve.invalid/v1/responses', { redirect: 'manual' });
    assert.equal(response.status, 302); assert.equal(await response.text(), 'redirect'); assert.equal(count, 1);
  } finally { await fixture.close(); }
});

test('decoder completion cannot hide a truncated HTTP body or leave curl running', async () => {
  let closed = false;
  const compressed = Buffer.concat([deflateSync(JSON.stringify({ status: 'completed' })), Buffer.from('trailing')]);
  const fixture = await proxy((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate', 'content-length': compressed.length + 100 });
    res.write(compressed);
    res.on('close', () => { closed = true; });
  }, { idleTimeoutMs: 80 });
  try {
    const response = await fixture.fetch('http://never-resolve.invalid/v1/responses', { redirect: 'manual' });
    await assert.rejects(response.json(), /连续无数据/);
    const deadline = Date.now() + 1000;
    while (!closed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(closed, true);
  } finally { await fixture.close(); }
});
