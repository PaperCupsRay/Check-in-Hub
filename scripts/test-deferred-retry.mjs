/** Offline durable retry/callback tests. All clocks and network calls are controlled. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test, afterEach } from "node:test";
import { memoryKV, loadWorker } from "./test-helpers.mjs";
import { getChannels, putChannels } from "../src/kv.js";
import { DEFERRED_RETRY_CRON, DEFERRED_RETRY_DELAYS, DEFERRED_CHANNEL_REQUEST_LIMIT, deferredRetryKey, scheduleDeferredRetry, runDeferredRetries } from "../src/deferred-retry.js";
import { adapters } from "../src/adapters/index.js";
import { channelFetch } from "../src/channel-transport.js";
import { applyChannelResult } from "../src/channel-state.js";
import { runOne } from "./gha-checkin.mjs";

const { default: worker } = await loadWorker();
const nativeFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("No live network requests allowed");
afterEach(() => { globalThis.fetch = async () => assert.fail("No live network requests allowed"); });
process.on("exit", () => { globalThis.fetch = nativeFetch; });
const start = Date.parse("2026-11-29T00:30:00Z");
const ch = (extra = {}) => ({ id: "agent-id", name: "Agent Router", type: "agentrouter", baseUrl: "https://agent.invalid",
  auth: { username: "fixture-user", password: "fixture-password", cookie: "session=old" }, options: { runner: "worker" }, ...extra });
const failure = () => ({ ok: false, retryable: true, deferRetry: true, httpStatus: 200,
  message: "login received HTML", diagnostic: { code: "WAF_CHALLENGE", stage: "login", httpStatus: 200,
    contentType: "text/html", responseKind: "html", provider: "cloudflare", jsonFields: [] } });
const envFor = channels => ({ CRON_SECRET: "synthetic-callback-secret", CHECKIN_KV: memoryKV({ channels }) });
async function seed(env, now = start, result = failure()) {
  const channels = await getChannels(env);
  const plan = await scheduleDeferredRetry(env, channels[0], result, now);
  channels[0].lastResult = { ok: false, pending: true, action: "checkin", at: now, summary: "GHA failed; queued", deferredRetry: plan };
  await putChannels(env, channels);
  return plan;
}
const stored = env => env.CHECKIN_KV.read("channels")[0];
const job = async env => env.CHECKIN_KV.read(await deferredRetryKey(stored(env)));
const callback = (env, result) => worker.fetch(new Request("https://hub.invalid/api/gh/result", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ secret: env.CRON_SECRET, results: [{ name: "Agent Router", ...result }] }),
}), env);

test("queued retries reject account edits and legacy jobs without an account binding", async () => {
  for (const legacy of [false, true]) {
    const env = envFor([ch()]);
    const plan = await seed(env);
    if (legacy) {
      const current = await job(env);
      delete current.authFingerprint;
      await env.CHECKIN_KV.put(await deferredRetryKey(stored(env)), JSON.stringify(current));
    } else {
      const channels = await getChannels(env);
      channels[0].auth.username = "new-account";
      await putChannels(env, channels);
    }
    await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => assert.fail("old task must not execute") });
    assert.equal((await job(env)).status, "done");
    assert.equal(stored(env).lastResult.pending, false);
    assert.equal(stored(env).lastResult.deferredRetry, undefined);
    assert.ok(!JSON.stringify(await job(env)).includes("fixture-user"));
  }
});

test("rotated credentials remain bound to subsequent deferred attempts", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => ({ ...failure(), tokens: { accessToken: "rotated" } }) });
  const next = stored(env).lastResult.deferredRetry;
  let calls = 0;
  await runDeferredRetries(env, { now: () => next.dueAt, execute: async current => {
    calls++;
    assert.equal(current.auth.accessToken, "rotated");
    return { ok: true };
  } });
  assert.equal(calls, 1);
  assert.equal(stored(env).lastResult.ok, true);
});

test("GHA callback binds its queued retry to the credentials actually persisted", async t => {
  t.mock.method(Date, "now", () => start);
  const env = envFor([ch()]);
  await callback(env, { ...failure(), newTokens: { accessToken: "callback-token", cookie: "session=callback; cf_clearance=ip-bound" } });
  const plan = stored(env).lastResult.deferredRetry;
  let calls = 0;
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async current => {
    calls++;
    assert.equal(current.auth.accessToken, "callback-token");
    assert.equal(current.auth.cookie, "session=callback");
    return { ok: true };
  } });
  assert.equal(calls, 1);
});

test("terminal queue cleanup preserves edits arriving during the queue write", async () => {
  for (const mode of ["exhausted", "account-changed"]) {
    const env = envFor([ch()]);
    const plan = await seed(env);
    if (mode === "exhausted") {
      await env.CHECKIN_KV.put(await deferredRetryKey(stored(env)), JSON.stringify({ ...(await job(env)), attempts: 3 }));
    }
    const manual = { ok: true, action: "checkin", at: plan.dueAt, summary: "new manual success" };
    const put = env.CHECKIN_KV.put;
    env.CHECKIN_KV.put = async (key, value, options) => {
      await put(key, value, options);
      if (key.startsWith("checkin_retry:") && JSON.parse(value).status === "done") {
        const channels = await getChannels(env);
        channels[0].lastResult = manual;
        channels[0].options.fixtureEdit = "keep";
        await put("channels", JSON.stringify(channels));
      }
    };
    await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => {
      const channels = await getChannels(env);
      channels[0].auth.username = "edited-during-attempt";
      await putChannels(env, channels);
      return failure();
    } });
    assert.deepEqual(stored(env).lastResult, manual);
    assert.equal(stored(env).options.fixtureEdit, "keep");
  }
});

test("duplicate callbacks do not move the due time or reset retry counts", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  assert.equal(plan.dueAt, start + 15 * 60000);
  assert.equal(plan.attempts, 0);
  const duplicate = await scheduleDeferredRetry(env, stored(env), failure(), start + 60000);
  assert.deepEqual(duplicate, plan);
  assert.ok(!JSON.stringify(await job(env)).includes("fixture-password"));
  const result = await runDeferredRetries(env, { now: () => plan.dueAt - 1, execute: async () => assert.fail("not due") });
  assert.deepEqual(result.results, []);
});

test("a due retry uses only the failed channel and successful completion cancels future attempts", async () => {
  const healthy = { ...ch(), id: "healthy", name: "Healthy", type: "newapi", lastResult: { ok: true, at: start } };
  const env = envFor([ch(), healthy]);
  const plan = await seed(env);
  let calls = 0;
  const result = await runDeferredRetries(env, { now: () => plan.dueAt, execute: async current => {
    calls++;
    assert.equal(current.id, "agent-id");
    return { ok: true, message: "signed in", tokens: { cookie: "session=fresh", userId: 42 }, user: { quota: 500000 } };
  } });
  assert.equal(calls, 1);
  assert.equal(result.results.length, 1);
  assert.equal(stored(env).lastResult.ok, true);
  assert.equal(stored(env).lastResult.pending, false);
  assert.equal(stored(env).lastResult.deferredRetry, undefined);
  assert.equal(stored(env).auth.cookie, "session=fresh");
  assert.deepEqual(env.CHECKIN_KV.read("channels")[1], healthy);
  await runDeferredRetries(env, { now: () => plan.dueAt + 3600000, execute: async () => assert.fail("already finished") });
});

test("transient retries back off 15/30/60 minutes, stop after three, and cannot restart that day", async () => {
  const env = envFor([ch()]);
  let plan = await seed(env), calls = 0;
  let time = plan.dueAt;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await runDeferredRetries(env, { now: () => time, execute: async () => { calls++; return failure(); } });
    assert.equal((await job(env)).attempts, attempt);
    if (attempt < 3) {
      plan = stored(env).lastResult.deferredRetry;
      assert.equal(plan.dueAt, time + DEFERRED_RETRY_DELAYS[attempt]);
      time = plan.dueAt;
    }
  }
  assert.equal(calls, 3);
  assert.equal(stored(env).lastResult.pending, false);
  assert.equal((await job(env)).status, "done");
  assert.equal(await scheduleDeferredRetry(env, stored(env), failure(), time + 1), null);
  await runDeferredRetries(env, { now: () => time + 3600000, execute: async () => assert.fail("exhausted") });
});

test("permanent failures, unsupported channels, fixed proxies, and explicit GHA routing never enter Worker retries", async () => {
  for (const current of [ch({ enabled: false }), ch({ type: "unsupported-fixture" }), ch({ options: { runner: "gha_api" } }),
    ch({ options: { runner: "worker", proxyUrl: "http://proxy.invalid:1080" } })]) {
    const env = envFor([current]);
    assert.equal(await scheduleDeferredRetry(env, current, failure(), start), null);
  }
  for (const result of [{ ...failure(), retryable: false }, { ...failure(), diagnostic: { code: "AUTH_REJECTED" } },
    { ...failure(), needsBrowser: true }, { ...failure(), deferRetry: false },
    { ...failure(), pending: true }, { ...failure(), ok: true }, { ...failure(), diagnostic: null }]) {
    const env = envFor([ch()]);
    assert.equal(await scheduleDeferredRetry(env, ch(), result, start), null);
  }
});

test("manual success, disabling, proxy changes, and pending manual tasks supersede a queued retry", async () => {
  for (const change of [
    current => { current.lastResult = { ok: true, action: "checkin", at: start + 1000, summary: "manual success" }; },
    current => { current.enabled = false; },
    current => { current.options.proxyUrl = "http://proxy.invalid:1080"; },
    current => { current.lastResult = { ok: false, action: "checkin", pending: true, at: start + 1000 }; },
  ]) {
    const env = envFor([ch()]);
    const plan = await seed(env);
    const channels = await getChannels(env);
    change(channels[0]);
    await putChannels(env, channels);
    const expected = structuredClone(channels[0]);
    if (expected.enabled === false || expected.options.proxyUrl) {
      expected.lastResult = { ...expected.lastResult, pending: false, summary: "渠道已停用或执行通道已变更，已停止旧的补试任务" };
      delete expected.lastResult.deferredRetry;
    }
    await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => assert.fail("superseded") });
    assert.deepEqual(stored(env), expected);
    assert.equal((await job(env)).status, "done");
  }
});

test("a manual success arriving during the request is never overwritten by the retry result", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  const manual = { ok: true, action: "checkin", at: plan.dueAt + 1, summary: "new manual success" };
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => {
    const channels = await getChannels(env);
    channels[0].lastResult = manual;
    channels[0].auth.cookie = "session=manual";
    await putChannels(env, channels);
    return { ...failure(), tokens: { cookie: "session=stale" } };
  } });
  assert.deepEqual(stored(env).lastResult, manual);
  assert.equal(stored(env).auth.cookie, "session=manual");
});

test("disabling or rerouting during execution or its queue writes clears the cancelled pending result", async () => {
  for (const phase of ["running-lease", "execute", "result-queue-write"]) {
    for (const change of [current => { current.enabled = false; }, current => { current.options.runner = "gha_api"; }]) {
      const env = envFor([ch()]), plan = await seed(env);
      const put = env.CHECKIN_KV.put;
      const edit = async () => {
        const channels = await getChannels(env);
        change(channels[0]);
        await put("channels", JSON.stringify(channels));
      };
      let edited = false, calls = 0;
      env.CHECKIN_KV.put = async (key, value, options) => {
        await put(key, value, options);
        if (edited || !key.startsWith("checkin_retry:")) return;
        const record = JSON.parse(value);
        if (phase === "running-lease" && record.status === "running" || phase === "result-queue-write" && record.status === "queued") {
          edited = true;
          await edit();
        }
      };
      const result = await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => {
        calls++;
        if (phase === "execute") await edit();
        return failure();
      } });
      assert.equal(calls, phase === "running-lease" ? 0 : 1);
      assert.deepEqual(result.results, []);
      assert.equal(stored(env).lastResult.pending, false);
      assert.equal(stored(env).lastResult.deferredRetry, undefined);
      assert.equal((await job(env)).status, "done");
    }
  }
});

test("credential changes during a retry discard its old-account result and tokens", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => {
    const channels = await getChannels(env);
    channels[0].auth.username = "new-account";
    channels[0].auth.cookie = "session=new-account";
    await putChannels(env, channels);
    return { ok: true, tokens: { cookie: "session=old-account" }, user: { quota: 99999 } };
  } });
  assert.equal(stored(env).auth.username, "new-account");
  assert.equal(stored(env).auth.cookie, "session=new-account");
  assert.equal(stored(env).lastResult.ok, false);
  assert.equal(stored(env).lastResult.pending, false);
  assert.equal(stored(env).quotaInfo, undefined);
});

test("overlapping ticks share a lease and a live lease is not retried", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  let calls = 0;
  const options = { now: () => plan.dueAt, execute: async () => { calls++; return { ok: true, message: "done" }; } };
  await Promise.all([runDeferredRetries(env, options), runDeferredRetries(env, options)]);
  assert.equal(calls, 1);
  const env2 = envFor([ch()]);
  const plan2 = await seed(env2);
  const key = await deferredRetryKey(stored(env2));
  const active = { ...(await job(env2)), status: "running", attempts: 1, dueAt: plan2.dueAt + 300000 };
  await env2.CHECKIN_KV.put(key, JSON.stringify(active));
  await runDeferredRetries(env2, { now: () => plan2.dueAt, execute: async () => assert.fail("lease active") });
  const duplicate = await scheduleDeferredRetry(env2, stored(env2), failure(), plan2.dueAt);
  assert.equal(duplicate.running, true);
  assert.equal(duplicate.id, plan2.id);
  await runDeferredRetries(env2, { now: () => active.dueAt, execute: async () => ({ ok: true }) });
  assert.equal((await job(env2)).attempts, 2);
});

test("a credential rejection during a delayed attempt stops the remaining schedule", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => ({
    ok: false, retryable: false, message: "password rejected", diagnostic: { code: "AUTH_REJECTED" },
  }) });
  assert.equal((await job(env)).status, "done");
  assert.equal((await job(env)).attempts, 1);
  assert.equal(stored(env).lastResult.pending, false);
});

test("the default executor reuses Worker networking and never redispatches GitHub Actions", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  const paths = [];
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "agent.invalid");
    paths.push(parsed.pathname);
    if (parsed.pathname.endsWith("/logout")) return Response.json({ success: true });
    if (parsed.pathname.endsWith("/login")) return Response.json({ success: true, data: { id: 42, checked_in: true } }, {
      headers: { "Set-Cookie": "session=fresh-session; HttpOnly" },
    });
    assert.equal(parsed.pathname, "/api/user/self");
    assert.match(init.headers.Cookie, /session=fresh-session/);
    return Response.json({ success: true, data: { id: 42, quota: 500000 } });
  };
  await runDeferredRetries(env, { now: () => plan.dueAt });
  assert.equal(stored(env).lastResult.ok, true);
  assert.deepEqual(paths, ["/api/user/logout", "/api/user/login", "/api/user/self"]);
});

test("old-day jobs expire and an interrupted final attempt cannot leave pending forever", async () => {
  const env = envFor([ch()]);
  await seed(env);
  await runDeferredRetries(env, { now: () => start + 86400000, execute: async () => assert.fail("old day") });
  assert.equal((await job(env)).status, "done");
  assert.equal(stored(env).lastResult.pending, false);
  assert.equal(stored(env).lastResult.deferredRetry, undefined);
  const nearMidnight = Date.parse("2026-11-29T15:55:00Z");
  const lateEnv = envFor([ch()]);
  assert.equal(await scheduleDeferredRetry(lateEnv, ch(), failure(), nearMidnight), null);
  assert.equal(lateEnv.CHECKIN_KV.writes.length, 0);
  const env2 = envFor([ch()]);
  const plan = await seed(env2);
  const key = await deferredRetryKey(stored(env2));
  const interrupted = { ...(await job(env2)), attempts: 3, status: "running", dueAt: plan.dueAt };
  await env2.CHECKIN_KV.put(key, JSON.stringify(interrupted));
  await runDeferredRetries(env2, { now: () => plan.dueAt, execute: async () => assert.fail("already consumed") });
  assert.equal(stored(env2).lastResult.pending, false);
  assert.equal(stored(env2).lastResult.deferredRetry, undefined);
});

test("diagnostics survive GHA serialization/callback without raw responses or unknown secret fields", async t => {
  t.mock.method(Date, "now", () => start);
  const env = envFor([ch()]);
  const r = await runOne(ch(), "gha_api", async () => ({ ...failure(), raw: { html: "private-response" },
    diagnostic: { ...failure().diagnostic, raw: "private-response", cookie: "private-cookie", jsonFields: ["success", "private-key"] } }));
  assert.equal(r.deferRetry, true);
  assert.equal(r.diagnostic.code, "WAF_CHALLENGE");
  assert.ok(!JSON.stringify(r).includes("private-"));
  const response = await callback(env, r);
  assert.equal(response.status, 200);
  assert.equal(stored(env).lastResult.pending, true);
  assert.equal(stored(env).lastResult.diagnostic.contentType, "text/html");
  assert.ok(stored(env).lastResult.deferredRetry.dueAt > Date.now());
  const last = env.CHECKIN_KV.read("last_run").results[0];
  assert.match(last.message, /已安排延后补试/);
  assert.equal(last.diagnostic.code, "WAF_CHALLENGE");
  assert.ok(!JSON.stringify(last).includes("private-"));
});

test("late GHA failures cannot undo a successful manual check-in on the same day", async () => {
  const current = ch({ lastResult: { ok: true, action: "checkin", at: Date.now(), summary: "manual success" } });
  const env = envFor([current]);
  const response = await callback(env, failure());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ignored, 1);
  assert.deepEqual(stored(env), current);
  assert.equal(env.CHECKIN_KV.read("last_run"), null);
});

test("manual success during callback queue persistence also wins over the older failure", async () => {
  const env = envFor([ch()]);
  const manual = { ok: true, action: "checkin", pending: false, at: Date.now(), summary: "manual won during callback" };
  const put = env.CHECKIN_KV.put;
  env.CHECKIN_KV.put = async (key, value, options) => {
    await put(key, value, options);
    if (key.startsWith("checkin_retry:")) {
      const channels = await getChannels(env);
      channels[0].lastResult = manual;
      channels[0].auth.cookie = "session=manual-new";
      await put("channels", JSON.stringify(channels));
    }
  };
  const response = await callback(env, failure());
  assert.equal(response.status, 200);
  assert.deepEqual(stored(env).lastResult, manual);
  assert.equal(stored(env).auth.cookie, "session=manual-new");
  assert.equal(env.CHECKIN_KV.read("last_run"), null);
});

test("a successful balance query is not a successful check-in and does not cancel the queued attempt", async () => {
  const env = envFor([ch()]);
  const plan = await seed(env);
  const channels = await getChannels(env);
  channels[0].lastResult = { ok: true, action: "me", at: start + 1000, summary: "balance available" };
  await putChannels(env, channels);
  let calls = 0;
  await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => { calls++; return { ok: true }; } });
  assert.equal(calls, 1);
  assert.equal(stored(env).lastResult.action, "checkin");
});

test("a confirmed check-in followed by other actions cancels queued work and ignores late failures", async t => {
  t.mock.method(Date, "now", () => start + 2000);
  for (const action of ["me", "status", "lottery"]) {
    const env = envFor([ch()]), plan = await seed(env);
    const success = applyChannelResult(stored(env), { ok: true }, { at: start + 1000 });
    const latest = applyChannelResult(success, { ok: false }, { action, at: start + 2000 });
    await putChannels(env, [latest]);
    const response = await callback(env, failure());
    assert.equal((await response.json()).ignored, 1);
    await runDeferredRetries(env, { now: () => plan.dueAt, execute: async () => assert.fail("check-in already succeeded") });
    assert.deepEqual(stored(env), latest);
    assert.equal((await job(env)).status, "done");
    assert.equal(env.CHECKIN_KV.read("last_run"), null);
  }
});

test("the quarter-hour cron processes retries only and never runs the full daily check-in", async () => {
  const env = envFor([ch({ type: "newapi" })]);
  let task;
  worker.scheduled({ cron: DEFERRED_RETRY_CRON }, env, { waitUntil(promise) { task = promise; } });
  assert.deepEqual((await task).results, []);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.ok(toml.includes('"30 0 * * *"'));
  assert.ok(toml.includes(JSON.stringify(DEFERRED_RETRY_CRON)));
});

test("Sub2API temporary login failures travel through GHA callback and retry on their own adapter", async t => {
  t.mock.method(Date, "now", () => start);
  const sub = { ...ch(), id: "sub-id", name: "Sub fixture", type: "sub2api", baseUrl: "https://sub.invalid",
    auth: { email: "fixture@example.invalid", password: "synthetic-private-value" }, options: { trackUsage: true } };
  const env = envFor([sub]);
  globalThis.fetch = async url => {
    assert.equal(new URL(url).pathname, "/api/v1/auth/login");
    return Response.json({ message: "temporary unavailable" }, { status: 503 });
  };
  const result = await runOne(sub, "gha_api");
  assert.equal(result.diagnostic.code, "UPSTREAM_ERROR");
  assert.equal(result.deferRetry, true);
  assert.equal((await callback(env, result)).status, 200);
  const plan = stored(env).lastResult.deferredRetry;
  assert.ok(plan);
  const paths = [];
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "sub.invalid");
    paths.push(parsed.pathname);
    if (parsed.pathname.endsWith("/login")) return Response.json({ code: 0,
      data: { access_token: "sub-access-fixture", refresh_token: "sub-refresh-fixture" } });
    if (parsed.pathname === "/api/v1/usage") return Response.json({ code: 0, data: { items: [] } });
    assert.equal(parsed.pathname, "/api/v1/check-in");
    assert.equal(init.headers.Authorization, "Bearer sub-access-fixture");
    return Response.json({ code: 0, data: { reward_amount: 2 } });
  };
  await runDeferredRetries(env, { now: () => plan.dueAt });
  assert.deepEqual(paths, ["/api/v1/auth/login", "/api/v1/check-in", "/api/v1/usage"]);
  assert.equal(stored(env).lastResult.ok, true);
  assert.equal(stored(env).auth.accessToken, "sub-access-fixture");
  assert.equal(stored(env).auth.refreshToken, "sub-refresh-fixture");
  assert.equal(stored(env).usageInfo.status, "empty");
  assert.equal((await job(env)).status, "done");
});

test("token-only channels reuse the queue and keep their token aliases and quota units", async () => {
  for (const type of ["sub2api", "newapi"]) {
    const current = { ...ch(), type, auth: { accessToken: "fixture-access", auth_session: "old-fixture-sid" } };
    const env = envFor([current]);
    const plan = await seed(env);
    assert.ok(plan, "queue must not require username/password");
    await runDeferredRetries(env, { now: () => plan.dueAt, execute: async target => {
      assert.equal(target.type, type);
      return { ok: true, tokens: { accessToken: "fresh-fixture-access", refreshToken: "fresh-fixture-refresh", authSession: "", ignored: "private-unexpected" },
        user: type === "sub2api" ? { balance: 12.34 } : { quota: 1234, quotaPerUnit: 1000 } };
    } });
    assert.equal(stored(env).auth.accessToken, "fresh-fixture-access");
    assert.equal(stored(env).auth.refreshToken, "fresh-fixture-refresh");
    assert.equal(stored(env).auth.auth_session, undefined);
    assert.equal(stored(env).auth.ignored, undefined);
    if (type === "newapi") {
      assert.equal(stored(env).auth.token, "fresh-fixture-access");
      assert.equal(stored(env).quotaInfo.quotaPerUnit, 1000);
    } else {
      assert.equal(stored(env).quotaInfo.quota, 12.34);
      assert.equal(stored(env).quotaInfo.quotaPerUnit, 1);
    }
  }
});

test("same-day manual success also protects other adapter types from stale callbacks", async () => {
  for (const type of ["sub2api", "newapi"]) {
    const current = ch({ type, lastResult: { ok: true, action: "checkin", at: Date.now() } });
    const env = envFor([current]);
    const response = await callback(env, failure());
    assert.equal((await response.json()).ignored, 1);
    assert.deepEqual(stored(env), current);
    assert.equal(env.CHECKIN_KV.read("last_run"), null);
  }
});

test("queue keys include adapter type and each tick executes at most two queued channels", async () => {
  assert.notEqual(await deferredRetryKey(ch()), await deferredRetryKey({ ...ch(), type: "sub2api" }));
  const channels = [ch(), { ...ch(), id: "sub-id", name: "Sub fixture", type: "sub2api" },
    { ...ch(), id: "new-id", name: "New fixture", type: "newapi" }];
  const env = envFor(channels);
  for (const target of channels) {
    const plan = await scheduleDeferredRetry(env, target, failure(), start);
    target.lastResult = { ok: false, action: "checkin", pending: true, at: start, deferredRetry: plan };
  }
  await putChannels(env, channels);
  const attempted = [];
  const options = { now: () => start + 15 * 60000, execute: async target => { attempted.push(target.type); return { ok: true }; } };
  assert.equal((await runDeferredRetries(env, options)).results.length, 2);
  assert.equal((await runDeferredRetries(env, options)).results.length, 1);
  assert.deepEqual(attempted, ["agentrouter", "sub2api", "newapi"]);
});

test("the shared executor bounds requests and does not misclassify budget exhaustion as a network outage", async () => {
  adapters.budget_fixture = { fields: [], async checkin(target) {
    for (let i = 0; i < 20; i++) await channelFetch(target, "https://fixture.invalid/step", {});
    return { ok: true };
  } };
  try {
    const env = envFor([ch({ type: "budget_fixture" })]);
    const plan = await seed(env);
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(url).hostname, "fixture.invalid");
      assert.ok(init.signal);
      calls++;
      return Response.json({});
    };
    await runDeferredRetries(env, { now: () => plan.dueAt });
    assert.equal(calls, DEFERRED_CHANNEL_REQUEST_LIMIT);
    assert.equal(stored(env).lastResult.diagnostic.code, "WORKER_BUDGET_EXCEEDED");
    assert.equal(stored(env).lastResult.pending, false);
  } finally { delete adapters.budget_fixture; }
});
