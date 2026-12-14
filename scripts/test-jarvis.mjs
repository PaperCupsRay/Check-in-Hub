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
    const route = routes[`${init.method} ${target.pathname}`];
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

test("Jarvis password login uses its own endpoint and its returned Bearer token", async () => {
  const routes = channel({
    "POST /api/auth/login": { code: 200, data: { token: "fresh-token", user: { name: "jarvis-test" } } },
    "GET /perks/api/status": status(true),
  });
  const result = await runAction("sub2api", "login", { ...routes.value,
    auth: { email: "j@example.com", password: "fixture-password" } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.tokens, { accessToken: "fresh-token" });
  assert.deepEqual(routes.calls.map(call => call.url.pathname), ["/api/auth/login", "/perks/api/status"]);
  assert.deepEqual(JSON.parse(routes.calls[0].body), {
    account: "j@example.com", username: "j@example.com", password: "fixture-password",
  });
  assert.equal(routes.calls[0].headers.has("authorization"), false);
  assert.equal(routes.calls[1].headers.get("authorization"), "Bearer fresh-token");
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
