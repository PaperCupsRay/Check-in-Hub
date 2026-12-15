import assert from "node:assert/strict";
import { test } from "node:test";
import { getAdapter, runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { isJarvisHost } from "../src/adapters/jarvis.js";
import { extractQuotaInfo } from "../src/quota.js";

const baseUrl = "https://jarvisai.to";
const fixtureToken = "test-jarvis-access-token";
const status = (done, extra = {}) => ({
  user: { id: 42, name: "jarvis-test", banned: false },
  checkin: { done, amount: done ? 320 : null, streak: done ? 2 : 1, today: "20261214", ...extra },
  tg: "private-telegram-id", invite: { code: "private-invite" },
});
function channel(routes) {
  const calls = [];
  const value = withChannelTransport({ type: "sub2api", baseUrl, auth: { accessToken: fixtureToken }, options: { retryCount: 0 } }, async (url, init) => {
    const target = new URL(url);
    calls.push({ url: target, method: init.method, body: init.body, headers: new Headers(init.headers) });
    const reply = routes[`${init.method} ${target.pathname}`];
    const route = Array.isArray(reply) ? reply.shift() : reply;
    assert.ok(route, `Unexpected request: ${init.method} ${target.pathname}`);
    return route instanceof Response ? route : Response.json(route);
  });
  return { value, calls };
}
test("Jarvis dispatch is host-bound and leaves other Sub2API features intact", () => {
  assert.equal(isJarvisHost(baseUrl), true);
  assert.equal(isJarvisHost("https://api.jarvisai.to"), false);
  assert.equal(isJarvisHost("https://jarvisai.to.evil.example"), false);
  assert.equal(getAdapter("sub2api").id, "sub2api");
});

test("Jarvis password login uses the main site's Sub2API endpoint and stores both tokens", async () => {
  const routes = channel({
    "POST /api/v1/auth/login": { code: 0, data: { access_token: "fresh-token", refresh_token: "next" } },
    "GET /perks/api/status": status(true),
  });
  const result = await runAction("sub2api", "login", { ...routes.value,
    auth: { email: "j@example.com", password: "fixture-password" } });
  assert.equal(result.ok, true);
  assert.equal(result.tokens.accessToken, "fresh-token");
  assert.equal(result.tokens.refreshToken, "next");
  assert.deepEqual(routes.calls.map(call => call.url.pathname), ["/api/v1/auth/login", "/perks/api/status"]);
  assert.deepEqual(JSON.parse(routes.calls[0].body), {
    email: "j@example.com", password: "fixture-password",
  });
  assert.equal(routes.calls[0].headers.has("authorization"), false);
  assert.equal(routes.calls[1].headers.get("authorization"), "Bearer fresh-token");
});

const rejected = () => Response.json({ error: "身份校验失败了，刷新一下页面再试" }, { status: 401 });

test("Jarvis 401 refreshes once and checks the daily state again before claiming", async () => {
  const { value, calls } = channel({
    "GET /perks/api/status": [rejected(), status(false)],
    "POST /api/v1/auth/refresh": { code: 0, data: { access_token: "replacement", refresh_token: "rotated" } },
    "POST /perks/api/checkin": { amount: 100, streak: 3 },
  });
  const result = await runAction("sub2api", "checkin", { ...value, baseUrl: baseUrl + "/perks/",
    auth: { accessToken: "Bearer previous", refreshToken: "original", email: "j@example.com", password: "fixture" } });
  assert.equal(result.ok, true);
  assert.equal(result.tokens.accessToken, "replacement");
  assert.equal(result.tokens.refreshToken, "rotated");
  assert.deepEqual(calls.map(c => c.url.pathname), ["/perks/api/status", "/api/v1/auth/refresh", "/perks/api/status", "/perks/api/checkin"]);
  assert.deepEqual(JSON.parse(calls[1].body), { refresh_token: "original" });
  assert.deepEqual(calls.map(c => c.headers.get("authorization")), ["Bearer previous", null, "Bearer replacement", "Bearer replacement"]);
});

test("Jarvis falls back to login when refresh expires and skips an already claimed reward", async () => {
  const { value, calls } = channel({
    "GET /perks/api/status": [rejected(), status(true)],
    "POST /api/v1/auth/refresh": rejected(),
    "POST /api/v1/auth/login": { code: 0, data: { access_token: "new", refresh_token: "next" } },
  });
  const result = await runAction("sub2api", "checkin", { ...value, auth: { ...value.auth,
    refreshToken: "old", email: "j@example.com", password: "fixture" } });
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.tokens.refreshToken, "next");
  assert.deepEqual(calls.map(c => c.url.pathname), ["/perks/api/status", "/api/v1/auth/refresh", "/api/v1/auth/login", "/perks/api/status"]);
});

test("Jarvis stops on a second 401 and preserves the rotated credentials", async () => {
  const { value, calls } = channel({
    "GET /perks/api/status": [rejected(), rejected()],
    "POST /api/v1/auth/refresh": { code: 0, data: { access_token: "new", refresh_token: "rotated" } },
  });
  const result = await runAction("sub2api", "checkin", { ...value, auth: { ...value.auth, refreshToken: "old" } });
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 401);
  assert.equal(result.tokens.refreshToken, "rotated");
  assert.equal(calls.length, 3);
});

test("Jarvis stops when interactive login is required and directs the user to update the same account", async () => {
  const { value, calls } = channel({
    "GET /perks/api/status": rejected(),
    "POST /api/v1/auth/refresh": rejected(),
    "POST /api/v1/auth/login": Response.json({ message: "Turnstile verification required" }, { status: 400 }),
  });
  const result = await runAction("sub2api", "checkin", { ...value, options: { retryCount: 2 },
    auth: { ...value.auth, refreshToken: "expired", email: "j@example.com", password: "fixture" } });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostic.stage, "login");
  assert.equal(result.retryable, false);
  assert.equal(result.deferRetry, false);
  assert.equal(result.needsBrowser, false);
  assert.match(result.message, /登录.*人机验证.*更新原账号/);
  assert.deepEqual(calls.map(c => c.url.pathname), ["/perks/api/status", "/api/v1/auth/refresh", "/api/v1/auth/login"]);
});

const jarvis = channel({ "GET /perks/api/status": status(true) });
test("Jarvis reads today's status and never repeats an already completed check-in", async () => {
  const result = await runAction("sub2api", "checkin", jarvis.value);
  assert.equal(result.ok, true);
  assert.equal(result.status.checkedInToday, true);
  assert.equal(result.status.currentStreak, 2);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(extractQuotaInfo("sub2api", result).lastReward, 320);
  assert.match(result.message, /\$320\.00/);
  assert.deepEqual(jarvis.calls.map(call => call.method), ["GET"]);
  assert.equal(jarvis.calls[0].url.pathname, "/perks/api/status");
  assert.equal(jarvis.calls[0].headers.get("authorization"), `Bearer ${fixtureToken}`);
  assert.doesNotMatch(JSON.stringify(result), /private-telegram-id|private-invite/);
});

test("Jarvis posts the HAR-confirmed bodyless route only after status says not signed", async () => {
  const calls = channel({
    "GET /perks/api/status": status(false),
    "POST /perks/api/checkin": { amount: 320, streak: 2, full: 320, cap: 1500, capped: false },
  });
  const result = await runAction("sub2api", "checkin", calls.value);
  assert.equal(result.ok, true);
  assert.equal(result.result.reward, 320);
  assert.equal(result.result.currentStreak, 2);
  assert.match(result.message, /奖励 \$320\.00/);
  assert.deepEqual(calls.calls.map(call => [call.method, call.url.pathname]), [
    ["GET", "/perks/api/status"], ["POST", "/perks/api/checkin"],
  ]);
  assert.equal(calls.calls[1].body, undefined);
  assert.equal(calls.calls[1].headers.get("origin"), baseUrl);
  assert.equal(calls.calls[1].headers.get("referer"), `${baseUrl}/perks/`);
  assert.equal(calls.calls[1].headers.get("content-type"), null);
});

test("Jarvis treats a zero reward at the posted cap as a successful check-in", async () => {
  const calls = channel({
    "GET /perks/api/status": status(false),
    "POST /perks/api/checkin": { amount: 0, streak: 3, full: 1500, cap: 1500, capped: true },
  });
  const result = await runAction("sub2api", "checkin", calls.value);
  assert.equal(result.ok, true);
  assert.equal(result.result.capped, true);
  assert.equal(result.result.reward, 0);
  assert.match(result.message, /已达 \$1500\.00 上限/);
  assert.deepEqual(calls.calls.map(call => call.method), ["GET", "POST"]);
});

test("Jarvis reports an unexpected route response without posting a guessed fallback", async () => {
  const calls = channel({
    "GET /perks/api/status": status(false),
    "POST /perks/api/checkin": new Response(JSON.stringify({ error: "not found" }), { status: 404 }),
  });
  const result = await runAction("sub2api", "checkin", calls.value);
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 404);
  assert.equal(calls.calls.length, 2);
  assert.equal(calls.calls[1].url.pathname, "/perks/api/checkin");
});

test("Jarvis status is read only and returns account status without unrelated profile fields", async () => {
  const calls = channel({ "GET /perks/api/status": status(false) });
  const result = await runAction("sub2api", "status", calls.value);
  assert.equal(result.ok, true);
  assert.equal(result.status.checkedInToday, false);
  assert.equal(result.message, "今日未签到");
  assert.deepEqual(calls.calls.map(call => call.method), ["GET"]);
  assert.doesNotMatch(JSON.stringify(result), /private-telegram-id|private-invite/);
});

test("Jarvis account checks use the public status route without exposing private fields", async () => {
  const calls = channel({ "GET /perks/api/status": status(false) });
  const result = await runAction("sub2api", "me", calls.value);
  assert.equal(result.ok, true);
  assert.equal(result.user.username, "jarvis-test");
  assert.equal(result.user.status, "active");
  assert.equal(JSON.stringify(result).includes("private-telegram-id"), false);
  assert.deepEqual(calls.calls.map(call => call.method), ["GET"]);
});

test("Jarvis-specific routes leave other Sub2API hosts unchanged", async () => {
  const standard = withChannelTransport({ type: "sub2api", baseUrl: "https://sub.example", auth: { accessToken: fixtureToken }, options: { retryCount: 0 } }, async (url, init) => {
    const target = new URL(url);
    assert.equal(target.pathname, "/api/v1/check-in");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { timezone: "Asia/Shanghai" });
    return Response.json({ code: 0, data: { reward: 5 } });
  });
  assert.equal((await runAction("sub2api", "checkin", standard)).ok, true);
});
