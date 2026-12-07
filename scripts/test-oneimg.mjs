import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { oneimgAdapter } from "../src/adapters/oneimg.js";
import { listAdapters, getAdapter, runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { supportsBrowser } from "../src/channel-capabilities.js";
import { extractQuotaInfo } from "../src/quota.js";
import { applyChannelTokens } from "../src/channel-credentials.js";
import { runOne } from "./gha-checkin.mjs";
import { loadWorker } from "./test-helpers.mjs";

const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const baseUrl = "https://oneimg.example";
const prefix = "/api/backend/api";
const channel = (auth = {}, options = {}) => ({
  id: "oneimg-fixture", name: "玩图测试", type: "oneimg", baseUrl,
  auth: { accessToken: "mock-session-token", ...auth }, options: { retryCount: 0, ...options },
});
const json = (data, status = 200) => Response.json({ data }, { status });
const granted = () => json({
  record: { id: "record-fixture", userId: "user-fixture", date: "2026-12-07", rewardCredits: 0.05, createdAt: "2026-12-07T16:13:42+08:00" },
  credits: 0.55, alreadyClaimed: false, rewardOptions: [{ amount: 0.05, probability: 1 }],
});
const state = (overrides = {}) => ({
  enabled: true, today: "2026-12-07", month: "2026-12", checkedIn: true,
  todayReward: 0.05, streak: 1, monthCount: 1, monthReward: 0.05,
  nextResetAt: "2026-12-08T00:00:00+08:00", minDailySpend: 0, remainingSpend: 0, spendEligible: true,
  ...overrides,
});
const login = () => json({ id: "user-fixture", email: "user@example.com", credits: 0.5, token: "mock-fresh-token" });
const unauthorized = () => Response.json({ message: "unauthorized" }, { status: 401 });
function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const request = { path: u.pathname, method: init.method || "GET", headers: new Headers(init.headers), body: init.body, init };
    calls.push(request);
    assert.equal(u.origin, baseUrl, "credentials must stay at the configured site");
    const handler = routes[`${request.method} ${request.path}`];
    assert.ok(handler, `Unexpected request: ${request.method} ${request.path}`);
    return handler(request, calls);
  };
  return calls;
}

test("registered OneImg exposes session fields and does not reinterpret CNY as USD", () => {
  assert.equal(getAdapter("oneimg"), oneimgAdapter);
  const adapter = listAdapters().find(a => a.id === "oneimg");
  assert.equal(adapter.name, "OneImg（玩图）");
  assert.equal(adapter.fields.find(f => f.key === "auth.accessToken").type, "password");
  assert.equal(adapter.fields.find(f => f.key === "auth.password").type, "password");
  assert.deepEqual(adapter.actions, []);
  assert.equal(supportsBrowser("oneimg"), false);
  assert.equal(extractQuotaInfo("oneimg", { result: { reward: 0.05, credits: 0.55, currency: "CNY" } }), null);
});

test("HAR contract: one authenticated JSON POST, exact reward/credits in CNY", async () => {
  const calls = mock({ [`POST ${prefix}/checkins`]: granted });
  const r = await runAction("oneimg", "checkin", channel());
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, "{}");
  assert.equal(calls[0].headers.get("Authorization"), "Bearer mock-session-token");
  assert.equal(calls[0].headers.get("Origin"), baseUrl);
  assert.equal(calls[0].headers.get("Content-Type"), "application/json");
  assert.equal(calls[0].init.redirect, "manual");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(r.result.reward, 0.05);
  assert.equal(r.result.credits, 0.55);
  assert.equal(r.result.currency, "CNY");
  assert.equal(r.result.checkInDate, "2026-12-07");
  assert.equal(r.message, "签到成功，奖励 ¥0.05，余额 ¥0.55");
  assert.ok(!r.message.includes("$"));
});

test("alreadyClaimed is terminal without re-login, status probe or duplicate grant", async () => {
  const calls = mock({ [`POST ${prefix}/checkins`]: () => json({ alreadyClaimed: true, credits: 0.55, record: { date: "2026-12-07", rewardCredits: 0.05 } }) });
  const r = await runAction("oneimg", "checkin", channel({ email: "user@example.com", password: "mock-password" }, { retryCount: 2 }));
  assert.equal(r.ok, true);
  assert.equal(r.result.alreadyCheckedIn, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls.length, 1);
  assert.match(r.message, /今日已签到（未重复发放）/);
  assert.doesNotMatch(r.message, /签到成功/);
});

test("password login obtains portal session, persists only supported credentials", async () => {
  const calls = mock({ [`POST ${prefix}/users/login`]: request => {
    assert.deepEqual(JSON.parse(request.body), { email: "user@example.com", password: "mock-password" });
    assert.equal(request.headers.has("Authorization"), false);
    return login();
  }, [`POST ${prefix}/checkins`]: request => {
    assert.equal(request.headers.get("Authorization"), "Bearer mock-fresh-token");
    return granted();
  } });
  const input = channel({ accessToken: "", email: "user@example.com", password: "mock-password" });
  const before = JSON.stringify(input);
  const r = await runAction("oneimg", "checkin", input);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(r.tokens, { accessToken: "mock-fresh-token", userId: "user-fixture" });
  assert.equal(applyChannelTokens(input, r.tokens).auth.userId, "user-fixture");
  assert.equal(JSON.stringify(input), before);
  assert.ok(!JSON.stringify({ ...r, tokens: undefined }).includes("mock-fresh-token"));
});

test("401 repairs credentials once; fresh tokens survive subsequent business failure", async () => {
  for (const accepted of [true, false]) {
    const calls = mock({
      [`POST ${prefix}/checkins`]: request => request.headers.get("Authorization") === "Bearer mock-session-token"
        ? unauthorized() : accepted ? granted() : Response.json({ message: "未满足签到消费条件" }, { status: 400 }),
      [`POST ${prefix}/users/login`]: login,
    });
    const r = await runAction("oneimg", "checkin", channel({ email: "user@example.com", password: "mock-password" }));
    assert.equal(r.ok, accepted);
    assert.equal(calls.length, 3);
    assert.equal(r.tokens.accessToken, "mock-fresh-token");
    assert.equal(r.tokens.userId, "user-fixture");
  }
});

test("401 cannot produce an infinite login loop or probe an unauthenticated status", async () => {
  const calls = mock({ [`POST ${prefix}/checkins`]: unauthorized, [`POST ${prefix}/users/login`]: login });
  const r = await runAction("oneimg", "checkin", channel({ email: "user@example.com", password: "mock-password" }, { retryCount: 2 }));
  assert.equal(r.ok, false);
  assert.equal(r.httpStatus, 401);
  assert.equal(calls.length, 3);
  assert.equal(r.attempts, 1);
  assert.equal(r.tokens.accessToken, "mock-fresh-token");
});

test("token-only unauthorized and missing credentials stop without login", async () => {
  const calls = mock({ [`POST ${prefix}/checkins`]: unauthorized });
  assert.equal((await runAction("oneimg", "checkin", channel())).ok, false);
  assert.equal(calls.length, 1);
  assert.equal((await runAction("oneimg", "checkin", channel({ accessToken: "" }))).ok, false);
  assert.equal(calls.length, 1);
});

test("status maps checkedIn/streak/monthCount and spending eligibility without a POST", async () => {
  const calls = mock({ [`GET ${prefix}/checkins/status`]: () => json(state()) });
  const r = await oneimgAdapter.status(channel());
  assert.equal(r.status.checkedInToday, true);
  assert.equal(r.status.currentStreak, 1);
  assert.equal(r.status.checkinCount, 1);
  assert.equal(r.status.todayReward, 0.05);
  assert.match(r.message, /本月奖励 ¥0.05/);
  assert.equal(calls.length, 1);
  mock({ [`GET ${prefix}/checkins/status`]: () => json(state({ checkedIn: false, enabled: false, spendEligible: false, remainingSpend: 2, todayReward: 50 })) });
  const off = await oneimgAdapter.status(channel());
  assert.equal(off.status.checkedInToday, false);
  assert.equal(off.status.todayReward, null);
  assert.match(off.message, /未开启签到/);
  assert.match(off.message, /还需消费 ¥2.00/);
});

test("balance uses stored user ID; password-only balance discovers the ID", async () => {
  const routes = {
    [`GET ${prefix}/users/user-fixture/profile`]: () => json({ id: "user-fixture", email: "user@example.com", credits: 0.55 }),
    [`POST ${prefix}/users/login`]: login,
  };
  let calls = mock(routes);
  const r = await oneimgAdapter.me(channel({ userId: "user-fixture" }));
  assert.equal(r.ok, true);
  assert.equal(r.user.credits, 0.55);
  assert.equal(r.message, "余额 ¥0.55");
  assert.equal(calls.length, 1);
  calls = mock(routes);
  const logged = await oneimgAdapter.me(channel({ email: "user@example.com", password: "mock-password" }));
  assert.equal(logged.ok, true);
  assert.equal(logged.tokens.userId, "user-fixture");
  assert.equal(calls.length, 2);
  calls = mock({});
  const missing = await oneimgAdapter.me(channel());
  assert.equal(missing.ok, false);
  assert.match(missing.message, /用户 ID/);
  assert.equal(calls.length, 0);
});

test("email verification and incorrect passwords never trigger a check-in", async () => {
  for (const response of [
    () => json({ verificationRequired: true }, 403),
    () => Response.json({ message: "邮箱或密码不正确" }, { status: 401 }),
    () => json({ credits: 3 }),
  ]) {
    const calls = mock({ [`POST ${prefix}/users/login`]: response });
    const r = await oneimgAdapter.checkin(channel({ accessToken: "", email: "user@example.com", password: "mock-password" }));
    assert.equal(r.ok, false);
    assert.equal(calls.length, 1);
    assert.ok(!r.tokens);
  }
});

test("HTTP 200 alone, malformed bodies and error envelopes cannot grant a reward", async () => {
  for (const response of [
    () => new Response("<html>Login</html>"), () => new Response(""), () => Response.json({}),
    () => json({}), () => json({ alreadyClaimed: false }),
    () => json({ alreadyClaimed: false, record: { date: "2026-12-07", rewardCredits: null } }),
    () => Response.json({ success: false, data: { alreadyClaimed: true } }),
    () => Response.json({ error: { message: "denied" }, data: { alreadyClaimed: true } }),
    () => json({ alreadyClaimed: true }, 403),
  ]) {
    mock({ [`POST ${prefix}/checkins`]: response });
    const r = await oneimgAdapter.checkin(channel());
    assert.equal(r.ok, false);
    assert.ok(!r.result?.success);
  }
  mock({ [`POST ${prefix}/checkins`]: () => json({ alreadyClaimed: false, record: { date: "2026-12-07", rewardCredits: 0 }, credits: 0 }) });
  assert.equal((await oneimgAdapter.checkin(channel())).message, "签到成功，奖励 ¥0.00，余额 ¥0.00");
});

test("consumption restrictions stop without retries or credential repair", async () => {
  const calls = mock({ [`POST ${prefix}/checkins`]: () => Response.json({ message: "未满足签到消费条件，还需消费 2.00" }, { status: 400 }) });
  const r = await runAction("oneimg", "checkin", channel({ email: "user@example.com", password: "mock-password" }, { retryCount: 2 }));
  assert.equal(r.ok, false);
  assert.equal(r.retryable, false);
  assert.equal(r.attempts, 1);
  assert.equal(calls.length, 1);
});

test("uncertain POST is confirmed by authoritative status before repeating it", async () => {
  const calls = mock({
    [`POST ${prefix}/checkins`]: () => { throw new TypeError("fetch failed"); },
    [`GET ${prefix}/checkins/status`]: () => json(state()),
  });
  const r = await runAction("oneimg", "checkin", channel({}, { retryCount: 2 }));
  assert.equal(r.ok, true);
  assert.equal(r.result.alreadyCheckedIn, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls.length, 2);
});

test("transport policy keeps a fixed proxy through login and retry", async () => {
  globalThis.fetch = async () => assert.fail("must never use direct fetch");
  const paths = [];
  const input = withChannelTransport(channel({ accessToken: "", email: "user@example.com", password: "mock-password" }, { proxyUrl: "http://proxy.invalid:8080" }), async (url) => {
    paths.push(new URL(url).pathname);
    return paths.length === 1 ? login() : granted();
  });
  const r = await runAction("oneimg", "checkin", input);
  assert.equal(r.ok, true);
  assert.deepEqual(paths, [`${prefix}/users/login`, `${prefix}/checkins`]);
});

test("GHA executes OneImg locally and preserves CNY text and refreshed session", async () => {
  mock({ [`POST ${prefix}/users/login`]: login, [`POST ${prefix}/checkins`]: granted });
  const r = await runOne(channel({ accessToken: "", email: "user@example.com", password: "mock-password" }), "gha_api");
  assert.equal(r.ok, true);
  assert.equal(r.runner, "gha_api");
  assert.equal(r.quotaInfo, null);
  assert.equal(r.newTokens.userId, "user-fixture");
  assert.match(r.message, /¥0.05/);
});

test("Worker batch treats already-claimed OneImg as success and never dispatches GHA", async () => {
  const { batchCheckinCore } = await loadWorker();
  const calls = mock({ [`POST ${prefix}/checkins`]: () => json({ alreadyClaimed: true, credits: 0.55 }) });
  const [outcome] = await batchCheckinCore([channel()], { GH_TOKEN: "mock-gh", GH_REPO: "mock/repo", CRON_SECRET: "mock-cron" });
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.via, "worker");
  assert.equal(calls.length, 1);
});
