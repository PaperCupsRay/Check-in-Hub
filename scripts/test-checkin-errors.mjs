/** Offline shared error semantics and adapter adoption. */
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { readCheckinResponse, classifyCheckinFailure, classifyCheckinException, safeCheckinDiagnostic,
  isDeferredCheckinFailure, checkinFailureHint, withCheckinFailureHint, turnstileNotice } from "../src/checkin-errors.js";
import { runAction, adapters } from "../src/adapters/index.js";
import { runCheckinWithRetry } from "../src/checkin-retry.js";
import { sub2apiAdapter } from "../src/adapters/sub2api.js";

const nativeFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("No live network requests allowed");
afterEach(() => { globalThis.fetch = async () => assert.fail("No live network requests allowed"); });
process.on("exit", () => { globalThis.fetch = nativeFetch; });
const channel = () => ({ id: "sub-fixture", name: "Sub fixture", type: "sub2api", baseUrl: "https://sub.invalid",
  auth: { email: "fixture@example.invalid", password: "synthetic-private-value" }, options: {} });
const parse = (res, options = {}) => readCheckinResponse(res).then(value => classifyCheckinFailure(value, channel(), { deferRetry: true, ...options }));

test("Turnstile notices work with code-only failures and do not infer verification from generic errors", async () => {
  const failure = await parse(Response.json({ code: "TURNSTILE_REQUIRED" }, { status: 400 }), { stage: "login" });
  assert.equal(failure.diagnostic.verification, "turnstile");
  assert.match(turnstileNotice(failure), /站点完成 Turnstile/);
  assert.equal(safeCheckinDiagnostic({ code: "WAF_CHALLENGE", verification: "unsupported" }).verification, undefined);
  for (const patch of [{ ok: true }, { pending: true }, { degraded: true }]) {
    assert.equal(turnstileNotice({ ...failure, ...patch }), "");
  }
  for (const message of ["HTTP 403", "hCaptcha 拒绝", "Cloudflare 挑战页", "源站不可用 ｜ 各出口：直连 → Turnstile"]) {
    assert.equal(turnstileNotice({ ok: false, message }), "");
  }
  assert.equal(turnstileNotice({ ok: false, message: "Turnstile", diagnostic: { code: "UPSTREAM_ERROR" } }), "");
  assert.match(turnstileNotice({ ok: false, message: "Turnstile 验证脚本网络加载失败" }), /脚本加载失败/);
  assert.match(turnstileNotice({ ok: false, message: "Turnstile：已检测到验证组件，但等待验证完成超时" }), /验证未完成/);
  assert.match(turnstileNotice({ ok: false, message: "Turnstile verification failed" }), /未通过/);
});

test("HTTP 200 is classified by its response, not assumed to mean login succeeded", async () => {
  for (const [response, code, kind] of [
    [new Response("<html>cf-chl-platform</html>", { headers: { "Content-Type": "text/html" } }), "WAF_CHALLENGE", "html"],
    [new Response("<html>maintenance</html>"), "UNEXPECTED_RESPONSE", "html"],
    [new Response(""), "UNEXPECTED_RESPONSE", "empty"],
    [Response.json({ success: false, msg: "too many requests" }), "RATE_LIMITED", "json"],
  ]) {
    const result = await parse(response, { stage: "login" });
    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.diagnostic.code, code);
    assert.equal(result.diagnostic.responseKind, kind);
    assert.equal(result.deferRetry, true);
  }
});

test("the same classification applies across login, refresh and check-in stages", async () => {
  for (const stage of ["login", "refresh", "session", "checkin", "status", "me"]) {
    const result = await parse(Response.json({ message: "temporarily unavailable" }, { status: 503 }), { stage });
    assert.equal(result.diagnostic.stage, stage);
    assert.equal(result.diagnostic.code, "UPSTREAM_ERROR");
    assert.equal(isDeferredCheckinFailure(result), true);
  }
  const quota = await parse(Response.json({ message: "余额不足" }, { status: 400 }));
  assert.equal(quota.diagnostic.code, "BUSINESS_REJECTED");
  assert.equal(quota.retryable, false);
  const endpoint = await parse(Response.json({}, { status: 404 }));
  assert.equal(endpoint.diagnostic.code, "ENDPOINT_NOT_FOUND");
  assert.equal(endpoint.deferRetry, false);
});

test("Cloudflare origin failures keep the status; maintenance HTML is not a verification challenge", async () => {
  for (const [status, reason] of [[502, /源站或网关/], [503, /源站或网关/], [504, /源站或网关/],
    [521, /源站拒绝/], [522, /连接源站超时/], [523, /无法连接源站/], [524, /源站响应超时/], [525, /TLS 握手/], [526, /证书无效/]]) {
    const result = await parse(new Response("<html>Host error | Cloudflare Ray ID: private-id</html>", { status }));
    assert.equal(result.diagnostic.code, "UPSTREAM_ERROR");
    assert.match(result.message, reason);
    assert.ok(result.message.includes(`HTTP ${status}`));
    assert.ok(!result.message.includes("private-id"));
    assert.equal(withCheckinFailureHint(result), result);
  }
  const busy = await parse(Response.json({ message: "维护中，请稍后再试" }, { status: 503 }), { preferDetail: true });
  assert.equal(busy.diagnostic.code, "UPSTREAM_ERROR");
  assert.match(busy.message, /源站.*HTTP 503.*维护中/);
  for (const response of [new Response("<html>Just a moment...</html>", { status: 503 }),
    new Response("", { status: 503, headers: { "cf-mitigated": "challenge" } })]) {
    const result = await parse(response);
    assert.equal(result.diagnostic.code, "WAF_CHALLENGE");
    assert.doesNotMatch(result.message, /源站/);
  }
});

test("legacy adapters don't turn a 503 error page into a credential or WAF failure", async () => {
  globalThis.fetch = async () => new Response("<html>Cloudflare | Host error</html>", { status: 503 });
  for (const [type, action] of [["newapi", "checkin"], ["anyrouter", "me"], ["nodeloc", "me"]]) {
    const result = await runAction(type, action, { ...channel(), type, auth: { cookie: "session=fixture", userId: "42" }, options: { retryCount: 0 } });
    assert.equal(result.diagnostic.code, "UPSTREAM_ERROR", type);
    assert.match(result.message, /源站/, type);
    assert.doesNotMatch(result.message, /人机验证|Cookie 无效|WAF 拦截/, type);
  }
});

test("browser failures distinguish the final connection error from unrelated timeouts and earlier attempts", () => {
  const hint = message => checkinFailureHint({ ok: false, message });
  assert.match(hint("Page.goto: NS_ERROR_CONNECTION_REFUSED ｜ 各出口：直连 → HTTP 526"), /连接被拒绝.*可能/);
  assert.match(hint("Page.goto: Timeout 45000ms exceeded"), /源站或网络可能/);
  for (const message of ["等待验证组件加载超时", "GitHub Actions 分发请求超时", "今日消费未达标 ｜ 各出口：HTTP 502",
    "会话已失效 HTTP 500 USER NOT FOUND", "HTTP 404", "HTTP 429", "HTTP 403", "HTTP 401"]) assert.equal(hint(message), "");
  assert.equal(checkinFailureHint({ ok: true, message: "HTTP 500" }), "");
  assert.equal(checkinFailureHint({ pending: true, message: "HTTP 502" }), "");
});

test("bad credentials are permanent, including msg-only failures with truthy data", async () => {
  const result = await parse(Response.json({ success: false, msg: "密码错误 synthetic-private-value", data: { id: 1 } }), { stage: "login" });
  assert.equal(result.diagnostic.code, "AUTH_REJECTED");
  assert.equal(result.deferRetry, false);
  assert.equal(result.retryable, false);
  assert.ok(!JSON.stringify(result).includes(channel().auth.password));
  for (const code of [401, "INVALID_PASSWORD", "AUTH_SESSION_REVOKED", "REFRESH_TOKEN_INVALID"]) {
    const coded = await parse(Response.json({ success: false, code }), { stage: "login" });
    assert.equal(coded.diagnostic.code, "AUTH_REJECTED");
    assert.equal(coded.deferRetry, false);
  }
});

test("safe diagnostics accept no raw body, credentials or arbitrary field names", () => {
  const diagnostic = safeCheckinDiagnostic({ code: "WAF_CHALLENGE", stage: "private-stage", httpStatus: "200",
    contentType: "private/mime", responseKind: "private-kind", provider: "private-provider", cookie: "private-cookie",
    raw: "private-response", jsonFields: ["success", "private-key", "success", "msg"] });
  assert.deepEqual(diagnostic, { code: "WAF_CHALLENGE", stage: "unknown", httpStatus: null, contentType: "unknown",
    responseKind: "unknown", provider: null, jsonFields: ["success", "msg"] });
  assert.equal(safeCheckinDiagnostic({ code: "arbitrary-code" }), null);
  assert.ok(!JSON.stringify(diagnostic).includes("private"));
});

test("exceptions distinguish transport failures, Worker budget and adapter bugs", () => {
  for (const error of [new TypeError("fetch failed"), new DOMException("aborted", "AbortError"), new DOMException("expired", "TimeoutError")]) {
    const result = classifyCheckinException(error, channel(), { stage: "login", deferRetry: true });
    assert.equal(result.diagnostic.code, "NETWORK_ERROR");
    assert.equal(result.deferRetry, true);
  }
  const budget = classifyCheckinException(Object.assign(new Error("budget"), { code: "CHANNEL_SUBREQUEST_BUDGET" }), channel(), { deferRetry: true });
  assert.equal(budget.diagnostic.code, "WORKER_BUDGET_EXCEEDED");
  assert.equal(budget.retryable, false);
  const bug = classifyCheckinException(new TypeError("adapter bug"), channel(), { deferRetry: true });
  assert.equal(bug.diagnostic.code, "EXECUTION_ERROR");
  assert.equal(bug.deferRetry, false);
});

test("only explicit transient opt-in may defer; browser handoffs cannot", async () => {
  const result = await parse(Response.json({}, { status: 429 }));
  for (const patch of [{ action: "me" }, { needsBrowser: true }, { pending: true }, { degraded: true }, { ok: true },
    { deferRetry: false }, { retryable: false }, { diagnostic: { code: "BUSINESS_REJECTED" } }, { diagnostic: null }]) {
    assert.equal(isDeferredCheckinFailure({ ...result, ...patch }), false);
  }
  assert.equal(classifyCheckinFailure({ status: 503 }, channel()).deferRetry, false);
});

test("the shared execution boundary adds diagnostics and preserves legacy retry policy", async () => {
  let calls = 0;
  const result = await runCheckinWithRetry({ checkin: async () => { calls++; return { ok: false, httpStatus: 503, message: "temporary failure" }; } },
    channel(), {}, { sleep: async () => {} });
  assert.equal(calls, 3);
  assert.equal(result.diagnostic.code, "UPSTREAM_ERROR");
  assert.equal(result.deferRetry, undefined);
  adapters.shared_fixture = { fields: [], me: async () => ({ ok: false, httpStatus: 429, message: "slow down" }) };
  try {
    const me = await runAction("shared_fixture", "me", channel());
    assert.equal(me.diagnostic.stage, "me");
    assert.equal(me.diagnostic.code, "RATE_LIMITED");
    assert.equal(me.message, "slow down");
    assert.equal(me.deferRetry, undefined);
  } finally { delete adapters.shared_fixture; }
});

test("Sub2API defers temporary login failures without repeating login or probing status", async () => {
  for (const [response, code] of [[() => Response.json({}, { status: 503 }), "UPSTREAM_ERROR"],
    [() => Response.json({ msg: "rate limited" }, { status: 429 }), "RATE_LIMITED"],
    [() => { throw new TypeError("fetch failed"); }, "NETWORK_ERROR"]]) {
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls++;
      assert.equal(new URL(url).pathname, "/api/v1/auth/login");
      assert.ok(init.signal);
      return response();
    };
    const result = await runAction("sub2api", "checkin", channel(), {}, { sleep: async () => assert.fail("must defer") });
    assert.equal(calls, 1);
    assert.equal(result.diagnostic.code, code);
    assert.equal(result.diagnostic.stage, "login");
    assert.equal(result.deferRetry, true);
    assert.equal(result.retryable, true);
  }
});

test("Sub2API auth recovery keeps the final failure cause and allows successful relogin", async () => {
  for (const recovers of [false, true]) {
    const paths = [];
    globalThis.fetch = async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith("/refresh")) return Response.json({ code: 401, message: "invalid refresh token" }, { status: 401 });
      if (path.endsWith("/login")) return recovers ? Response.json({ code: 0, data: { access_token: "fresh-fixture-token" } }) : Response.json({}, { status: 503 });
      assert.ok(path.endsWith("/check-in"));
      if (paths.length === 1) return Response.json({ code: 401, message: "token expired" }, { status: 401 });
      return Response.json({ code: 0, data: { reward_amount: 2 } });
    };
    const result = await runAction("sub2api", "checkin", { ...channel(), auth: { ...channel().auth, accessToken: "old-fixture-token", refreshToken: "refresh-fixture-token" } });
    assert.equal(result.ok, recovers);
    if (!recovers) {
      assert.equal(result.httpStatus, 503);
      assert.equal(result.diagnostic.code, "UPSTREAM_ERROR");
      assert.equal(result.deferRetry, true);
      assert.equal(paths.filter(path => path.endsWith("/check-in")).length, 1);
    } else assert.equal(result.tokens.accessToken, "fresh-fixture-token");
  }
});

test("Sub2API credential errors stop and WAF login failures retain the browser route", async () => {
  globalThis.fetch = async () => Response.json({ code: 400, msg: "密码错误" }, { status: 400 });
  const password = await runAction("sub2api", "checkin", channel());
  assert.equal(password.retryable, false);
  assert.equal(password.deferRetry, false);
  assert.equal(password.diagnostic.code, "AUTH_REJECTED");
  globalThis.fetch = async () => new Response("<html>cf-chl-platform</html>", { status: 403, headers: { "Content-Type": "text/html" } });
  const waf = await sub2apiAdapter.checkin(channel());
  assert.equal(waf.diagnostic.code, "WAF_CHALLENGE");
  assert.equal(waf.needsBrowser, true);
  assert.equal(isDeferredCheckinFailure(waf), false);
});
