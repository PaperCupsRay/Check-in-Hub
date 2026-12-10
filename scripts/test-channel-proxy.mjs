/** Offline transport tests; real sockets terminate only at a loopback mock proxy. */
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { createFixedProxyFetch } from "./channel-proxy.mjs";
import { runOne } from "./gha-checkin.mjs";
import { runKeepaliveTasks } from "./gha-keepalive.mjs";
import { adapters } from "../src/adapters/index.js";
import { channelFetch } from "../src/channel-transport.js";

const nativeFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("Direct fetch is prohibited");
afterEach(() => { globalThis.fetch = async () => assert.fail("Direct fetch is prohibited"); });
process.on("exit", () => { globalThis.fetch = nativeFetch; });
const wire = (status = 200, headers = "", body = '{"ok":true}') => Buffer.from(`HTTP/1.1 ${status} Test\r\n${headers}\r\n${body}`);

test("curl transport preserves manual redirects, multiple cookies, request bodies and abort signals", async () => {
  const signal = new AbortController().signal;
  const transport = createFixedProxyFetch("socks5://proxy.invalid:1080", { exec: async (args, options) => {
    assert.equal(args[0], "--disable");
    assert.equal(args[args.indexOf("--proxy") + 1], "socks5h://proxy.invalid:1080");
    assert.equal(args[args.indexOf("--noproxy") + 1], "");
    for (const unsafe of ["--insecure", "--proxy-insecure", "--location", "--retry", "--fail"]) assert.ok(!args.includes(unsafe));
    assert.ok(!args.includes("private-request-body"));
    assert.equal(options.input, "private-request-body");
    assert.equal(options.signal, signal);
    assert.ok(options.timeout <= 16000);
    return Buffer.concat([Buffer.from("HTTP/1.1 100 Continue\r\n\r\n"), wire(302, "Location: /next\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n")]);
  } });
  const response = await transport("https://target.invalid/login", { method: "POST", body: "private-request-body", redirect: "manual", signal });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/next");
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.deepEqual(await response.json(), { ok: true });
});

test("proxy errors hide command-line credentials and aborted requests never start curl", async () => {
  const transport = createFixedProxyFetch("http://user:fixture-pass@proxy.invalid:8080", { exec: async () => {
    throw Object.assign(new Error("command private-marker"), { code: 60, stderr: "private-marker" });
  } });
  await assert.rejects(transport("https://target.invalid"), error => /curl 60/.test(error.message) && !error.message.includes("private-marker"));
  const controller = new AbortController();
  controller.abort();
  const never = createFixedProxyFetch("http://proxy.invalid:8080", { exec: async () => assert.fail("aborted") });
  await assert.rejects(never("https://target.invalid", { signal: controller.signal }), { name: "AbortError" });
  assert.throws(() => createFixedProxyFetch("invalid"), /格式不合法/);
});

test("redirect following keeps the proxy and removes cross-origin credentials", async () => {
  let calls = 0;
  const transport = createFixedProxyFetch("https://proxy.invalid:443", { exec: async (args, options) => {
    calls++;
    assert.equal(args[args.indexOf("--proxy") + 1], "https://proxy.invalid:443");
    if (calls === 1) return wire(303, "Location: https://other.invalid/final\r\n");
    assert.equal(args[args.indexOf("--request") + 1], "GET");
    assert.equal(options.input, undefined);
    assert.ok(!args.some(value => /authorization:|cookie:|private-marker/i.test(value)));
    return wire(200);
  } });
  await transport("https://target.invalid/start", { method: "POST", body: "private-marker", headers: { Authorization: "Bearer private-marker", Cookie: "a=private-marker" } });
  assert.equal(calls, 2);
});

test("Actions really uses curl through the fixed proxy, including with NO_PROXY=*", async () => {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ url: request.url, body });
    response.setHeader("Set-Cookie", ["a=1; HttpOnly", "b=2; Path=/"]);
    response.setHeader("Content-Encoding", "gzip");
    response.end(gzipSync(JSON.stringify({ ok: true })));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const oldNoProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = "*";
  adapters.proxy_fixture = { fields: [], async checkin(channel) {
    const response = await channelFetch(channel, `${channel.baseUrl}/check-in`, { method: "POST", body: "local-fixture", redirect: "manual" });
    assert.deepEqual(response.headers.getSetCookie(), ["a=1; HttpOnly", "b=2; Path=/"]);
    return response.json();
  } };
  try {
    const result = await runOne({ name: "fixture", type: "proxy_fixture", baseUrl: "http://never-resolve.invalid", auth: {},
      options: { retryCount: 0, proxyUrl: `http://127.0.0.1:${server.address().port}` } }, "gha_api");
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(seen, [{ url: "http://never-resolve.invalid/check-in", body: "local-fixture" }]);
  } finally {
    delete adapters.proxy_fixture;
    if (oldNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = oldNoProxy;
    await new Promise(resolve => server.close(resolve));
  }
});

test("Actions keepalive waits past 15 seconds through the fixed proxy and sends only one model request", { timeout: 30000 }, async () => {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain synthetic input. */ }
    seen.push(request.url);
    setTimeout(() => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_slow_proxy", object: "response", status: "completed", output: [] } })}\n\n`);
    }, 16000).unref();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let saved;
  try {
    const channel = { id: "slow-proxy", name: "fixture", type: "sub2api", baseUrl: "http://never-resolve.invalid", auth: { keepaliveToken: "synthetic" },
      options: { keepaliveModel: "fixture", keepaliveProtocol: "responses", keepaliveMessage: "ping", proxyUrl: `http://127.0.0.1:${server.address().port}` } };
    const result = await runKeepaliveTasks([{ attemptId: "synthetic-attempt" }], { hub: "http://hub.invalid", secret: "synthetic", request: async (url, init) => {
      if (url.endsWith("/task")) return Response.json({ ok: true, accepted: true, channel, context: { manual: true } });
      assert.ok(url.endsWith("/result")); saved = JSON.parse(init.body).result;
      return Response.json({ ok: true, accepted: true });
    } });
    assert.equal(saved.ok, true, JSON.stringify(saved.keepaliveInfo));
    assert.equal(result[0].status, "succeeded");
    assert.deepEqual(seen, ["http://never-resolve.invalid/v1/responses"]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
