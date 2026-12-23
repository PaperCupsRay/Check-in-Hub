import assert from "node:assert/strict";
import vm from "node:vm";
import { test, afterEach } from "node:test";
import { runKeepaliveAttempt, keepaliveSettings, normalizeKeepaliveInfo, keepaliveFailure } from "../src/keepalive.js";
import { KeepaliveCoordinator, coordinateKeepalive, keepaliveIdentity, runKeepaliveCron, executeKeepaliveAttempt } from "../src/keepalive-runner.js";
import { runKeepaliveTasks } from "./gha-keepalive.mjs";
import { sub2apiAdapter } from "../src/adapters/sub2api.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { loadWorker, memoryKV } from "./test-helpers.mjs";
const { default: worker } = await loadWorker();
const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const hour = 3600000;
const makeChannel = (extra = {}) => ({ id: "channel-1", name: "synthetic", type: "sub2api", baseUrl: "https://model.test",
  auth: { accessToken: "dashboard-token", keepaliveToken: "synthetic-model-secret" },
  options: { apiKeepalive: true, keepaliveModel: "test-model", keepaliveMessage: "ping", keepaliveIdleHours: 2 }, ...extra });
const usage = (now, lastUsedAt = now - 3 * hour) => ({ ok: true, usageInfo: { status: "ready", checkedAt: now, lastUsedAt } });
const completion = () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
function makeEnv(channel = makeChannel()) {
  const env = { ACCESS_PASSWORD: "panel-password", CRON_SECRET: "runner-secret", CHECKIN_KV: memoryKV({ channels: [channel] }) };
  const objects = new Map();
  env.KEEPALIVE_COORDINATOR = { idFromName: key => key, get(key) {
    if (!objects.has(key)) {
      const data = new Map(); let queue = Promise.resolve();
      const state = { storage: { get: async k => structuredClone(data.get(k)), put: async (k, value) => data.set(k, structuredClone(value)) },
        blockConcurrencyWhile(fn) { const result = queue.then(fn); queue = result.catch(() => {}); return result; } };
      const object = new KeepaliveCoordinator(state, env);
      objects.set(key, { fetch: (url, init) => object.fetch(new Request(url, init)) });
    }
    return objects.get(key);
  } };
  return env;
}
async function reserve(env) { return coordinateKeepalive(env, "reserve", keepaliveIdentity(env.CHECKIN_KV.read("channels")[0])); }
async function claim(env, context) { return coordinateKeepalive(env, "claim", keepaliveIdentity(context), { context }); }
async function complete(env, context, result) { return coordinateKeepalive(env, "complete", keepaliveIdentity(context), { context, result }); }

test("opt-in config requires explicit idle duration and permits HTTP/IP and fractional hours", () => {
  const channel = makeChannel(); delete channel.options.keepaliveIdleHours;
  assert.equal(keepaliveSettings(channel).reason, "invalid_idle_hours");
  channel.options.keepaliveIdleHours = 0.5; channel.baseUrl = "http://202.140.142.197:3000";
  assert.equal(keepaliveSettings(channel).idleMs, hour / 2);
  channel.options.apiKeepalive = false; assert.equal(keepaliveSettings(channel).reason, "disabled");
  const now = Date.now();
  assert.equal(normalizeKeepaliveInfo({ status: "idle", lastAttemptAt: now, nextAt: now + 900 * hour }, now).nextAt, now + 900 * hour);
});
test("fresh recent usage skips; idle usage sends exactly one bounded completion using separate API key", async () => {
  const now = Date.now(), channel = makeChannel(), calls = [];
  const request = async (active, url, init) => { calls.push({ active, url, init }); return completion(); };
  const skipped = await runKeepaliveAttempt(channel, { now, queryUsage: async () => usage(now, now - hour), request });
  assert.equal(skipped.skipped, true); assert.equal(calls.length, 0);
  const result = await runKeepaliveAttempt(channel, { now, clock: () => now, queryUsage: async () => usage(now), request });
  assert.equal(result.ok, true); assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://model.test/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer synthetic-model-secret");
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: "test-model", messages: [{ role: "user", content: "ping" }], max_tokens: 8, stream: false });
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(result.keepaliveInfo.nextAt, now + 2 * hour);
  assert.ok(!JSON.stringify(result).includes("synthetic-model-secret"));
});
test("empty history waits a full idle period and retained success prevents repeats while logs lag", async () => {
  const now = Date.now(), channel = makeChannel(); let calls = 0;
  const queryUsage = async () => ({ ok: true, usageInfo: { status: "empty", checkedAt: now } });
  const request = async () => { calls++; return completion(); };
  const first = await runKeepaliveAttempt(channel, { now, queryUsage, request });
  assert.equal(first.skipped, true); assert.equal(first.keepaliveInfo.idleSinceAt, now);
  channel.keepaliveInfo = { ...first.keepaliveInfo, idleSinceAt: now - 3 * hour };
  assert.equal((await runKeepaliveAttempt(channel, { now, queryUsage, request })).skipped, false);
  channel.keepaliveInfo.lastSuccessAt = now - hour;
  assert.equal((await runKeepaliveAttempt(channel, { now, queryUsage, request })).skipped, true);
  assert.equal(calls, 1);
});
test("failed/unavailable log queries never call model; failed/invalid completions cool down without retry", async () => {
  const now = Date.now(), channel = makeChannel(); let calls = 0;
  const request = async () => { calls++; throw new Error("synthetic-model-secret"); };
  for (const input of [null, { ok: false }, { ok: true, usageInfo: { status: "failed", checkedAt: now } }]) {
    assert.equal((await runKeepaliveAttempt(channel, { now, queryUsage: async () => input, request })).ok, false);
  }
  assert.equal(calls, 0);
  const failed = await runKeepaliveAttempt(channel, { now, queryUsage: async () => usage(now), request });
  assert.equal(calls, 1); assert.equal(failed.keepaliveInfo.nextAt, now + hour);
  assert.ok(!JSON.stringify(failed).includes("synthetic-model-secret"));
  assert.equal((await runKeepaliveAttempt(channel, { now, queryUsage: async () => usage(now), request: async () => Response.json({ choices: [{}] }) })).ok, false);
});
test("real Sub2API log parser accepts ISO timestamps, works with tracking off, and preserves transport", async () => {
  const now = Date.now(), paths = [];
  globalThis.fetch = async () => assert.fail("fixed proxy must not become direct");
  const channel = makeChannel(); channel.options.proxyUrl = "http://proxy.test:8080";
  const active = withChannelTransport(channel, async (url, init) => {
    const path = new URL(url).pathname; paths.push(path);
    if (path === "/api/v1/auth/me") return Response.json({ code: 0, data: { id: 1, email: "fixture@example.test", balance: 2 } });
    if (path === "/api/v1/usage") return Response.json({ code: 0, data: { items: [{ created_at: new Date(now - 3 * hour).toISOString() }] } });
    assert.equal(path, "/v1/chat/completions"); assert.equal(init.headers.Authorization, "Bearer synthetic-model-secret"); return completion();
  });
  assert.equal((await executeKeepaliveAttempt(active)).ok, true);
  assert.deepEqual(paths, ["/api/v1/auth/me", "/api/v1/usage", "/v1/chat/completions"]);
});

test("model discovery and long SSE share a bounded deadline; log queries still stop at 15 seconds", async t => {
  let elapsed = 0, modelCalls = 0;
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", ms => {
    const controller = new AbortController();
    deadlines.push({ controller, at: elapsed + ms });
    return controller.signal;
  });
  const advance = ms => {
    elapsed += ms;
    for (const { controller, at } of deadlines) if (at <= elapsed) controller.abort(new DOMException("Timed out", "TimeoutError"));
  };
  let slowLogs = false;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/auth/me") return Response.json({ code: 0, data: { id: 1, balance: 1 } });
    if (path === "/api/v1/usage") {
      if (slowLogs) { advance(16000); init.signal.throwIfAborted(); }
      return Response.json({ code: 0, data: { items: [{ created_at: new Date(Date.now() - 3 * hour).toISOString() }] } });
    }
    if (path === "/v1/chat/completions") {
      advance(5000); init.signal.throwIfAborted();
      return Response.json({ error: { code: "chat_completions_disabled" } }, { status: 400 });
    }
    assert.equal(path, "/v1/responses"); modelCalls++;
    let chunk = 0;
    const body = new ReadableStream({ pull(controller) {
      advance(40000); init.signal.throwIfAborted();
      controller.enqueue(new TextEncoder().encode(chunk++ < 2 ? ': keepalive\n\n' : `data: ${JSON.stringify({ type: "response.completed", response: { object: "response", id: "slow-fixture", status: "completed", output: [] } })}\n\n`));
      if (chunk === 3) controller.close();
    } });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  };
  assert.equal((await executeKeepaliveAttempt(makeChannel())).ok, true);
  assert.equal(modelCalls, 1); assert.equal(elapsed, 125000);
  slowLogs = true;
  const failed = await executeKeepaliveAttempt(makeChannel());
  assert.equal(failed.ok, false); assert.equal(failed.keepaliveInfo.reason, "usage_query_failed");
  assert.equal(modelCalls, 1);
});
test("durable reservations and claims are exclusive even if KV display state is lost", async () => {
  const env = makeEnv(), original = env.CHECKIN_KV.read("channels");
  const reservations = await Promise.all([reserve(env), reserve(env)]);
  assert.equal(reservations.filter(r => r.accepted).length, 1);
  const { context } = reservations.find(r => r.accepted);
  await env.CHECKIN_KV.put("channels", JSON.stringify(original));
  const claims = await Promise.all([claim(env, context), claim(env, context)]);
  assert.equal(claims.filter(r => r.accepted).length, 1);
  assert.equal((await reserve(env)).accepted, false);
});
test("callbacks preserve check-in history and rotated tokens, reject duplicates and stale configurations", async () => {
  const channel = makeChannel(); channel.lastResult = { ok: true, action: "checkin", at: Date.now(), summary: "confirmed" };
  const env = makeEnv(channel), { context } = await reserve(env); await claim(env, context);
  const now = Date.now(), result = { ok: true, tokens: { accessToken: "rotated-dashboard", refreshToken: "rotated-refresh" },
    usageInfo: usage(now).usageInfo, keepaliveInfo: { status: "succeeded", lastAttemptAt: now, lastSuccessAt: now, nextAt: now + 2 * hour } };
  assert.equal((await complete(env, context, result)).accepted, true);
  const saved = env.CHECKIN_KV.read("channels")[0];
  assert.deepEqual(saved.lastResult, channel.lastResult); assert.equal(saved.auth.accessToken, "rotated-dashboard");
  assert.equal((await complete(env, context, result)).accepted, false);
  assert.equal((await reserve(env)).accepted, false);
  const other = makeEnv(), old = (await reserve(other)).context; await claim(other, old);
  const changed = other.CHECKIN_KV.read("channels"); changed[0].options.keepaliveMessage = "changed";
  await other.CHECKIN_KV.put("channels", JSON.stringify(changed));
  assert.equal((await complete(other, old, result)).accepted, false);
  assert.equal(other.CHECKIN_KV.read("channels")[0].auth.accessToken, "dashboard-token");
});
test("expired queued/executing tasks recover but old claims cannot execute", async () => {
  const env = makeEnv(), originalNow = Date.now, start = Date.now();
  try {
    Date.now = () => start;
    const first = (await reserve(env)).context;
    Date.now = () => start + 31 * 60000;
    assert.equal((await claim(env, first)).accepted, false);
    const second = (await reserve(env)).context; assert.notEqual(first.attemptId, second.attemptId);
    await claim(env, second);
    Date.now = () => start + 92 * 60000;
    const third = (await reserve(env)).context; assert.notEqual(second.attemptId, third.attemptId);
    assert.equal((await claim(env, second)).accepted, false);
  } finally { Date.now = originalNow; }
});
test("GHA scheduling sends no credentials; authenticated task/result loop is idempotent and silent", async () => {
  const channel = makeChannel(); channel.options.runner = "gha_api";
  const env = makeEnv(channel), events = []; let executed = 0;
  globalThis.fetch = async () => assert.fail("no live requests or notifications");
  await runKeepaliveCron(env, { dispatch: async attempts => events.push(attempts) });
  assert.equal(events.length, 1); assert.ok(!JSON.stringify(events).includes("synthetic-model-secret"));
  const request = (url, init) => worker.fetch(new Request(url, init), env);
  for (const endpoint of ["task", "result"]) {
    assert.equal((await request(`https://hub.test/api/keepalive/${endpoint}`, { method: "POST", body: "{}" })).status, 401);
  }
  const execute = async () => { executed++; return keepaliveFailure(Date.now(), "request_failed"); };
  const results = await runKeepaliveTasks(events[0], { hub: "https://hub.test", secret: env.CRON_SECRET, request, execute });
  assert.equal(results[0].accepted, true);
  assert.ok(!JSON.stringify(results).includes("synthetic-model-secret"));
  await runKeepaliveTasks(events[0], { hub: "https://hub.test", secret: env.CRON_SECRET, request, execute });
  assert.equal(executed, 1); assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult, undefined);
});
test("pool-backed keepalive claims resolve only an enabled proxy and never revert to a direct call", async () => {
  const { identifiedProxies } = await import("../src/kv.js");
  for (const enabled of [true, false]) {
    const channel = makeChannel(), env = makeEnv(channel);
    const url = "https://configured.invalid:443";
    await env.CHECKIN_KV.put("proxies", JSON.stringify([{ url, enabled }]));
    channel.options.proxyId = (await identifiedProxies(env))[0].id;
    await env.CHECKIN_KV.put("channels", JSON.stringify([channel]));
    let tasks, count = 0;
    await runKeepaliveCron(env, { dispatch: async attempts => { tasks = attempts; } });
    assert.equal(tasks.length, 1);
    const request = (u, init) => worker.fetch(new Request(u, init), env);
    await runKeepaliveTasks(tasks, { hub: "https://hub.test", secret: env.CRON_SECRET, request,
      execute: async active => { count++; assert.equal(active.options.proxyUrl, url); return keepaliveFailure(Date.now(), "request_failed"); } });
    assert.equal(count, Number(enabled));
    const saved = env.CHECKIN_KV.read("channels")[0];
    assert.equal(saved.keepaliveInfo.status, "failed");
    if (!enabled) assert.match(saved.keepaliveInfo.errorMessage, /代理已停用/);
    assert.ok(!JSON.stringify([tasks, saved]).includes(url));
  }
});
test("cron only dispatches the keepalive workflow; disabled channels cause no network activity", async () => {
  const channel = makeChannel(); channel.options.runner = "gha_api";
  const env = { ...makeEnv(channel), GH_TOKEN: "fake-gh", GH_REPO: "owner/repo" };
  let event;
  globalThis.fetch = async (url, init) => { assert.ok(String(url).includes("api.github.com")); event = JSON.parse(init.body); return new Response(null, { status: 204 }); };
  const waits = []; await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env, { waitUntil: p => waits.push(p) }); await Promise.all(waits);
  assert.equal(event.event_type, "keepalive-run"); assert.equal(event.client_payload.task, "keepalive");
  assert.deepEqual(event.client_payload.runners, ["gha_api"]); assert.ok(!JSON.stringify(event).includes("synthetic-model-secret"));
  channel.options.apiKeepalive = false;
  assert.deepEqual((await runKeepaliveCron(makeEnv(channel))).results, []);
});
test("Sub2API refresh-only bootstrap and token login retain newest rotating credentials", async () => {
  const channel = makeChannel({ auth: { refreshToken: "old-refresh" } }), calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(new URL(url).pathname);
    if (calls.at(-1) === "/api/v1/auth/refresh") return Response.json({ code: 0, data: { access_token: "new-access", refresh_token: "new-refresh" } });
    assert.equal(init.headers.Authorization, "Bearer new-access"); return Response.json({ code: 0, data: { id: 1, balance: 1 } });
  };
  const result = await sub2apiAdapter.login(channel);
  assert.equal(result.ok, true); assert.equal(result.tokens.accessToken, "new-access"); assert.equal(result.tokens.refreshToken, "new-refresh");
  assert.deepEqual(calls, ["/api/v1/auth/refresh", "/api/v1/auth/me"]);
  const adapter = { ...sub2apiAdapter, ensureToken: async () => ({ ok: true, accessToken: "old" }),
    refresh: async () => ({ ok: true, tokens: { accessToken: "generation-1", refreshToken: "refresh-1" } }) };
  let tries = 0;
  const nested = await adapter.withAuthRetry(makeChannel({ auth: { refreshToken: "refresh" } }), async () => ++tries === 1
    ? { ok: false, httpStatus: 401, message: "unauthorized" }
    : { ok: true, tokens: { accessToken: "generation-2", refreshToken: "refresh-2" } });
  assert.equal(nested.tokens.accessToken, "generation-2"); assert.equal(nested.tokens.refreshToken, "refresh-2");
});

test("round-robin due ordering prevents short idle thresholds starving other channels", async () => {
  const first = makeChannel(); first.options.runner = "gha_api";
  first.keepaliveInfo = { status: "idle", lastAttemptAt: Date.now() - 1000, nextAt: Date.now() - 1 };
  const second = { ...makeChannel(), id: "second", name: "second" }; second.options.runner = "gha_api";
  const env = makeEnv(first); await env.CHECKIN_KV.put("channels", JSON.stringify([first, second]));
  let dispatched;
  await runKeepaliveCron(env, { dispatch: async contexts => { dispatched = contexts; } });
  assert.equal(dispatched[0].name, "second");
});

test("redirect responses fail without following or repeating the model request", async () => {
  const now = Date.now(); let calls = 0;
  const result = await runKeepaliveAttempt(makeChannel(), { now, queryUsage: async () => usage(now), request: async (_channel, _url, init) => {
    calls++; assert.equal(init.redirect, "manual"); return new Response(null, { status: 302, headers: { Location: "https://other.test/" } });
  } });
  assert.equal(result.ok, false); assert.equal(calls, 1); assert.equal(result.keepaliveInfo.httpStatus, 302);
});

test("manual test works with automation disabled, no idle duration and no dashboard credentials", async () => {
  const channel = makeChannel(); channel.options.apiKeepalive = false; delete channel.options.keepaliveIdleHours;
  channel.auth = { keepaliveToken: "synthetic-model-secret" };
  const now = Date.now(); let calls = 0;
  assert.equal(keepaliveSettings(channel, { manual: true }).ok, true);
  const result = await runKeepaliveAttempt(channel, { manual: true, now, clock: () => now,
    queryUsage: async () => assert.fail("manual model test must not depend on account logs"),
    request: async (_active, url) => { calls++; assert.ok(url.endsWith("/chat/completions")); return completion(); } });
  assert.equal(result.ok, true); assert.equal(result.skipped, false); assert.equal(calls, 1);
  assert.equal(channel.options.apiKeepalive, false);
});

test("manual panel test authenticates, uses stored configuration, deduplicates and preserves history", async () => {
  const channel = makeChannel(); channel.options.apiKeepalive = false;
  channel.lastResult = { ok: true, action: "checkin", at: Date.now(), summary: "confirmed" };
  const env = makeEnv(channel); let calls = 0;
  globalThis.fetch = async (url, init) => { calls++; assert.equal(new URL(url).pathname, "/v1/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer synthetic-model-secret"); return completion(); };
  const body = { id: channel.id, requestId: crypto.randomUUID(), channel: { auth: { keepaliveToken: "untrusted" } } };
  const call = (login = true, input = body) => worker.fetch(new Request("https://hub.test/api/keepalive/test", { method: "POST",
    headers: { "Content-Type": "application/json", ...(login ? { "X-Access-Password": env.ACCESS_PASSWORD } : {}) }, body: JSON.stringify(input) }), env);
  assert.equal((await call(false)).status, 401);
  assert.equal((await call(true, { id: channel.id })).status, 400);
  const { result } = await (await call()).json(); assert.equal(result.ok, true); assert.equal(result.keepaliveInfo.manual, true);
  assert.equal((await (await call()).json()).result.ok, true); assert.equal(calls, 1);
  await call(true, { ...body, requestId: crypto.randomUUID() }); assert.equal(calls, 1);
  const saved = env.CHECKIN_KV.read("channels")[0]; assert.equal(saved.options.apiKeepalive, false); assert.deepEqual(saved.lastResult, channel.lastResult);
  assert.ok(!JSON.stringify(result).includes("synthetic-model-secret"));
  const statusUrl = `https://hub.test/api/keepalive/status?id=${channel.id}&attemptId=${result.attemptId}`;
  assert.equal((await worker.fetch(new Request(statusUrl), env)).status, 401);
  const status = await (await worker.fetch(new Request(statusUrl, { headers: { "X-Access-Password": env.ACCESS_PASSWORD } }), env)).json();
  assert.equal(status.result.ok, true); assert.match(status.result.message, /测试保活成功/);
});

test("manual Actions test binds mode server-side, keeps credentials out of dispatch and rejects overlap", async () => {
  const channel = makeChannel(); channel.options.apiKeepalive = false; channel.options.proxyUrl = "http://proxy.test:8080";
  const env = { ...makeEnv(channel), GH_TOKEN: "fake", GH_REPO: "owner/repo" }; let contexts, events = 0;
  globalThis.fetch = async (url, init) => { assert.ok(String(url).includes("api.github.com"));events++;
    const body = JSON.parse(init.body); contexts = body.client_payload.attempts;
    assert.ok(!init.body.includes("synthetic-model-secret")); return new Response(null, { status: 204 }); };
  const request = new Request("https://hub.test/api/keepalive/test", { method: "POST", headers: { "X-Access-Password": env.ACCESS_PASSWORD },
    body: JSON.stringify({ id: channel.id, requestId: crypto.randomUUID() }) });
  const { result } = await (await worker.fetch(request, env)).json(); assert.equal(result.pending, true);assert.equal(contexts[0].manual,true);
  let executed = 0;
  const runnerRequest = (url, init) => worker.fetch(new Request(url, init), env);
  const execute = async (_active, options) => { executed++; assert.equal(options.manual, true); return { ok: true,
    keepaliveInfo: { status: "succeeded", lastAttemptAt: Date.now(), lastSuccessAt: Date.now(), nextAt: Date.now()+hour } }; };
  const spoofed = contexts.map(context => ({ ...context, manual: false }));
  await runKeepaliveTasks(spoofed, { hub: "https://hub.test", secret: env.CRON_SECRET, request: runnerRequest, execute });
  await runKeepaliveTasks(contexts, { hub: "https://hub.test", secret: env.CRON_SECRET, request: runnerRequest, execute });
  assert.equal(executed,1);assert.equal(events,1);assert.equal(env.CHECKIN_KV.read("channels")[0].keepaliveInfo.manual,true);
});

test("read-only PAT diagnostic calls only account/status/usage and sanitizes its report", async () => {
  const { diagnoseChannel } = await import("./gha-auth-test.mjs"); const actions = [];
  const channel = makeChannel();channel.auth.token = "private-pat-fixture";
  const result = await diagnoseChannel(channel, async (_type, action) => { actions.push(action);return { ok: true,
    message: "private-pat-fixture Bearer hidden-value", raw: { cookie: "must-not-appear" },
    tokens: { accessToken: "rotated-sensitive" } }; });
  assert.deepEqual(actions,["me","status","usage"]);
  for(const secret of ["private-pat-fixture","hidden-value","must-not-appear","rotated-sensitive"]) assert.ok(!JSON.stringify(result).includes(secret));
});

const responseResult = (extra = {}) => ({ object: "response", id: "resp_fixture", status: "completed", output: [], ...extra });
test("Chatflow disabled route switches to Responses once and remembers the accepted protocol", async () => {
  const channel = makeChannel(), calls = [], now = Date.now();
  const request = async (_active, url, init) => {
    calls.push({ url, body: JSON.parse(init.body), signal: init.signal });
    return url.endsWith("/chat/completions")
      ? Response.json({ error: { code: "chat_completions_disabled", message: "本站已停用 /v1/chat/completions，请改用 /v1/responses" } }, { status: 400 })
      : Response.json(responseResult());
  };
  const result = await runKeepaliveAttempt(channel, { now, clock: () => now, manual: true, request });
  assert.equal(result.ok, true); assert.equal(result.keepaliveInfo.apiProtocol, "responses"); assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { model: "test-model", input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }], max_output_tokens: 16, stream: true, store: false });
  assert.equal(calls[0].signal, calls[1].signal);
  channel.keepaliveInfo = result.keepaliveInfo; calls.length = 0;
  assert.equal((await runKeepaliveAttempt(channel, { now, manual: true, request })).ok, true);
  assert.equal(calls.length, 1); assert.ok(calls[0].url.endsWith("/v1/responses"));
});

test("Responses streaming accepts only a terminal event and never persists streamed text", async () => {
  const channel = makeChannel(); channel.options.keepaliveProtocol = "responses";
  const streamBody = [
    "event: response.created\ndata: {\"type\":\"response.created\"}\n\n",
    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"transient output\"}\n\n",
    `event: response.completed\ndata: ${JSON.stringify(responseResult({ output: [{ type: "message", text: "transient output" }] }))}\n\n`,
  ].join("");
  let calls = 0;
  const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => {
    calls++;
    return new Response(streamBody, { headers: { "content-type": "text/event-stream" } });
  } });
  assert.equal(result.ok, true); assert.equal(calls, 1); assert.doesNotMatch(JSON.stringify(result), /transient output/);
  const failed = await runKeepaliveAttempt(channel, { manual: true, request: async () => new Response(
    "event: response.created\ndata: {\"type\":\"response.created\"}\n\n",
    { headers: { "content-type": "text/event-stream" } },
  ) });
  assert.equal(failed.ok, false); assert.match(failed.keepaliveInfo.errorResponse.body, /terminal completion event/);
});

test("explicit protocols do not switch; invalid protocols send no request", async () => {
  const channel = makeChannel(); let calls = 0;
  const request = async (_active, url) => { calls++; assert.ok(url.endsWith("/v1/responses")); return Response.json(responseResult()); };
  channel.options.keepaliveProtocol = "responses";
  assert.equal((await runKeepaliveAttempt(channel, { manual: true, request })).ok, true); assert.equal(calls, 1);
  channel.options.keepaliveProtocol = "chat"; calls = 0;
  const rejected = await runKeepaliveAttempt(channel, { manual: true, request: async () => { calls++; return Response.json({ error: { code: "chat_completions_disabled" } }, { status: 400 }); } });
  assert.equal(rejected.ok, false); assert.equal(calls, 1);
  channel.options.keepaliveProtocol = "invalid";
  assert.equal((await runKeepaliveAttempt(channel, { manual: true, request })).keepaliveInfo.reason, "invalid_protocol"); assert.equal(calls, 1);
});

test("ambiguous errors never switch endpoints or retry inference", async () => {
  for (const [status, code] of [[400, "invalid_parameter"], [401, "chat_completions_disabled"], [429, "rate_limit"], [502, "chat_completions_disabled"]]) {
    let calls = 0;
    const result = await runKeepaliveAttempt(makeChannel(), { manual: true, request: async () => {
      calls++; return Response.json({ error: { code, message: "Provider rejected request" } }, { status });
    } });
    assert.equal(result.ok, false); assert.equal(calls, 1); assert.equal(result.keepaliveInfo.httpStatus, status);
  }
});

test("Responses validation distinguishes completed, token-capped, failed and malformed payloads", async () => {
  const channel = makeChannel(); channel.options.keepaliveProtocol = "responses";
  for (const [payload, ok] of [[responseResult(), true], [responseResult({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), true],
    [responseResult({ status: "failed", error: { message: "failed" } }), false], [responseResult({ status: "in_progress" }), false],
    [responseResult({ status: "incomplete", incomplete_details: { reason: "content_filter" } }), false], [{ status: "completed" }, false]]) {
    const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => Response.json(payload) }); assert.equal(result.ok, ok);
  }
});

test("provider detail is sanitized, bounded and persists through callbacks without old errors on success", async () => {
  const channel = makeChannel(); channel.options.proxyUrl = "http://user:proxy-secret@proxy.test:80"; channel.options.keepaliveMessage = "hi";
  const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => Response.json({ error: {
    message: 'Unsupported request synthetic-model-secret dashboard-token hi http://user:proxy-secret@proxy.test:80 Bearer unknown-secret <b>bad</b> ' + "x".repeat(400),
  } }, { status: 400 }) });
  assert.equal(result.ok, false); assert.match(result.keepaliveInfo.errorMessage, /Unsupported request/);
  assert.ok(result.keepaliveInfo.errorMessage.length <= 240);
  for (const secret of ["synthetic-model-secret", "dashboard-token", "proxy-secret", "unknown-secret", "<b>"]) assert.ok(!result.keepaliveInfo.errorMessage.includes(secret));
  const env = makeEnv(channel), { context } = await reserve(env); await claim(env, context);
  assert.equal((await complete(env, context, result)).accepted, true);
  const saved = env.CHECKIN_KV.read("channels")[0]; assert.equal(saved.keepaliveInfo.errorMessage, result.keepaliveInfo.errorMessage);
  const retryContext = (await coordinateKeepalive(env, "reserve", keepaliveIdentity(channel), { manual: true, requestId: crypto.randomUUID() })).context;
  await claim(env, retryContext); const now = Date.now();
  await complete(env, retryContext, { ok: true, keepaliveInfo: { status: "succeeded", apiProtocol: "responses", lastAttemptAt: now, lastSuccessAt: now, nextAt: now + hour } });
  const success = env.CHECKIN_KV.read("channels")[0].keepaliveInfo;
  assert.equal(success.errorMessage, undefined); assert.equal(success.httpStatus, undefined); assert.equal(success.reason, undefined);
});

test("bare HTTP 502 is an upstream failure, retains uncertainty and never suggests a bad Key", async () => {
  const { keepaliveHelpers } = await import("../src/keepalive.js"); const channel = makeChannel();
  channel.options.keepaliveProtocol = "responses"; let calls = 0;
  const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => {
    calls++; return new Response('<html><title>Bad Gateway</title>synthetic-model-secret</html>', { status: 502 });
  } });
  assert.equal(result.ok, false); assert.equal(calls, 1); assert.equal(result.keepaliveInfo.httpStatus, 502);
  assert.match(result.keepaliveInfo.errorMessage, /上游网关异常/); assert.doesNotMatch(result.keepaliveInfo.errorMessage, /synthetic-model-secret|检查.*Key/);
  assert.match(keepaliveHelpers.describe({ ...channel, keepaliveInfo: { status: "failed", manual: true, reason: "request_failed", httpStatus: 502 } }), /上游网关异常/);
});

test("raw JSON, HTML, plain text and empty HTTP errors remain inspectable without retries", async () => {
  const { keepaliveHelpers } = await import("../src/keepalive.js");
  const bodies = ['{\n  "error": {"code":"upstream_502","message":"route unavailable"},\n  "debug":"preserve this detail"\n}',
    '<html>\n<title>Bad Gateway</title>\n<script>window.injected = true</script>\n</html>', 'upstream connection reset\ntrace=fixture', ''];
  for (const body of bodies) {
    let calls = 0;
    const result = await runKeepaliveAttempt(makeChannel(), { manual: true, request: async () => { calls++;
      return new Response(body, { status: 502, statusText: "Bad Gateway", headers: { "content-type": "text/plain", "x-request-id": "req-fixture", "cf-ray": "ray-fixture", server: "fixture", "set-cookie": "unsafe=never-display" } });
    } });
    const info = result.keepaliveInfo;
    assert.equal(calls, 1); assert.equal(info.errorResponse.body, body); assert.equal(info.errorResponse.requestId, "req-fixture");
    assert.equal(info.errorResponse.truncated, false); assert.equal(info.errorResponse.statusText, "Bad Gateway");
    const details = keepaliveHelpers.errorDetails(info); assert.match(details, /HTTP 502 Bad Gateway/); assert.match(details, /Request-ID: req-fixture/);
    if (!body) assert.match(details, /响应正文为空/);
    assert.ok(!JSON.stringify(info).includes("unsafe=never-display"));
  }
});

test("raw errors redact saved, encoded and echoed credentials while retaining formatting", async () => {
  const { safeKeepaliveRawText } = await import("../src/keepalive-diagnostics.js");
  const channel = makeChannel(); channel.auth.password = 'fixture"private\\value'; channel.options.keepaliveMessage = 'hello\nprivate';
  channel.options.proxyUrl = 'http://user:proxy-private@fixture.test:80';
  const body = JSON.stringify({ detail: "upstream says no", token: "unknown-opaque-value", access_token: "another-sensitive-value",
    knownKey: channel.auth.keepaliveToken, escapedPassword: channel.auth.password, prompt: channel.options.keepaliveMessage,
    encodedKey: encodeURIComponent(channel.auth.password), proxy: channel.options.proxyUrl }, null, 2) + '\nCookie: unknown=private; other=value\nAuthorization: Bearer another-secret\n';
  const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => new Response(body, { status: 502 }) });
  const raw = result.keepaliveInfo.errorResponse.body;
  assert.match(raw, /upstream says no/); assert.ok(raw.includes('\n'));
  for (const secret of [channel.auth.keepaliveToken, 'unknown-opaque-value', 'another-sensitive-value', 'private\\\\value', 'hello', 'proxy-private', 'unknown=private', 'another-secret', encodeURIComponent(channel.auth.password)]) assert.ok(!raw.includes(secret), secret);
  assert.equal(safeKeepaliveRawText('unchanged\nline 2'), 'unchanged\nline 2');
});

test("oversized error streams are bounded and marked truncated; read failures keep received data", async () => {
  const { KEEPALIVE_ERROR_BODY_LIMIT } = await import("../src/keepalive-diagnostics.js");
  let cancelled = false;
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(4096))); }, cancel() { cancelled = true; } });
  const result = await runKeepaliveAttempt(makeChannel(), { manual: true, request: async () => new Response(stream, { status: 502 }) });
  assert.ok(cancelled); assert.equal(result.keepaliveInfo.errorResponse.body.length, KEEPALIVE_ERROR_BODY_LIMIT); assert.equal(result.keepaliveInfo.errorResponse.truncated, true);
  let step = 0;
  const interrupted = new ReadableStream({ pull(controller) { if (step++ === 0) controller.enqueue(new TextEncoder().encode('partial upstream error')); else controller.error(new Error('stream interrupted')); } });
  const failed = await runKeepaliveAttempt(makeChannel(), { manual: true, request: async () => new Response(interrupted, { status: 502 }) });
  assert.equal(failed.keepaliveInfo.httpStatus, 502); assert.equal(failed.keepaliveInfo.errorResponse.body, 'partial upstream error'); assert.equal(failed.keepaliveInfo.errorResponse.bodyReadError, true);
});

test("network exceptions expose sanitized original message and cause, without a fabricated HTTP status", async () => {
  const result = await runKeepaliveAttempt(makeChannel(), { manual: true, request: async () => {
    throw new TypeError('fetch failed synthetic-model-secret', { cause: Object.assign(new Error('upstream connection reset'), { code: 'ECONNRESET' }) });
  } });
  assert.equal(result.keepaliveInfo.httpStatus, undefined); assert.equal(result.keepaliveInfo.errorResponse.source, 'network');
  assert.match(result.keepaliveInfo.errorResponse.body, /TypeError: fetch failed/); assert.match(result.keepaliveInfo.errorResponse.body, /ECONNRESET/);
  assert.ok(!JSON.stringify(result).includes('synthetic-model-secret'));
});

test("raw diagnostic survives callback/status/KV normalization and clears after a successful test", async () => {
  const channel = makeChannel(), env = makeEnv(channel), first = (await reserve(env)).context; await claim(env, first);
  const result = await runKeepaliveAttempt(channel, { manual: true, request: async () => Response.json({ error: { message: 'upstream bad gateway' }, debug: 'detail fixture' }, { status: 502 }) });
  await complete(env, first, result);
  const status = await coordinateKeepalive(env, 'status', keepaliveIdentity(channel), { attemptId: first.attemptId });
  assert.match(status.keepaliveInfo.errorResponse.body, /detail fixture/);
  const saved = env.CHECKIN_KV.read('channels')[0];
  await worker.fetch(new Request('https://hub.test/api/kv/channels', { method: 'PUT', headers: { 'X-Access-Password': env.ACCESS_PASSWORD }, body: JSON.stringify({ channels: [saved] }) }), env);
  assert.deepEqual(env.CHECKIN_KV.read('channels')[0].keepaliveInfo.errorResponse, saved.keepaliveInfo.errorResponse);
  const second = (await coordinateKeepalive(env, 'reserve', keepaliveIdentity(channel), { manual: true, requestId: crypto.randomUUID() })).context; await claim(env, second);
  const now = Date.now(); await complete(env, second, { ok: true, keepaliveInfo: { status: 'succeeded', lastAttemptAt: now, lastSuccessAt: now, nextAt: now + hour } });
  assert.equal(env.CHECKIN_KV.read('channels')[0].keepaliveInfo.errorResponse, undefined);
});

test("raw error markup escapes HTML and keeps a keyboard-operable persistent disclosure", async () => {
  const { keepaliveHelpers } = await import("../src/keepalive.js");
  const page = await (await worker.fetch(new Request('https://hub.test/'), {})).text();
  const start = page.indexOf('    function keepaliveMarkup('), end = page.indexOf('    async function testKeepalive(', start);
  const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const render = vm.runInNewContext(page.slice(start, end) + '; keepaliveMarkup', { keepaliveHelpers, escapeHtml });
  const channel = makeChannel(); channel.keepaliveInfo = { status: 'failed', manual: true, httpStatus: 502,
    errorResponse: { source: 'http', contentType: 'text/html', body: '<script>window.injected=true</script>\nBad Gateway', truncated: false } };
  const output = render(channel);
  assert.match(output, /<details class="keepalive-error"><summary>原始报错（已脱敏）<\/summary>/);
  assert.match(output, /tabindex="0"/); assert.match(output, /&lt;script&gt;/); assert.ok(!output.includes('<script>'));
});

test("optional reasoning settings omit provider parameters and preserve legacy budgets", async () => {
  for (const protocol of ["chat", "responses"]) for (const empty of [undefined, "", null]) {
    const channel = makeChannel();
    Object.assign(channel.options, { keepaliveProtocol: protocol, keepaliveReasoningEffort: empty, keepaliveMaxOutputTokens: empty });
    let body;
    const result = await runKeepaliveAttempt(channel, { manual: true, request: async (_active, _url, init) => {
      body = JSON.parse(init.body); return protocol === "chat" ? completion() : Response.json(responseResult());
    } });
    assert.equal(result.ok, true);
    for (const key of ["reasoning", "reasoning_effort", "max_completion_tokens"]) assert.ok(!(key in body));
    assert.equal(body[protocol === "chat" ? "max_tokens" : "max_output_tokens"], protocol === "chat" ? 8 : 16);
  }
});

test("reasoning efforts and shared output budgets map to each protocol in manual and automatic calls", async () => {
  const now = Date.now();
  for (const manual of [false, true]) for (const protocol of ["chat", "responses"])
    for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      const channel = makeChannel();
      Object.assign(channel.options, { keepaliveProtocol: protocol, keepaliveReasoningEffort: effort, keepaliveMaxOutputTokens: "1024" });
      const result = await runKeepaliveAttempt(channel, { manual, now, queryUsage: async () => usage(now),
        request: async (_active, _url, init) => {
          const body = JSON.parse(init.body);
          assert.equal(body[protocol === "chat" ? "max_completion_tokens" : "max_output_tokens"], 1024);
          assert.ok(!("max_tokens" in body));
          if (protocol === "chat") { assert.equal(body.reasoning_effort, effort); assert.ok(!("reasoning" in body)); }
          else { assert.deepEqual(body.reasoning, { effort }); assert.ok(!("reasoning_effort" in body)); }
          return protocol === "chat" ? completion() : Response.json(responseResult());
        } });
      assert.equal(result.ok, true);
    }
});

test("custom budgets work without effort and choosing effort alone never increases the default budget", async () => {
  for (const protocol of ["chat", "responses"]) for (const budget of [16, "1024", 32768, undefined]) {
    const channel = makeChannel();
    Object.assign(channel.options, { keepaliveProtocol: protocol, keepaliveMaxOutputTokens: budget,
      ...(budget === undefined ? { keepaliveReasoningEffort: "low" } : {}) });
    let body;
    const result = await runKeepaliveAttempt(channel, { manual: true, request: async (_active, _url, init) => {
      body = JSON.parse(init.body); return protocol === "chat" ? completion() : Response.json(responseResult());
    } });
    assert.equal(result.ok, true);
    assert.equal(body[protocol === "chat" ? "max_completion_tokens" : "max_output_tokens"], budget === undefined ? protocol === "chat" ? 8 : 16 : Number(budget));
    if (budget !== undefined) { assert.ok(!("reasoning" in body)); assert.ok(!("reasoning_effort" in body)); }
  }
});

test("invalid reasoning settings are blocked before logs or inference and panel helper remains self-contained", async () => {
  const { createKeepaliveHelpers } = await import("../src/keepalive.js");
  const panel = vm.runInNewContext(`(${createKeepaliveHelpers.toString()})()`, { URL });
  assert.equal(panel.configError(makeChannel()), "");
  for (const [key, reason, values] of [
    ["keepaliveReasoningEffort", "invalid_reasoning_effort", ["auto", "HIGH", false, {}, ["low"]]],
    ["keepaliveMaxOutputTokens", "invalid_output_tokens", [0, 8, 15, 32769, 16.5, "16.5", "1e3", " ", true, [], {}, Infinity]],
  ]) for (const value of values) for (const manual of [false, true]) {
    const channel = makeChannel(); channel.options[key] = value;
    assert.equal(panel.configError(channel, { manual }), reason);
    assert.match(panel.describe(channel), /思考强度|Token 上限/);
    const result = await runKeepaliveAttempt(channel, { manual,
      queryUsage: async () => assert.fail("invalid settings must not query usage"),
      request: async () => assert.fail("invalid settings must not call a model") });
    assert.equal(result.keepaliveInfo.reason, reason);
    assert.equal(normalizeKeepaliveInfo(result.keepaliveInfo).reason, reason);
  }
});

test("safe protocol discovery carries reasoning and budget; unsupported effort never triggers a retry", async () => {
  const channel = makeChannel(), calls = [];
  Object.assign(channel.options, { keepaliveReasoningEffort: "high", keepaliveMaxOutputTokens: 2048 });
  const request = async (_active, url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    return url.endsWith("/chat/completions") ? Response.json({ error: { code: "chat_completions_disabled" } }, { status: 400 }) : Response.json(responseResult());
  };
  const result = await runKeepaliveAttempt(channel, { manual: true, request });
  assert.equal(result.ok, true); assert.equal(calls.length, 2);
  assert.equal(calls[0].reasoning_effort, "high"); assert.equal(calls[0].max_completion_tokens, 2048);
  assert.deepEqual(calls[1].reasoning, { effort: "high" }); assert.equal(calls[1].max_output_tokens, 2048);
  channel.keepaliveInfo = result.keepaliveInfo; calls.length = 0;
  assert.equal((await runKeepaliveAttempt(channel, { manual: true, request })).ok, true); assert.equal(calls.length, 1);
  let rejectedCalls = 0;
  const rejected = await runKeepaliveAttempt(channel, { manual: true, request: async () => {
    rejectedCalls++; return Response.json({ error: { code: "unsupported_parameter", message: "reasoning effort is unsupported" } }, { status: 400 });
  } });
  assert.equal(rejected.ok, false); assert.equal(rejectedCalls, 1);
  assert.match(rejected.keepaliveInfo.errorMessage, /reasoning effort is unsupported/);
});

test("changing reasoning or budget invalidates queued claims and executing callbacks", async () => {
  for (const [key, value] of [["keepaliveReasoningEffort", "medium"], ["keepaliveMaxOutputTokens", 1024]]) {
    for (const executing of [false, true]) {
      const env = makeEnv(), { context } = await reserve(env);
      if (executing) assert.equal((await claim(env, context)).accepted, true);
      const changed = env.CHECKIN_KV.read("channels"); changed[0].options[key] = value;
      await env.CHECKIN_KV.put("channels", JSON.stringify(changed));
      if (!executing) assert.equal((await claim(env, context)).accepted, false);
      else {
        const now = Date.now();
        assert.equal((await complete(env, context, { ok: true, keepaliveInfo: {
          status: "succeeded", lastAttemptAt: now, lastSuccessAt: now, nextAt: now + hour } })).accepted, false);
      }
      assert.equal(env.CHECKIN_KV.read("channels")[0].options[key], value);
    }
  }
});

test("saved reasoning settings survive KV normalization and manual test ignores client overrides", async () => {
  const channel = makeChannel();
  Object.assign(channel.options, { apiKeepalive: false, keepaliveProtocol: "responses", keepaliveReasoningEffort: "medium", keepaliveMaxOutputTokens: "1024" });
  const env = makeEnv();
  const headers = { "Content-Type": "application/json", "X-Access-Password": env.ACCESS_PASSWORD };
  const saved = await worker.fetch(new Request("https://hub.test/api/kv/channels", { method: "PUT", headers, body: JSON.stringify({ channels: [channel] }) }), env);
  assert.equal(saved.status, 200);
  const snapshot = await (await worker.fetch(new Request("https://hub.test/api/kv/channels", { headers }), env)).json();
  assert.equal(snapshot.channels[0].options.keepaliveReasoningEffort, "medium");
  assert.equal(snapshot.channels[0].options.keepaliveMaxOutputTokens, "1024");
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++; assert.equal(new URL(url).pathname, "/v1/responses");
    const body = JSON.parse(init.body); assert.deepEqual(body.reasoning, { effort: "medium" }); assert.equal(body.max_output_tokens, 1024);
    return Response.json(responseResult());
  };
  const response = await worker.fetch(new Request("https://hub.test/api/keepalive/test", { method: "POST", headers,
    body: JSON.stringify({ id: channel.id, requestId: crypto.randomUUID(), options: { keepaliveReasoningEffort: "max", keepaliveMaxOutputTokens: 32768 } }) }), env);
  assert.equal(response.status, 200); assert.equal((await response.json()).result.ok, true); assert.equal(calls, 1);
  assert.equal(env.CHECKIN_KV.read("channels")[0].options.apiKeepalive, false);
});
