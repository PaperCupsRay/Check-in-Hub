/** Offline AgentRouter response/session regression. No real accounts or requests. */
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { agentrouterAdapter } from "../src/adapters/agentrouter.js";
import { runCheckinWithRetry } from "../src/checkin-retry.js";

const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const channel = () => ({
  id: "agent-fixture", name: "Agent Router", type: "agentrouter", baseUrl: "https://agent.invalid",
  auth: { username: "fixture-user", password: "fixture-password", cookie: "session=old-session", token: "fixture-token", userId: "42" },
  options: {},
});
function mockLogin(response) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ path: new URL(url).pathname, init });
    if (String(url).includes("/logout")) return Response.json({ success: true });
    assert.ok(String(url).endsWith("/api/user/login"), "failure must not trigger self/status re-login");
    return response();
  };
  return calls;
}

test("HTTP 200 WAF HTML is classified, safely diagnosed, and deferred without a login burst", async () => {
  const calls = mockLogin(() => new Response('<html><title>Just a moment...</title><script>token="fixture-token"</script>cf-chl-platform</html>', {
    status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "acw_tc=private-waf-cookie" },
  }));
  const result = await runCheckinWithRetry(agentrouterAdapter, channel(), {}, { sleep: async () => assert.fail("must defer") });
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.deferRetry, true);
  assert.equal(result.retryable, true);
  assert.equal(result.diagnostic.code, "WAF_CHALLENGE");
  assert.equal(result.diagnostic.provider, "cloudflare");
  assert.equal(result.diagnostic.responseKind, "html");
  assert.equal(result.diagnostic.contentType, "text/html");
  assert.equal(calls.filter(c => c.path.endsWith("/login")).length, 1);
  assert.match(result.message, /WAF|拦截/);
  for (const secret of ["fixture-token", "private-waf-cookie", "<script>"]) assert.ok(!JSON.stringify(result).includes(secret));
});

test("generic HTML is an unexpected response, not a claimed WAF detection", async () => {
  for (const status of [200, 403]) {
    mockLogin(() => new Response("<html><title>Maintenance</title></html>", { status, headers: { "Content-Type": "text/html" } }));
    const result = await agentrouterAdapter.checkin(channel());
    assert.equal(result.diagnostic.code, "UNEXPECTED_RESPONSE");
    assert.equal(result.deferRetry, true);
    assert.ok(!result.message.includes("若站点有 WAF"));
  }
});

test("msg-only credential errors are terminal and redacted, even with a truthy data field", async () => {
  const calls = mockLogin(() => Response.json({ success: false, msg: "密码错误 fixture-password", data: { detail: "rejected" } }));
  const result = await runCheckinWithRetry(agentrouterAdapter, channel(), {}, { sleep: async () => assert.fail("must stop") });
  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.equal(result.diagnostic.code, "AUTH_REJECTED");
  assert.match(result.message, /密码错误/);
  assert.ok(!JSON.stringify(result).includes("fixture-password"));
  assert.equal(calls.filter(c => c.path.endsWith("/login")).length, 1);
});

test("JSON rate limits, 5xx, and transport failures are deferred with their actual category", async () => {
  for (const [status, body, code] of [
    [200, { success: false, msg: "too many requests" }, "RATE_LIMITED"],
    [429, { error: "slow down" }, "RATE_LIMITED"],
    [503, { message: "temporarily unavailable" }, "UPSTREAM_ERROR"],
    [200, { success: false }, "LOGIN_REJECTED"],
  ]) {
    mockLogin(() => Response.json(body, { status }));
    const result = await agentrouterAdapter.checkin(channel());
    assert.equal(result.httpStatus, status);
    assert.equal(result.diagnostic.code, code);
    assert.equal(result.deferRetry, true);
  }
  mockLogin(() => { throw new TypeError("fetch failed fixture-password"); });
  const result = await agentrouterAdapter.checkin(channel());
  assert.equal(result.diagnostic.code, "NETWORK_ERROR");
  assert.equal(result.deferRetry, true);
  assert.ok(!JSON.stringify(result).includes("fixture-password"));
});

test("successful login verifies the fresh session once and does not log in again with stale cookies", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/logout")) return Response.json({ success: true });
    if (path.endsWith("/login")) return Response.json({ success: true, data: { id: 43, username: "fixture-user", checked_in: true } }, {
      headers: { "Set-Cookie": "session=fresh-session; HttpOnly; Secure" },
    });
    assert.equal(path, "/api/user/self");
    assert.match(init.headers.Cookie, /session=fresh-session/);
    assert.equal(init.headers["New-Api-User"], "43");
    return Response.json({ success: true, data: { id: 43, quota: 500000 } });
  };
  const result = await agentrouterAdapter.checkin(channel());
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, false);
  assert.equal(result.tokens.userId, 43);
  assert.match(result.tokens.cookie, /session=fresh-session/);
  assert.deepEqual(calls, ["/api/user/logout", "/api/user/login", "/api/user/self"]);
});

test("a login-looking response followed by an HTML self response cannot become success", async () => {
  globalThis.fetch = async url => {
    if (String(url).includes("/logout")) return Response.json({ success: true });
    if (String(url).endsWith("/login")) return Response.json({ success: true, data: { id: 42, checked_in: true } });
    return new Response("<html>cf-chl-platform</html>", { headers: { "Content-Type": "text/html" } });
  };
  const result = await agentrouterAdapter.checkin(channel());
  assert.equal(result.ok, false);
  assert.equal(result.diagnostic.stage, "session");
  assert.equal(result.diagnostic.code, "WAF_CHALLENGE");
});

test("explicit username/email field errors retain the bounded legacy payload fallback", async () => {
  let logins = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/logout")) return Response.json({ success: true });
    if (String(url).endsWith("/login")) {
      logins++;
      const body = JSON.parse(init.body);
      if (!body.email) return Response.json({ success: false, msg: "email is required" }, { status: 400 });
      return Response.json({ success: true, data: { id: 42, checked_in: true } });
    }
    return Response.json({ success: true, data: { id: 42, quota: 500000 } });
  };
  const result = await agentrouterAdapter.checkin(channel());
  assert.equal(result.ok, true);
  assert.equal(logins, 3);
});
