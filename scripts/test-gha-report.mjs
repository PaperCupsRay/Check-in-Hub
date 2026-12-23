/** Offline GHA handoff/callback regression: node scripts/test-gha-report.mjs.
 * All credentials are synthetic; fetch is blocked unless explicitly mocked.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test, beforeEach, afterEach, after } from "node:test";
import { loadWorker, memoryKV } from "./test-helpers.mjs";
import { formatCheckinReport } from "../src/tg.js";
import { adapters } from "../src/adapters/index.js";
import { channelExecutionFingerprint } from "../src/channel-execution.js";
import { applyChannelResult } from "../src/channel-state.js";
import { selectRunnerChannels } from "../src/channel-capabilities.js";

const nativeFetch = globalThis.fetch;
const blockedFetch = async () => assert.fail("Unexpected outbound request: test must mock fetch");
globalThis.fetch = blockedFetch;
const fakeHub = "https://mock.hub.invalid";
const fakeSecret = "mock-runner-secret";
const fakePassword = "mock-panel-password";
const envOverrides = { HUB_BASE_URL: fakeHub, HUB_SECRET: fakeSecret, HUB_ACCESS_PASSWORD: fakePassword };
const oldEnv = Object.fromEntries(Object.keys(envOverrides).map((key) => [key, process.env[key]]));
Object.assign(process.env, envOverrides);
let gha;
try {
  // The ESM main guard must prevent import from fetching channels or writing artifacts.
  gha = await import("./gha-checkin.mjs");
} finally {
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
const { runOne, report, dispatchBrowserFallback, reportWithBrowserFallback } = gha;
const { default: worker, batchCheckinCore, runScheduled, runSelectedCheckin } = await loadWorker();
const originalNewapi = adapters.newapi;
beforeEach(() => { globalThis.fetch = blockedFetch; });
afterEach(() => { globalThis.fetch = blockedFetch; adapters.newapi = originalNewapi; });
after(() => { globalThis.fetch = nativeFetch; });

const channel = (name = "Future API", type = "newapi", runner = "gha_api", auth = {}) => ({
  name, type, baseUrl: "https://checkin.invalid", auth, options: { runner },
});
const failure = (extra = {}) => ({
  name: "Future API", type: "newapi", runner: "gha_api", ok: false,
  needsBrowser: true, message: "Turnstile token为空", attempts: 1, maxAttempts: 3,
  newTokens: { userId: "42", authSession: "" }, ...extra,
});
const makeEnv = (channels = [channel()]) => ({
  ACCESS_PASSWORD: fakePassword, CRON_SECRET: fakeSecret,
  GH_TOKEN: "mock-github-token", GH_REPO: "mock-owner/mock-repo",
  TG_BOT_TOKEN: "123:mock-tg-token", TG_CHAT_ID: "456",
  CHECKIN_KV: memoryKV({ channels }),
});
const callback = (env, results, secret = fakeSecret) => worker.fetch(new Request(`${fakeHub}/api/gh/result`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ secret, results }),
}), env);
const apiCall = (env, path, body) => worker.fetch(new Request(`${fakeHub}${path}`, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Access-Password": fakePassword },
  body: JSON.stringify(body),
}), env);
const channelSnapshot = async (env, bound = true) => {
  const response = await worker.fetch(new Request(`${fakeHub}/api/kv/channels${bound ? "?execution=checkin" : ""}`, {
    headers: { "X-Access-Password": env.ACCESS_PASSWORD },
  }), env);
  assert.equal(response.status, 200);
  return (await response.json()).channels[0];
};

test("executor snapshots bind identity, credentials and options without changing ordinary reads or KV", async () => {
  const current = { ...channel(), id: "snapshot-id" }, env = makeEnv([current]);
  assert.deepEqual(await channelSnapshot(env, false), current);
  const first = await channelSnapshot(env), second = await channelSnapshot(env);
  assert.match(first.executionContext.id, /^[a-f\d-]{36}$/i);
  assert.match(first.executionContext.fingerprint, /^[a-f\d]{64}$/);
  assert.equal(first.executionContext.fingerprint, await channelExecutionFingerprint(current));
  assert.notEqual(first.executionContext.id, second.executionContext.id);
  assert.equal(first.executionContext.fingerprint, second.executionContext.fingerprint);
  assert.deepEqual(env.CHECKIN_KV.read("channels"), [current]);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});

test("only confirmed pool check-ins remember a per-channel proxy across queries, pending callbacks and failures", async () => {
  const a = channel("A", "newapi", "worker"), b = channel("B", "newapi", "worker");
  const env = makeEnv([a,b]);
  mockWorkerOutbound(env);
  const id = "d".repeat(64);
  const success = { name: a.name, ok: true, proxyRoute: "pool", proxyId: id, message: "signed" };
  assert.equal((await callback(env,[success])).status,200);
  const [saved, other] = env.CHECKIN_KV.read("channels");
  assert.equal(saved.lastCheckinResult.proxyId, id);
  assert.equal(other.lastCheckinResult, undefined);
  assert.deepEqual(selectRunnerChannels([saved,other], ["gha_api","gha_browser"], null, "gha_browser"), [saved]);
  assert.deepEqual(selectRunnerChannels([{ ...saved, options: { apiOnly: true } }], ["gha_browser"], null, "gha_browser"), []);
  const at = saved.lastResult.at;
  let state = applyChannelResult(saved,{ok:true},{action:"me",at:at+1});
  for (const patch of [{ ok:false }, { pending:true }, { degraded:true }]) {
    state = applyChannelResult(state,{...success,proxyId:"a".repeat(64),...patch},{at:at+2});
    assert.equal(state.lastCheckinResult.proxyId,id);
    assert.equal(state.lastResult.proxyId,undefined);
  }
  const direct = applyChannelResult(state,{ok:true,proxyRoute:"direct"},{at:at+3});
  assert.equal(direct.lastCheckinResult.proxyId, undefined);
  assert.equal(applyChannelResult(state,{...success,proxyId:"https://invalid"},{at:at+3}).lastResult.proxyId,undefined);
});

test("fixed pool choices resolve by ID only in runner snapshots and never silently go direct", async () => {
  const current = channel(), env = makeEnv([current]);
  const marker = "synthetic-proxy-pass";
  const proxy = { url: `http://user:${marker}@proxy.invalid:8080`, enabled: true };
  const pool = async () => (await (await worker.fetch(new Request(`${fakeHub}/api/proxies`, {
    headers: { "X-Access-Password": env.ACCESS_PASSWORD },
  }), env)).json()).proxies;
  await env.CHECKIN_KV.put("proxies", JSON.stringify([proxy]));
  const id = (await pool())[0].id;
  assert.match(id, /^[a-f0-9]{64}$/);
  current.options = { proxyId: id };
  await env.CHECKIN_KV.put("channels", JSON.stringify([current]));
  assert.deepEqual(selectRunnerChannels([current], ["gha_api"], null, "gha_api"), [current]);
  await env.CHECKIN_KV.put("proxies", JSON.stringify([{ url: "http://other.invalid:8080" }, proxy]));
  assert.equal((await pool())[1].id, id);
  const active = await channelSnapshot(env);
  assert.equal(active.selectedProxyUrl, proxy.url);
  assert.equal(active.executionContext.fingerprint, await channelExecutionFingerprint(current));
  assert.deepEqual(await channelSnapshot(env, false), current);
  const result = await runOne(active, "gha_api", async (type, action, item) => {
    assert.equal(item.options.proxyUrl, proxy.url);
    return { ok: true };
  });
  assert.equal(result.ok, true);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.equal(result.proxyId, id);
  assert.equal(result.proxyRoute, "fixed");
  for (const proxies of [[], [{ ...proxy, enabled: false }], [{ ...proxy, url: "http://changed.invalid:8080" }]]) {
    await env.CHECKIN_KV.put("proxies", JSON.stringify(proxies));
    const blocked = await runOne(await channelSnapshot(env), "gha_api", () => assert.fail("no direct request"));
    assert.equal(blocked.retryable, false);
    assert.match(blocked.message, /代理.*已阻止直连/);
  }
});

test("bound callbacks reject account or execution-option edits made after snapshot creation", async () => {
  for (const patch of [{ auth: { token: "user-edited" } }, { options: { runner: "gha_browser" } }, { options: { retryCount: 0 } }]) {
    const env = makeEnv(), snapshot = await channelSnapshot(env);
    const updated = { ...env.CHECKIN_KV.read("channels")[0], ...patch };
    await env.CHECKIN_KV.put("channels", JSON.stringify([updated]));
    const writes = env.CHECKIN_KV.writes.length;
    const response = await callback(env, [failure({ ok: true, executionContext: snapshot.executionContext })]);
    assert.equal((await response.json()).ignored, 1);
    assert.deepEqual(env.CHECKIN_KV.read("channels"), [updated]);
    assert.equal(env.CHECKIN_KV.writes.length, writes);
  }
});

test("callbacks for removed channels and malformed entries cannot replace a newer report or notify", async () => {
  const env = makeEnv([]), lastRun = { marker: "newer report" };
  await env.CHECKIN_KV.put("last_run", JSON.stringify(lastRun));
  const writes = env.CHECKIN_KV.writes.length;
  const response = await callback(env, [failure(), null, "invalid entry"]);
  const data = await response.json();
  assert.equal(data.merged, 0);
  assert.equal(data.ignored, 3);
  assert.deepEqual(env.CHECKIN_KV.read("last_run"), lastRun);
  assert.equal(env.CHECKIN_KV.writes.length, writes);
});

test("malformed, future and previous Shanghai-day execution snapshots are ignored", async t => {
  const at = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => at);
  const env = makeEnv(), snapshot = await channelSnapshot(env), context = snapshot.executionContext;
  for (const invalid of [{}, { ...context, id: "invalid" }, { ...context, fingerprint: "private-value" },
    { ...context, at: at + 1 }, { ...context, at: at - 86400000 }]) {
    const response = await callback(env, [failure({ ok: true, executionContext: invalid })]);
    assert.equal((await response.json()).ignored, 1);
  }
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});

test("same execution can finalize its pending token rotation but a completed callback is idempotent", async t => {
  let clock = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => clock);
  const env = makeEnv(), snapshot = await channelSnapshot(env), executionContext = snapshot.executionContext;
  mockWorkerOutbound(env);
  clock += 1000;
  const pending = failure({ pending: true, executionContext, newTokens: { accessToken: "rotated-in-execution", userId: 42 } });
  assert.equal((await (await callback(env, [pending])).json()).merged, 1);
  const rotated = env.CHECKIN_KV.read("channels")[0];
  assert.equal(rotated.auth.token, "rotated-in-execution");
  assert.notEqual(rotated.lastResult.execution.savedFingerprint, executionContext.fingerprint);
  clock += 1000;
  const terminal = { ...pending, pending: false, needsBrowser: false, message: "browser dispatch failed" };
  assert.equal((await (await callback(env, [terminal])).json()).merged, 1);
  const finished = env.CHECKIN_KV.read("channels")[0], writes = env.CHECKIN_KV.writes.length;
  assert.equal(finished.lastResult.pending, false);
  clock += 1000;
  assert.equal((await (await callback(env, [terminal])).json()).ignored, 1);
  assert.deepEqual(env.CHECKIN_KV.read("channels"), [finished]);
  assert.equal(env.CHECKIN_KV.writes.length, writes);
});

test("new terminal results supersede an older executor, including after balance queries", async t => {
  const at = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => at);
  for (const mode of ["terminal-failure", "success-then-balance", "failure-then-balance"]) {
    const env = makeEnv(), snapshot = await channelSnapshot(env);
    let updated = applyChannelResult(snapshot, { ok: mode === "success-then-balance" }, { at: at + 1000 });
    delete updated.executionContext;
    if (mode.endsWith("then-balance")) updated = applyChannelResult(updated, { ok: true }, { action: "me", at: at + 2000 });
    await env.CHECKIN_KV.put("channels", JSON.stringify([updated]));
    const writes = env.CHECKIN_KV.writes.length;
    const response = await callback(env, [failure({ ok: true, executionContext: snapshot.executionContext })]);
    assert.equal((await response.json()).ignored, 1);
    assert.deepEqual(env.CHECKIN_KV.read("channels"), [updated]);
    assert.equal(env.CHECKIN_KV.writes.length, writes);
  }
});

test("balance queries retain pending token rotation and same-millisecond terminal receipts", async t => {
  let clock = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => clock);
  for (const ok of [false, true]) {
    const env = makeEnv(), snapshot = await channelSnapshot(env), executionContext = snapshot.executionContext;
    mockWorkerOutbound(env);
    const pending = failure({ pending: true, executionContext, newTokens: { accessToken: "fixture-rotated-token" } });
    assert.equal((await (await callback(env, [pending])).json()).merged, 1);
    let current = applyChannelResult(env.CHECKIN_KV.read("channels")[0], { ok: true }, { action: "me", at: clock });
    await env.CHECKIN_KV.put("channels", JSON.stringify([current]));
    const terminal = { ...pending, ok, pending: false, needsBrowser: false, message: "finished" };
    assert.equal((await (await callback(env, [terminal])).json()).merged, 1);
    current = applyChannelResult(env.CHECKIN_KV.read("channels")[0], { ok: true }, { action: "me", at: clock });
    await env.CHECKIN_KV.put("channels", JSON.stringify([current]));
    const writes = env.CHECKIN_KV.writes.length;
    assert.equal(current.lastCheckinAttempt.ok, ok);
    assert.equal(current.lastCheckinAttempt.execution.id, executionContext.id);
    assert.equal((await (await callback(env, [terminal])).json()).ignored, 1);
    assert.equal(env.CHECKIN_KV.writes.length, writes);
    clock += 1000;
  }
});

test("duplicate terminal callbacks are ignored even in the snapshot's exact millisecond", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-29T08:30:00+08:00"));
  const env = makeEnv(), snapshot = await channelSnapshot(env);
  mockWorkerOutbound(env);
  const result = { name: snapshot.name, ok: true, executionContext: snapshot.executionContext };
  assert.equal((await (await callback(env, [result])).json()).merged, 1);
  const writes = env.CHECKIN_KV.writes.length;
  assert.equal((await (await callback(env, [result])).json()).ignored, 1);
  assert.equal(env.CHECKIN_KV.writes.length, writes);
});

test("execution binding is rechecked after a callback's queue write interleaves with a configuration edit", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-29T08:30:00+08:00"));
  const env = makeEnv([channel("Future API", "newapi", "worker")]), snapshot = await channelSnapshot(env);
  const put = env.CHECKIN_KV.put;
  env.CHECKIN_KV.put = async (key, value, options) => {
    await put(key, value, options);
    if (key.startsWith("checkin_retry:")) {
      const channels = env.CHECKIN_KV.read("channels");
      channels[0].options.runner = "gha_browser";
      await put("channels", JSON.stringify(channels));
    }
  };
  const result = failure({ needsBrowser: false, retryable: true, deferRetry: true,
    diagnostic: { code: "UPSTREAM_ERROR", stage: "login", httpStatus: 503 }, executionContext: snapshot.executionContext });
  const response = await callback(env, [result]);
  assert.equal((await response.json()).ignored, 1);
  assert.equal(env.CHECKIN_KV.read("channels")[0].options.runner, "gha_browser");
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult, undefined);
  assert.equal(env.CHECKIN_KV.read("last_run"), null);
});

test("normal KV saves preserve a confirmed check-in marker and discard transient snapshot metadata", async () => {
  const env = makeEnv(), snapshot = await channelSnapshot(env);
  const current = applyChannelResult(snapshot, { ok: true });
  const response = await apiCall(env, "/api/kv/channels", { channels: [current] });
  assert.equal(response.status, 200);
  assert.deepEqual(env.CHECKIN_KV.read("channels")[0].lastCheckinResult, current.lastCheckinResult);
  assert.deepEqual(env.CHECKIN_KV.read("channels")[0].lastCheckinAttempt, current.lastCheckinAttempt);
  assert.equal(env.CHECKIN_KV.read("channels")[0].executionContext, undefined);
});

test("stale callbacks cannot apply to a reused channel name with a different type, URL or ID", async () => {
  const current = { ...channel(), id: "current-id" };
  for (const identity of [{ type: "sub2api" }, { baseUrl: "https://old.invalid" }, { channelId: "deleted-id" }]) {
    const env = makeEnv([current]);
    const response = await callback(env, [failure({ ok: true, ...identity })]);
    const data = await response.json();
    assert.equal(data.merged, 0);
    assert.equal(data.ignored, 1);
    assert.deepEqual(env.CHECKIN_KV.read("channels"), [current]);
    assert.equal(env.CHECKIN_KV.writes.length, 0);
  }
  const disabled = { ...current, enabled: false };
  const env = makeEnv([disabled]);
  assert.equal((await (await callback(env, [failure({ ok: true })])).json()).ignored, 1);
  assert.deepEqual(env.CHECKIN_KV.read("channels"), [disabled]);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});
function mockWorkerOutbound(env, { githubStatus = 204, onDispatch = async () => {} } = {}) {
  const calls = [], messages = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ path: u.pathname, body });
    if (u.origin === fakeHub && ["/api/gh/result", "/api/gh/dispatch"].includes(u.pathname)) {
      return worker.fetch(new Request(url, init), env);
    }
    if (u.hostname === "api.github.com" && u.pathname === "/repos/mock-owner/mock-repo/dispatches") {
      await onDispatch(body.client_payload);
      return githubStatus === 204 ? new Response(null, { status: 204 }) : Response.json({ message: "mock unavailable" }, { status: githubStatus });
    }
    if (u.hostname === "api.telegram.org" && u.pathname.endsWith("/sendMessage")) {
      messages.push(body.text);
      return Response.json({ ok: true, result: {} });
    }
    return blockedFetch();
  };
  return { calls, messages };
}

test("workflow queues multiple dispatches instead of replacing a pending browser run", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/checkin.yml", import.meta.url), "utf8");
  const concurrency = workflow.match(/^concurrency:\r?\n((?:[ \t]+[^\r\n]*\r?\n|\r?\n)*)/m)?.[1];
  assert.ok(concurrency, "workflow must preserve the shared check-in queue");
  assert.match(concurrency, /^  group: checkin\s*$/m);
  assert.match(concurrency, /^  cancel-in-progress: false\s*$/m);
  assert.match(concurrency, /^  queue: max\s*$/m);
});

test("manual and repository dispatches run only their selected executor jobs", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/checkin.yml", import.meta.url), "utf8");
  const condition = name => {
    const block = workflow.match(new RegExp(`^  ${name}:\\r?\\n    if: \\$\\{\\{ (.*) \\}\\}`, "m"));
    assert.ok(block, `${name} job condition must be tested`);
    return block[1];
  };
  const conditions = [condition("api"), condition("browser")];
  for (const event of ["repository_dispatch", "workflow_dispatch"]) {
    for (const [selected, expected] of [["gha_api", [true, false]], ["gha_browser", [false, true]], ["gha_api,gha_browser", [true, true]]]) {
      const context = { github: { event_name: event, event: { client_payload: { runners: selected.split(",") } } },
        inputs: { runners: selected }, always: () => true, contains: (value, needle) => !!value?.includes(needle) };
      assert.deepEqual(conditions.map(expression => vm.runInNewContext(expression, context)), expected, `${event}: ${selected}`);
    }
  }
});

test("runOne preserves refreshed tokens, retry metadata, quota and lottery without another HTTP retry", async () => {
  const tokens = { accessToken: "mock-access", userId: "42", authSession: "" };
  const lottery = { ok: true, message: "抽奖 1 次：mock reward" };
  for (const ok of [true, false]) {
    let actionCalls = 0;
    const input = channel();
    input.options.apiOnly = true;
    const r = await runOne(input, "gha_api", async (type, action, active) => {
      actionCalls++;
      assert.equal(type, "newapi");
      assert.equal(action, "checkin");
      assert.equal(active, input);
      return { ok, message: ok ? "签到成功" : "HTTP 503", tokens, attempts: 3, maxAttempts: 3,
        result: { reward: 50, lottery }, user: { quota: 25000000, username: "mock-user" } };
    });
    assert.equal(actionCalls, 1);
    assert.equal(r.ok, ok);
    assert.deepEqual(r.newTokens, tokens);
    assert.equal(r.attempts, 3);
    assert.equal(r.maxAttempts, 3);
    assert.equal(r.apiOnly, true);
    assert.equal(r.quotaInfo.lastReward, 50);
    assert.deepEqual(r.lottery, lottery);
  }
});

test("HTTP executor echoes the original execution snapshot on success and early failures", async () => {
  const env = makeEnv(), snapshot = await channelSnapshot(env);
  for (const mode of ["success", "exception", "no-waf"]) {
    const result = await runOne({ ...snapshot, name: "offline-no-waf-snapshot" }, mode === "no-waf" ? "gha_browser" : "gha_api", async () => {
      if (mode === "exception") throw new Error("mock network error");
      return { ok: true, tokens: { accessToken: "rotated" } };
    });
    assert.deepEqual(result.executionContext, snapshot.executionContext);
    assert.equal(result.ok, mode === "success");
  }
});

test("API-only persists pending before dispatch and cannot overwrite an immediate browser success", async () => {
  const env = makeEnv([channel(), channel("Regular browser", "sub2api", "gha_browser")]);
  const { calls, messages } = mockWorkerOutbound(env, { onDispatch: async (payload) => {
    assert.deepEqual(payload.runners, ["gha_browser"]);
    assert.deepEqual(payload.names, ["Future API"]);
    const stored = env.CHECKIN_KV.read("channels")[0];
    assert.equal(stored.lastResult.pending, true);
    assert.equal(stored.lastResult.ok, false);
    assert.equal(stored.auth.userId, "42");
    assert.equal(stored.auth.authSession, "");
    await callback(env, [{ name: "Future API", ok: true, runner: "gha_browser", pending: false, message: "签到成功 $50" }]);
  } });
  let artifact;
  const input = failure();
  const result = await reportWithBrowserFallback([input], ["gha_api"], {
    writeFallback: (names) => { artifact = names; },
  });
  assert.deepEqual(artifact, []);
  assert.equal(result[0].pending, true);
  assert.equal(result[0].ok, false);
  assert.match(result[0].message, /^HTTP通道未完成，正在自动转浏览器，等待最终结果/);
  assert.ok(result[0].message.includes(input.message));
  assert.equal(result[0].attempts, 1);
  assert.deepEqual(result[0].newTokens, input.newTokens);
  assert.equal(input.pending, undefined);
  const paths = calls.filter((c) => ["/api/gh/result", "/api/gh/dispatch"].includes(c.path)).map((c) => c.path);
  assert.deepEqual(paths, ["/api/gh/result", "/api/gh/dispatch"]);
  assert.match(messages[0], /成功 0\/1 · 待确认1/);
  assert.match(messages[0], /⏳ <b>Future API<\/b>/);
  assert.ok(!messages[0].includes("❌"));
  assert.match(messages[1], /成功 1\/1/);
  assert.ok(!messages[1].includes("待确认"));
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.pending, false);
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.ok, true);
});

test("API fallback excludes regular browser channels whether pending or already successful", async () => {
  for (const pending of [true, false]) {
    const regular = [
      channel("Jianzhile", "newapi", "gha_browser"),
      channel("SeekAi", "newapi", "gha_browser"),
      channel("NodeSeek", "nodeseek", "gha_browser"),
      channel("linux.sb", "linuxsb", "gha_browser"),
    ].map((ch) => ({ ...ch, lastResult: {
      ok: !pending, pending, action: "checkin", at: 123,
      summary: pending ? "awaiting browser result" : "check-in successful",
    } }));
    const env = makeEnv([channel(), ...regular]);
    const { calls, messages } = mockWorkerOutbound(env);
    const input = failure();
    const results = await reportWithBrowserFallback([input], ["gha_api"], {
      writeFallback: () => {},
    });
    const dispatches = calls.filter((call) => call.path.endsWith("/dispatches"));
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0].body.client_payload.runners, ["gha_browser"]);
    assert.deepEqual(dispatches[0].body.client_payload.names, ["Future API"]);
    assert.deepEqual(env.CHECKIN_KV.read("channels").slice(1), regular);
    assert.equal(results.length, 1);
    assert.equal(results[0].pending, true);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /成功 0\/1 · 待确认1/);
    for (const ch of regular) assert.ok(!messages[0].includes(ch.name));
  }
});

test("a rejected stale API report cannot start another browser check-in", async () => {
  const current = { ...channel(), lastResult: { ok: true, action: "checkin", at: Date.now() } };
  const env = makeEnv([current]), { calls } = mockWorkerOutbound(env);
  let artifact;
  const results = await reportWithBrowserFallback([failure()], ["gha_api"], { writeFallback: names => { artifact = names; } });
  assert.equal(calls.some(call => call.path === "/api/gh/dispatch"), false);
  assert.deepEqual(env.CHECKIN_KV.read("channels"), [current]);
  assert.deepEqual(artifact, []);
  assert.equal(results[0].pending, false);
  assert.equal(results[0].ignored, true);
});

test("same-run artifacts contain only failures acknowledged by the callback", async () => {
  let artifact;
  const inputs = [failure(), failure({ name: "Stale" })];
  const result = await reportWithBrowserFallback(inputs, ["gha_api", "gha_browser"], {
    writeFallback: names => { artifact = names; },
    reportResults: async () => ({ ok: true, merged: 1, count: 2, accepted: [{ name: "Future API" }] }),
    dispatch: async () => assert.fail("same-run handoff uses only its artifact"),
  });
  assert.deepEqual(artifact, ["Future API"]);
  assert.equal(result[1].ignored, true);
  assert.equal(result[1].pending, false);
});

test("combined executors partition named channels and single-executor overrides stay exact", () => {
  const channels = [channel("API"), channel("Browser", "newapi", "gha_browser"), channel("Worker", "sub2api", "worker"),
    { ...channel("Disabled"), enabled: false }];
  const names = channels.map(channel => channel.name), both = ["gha_api", "gha_browser"];
  assert.deepEqual(selectRunnerChannels(channels, both, names, "gha_api").map(channel => channel.name), ["API", "Worker"]);
  assert.deepEqual(selectRunnerChannels(channels, both, names, "gha_browser").map(channel => channel.name), ["Browser"]);
  assert.deepEqual(selectRunnerChannels(channels, ["gha_api"], ["Browser"], "gha_api").map(channel => channel.name), ["Browser"]);
  assert.deepEqual(selectRunnerChannels(channels, both, [], "gha_api"), []);
  assert.deepEqual(selectRunnerChannels(channels, both, null, "gha_api").map(channel => channel.name), ["API"]);
});

test("acknowledged fallback receipts bind refreshed credentials across dispatch and artifact handoffs", async t => {
  let clock = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => clock);
  for (const runners of [["gha_api"], ["gha_api", "gha_browser"]]) {
    const env = makeEnv(), snapshot = await channelSnapshot(env);
    const { calls } = mockWorkerOutbound(env);
    clock += 1000;
    let artifact;
    await reportWithBrowserFallback([failure({ executionContext: snapshot.executionContext })], runners, { writeFallback: value => { artifact = value; } });
    const saved = env.CHECKIN_KV.read("channels")[0];
    const entry = runners.length === 1 ? calls.find(call => call.path.endsWith("/dispatches")).body.client_payload.continuations[0] : artifact[0];
    assert.equal(entry.name, saved.name);
    assert.equal(entry.executionContext.id, snapshot.executionContext.id);
    assert.equal(entry.executionContext.fingerprint, await channelExecutionFingerprint(saved));
    assert.notEqual(entry.executionContext.fingerprint, snapshot.executionContext.fingerprint);
  }
});

test("handoffs recheck success and configuration changes but allow intervening read-only queries", async t => {
  let clock = Date.parse("2026-11-29T08:30:00+08:00");
  t.mock.method(Date, "now", () => clock);
  for (const mode of ["success", "edit", "query"]) {
    const env = makeEnv(), snapshot = await channelSnapshot(env), { calls } = mockWorkerOutbound(env);
    clock += 1000;
    await reportWithBrowserFallback([failure({ executionContext: snapshot.executionContext })], ["gha_api"], {
      writeFallback() {}, reportResults: async results => {
        const receipt = await report(results);
        const channels = env.CHECKIN_KV.read("channels");
        clock += 1000;
        if (mode === "success") channels[0] = applyChannelResult(channels[0], { ok: true }, { at: clock });
        else if (mode === "edit") channels[0].auth.token = "edited-after-callback";
        else channels[0] = applyChannelResult(channels[0], { ok: true }, { action: "me", at: clock });
        await env.CHECKIN_KV.put("channels", JSON.stringify(channels));
        return receipt;
      },
    });
    assert.equal(calls.some(call => call.path.endsWith("/dispatches")), mode === "query");
    assert.equal(calls.filter(call => call.path === "/api/gh/result").length, 1);
  }
});

test("missing or ambiguous acknowledgments never broaden browser fallback", async () => {
  for (const receipt of [false, undefined, {}, { ok: true, merged: 0, count: 1 }, { accepted: [{ name: "Other" }] }, { accepted: [null] }]) {
    let artifact;
    await reportWithBrowserFallback([failure()], ["gha_api", "gha_browser"], {
      writeFallback: names => { artifact = names; }, reportResults: async () => receipt,
      dispatch: async () => assert.fail("unacknowledged work must stop"),
    });
    assert.deepEqual(artifact, []);
  }
});

test("a terminal verification notice survives the callback without changing outcome or duplicating a pending notice", async () => {
  const env = makeEnv();
  const { messages } = mockWorkerOutbound(env);
  const result = { name: "Future API", ok: false, message: "验证未完成", diagnostic: {
    code: "WAF_CHALLENGE", stage: "checkin", verification: "turnstile", private: "never-persist" } };
  assert.equal((await callback(env, [result])).status, 200);
  const saved = env.CHECKIN_KV.read("channels")[0];
  assert.equal(saved.lastResult.ok, false);
  assert.equal(saved.lastResult.diagnostic.verification, "turnstile");
  assert.equal(saved.lastResult.diagnostic.private, undefined);
  assert.equal(saved.lastCheckinResult, undefined);
  assert.match(messages[0], /Turnstile.*手动处理/);
  assert.doesNotMatch(formatCheckinReport("test", [{ ...result, pending: true }]), /手动处理/);
  assert.doesNotMatch(formatCheckinReport("test", [{ ...result, ok: true }]), /手动处理/);
});

test("empty executor selections do not send an empty callback", async () => {
  let artifact;
  assert.deepEqual(await reportWithBrowserFallback([], ["gha_api"], {
    writeFallback: names => { artifact = names; },
    reportResults: async () => assert.fail("no selected channels must not report"),
  }), []);
  assert.deepEqual(artifact, []);
});

test("dispatch rejects malformed bodies, empty selections and unsupported runners without broadening scope", async () => {
  const env = makeEnv();
  for (const body of [null, [], "invalid", { runners: [] }, { runners: ["worker"] },
    { runners: ["gha_api", "invalid"] }, { names: "Future API" }, { names: [42] },
    { names: ["Future API"], continuations: [] }, { names: ["Future API"], continuations: [null] }]) {
    const response = await apiCall(env, "/api/gh/dispatch", body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  for (const names of [[], ["removed channel"]]) {
    assert.equal((await apiCall(env, "/api/gh/dispatch", { runners: ["gha_api"], names })).status, 422);
  }
  const request = new Request(`${fakeHub}/api/gh/dispatch`, { method: "POST",
    headers: { "X-Access-Password": env.ACCESS_PASSWORD, "Content-Type": "application/json" }, body: "{" });
  assert.equal((await worker.fetch(request, env)).status, 400);
});

test("browser callback keeps the HTTP 526 evidence and explains the origin certificate failure in both KV and report", async () => {
  const env = makeEnv();
  const { messages } = mockWorkerOutbound(env);
  const result = { name: "Future API", ok: false, message: "空 token 直签 HTTP 526：HTTP 526 ｜ 各出口：直连 → HTTP 526" };
  assert.equal((await callback(env, [result])).status, 200);
  const last = env.CHECKIN_KV.read("channels")[0].lastResult;
  assert.equal(last.ok, false);
  assert.match(last.summary, /源站 TLS 证书无效.*HTTP 526/);
  assert.match(messages[0], /源站 TLS 证书无效/);
});

test("Worker keeps special hosts on their API adapters, even when the status query encounters a challenge", async () => {
  const channels = ["jarvisai.to", "openminds.one"].map(host => ({ ...channel(host, "sub2api", "worker", { accessToken: "fixture" }), baseUrl: `https://${host}` }));
  const requests = [], runners = [];
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    if (target.hostname === "api.github.com") {
      runners.push(...JSON.parse(init.body).client_payload.runners);
      return new Response(null, { status: 204 });
    }
    requests.push(target.pathname);
    return new Response("<html>Just a moment...</html>", { status: 403 });
  };
  const outcomes = await batchCheckinCore(channels, makeEnv(channels));
  assert.deepEqual([...new Set(requests)], ["/perks/api/status", "/claim/api/status"]);
  assert.deepEqual(runners, ["gha_api"]);
  assert.ok(outcomes.every(o => o.result.diagnostic.code === "WAF_CHALLENGE" && o.via === "gha_api"));
});

test("Jarvis and OpenMinds keep the dedicated API failure instead of a generic browser 404", async () => {
  const channels = ["jarvisai.to", "openminds.one"].map(host => ({ ...channel(host, "sub2api", "gha_browser"), baseUrl: `https://${host}/` }));
  const runners = ["gha_api", "gha_browser"];
  assert.deepEqual(selectRunnerChannels(channels, runners, null, "gha_api"), channels);
  assert.deepEqual(selectRunnerChannels(channels, runners, null, "gha_browser"), []);
  const failures = channels.map(({ name, type, baseUrl }) => failure({ name, type, baseUrl, message: "签到状态查询失败 HTTP 502", needsBrowser: false }));
  failures[1].needsBrowser = true;
  failures[1].message = "登录需要人机验证";
  for (const selected of [["gha_api"], runners]) {
    const results = await reportWithBrowserFallback(failures, selected, {
      reportResults: async values => { assert.deepEqual(values, failures); return true; },
      writeFallback: names => assert.deepEqual(names, []),
      dispatch: () => assert.fail("must not start a generic browser job"),
    });
    assert.deepEqual(results, failures);
  }
});

test("apiOnly channels keep gha_api failures terminal instead of dispatching browsers", async () => {
  const env = makeEnv();
  const { calls, messages } = mockWorkerOutbound(env);
  const input = { ...failure({ needsBrowser: false, message: "HTTP 403" }), apiOnly: true };
  let fallbackList;
  const result = await reportWithBrowserFallback([input], ["gha_api"], {
    writeFallback: (names) => { fallbackList = names; },
  });
  assert.deepEqual(fallbackList, []);
  assert.equal(result[0].pending, undefined);
  assert.equal(result[0].message, "HTTP 403");
  assert.equal(calls.some((call) => call.path === "/api/gh/dispatch"), false);
  assert.ok(messages[0].includes("❌ <b>Future API</b>"));
});

test("failed independent dispatch reports only affected channels as terminal failures", async () => {
  const env = makeEnv([channel(), channel("Healthy")]);
  const { calls, messages } = mockWorkerOutbound(env, { githubStatus: 503 });
  const good = { name: "Healthy", type: "newapi", runner: "gha_api", ok: true, message: "今日已签" };
  const result = await reportWithBrowserFallback([failure(), good], ["gha_api"], { writeFallback: () => {} });
  assert.equal(result[0].pending, false);
  assert.equal(result[0].ok, false);
  assert.match(result[0].message, /浏览器任务启动失败/);
  assert.match(result[0].message, /Turnstile token为空/);
  assert.equal(result[1], good);
  const reports = calls.filter((c) => c.path === "/api/gh/result");
  assert.equal(reports.length, 2);
  assert.equal(reports[0].body.results[0].pending, true);
  assert.deepEqual(reports[1].body.results.map((r) => r.name), ["Future API"]);
  assert.equal(reports[1].body.results[0].pending, false);
  assert.match(messages[0], /待确认1/);
  assert.match(messages[1], /❌ <b>Future API<\/b>：HTTP通道未完成，浏览器任务启动失败/);
  assert.ok(!messages[1].includes("⏳"));
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.pending, false);
});

test("same-run browser uses artifact handoff only for supported, non-permanent API failures", async () => {
  const input = [failure(), failure({ name: "Transient", needsBrowser: false, message: "HTTP 503", attempts: 3 }),
    failure({ name: "Unsupported", type: "agentrouter" }),
    failure({ name: "Permanent", needsBrowser: false, message: "密码错误" }),
    failure({ name: "Browser failed", runner: "gha_browser" })];
  let artifact, reports = 0;
  const result = await reportWithBrowserFallback(input, ["gha_api", "gha_browser"], {
    writeFallback: (names) => { artifact = names; },
    reportResults: async (r) => { reports++; assert.equal(r[0].pending, true); return true; },
    dispatch: async () => assert.fail("same-run must not reverse-dispatch"),
  });
  assert.deepEqual(artifact, ["Future API", "Transient"]);
  assert.equal(reports, 1);
  assert.equal(result[1].pending, true);
  assert.ok(result.slice(2).every((r) => !r.pending));
});

test("permanent credential/status/code failures and unsupported types never become pending or dispatch", async () => {
  const rawResults = [
    { message: "密码错误" }, { message: "invalid access token" }, { message: "缺少凭证" },
    { message: "endpoint unavailable", httpStatus: 404 }, { message: "denied", httpStatus: 401 },
    { message: "denied", httpStatus: 403 }, { message: "revoked", raw: { code: "AUTH_SESSION_REVOKED" } },
    { message: "final failure", retryable: false },
  ];
  const results = [];
  for (const raw of rawResults) {
    results.push(await runOne(channel(), "gha_api", async () => ({ ok: false, attempts: 1, maxAttempts: 3, ...raw })));
  }
  results.push(failure({ type: "agentrouter" }));
  let reports = 0;
  const reported = await reportWithBrowserFallback(results, ["gha_api"], {
    writeFallback: (names) => assert.deepEqual(names, []),
    reportResults: async () => { reports++; return true; },
    dispatch: async () => assert.fail("permanent/unsupported failure must not dispatch"),
  });
  assert.equal(reports, 1);
  assert.ok(reported.every((r) => !r.pending && !r.ok));
});

test("dispatch returns a real boolean requiring HTTP and business success, including malformed/throwing responses", async () => {
  for (const [status, body, expected] of [[200, { ok: true }, true], [200, { ok: false }, false],
    [503, { ok: true }, false], [401, { ok: false }, false], [200, {}, false]]) {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), `${fakeHub}/api/gh/dispatch`);
      assert.deepEqual(JSON.parse(init.body), { runners: ["gha_browser"], names: ["Future API"] });
      return Response.json(body, { status });
    };
    const value = await dispatchBrowserFallback(["Future API"]);
    assert.equal(typeof value, "boolean");
    assert.equal(value, expected);
  }
  globalThis.fetch = async () => new Response("not json", { status: 200 });
  assert.equal(await dispatchBrowserFallback(["Future API"]), false);
  globalThis.fetch = async () => { throw new Error("mock connection refused"); };
  assert.equal(await dispatchBrowserFallback(["Future API"]), false);
});

test("report failures prevent a newer independent run from starting before persistence", async () => {
  for (const [status, body] of [[503, { ok: true }], [200, { ok: false }]]) {
    globalThis.fetch = async () => Response.json(body, { status });
    await assert.rejects(report([failure()]), /回传结果失败/);
  }
  await assert.rejects(reportWithBrowserFallback([failure()], ["gha_api"], {
    writeFallback: () => {}, reportResults: async () => { throw new Error("mock persist failure"); },
    dispatch: async () => assert.fail("dispatch cannot precede persistence"),
  }), /mock persist failure/);
  const reports = [];
  const result = await reportWithBrowserFallback([failure()], ["gha_api"], {
    writeFallback: () => {}, reportResults: async (r) => { reports.push(r); return false; },
    dispatch: async () => assert.fail("skipped persistence cannot dispatch"),
  });
  assert.equal(reports.length, 1);
  assert.equal(result[0].pending, false);
  assert.equal(result[0].ignored, true);
});

test("TG pending/degraded stats do not count unconfirmed placeholders as success and preserve escaping/lottery splitting", () => {
  const reportText = formatCheckinReport("Report <x>", [
    { name: "Good", ok: true, message: "签到成功" },
    { name: "Pending <&>", ok: false, pending: true, message: "等待 <result> · 抽奖 1 次：奖励<&>" },
    { name: "Old placeholder", ok: true, degraded: true, message: "已分发" },
    { name: "Bad", ok: false, message: "密码错误" },
  ], "extra <&>");
  assert.match(reportText, /成功 1\/4 · 待确认2 · extra &lt;&amp;&gt;/);
  assert.match(reportText, /⏳ <b>Pending &lt;&amp;&gt;<\/b>：等待 &lt;result&gt;/);
  assert.match(reportText, /⏳ <b>Old placeholder<\/b>/);
  assert.equal(reportText.split("❌").length - 1, 1);
  assert.equal(reportText.split("抽奖 1 次").length - 1, 1);
  assert.match(reportText, /🎰 <b>Pending &lt;&amp;&gt;<\/b> 抽奖：抽奖 1 次：奖励&lt;&amp;&gt;/);
  assert.equal(formatCheckinReport("Report", [{ name: "Good", ok: true, message: "ok" }]),
    "<b>Report</b>\n成功 1/1\n✅ <b>Good</b>：ok");
});

test("callback saves only allowed credentials, NewAPI aliases, cleared authSession and IP-independent cookies", async () => {
  const env = makeEnv([channel("Future API", "newapi", "gha_api", { password: "mock-old-password", authSession: "mock-old-session" }),
    channel("Alias", "newapi"), channel("Sub", "sub2api"), channel("Forum", "nodeseek", "gha_browser", { cookie: "session=mock-old" }), channel("Degraded")]);
  const { messages } = mockWorkerOutbound(env);
  const results = [failure({ pending: true, newTokens: { accessToken: "mock-new-access", refreshToken: "mock-refresh",
    accessExpiresAt: 1234567890, userId: "42", authSession: "", cookie: "session=mock-session; cf_clearance=mock-clearance; acw_tc=mock-waf",
    password: "mock-injected", email: "injected@invalid", turnstileToken: "mock-injected", arbitrary: "mock-injected" } }),
    { name: "Alias", ok: true, message: "ok", newTokens: { token: "mock-alias-token", newApiUser: 43 } },
    { name: "Sub", ok: true, message: "ok", newTokens: { accessToken: "mock-sub-access", userId: 44, authSession: null } },
    { name: "Forum", ok: true, message: "ok", newTokens: { cookie: "cf_clearance=mock-only-waf" } }];
  assert.equal((await callback(env, results, "mock-wrong-secret")).status, 401);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
  const response = await callback(env, results);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).merged, 4);
  const [future, alias, sub, forum] = env.CHECKIN_KV.read("channels");
  assert.equal(future.auth.accessToken, "mock-new-access");
  assert.equal(future.auth.token, "mock-new-access");
  assert.equal(future.auth.refreshToken, "mock-refresh");
  assert.equal(future.auth.accessExpiresAt, 1234567890);
  assert.equal(future.auth.userId, "42");
  assert.equal(future.auth.newApiUser, "42");
  assert.equal(future.auth.authSession, "");
  assert.equal(future.auth.password, "mock-old-password");
  assert.equal(future.auth.cookie, "session=mock-session; acw_tc=mock-waf");
  for (const key of ["email", "turnstileToken", "arbitrary"]) assert.equal(future.auth[key], undefined);
  assert.equal(alias.auth.token, "mock-alias-token");
  assert.equal(alias.auth.accessToken, "mock-alias-token");
  assert.equal(alias.auth.userId, 43);
  assert.equal(sub.auth.userId, 44);
  assert.equal(sub.auth.token, undefined);
  assert.equal(sub.auth.authSession, "");
  assert.equal(forum.auth.cookie, "session=mock-old");
  assert.equal(future.lastResult.pending, true);
  assert.equal(future.lastResult.attempts, 1);
  assert.equal(future.lastResult.maxAttempts, 3);
  const flat = env.CHECKIN_KV.read("last_run").results;
  assert.equal(flat[0].pending, true);
  assert.equal(flat[0].attempts, 1);
  assert.equal(flat[0].maxAttempts, 3);
  assert.ok(flat.every((r) => !r.newTokens && !r.tokens));
  assert.match(messages[0], /成功 3\/4 · 待确认1/);
  assert.ok(!messages[0].includes("mock-new-access"));
  await callback(env, [{ name: "Future API", ok: false, pending: false, message: "浏览器任务启动失败" }]);
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.pending, false);
  assert.match(messages[1], /❌/);
  const ignored = await callback(env, [{ name: "Alias", ok: true, degraded: true, message: "已分发，等待结果" }]);
  assert.equal((await ignored.json()).ignored, 1);
  assert.equal(env.CHECKIN_KV.read("channels")[1].lastResult.pending, false);
  assert.equal(messages.length, 2);
  await callback(env, [{ name: "Degraded", ok: true, degraded: true, message: "已分发，等待结果" }]);
  assert.equal(env.CHECKIN_KV.read("channels")[4].lastResult.pending, true);
  assert.equal(env.CHECKIN_KV.read("last_run").results[0].pending, true);
  assert.match(messages[2], /成功 0\/1 · 待确认1/);
});

test("publicResult carries attempts and pending while configured/dispatched Worker placeholders remain unconfirmed", async () => {
  const env = makeEnv();
  const { messages } = mockWorkerOutbound(env);
  adapters.newapi = { me: async () => ({ ok: false, degraded: true, message: "awaiting", attempts: 2, maxAttempts: 3 }) };
  const publicResponse = await apiCall(env, "/api/checkin", { channel: channel(), action: "me" });
  assert.equal(publicResponse.status, 200);
  const publicBody = await publicResponse.json();
  assert.equal(publicBody.pending, true);
  assert.equal(publicBody.attempts, 2);
  assert.equal(publicBody.maxAttempts, 3);
  const batch = await (await apiCall(env, "/api/batch", { channels: [channel()] })).json();
  assert.equal(batch.results[0].pending, true);
  assert.equal(batch.results[0].ok, false);
  assert.match(messages.at(-1), /成功 0\/1 · 待确认1/);
  const scheduled = await runScheduled(env);
  assert.equal(scheduled.results[0].pending, true);
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.pending, true);
  assert.equal(scheduled.tg, null);
  assert.match(env.CHECKIN_KV.read("last_run").results[0].message, /已按配置通道 gha_api 分发/);
  const selected = await runSelectedCheckin(env, { selection: channel() });
  assert.equal(selected.results[0].pending, true);
  assert.match(selected.message, /待确认1/);
  assert.ok(!selected.message.includes("成功完成"));
});

test("GitHub dispatch timeout becomes a terminal failure instead of a stuck pending retry", async t => {
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.signal.aborted, true);
    throw init.signal.reason;
  };

  const [outcome] = await batchCheckinCore([channel()], makeEnv());

  assert.equal(outcome.via, "worker");
  assert.equal(outcome.result.pending, undefined);
  assert.match(outcome.result.message, /GitHub Actions 分发请求超时/);
});

test("scheduled report hides GHA placeholders and keeps completed failures visible", async () => {
  const env = makeEnv([channel(), channel("Permanent Failure", "newapi", "worker")]);
  const { messages } = mockWorkerOutbound(env);
  adapters.newapi = { checkin: async () => ({ ok: false, message: "密码错误" }) };

  const scheduled = await runScheduled(env);

  assert.equal(scheduled.results.length, 2);
  assert.equal(scheduled.results[0].pending, true);
  assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.pending, true);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /成功 0\/1/);
  assert.ok(!messages[0].includes("Future API"));
  assert.match(messages[0], /❌ <b>Permanent Failure<\/b>：密码错误/);
});

test("Worker degraded placeholders preserve pending/retry metadata; dispatch errors return a terminal failure", async () => {
  const env = makeEnv([channel("Future API", "newapi", "worker")]);
  const retryChannel = { ...channel("Future API", "newapi", "worker"), options: { runner: "worker", retryCount: 2 } };
  adapters.newapi = { checkin: async () => ({ ok: false, needsBrowser: true, message: "Turnstile token为空",
    tokens: { userId: "42" }, attempts: 1, maxAttempts: 3 }) };
  mockWorkerOutbound(env);
  const [pending] = await batchCheckinCore([retryChannel], env);
  assert.equal(pending.result.ok, false);
  assert.equal(pending.result.pending, true);
  assert.equal(pending.result.degraded, true);
  assert.equal(pending.result.attempts, 1);
  assert.equal(pending.result.maxAttempts, 3);
  assert.equal(pending.via, "gha_browser");
  mockWorkerOutbound(env, { githubStatus: 503 });
  const [failed] = await batchCheckinCore([retryChannel], env);
  assert.equal(failed.result.ok, false);
  assert.ok(!failed.result.pending && !failed.result.degraded);
  assert.match(failed.result.message, /GHA 分发失败/);
});
