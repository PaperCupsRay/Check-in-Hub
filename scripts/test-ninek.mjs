import assert from "node:assert/strict";
import { test } from "node:test";
import { listAdapters, runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { extractQuotaInfo } from "../src/quota.js";

const origin = "https://ninek.eu.cc";
const unsigned = { enabled: true, checkedIn: false, rewardAmount: null };
const signed = { ...unsigned, checkedIn: true, rewardAmount: 1.234567, checkInDate: "2026-01-01" };
const auth = { accessToken: "fixture-token" };
function fixture(responses, credentials = auth, baseUrl = origin + "/relay") {
  const calls = [];
  const channel = withChannelTransport({ type: "ninek", auth: credentials, baseUrl, options: { retryCount: 0 } }, (url, init) => {
    calls.push({ ...init, url: new URL(url) });
    const next = responses.shift();
    assert.ok(next, "unexpected request");
    return next instanceof Response ? next : Response.json({ code: 200, message: "success", data: next });
  });
  return { calls, run: (action = "checkin") => runAction("ninek", action, channel) };
}

test("Ninek registers secret inputs and skips POST when already checked in", async () => {
  const adapter = listAdapters().find(a => a.id === "ninek");
  assert.equal(adapter.capabilities.browser, false);
  for (const key of ["auth.accessToken", "auth.password"]) assert.equal(adapter.fields.find(f => f.key === key).type, "password");
  const { run, calls } = fixture([signed]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(extractQuotaInfo("ninek", result).lastReward, signed.rewardAmount);
  assert.match(result.message, /\$1\.234567/);
  assert.deepEqual(calls.map(c => c.method), ["GET"]);
  assert.ok(calls[0].url.searchParams.has("_refresh"));
});

test("Ninek follows the portal's bodyless POST only after a confirmed unsigned GET", async () => {
  const { run, calls } = fixture([unsigned, signed], auth, origin);
  const result = await run();
  assert.equal(result.result.alreadyCheckedIn, false);
  assert.equal(result.result.reward, signed.rewardAmount);
  assert.deepEqual(calls.map(c => c.method), ["GET", "POST"]);
  for (const c of calls) {
    assert.equal(c.url.origin + c.url.pathname, origin + "/api/user/check-in");
    assert.equal(c.headers.Authorization, "Bearer fixture-token");
    assert.equal(c.redirect, "manual");
    assert.equal(c.body, undefined);
  }
  assert.equal(calls[1].headers.Origin, origin);
  assert.equal(calls[1].url.search, "");
});

test("Ninek never submits without credentials, confirmed state and an enabled site", async () => {
  for (const { run, calls } of [fixture([], {}), fixture([], auth, "https://other.example"), fixture([{}]),
    fixture([{ ...unsigned, enabled: false }]), fixture([new Response("<html>login</html>")]),
    fixture([Response.json({ code: 401, message: "expired" })])]) {
    assert.equal((await run()).ok, false);
    assert.ok(calls.every(c => c.method === "GET"));
  }
});

test("Ninek checks again after an ambiguous POST and never counts an empty response as success", async () => {
  for (const confirmed of [true, false]) {
    const { run, calls } = fixture([unsigned, {}, confirmed ? signed : unsigned]);
    assert.equal((await run()).ok, confirmed);
    assert.deepEqual(calls.map(c => c.method), ["GET", "POST", "GET"]);
  }
});

test("Ninek refreshes an expired login once and rechecks before submitting", async () => {
  const { run, calls } = fixture([Response.json({ code: 401 }), { token: "fresh" }, signed],
    { ...auth, username: "test", password: "fixture-password" });
  const result = await run();
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.deepEqual(result.tokens, { accessToken: "fresh" });
  assert.deepEqual(calls.map(c => c.method), ["GET", "POST", "GET"]);
  assert.equal(calls[1].url.pathname, "/api/auth/login");
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[1].body), { account: "test", username: "test", password: "fixture-password" });
  assert.equal(calls[2].headers.Authorization, "Bearer fresh");
});

const credentials = { ...auth, username: "test", password: "fixture-password" };
const empty403 = () => new Response(null, { status: 403 });

test("Ninek renews an empty 403 once, rechecks the state and submits only if unsigned", async () => {
  const { run, calls } = fixture([empty403(), { token: "renewed" }, unsigned, signed], credentials);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.tokens.accessToken, "renewed");
  assert.deepEqual(calls.map(c => c.method + " " + c.url.pathname), [
    "GET /api/user/check-in", "POST /api/auth/login", "GET /api/user/check-in", "POST /api/user/check-in",
  ]);
  assert.deepEqual(calls.map(c => c.headers.Authorization), ["Bearer fixture-token", undefined, "Bearer renewed", "Bearer renewed"]);
});

test("Ninek sends only the current status cookie on the matching claim, without persisting it", async () => {
  const headers = new Headers();
  headers.append("Set-Cookie", "unrelated=ignored; Path=/");
  headers.append("Set-Cookie", "__Host-nk-checkin=temporary; Path=/; HttpOnly; Secure; SameSite=Lax");
  const state = Response.json({ code: 200, data: { ...unsigned, reviewState: "approved" } }, { headers });
  const { run, calls } = fixture([empty403(), { token: "renewed" }, state, signed, signed], credentials);
  const result = await run();
  assert.equal(result.ok, true);
  assert.deepEqual(result.tokens, { accessToken: "renewed" });
  assert.doesNotMatch(JSON.stringify(result), /temporary|ignored/);
  await run("status");
  assert.deepEqual(calls.map(c => c.headers.Cookie), [undefined, undefined, undefined, "__Host-nk-checkin=temporary", undefined]);
});

test("Ninek review states never trigger another claim and are visible to status queries", async () => {
  for (const reviewState of ["pending", "rejected"]) {
    const state = { ...unsigned, reviewState };
    const { run, calls } = fixture([state, state]);
    const query = await run("status");
    assert.equal(query.ok, true);
    assert.equal(query.status.reviewState, reviewState);
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.match(result.message, reviewState === "pending" ? /待管理员复核/ : /复核未通过/);
    assert.deepEqual(calls.map(c => c.method), ["GET", "GET"]);
  }
});

test("Ninek checks the outcome of a rejected claim without sending another POST", async () => {
  for (const after of [{ ...unsigned, reviewState: "pending" }, unsigned, signed]) {
    const rejection = Response.json({ code: 400, message: "请刷新状态" }, { status: 400 });
    const { run, calls } = fixture([unsigned, rejection, after]);
    const result = await run();
    assert.equal(result.ok, after.checkedIn);
    if (after.reviewState) assert.match(result.message, /待管理员复核/);
    if (!result.ok) assert.equal(result.retryable, false);
    assert.deepEqual(calls.map(c => c.method), ["GET", "POST", "GET"]);
  }
});

test("Ninek rechecks after a POST 403 and does not repeat an accepted claim", async () => {
  const { run, calls } = fixture([unsigned, empty403(), { token: "renewed" }, signed], credentials);
  assert.equal((await run()).result.alreadyCheckedIn, true);
  assert.equal(calls.filter(c => c.url.pathname === "/api/user/check-in" && c.method === "POST").length, 1);
});

test("Ninek distinguishes empty 403 from HTML and account blocks, and bounds login attempts", async () => {
  for (const response of [new Response("<html>Blocked</html>", { status: 403 }),
    Response.json({ code: 423, message: "account locked" }, { status: 403 })]) {
    const { run, calls } = fixture([response], credentials);
    assert.equal((await run("status")).ok, false);
    assert.equal(calls.length, 1);
  }
  const twice = fixture([empty403(), { token: "new" }, empty403()], credentials);
  assert.equal((await twice.run()).ok, false);
  assert.equal(twice.calls.length, 3);
  const onlyToken = fixture([empty403()]);
  assert.match((await onlyToken.run()).message, /请更新 Ninek 网站登录令牌/);
  assert.equal(onlyToken.calls.length, 1);
});

test("Ninek status and balance are read only and omit unrelated account data", async () => {
  const { run, calls } = fixture([unsigned, { balance: 0, tokens: ["private"] }]);
  assert.equal((await run("status")).status.checkedInToday, false);
  const result = await run("me");
  assert.deepEqual(result.user, { balance: 0 });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(calls.map(c => c.method), ["GET", "GET"]);
  assert.equal(calls[1].url.pathname, "/api/relay/overview");
  assert.equal(calls[1].url.searchParams.get("section"), "profile");
});
