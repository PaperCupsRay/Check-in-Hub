import assert from "node:assert/strict";
import { test } from "node:test";
import { runAction } from "../src/adapters/index.js";
import { isOpenMinds } from "../src/adapters/sub2api.js";
import { withChannelTransport } from "../src/channel-transport.js";

const baseUrl = "https://openminds.one";
const state = (claimed, extra = {}) => ({ enabled: true, claimed_today: claimed,
  claimed_amount: claimed ? 2.5 : 0, balance: claimed ? 12.5 : 10, ...extra });
function fixture(replies, auth = { accessToken: "fixture-access" }) {
  const calls = [];
  const channel = withChannelTransport({ type: "sub2api", baseUrl, auth, options: { retryCount: 0 } }, async (url, init) => {
    const target = new URL(url);
    calls.push({ method: init.method, path: target.pathname, body: init.body,
      authorization: new Headers(init.headers).get("authorization") });
    const reply = replies.shift();
    assert.ok(reply, `Unexpected request: ${init.method} ${target.pathname}`);
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { calls, run: (action = "checkin") => runAction("sub2api", action, channel) };
}

const statusPath = "GET /claim/api/status";

test("OpenMinds exact host match does not capture similarly named sites", () => {
  assert.equal(isOpenMinds({ baseUrl }), true);
  assert.equal(isOpenMinds({ baseUrl: "https://openminds.one.attacker.example" }), false);
  assert.equal(isOpenMinds({ baseUrl: "https://other.openminds.one" }), false);
});

test("OpenMinds status reads the verified claim status and balance endpoint", async () => {
  const { run, calls } = fixture([state(true)]);
  const result = await run("status");
  assert.equal(result.ok, true);
  assert.equal(result.status.checkedInToday, true);
  assert.equal(result.status.todayReward, 2.5);
  assert.equal(result.status.balance, 12.5);
  assert.deepEqual(calls.map(call => call.method + " " + call.path), [statusPath]);
  assert.equal(calls[0].authorization, "Bearer fixture-access");
});

test("OpenMinds submits only the confirmed daily claim route and refreshes status", async () => {
  const { run, calls } = fixture([state(false), { amount: 2.5 }, state(true)]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.reward, 2.5);
  assert.equal(result.result.balance, 12.5);
  assert.equal(result.status.checkedInToday, true);
  assert.match(result.message, /签到成功/);
  assert.deepEqual(calls.map(call => call.method + " " + call.path), [statusPath,
    "POST /claim/api/daily", statusPath]);
  assert.equal(calls[1].body, undefined, "HAR observed an empty request body");
  assert.ok(calls.every(call => call.authorization === "Bearer fixture-access"));
});

test("OpenMinds skips a duplicate daily claim when status already says claimed", async () => {
  const { run, calls } = fixture([state(true)]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.result.reward, 2.5);
  assert.deepEqual(calls.map(call => call.method + " " + call.path), [statusPath]);
});

test("OpenMinds refreshes an expired access token without invoking password login", async () => {
  const { run, calls } = fixture([
    Response.json({ code: 401, message: "token expired" }, { status: 401 }),
    { code: 0, data: { access_token: "fresh-access", refresh_token: "rotated-refresh", expires_in: 3600 } },
    state(false), { amount: 1 }, state(true, { claimed_amount: 1, balance: 11 }),
  ], { accessToken: "expired-access", refreshToken: "existing-refresh" });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.tokens.accessToken, "fresh-access");
  assert.equal(result.tokens.refreshToken, "rotated-refresh");
  assert.deepEqual(calls.map(call => call.method + " " + call.path), [statusPath,
    "POST /api/v1/auth/refresh", statusPath, "POST /claim/api/daily", statusPath]);
  assert.deepEqual(JSON.parse(calls[1].body), { refresh_token: "existing-refresh" });
  assert.equal(calls[1].authorization, null);
  assert.equal(calls[2].authorization, "Bearer fresh-access");
  assert.equal(calls[3].authorization, "Bearer fresh-access");
  assert.equal(calls.some(call => call.path === "/api/v1/auth/login"), false);
});

test("OpenMinds reports status and daily API business errors rather than falling through to a generic check-in", async () => {
  for (const stage of ["status", "checkin"]) {
    const rejected = { success: false, error: { message: "活动暂停 fixture-access" } };
    const { run, calls } = fixture(stage === "status" ? [rejected] : [state(false), Response.json(rejected, { status: 403 })]);
    const result = await run();
    assert.equal(result.ok, false);
    assert.match(result.message, /活动暂停/);
    assert.doesNotMatch(result.message, /fixture-access|404/);
    assert.equal(result.diagnostic.stage, stage);
    assert.deepEqual(calls.map(call => call.path), stage === "status" ? ["/claim/api/status"] : ["/claim/api/status", "/claim/api/daily"]);
  }
});
