import assert from "node:assert/strict";
import { test } from "node:test";
import { runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { probeLiziNetwork } from "./gha-auth-test.mjs";

const baseUrl = "https://tokenrouter.cv";
const boot = (checkedIn, extra = {}) => ({ ok: true, me: {
  ok: true, date: "2026-12-15", checkedIn, entry: checkedIn ? { amount: 0.2 } : null,
  user: { balance: 12, email: "private@example.com" }, eligibility: { enabled: false }, ...extra,
} });
function fixture(replies, overrides = {}) {
  const calls = [];
  const channel = withChannelTransport({ type: "sub2api", baseUrl, auth: { accessToken: "Bearer fixture" },
    options: { retryCount: 0 }, ...overrides }, async (url, init) => {
    const target = new URL(url);
    calls.push({ path: `${init.method} ${target.pathname}`, query: target.searchParams, body: init.body,
      auth: new Headers(init.headers).get("authorization") });
    const reply = replies.shift();
    assert.ok(reply, "Unexpected request");
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { calls, run: (action = "checkin") => runAction("sub2api", action, channel) };
}
const statusPath = "GET /checkin/api/boot";
const config = enabled => ({ ok: true, turnstile: { enabled } });

test("lizi network diagnostics only read public resources and never expose proxy details", async () => {
  const calls = [];
  const result = await probeLiziNetwork(async (url, init) => {
    calls.push([url, Object.keys(init)]);
    if (url.startsWith(baseUrl)) return Response.json({ ok: true });
    throw new Error("curl 60 private-proxy-details");
  });
  assert.deepEqual(calls, [[baseUrl + "/checkin/api/config", ["signal"]],
    ["https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", ["signal"]]]);
  assert.deepEqual(result, { config: "ok", script: "curl 60" });
});

test("lizi balance uses the check-in profile and preserves zero without exposing private fields", async () => {
  const { run, calls } = fixture([{ ok: true, user: { id: "42", name: "fixture", balance: 0, email: "private@example.com" } }],
    { baseUrl: baseUrl + "/checkin/" });
  const result = await run("me");
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: "42", username: "fixture", balance: 0 });
  assert.doesNotMatch(JSON.stringify(result), /private@/);
  assert.deepEqual(calls.map(c => c.path), ["GET /checkin/api/me"]);
  assert.equal(calls[0].auth, "Bearer fixture");
});

test("lizi balance refreshes an expired token, never claims a reward", async () => {
  const { run, calls } = fixture([Response.json({ ok: false }, { status: 401 }),
    { code: 0, data: { access_token: "fresh", refresh_token: "rotated" } }, boot(false).me],
    { auth: { accessToken: "old", refreshToken: "original" } });
  const result = await run("me");
  assert.equal(result.user.balance, 12);
  assert.equal(result.tokens.refreshToken, "rotated");
  assert.equal(calls[2].auth, "Bearer fresh");
  assert.deepEqual(calls.map(c => c.path), ["GET /checkin/api/me", "POST /api/v1/auth/refresh", "GET /checkin/api/me"]);
});

test("lizi rejects missing balances and forbidden HTML without reporting zero", async () => {
  for (const response of [{ ok: true, user: {} }, { ok: false, user: { balance: 1 } },
    new Response("<html>Just a moment</html>", { status: 403 })]) {
    const { run, calls } = fixture([response]);
    const result = await run("me");
    assert.equal(result.ok, false);
    assert.equal(result.user, undefined);
    assert.equal(result.diagnostic.stage, "me");
    assert.equal(calls.length, 1);
  }
});

test("lizi uses the boot status and skips an already claimed reward", async () => {
  const { run, calls } = fixture([boot(false), boot(true)], { baseUrl: baseUrl + "/checkin/" });
  const state = await run("status");
  assert.equal(state.status.checkedInToday, false);
  assert.equal(state.status.balance, 12);
  assert.match(calls[0].query.get("month"), /^\d{4}-\d{2}$/);
  assert.equal(calls[0].auth, "Bearer fixture");
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.result.reward, 0.2);
  assert.doesNotMatch(JSON.stringify([state, result]), /private@/);
  assert.deepEqual(calls.map(c => c.path), [statusPath, statusPath]);
});

test("lizi refreshes expired access before handing verification to the browser", async () => {
  const { run, calls } = fixture([Response.json({ ok: false }, { status: 401 }),
    { code: 0, data: { access_token: "fresh", refresh_token: "rotated" } }, boot(false), config(true), boot(false)],
    { auth: { accessToken: "old", refreshToken: "refresh" } });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.needsBrowser, true);
  assert.equal(result.tokens.refreshToken, "rotated");
  assert.equal(calls[2].auth, "Bearer fresh");
  assert.equal(calls[3].auth, null);
  assert.deepEqual(calls.filter(c => c.path.startsWith("POST")).map(c => c.path), ["POST /api/v1/auth/refresh"]);
});

test("lizi stops before submitting when ineligible or when boot is invalid", async () => {
  for (const response of [boot(false, { eligibility: { enabled: true, eligible: false } }),
    { ok: true, me: { ok: true } }, { ok: false, me: { ok: true, checkedIn: true } }]) {
    const { run, calls } = fixture([response]);
    assert.equal((await run()).ok, false);
    assert.deepEqual(calls.map(c => c.path), [statusPath]);
  }
});

test("lizi when verification is disabled requires a confirmed official receipt", async () => {
  for (const [receipt, success] of [[{ ok: true, entry: { amount: 0 } }, true],
    [{ ok: true, alreadyCheckedIn: true }, true], [{ ok: false, entry: { amount: 5 } }, false],
    [{ ok: true, entry: {} }, false], [{ ok: true }, false]]) {
    const { run, calls } = fixture([boot(false), config(false), receipt]);
    const result = await run();
    assert.equal(result.ok, success);
    if (success) assert.equal(result.result.alreadyCheckedIn, !!receipt.alreadyCheckedIn);
    if (success && receipt.entry) assert.equal(result.result.reward, 0);
    assert.deepEqual(calls.map(c => c.path), [statusPath, "GET /checkin/api/config", "POST /checkin/api/checkin"]);
    assert.equal(calls[2].body, undefined);
    assert.equal(calls[2].auth, "Bearer fixture");
  }
});

test("lookalike domains stay on standard Sub2API", async () => {
  const { run, calls } = fixture([{ code: 0 }], { baseUrl: baseUrl + ".example", name: "lizi" });
  assert.equal((await run()).ok, true);
  assert.deepEqual(calls.map(c => c.path), ["POST /api/v1/check-in"]);
});
