/** Offline regression coverage for shared policies and their real execution entry points. */
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseSetCookie, mergeCookie, normalizeCookie, stripIpBoundCookies } from "../src/cookies.js";
import { readHttpResponse, joinUrl } from "../src/http-response.js";
import { channelTokenPatch, applyChannelTokens, createCredentialHelpers, channelAuthFingerprint } from "../src/channel-credentials.js";
import { CHANNEL_CAPABILITIES, supportsBrowser, channelRunner, selectRunnerChannels } from "../src/channel-capabilities.js";
import { channelFetch, withChannelTransport } from "../src/channel-transport.js";
import { createRequestBudget, withRequestPolicy } from "../src/request-policy.js";
import { collectSecrets, redactText, redactValue } from "../src/redaction.js";
import { createQuotaHelpers, extractQuotaInfo, numberOrNull, formatUsd } from "../src/quota.js";
import { createCheckinStateHelpers, businessDay, checkinSucceededToday, applyChannelResult, persistChannelOutcomes, reportResult, saveRunResult } from "../src/channel-state.js";
import { adapters, runAction } from "../src/adapters/index.js";
import { loadWorker, memoryKV } from "./test-helpers.mjs";

const channel = (patch = {}) => ({ id: "fixture", name: "fixture", type: "newapi", baseUrl: "https://fixture.invalid",
  enabled: true, auth: { username: "fixture-user", token: "old-access", cookie: "session=old-cookie" }, options: {}, ...patch });
const diagnostic = { code: "UPSTREAM_ERROR", stage: "login", httpStatus: 503, contentType: "application/json", responseKind: "json" };
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("Live requests are prohibited in this suite");
afterEach(() => { globalThis.fetch = async () => assert.fail("Live requests are prohibited in this suite"); });
process.on("exit", () => { globalThis.fetch = originalFetch; });

test("Cookie parsing handles both native and combined Set-Cookie headers without splitting dates or quoted commas", () => {
  const combined = 'session=abc==; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Path=/, other="a,b=c"; HttpOnly';
  const expected = ["session=abc==", 'other="a,b=c"'];
  assert.deepEqual(parseSetCookie({ headers: { get: () => combined } }), expected);
  assert.deepEqual(parseSetCookie({ headers: { getSetCookie: () => combined.split(", other=").map((x, i) => i ? "other=" + x : x) } }), expected);
  assert.deepEqual(parseSetCookie({ headers: new Headers() }), []);
});

test("Cookie normalization, replacement and cross-exit filtering have separate policies", () => {
  assert.equal(normalizeCookie("\uFEFFCookie: session=abc; _cfpre_noise=drop; acw_tc=keep"), "session=abc; acw_tc=keep");
  assert.equal(normalizeCookie("Name\tValue\r\nsession\tabc==\r\nother=def;"), "session=abc==; other=def");
  assert.equal(mergeCookie("session=old; other=keep", ["session=new==", "empty="]), "session=new==; other=keep; empty=");
  assert.equal(stripIpBoundCookies("session=keep; cf_clearance=drop; __cf_bm=drop; acw_tc=keep"), "session=keep; acw_tc=keep");
});

test("the shared response reader keeps parsing separate from business success", async () => {
  assert.equal(joinUrl("https://fixture.invalid/", "api/self"), "https://fixture.invalid/api/self");
  const rejected = await readHttpResponse(Response.json({ success: false, data: { id: 1 } }));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.data.success, false);
  assert.equal(rejected.responseKind, "json");
  const html = await readHttpResponse(new Response("<html>challenge</html>", { status: 403, headers: { location: "/login" } }));
  assert.equal(html.parsed, false);
  assert.equal(html.responseKind, "html");
  assert.equal(html.location, "/login");
  const empty = await readHttpResponse(new Response(""));
  assert.equal(empty.responseKind, "empty");
  assert.equal(empty.jsonOk, true); // Compatibility with existing adapter response readers.
});

test("credential patches whitelist fields, synchronize aliases and explicitly clear stale session aliases", () => {
  const before = channel({ auth: { token: "old", auth_session: "stale", password: "unchanged" } });
  const next = applyChannelTokens(before, { accessToken: "fresh", newApiUser: 0, authSession: null, csrfToken: "csrf",
    password: "must-not-copy", unknown: "must-not-copy", cookie: { unsafe: true } });
  assert.equal(next.auth.accessToken, "fresh");
  assert.equal(next.auth.token, "fresh");
  assert.equal(next.auth.userId, 0);
  assert.equal(next.auth.newApiUser, 0);
  assert.equal(next.auth.authSession, "");
  assert.equal(next.auth.auth_session, undefined);
  assert.equal(next.auth.password, "unchanged");
  assert.equal(next.auth.unknown, undefined);
  assert.equal(next.auth.cookie, undefined);
  assert.equal(next.auth.csrfToken, "csrf");
  assert.equal(before.auth.token, "old");
  assert.equal(applyChannelTokens(channel({ type: "sub2api" }), { accessToken: "fresh" }).auth.token, "old-access");
});

test("credential writes protect edited accounts and token alias groups while allowing unchanged fields", () => {
  const before = channel();
  assert.deepEqual(channelTokenPatch({ ...before, auth: { ...before.auth, username: "other-user" } },
    { accessToken: "obsolete", cookie: "obsolete" }, { expectedAuth: before.auth }), {});
  const edited = { ...before, auth: { ...before.auth, token: "user-edit" } };
  assert.deepEqual(channelTokenPatch(edited, { accessToken: "obsolete", cookie: "session=fresh" }, { expectedAuth: before.auth }), { cookie: "session=fresh" });
});

test("cross-exit Cookie filtering is opt-in and never erases a saved session with a WAF-only jar", () => {
  const before = channel();
  const tokens = { cookie: "session=fresh; cf_clearance=ip-bound" };
  assert.equal(applyChannelTokens(before, tokens).auth.cookie, tokens.cookie);
  assert.equal(applyChannelTokens(before, tokens, { crossExit: true }).auth.cookie, "session=fresh");
  assert.equal(applyChannelTokens(before, { cookie: "cf_clearance=only" }, { crossExit: true }).auth.cookie, before.auth.cookie);
});

test("one budget bounds transport calls across channels and preserves refreshed channel clones", async () => {
  const budget = createRequestBudget(2);
  const calls = [];
  const target = withChannelTransport(channel(), async (url, init) => { calls.push({ url, init }); return new Response("ok"); });
  const bounded = withRequestPolicy(target, { budget });
  await channelFetch(bounded, "https://fixture.invalid/one");
  await channelFetch({ ...bounded, auth: { token: "fresh" } }, "https://fixture.invalid/two");
  assert.throws(() => channelFetch(bounded, "https://fixture.invalid/three"), { code: "CHANNEL_SUBREQUEST_BUDGET" });
  assert.equal(calls.length, 2);
  assert.equal(budget.used, 2);
  assert.equal(budget.deferred, true);
  assert.ok(calls.every(call => call.init.signal instanceof AbortSignal));
});

test("request policy preserves caller aborts and enforces its own timeout", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const active = withRequestPolicy(withChannelTransport(channel(), async (url, init) => {
    init.signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 30));
    init.signal.throwIfAborted();
  }), { timeoutMs: 5 });
  await assert.rejects(channelFetch(active, "https://fixture.invalid", { signal: controller.signal }), /cancelled/);
  await assert.rejects(channelFetch(active, "https://fixture.invalid"), { name: "TimeoutError" });
});

test("fixed proxy policy survives wrappers and cannot be bypassed by the action boundary", async () => {
  const target = channel({ options: { proxyUrl: "socks5://proxy.invalid:1080" } });
  assert.equal(withRequestPolicy(target, { skipFixedProxy: true }), target);
  assert.throws(() => channelFetch(withRequestPolicy(target), "https://fixture.invalid"), /固定代理/);
  await assert.rejects(runAction("newapi", "me", target), /固定代理/);
  let proxied = 0;
  await channelFetch(withRequestPolicy(withChannelTransport(target, async () => { proxied++; return new Response("ok"); })), "https://fixture.invalid");
  assert.equal(proxied, 1);
});

test("adapter execution applies a timeout to read-only operations too", async () => {
  adapters.shared_fixture = { me: target => channelFetch(target, "https://fixture.invalid") };
  let signal;
  try {
    await runAction("shared_fixture", "me", withChannelTransport(channel(), async (url, init) => { signal = init.signal; return { ok: true }; }));
    assert.ok(signal instanceof AbortSignal);
  } finally { delete adapters.shared_fixture; }
});

test("runner capabilities consistently route fixed proxies and recognize browser support", () => {
  for (const [type, capability] of Object.entries(CHANNEL_CAPABILITIES)) {
    assert.equal(supportsBrowser(type), capability.browser);
    assert.equal(channelRunner(channel({ type, options: { proxyUrl: "http://proxy.invalid", runner: "gha_browser" } })), capability.browser ? "gha_browser" : "gha_api");
  }
  assert.equal(channelRunner(channel({ options: { runner: "unknown" } })), "worker");
  assert.equal(channelRunner(channel({ options: { proxyUrl: "socks5://proxy.invalid" } })), "gha_api");
});

test("HTTP and Python browser selectors agree on mixed runs, fixed proxies and exact overrides", () => {
  const channels = Object.keys(CHANNEL_CAPABILITIES).flatMap(type => ["worker", "gha_api", "gha_browser", "unknown"].flatMap(runner =>
    [false, true].map(proxy => channel({ id: `${type}-${runner}-${proxy}`, name: `${type}-${runner}-${proxy}`, type,
      options: { runner, ...(proxy ? { proxyUrl: "http://proxy.invalid:80" } : {}) } }))));
  const both = ["gha_api", "gha_browser"], names = channels.map(channel => channel.name);
  const cases = [[both, names], [both, null], [both, []], [["gha_browser"], names.slice(0, 6)], [["gha_api"], names.slice(0, 6)]];
  const script = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('selector',sys.argv[1])
mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
data=json.load(sys.stdin)
print(json.dumps([[ch['name'] for ch in mod.select_browser_channels(data['channels'],names,runners)] for runners,names in data['cases']]))`;
  const result = spawnSync("python", ["-X", "utf8", "-c", script, fileURLToPath(new URL("./browser-checkin.py", import.meta.url))], {
    encoding: "utf8", input: JSON.stringify({ channels, cases }), timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error || ""));
  assert.deepEqual(JSON.parse(result.stdout), cases.map(([runners, names]) => runners.includes("gha_browser") ?
    selectRunnerChannels(channels, runners, names, "gha_browser").map(channel => channel.name) : []));
});

test("shared redaction discovers old, refreshed, encoded and Cookie component secrets", () => {
  const secrets = collectSecrets({ original: { password: "old private", cookie: "session=component-secret" },
    refreshed: { accessToken: "fresh-private" } });
  const text = redactText("old private old%20private component-secret fresh-private Bearer unrelated-token socks5://user:pass@proxy.invalid:1080", { secrets, stripUrls: true });
  for (const hidden of ["old private", "old%20private", "component-secret", "fresh-private", "unrelated-token", "proxy.invalid", "user:pass"]) assert.ok(!text.includes(hidden));
  assert.equal(redactText("x".repeat(400), { maxLength: 160 }).length, 160);
  const sanitized = redactValue({ raw: "private", accessToken: "private", cookie: "private", nested: { message: "fresh-private" }, values: Array(30).fill("safe") }, value => redactText(value, { secrets }));
  assert.equal(sanitized.raw, undefined);
  assert.equal(sanitized.accessToken, undefined);
  assert.equal(sanitized.cookie, undefined);
  assert.equal(sanitized.nested.message, "[redacted]");
  assert.equal(sanitized.values.length, 20);
});

test("quota formatting distinguishes absent values, zeros, fractions and custom units", () => {
  for (const value of [null, undefined, "", " ", false, [], {}, Infinity, "NaN"]) assert.equal(numberOrNull(value), null);
  assert.equal(numberOrNull("0"), 0);
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.0005), "$0.0005");
  assert.equal(formatUsd(1234567, { perUnit: 1000 }), "$1234.57");
  assert.equal(formatUsd(1234567, { perUnit: 1000, grouped: true }), "$1,234.57");
  assert.equal(formatUsd(null), null);
  assert.equal(formatUsd(1, { perUnit: 0 }), null);
});

test("quota extraction gives callback units priority and retains zero balances", () => {
  const info = extractQuotaInfo("newapi", { quotaInfo: { quota: 0, quotaPerUnit: 1000 }, user: { raw: { quota_per_unit: 500000 } } }, { quota: 99 }, 123);
  assert.equal(info.quota, 0);
  assert.equal(info.quotaPerUnit, 1000);
  assert.equal(info.updatedAt, 123);
  const sub = extractQuotaInfo("sub2api", { user: { balance: 12.34 } });
  assert.equal(sub.quota, 12.34);
  assert.equal(sub.quotaPerUnit, 1);
  assert.equal(extractQuotaInfo("newapi", {}), null);
  for (const type of ["nodeseek", "linuxsb", "nodeloc", "onyxaxis"]) {
    assert.equal(extractQuotaInfo(type, { result: { reward: 5, balance: 873, rewardPoints: 5 } }), null);
  }
});

test("result records share diagnostics, attempts and token policy without storing raw responses", () => {
  const result = { ok: false, pending: true, attempts: 1, maxAttempts: 3, message: "upstream unavailable", diagnostic,
    raw: { access_token: "private" }, tokens: { accessToken: "fresh", password: "do-not-copy" }, user: { quota: 0 } };
  for (const source of ["checkin", "gha"]) {
    const next = applyChannelResult(channel(), result, { source, at: 123, deferredRetry: { id: "plan" } });
    assert.equal(next.lastResult.action, "checkin");
    assert.equal(next.lastResult.diagnostic.code, diagnostic.code);
    assert.equal(next.lastResult.raw, undefined);
    assert.equal(next.lastResult.maxAttempts, 3);
    assert.equal(next.auth.token, "fresh");
    assert.equal(next.auth.password, undefined);
    assert.equal(next.quotaInfo.quota, 0);
    const report = reportResult(next, result);
    assert.equal(report.tokens, undefined);
    assert.equal(report.diagnostic.code, diagnostic.code);
  }
});

test("Shanghai day checks distinguish balance queries from successful check-ins", () => {
  const at = Date.parse("2026-11-29T00:30:00+08:00");
  assert.equal(businessDay(at), "2026-11-29");
  assert.equal(checkinSucceededToday({ lastResult: { ok: true, action: "me", at } }, at), false);
  assert.equal(checkinSucceededToday({ lastResult: { ok: true, summary: "gha: success", at } }, at), true);
  assert.equal(checkinSucceededToday({ lastResult: { ok: true, action: "checkin", at: at - 3600000 } }, at), false);
  for (const flags of [{ pending: true }, { degraded: true }]) {
    assert.equal(checkinSucceededToday({ lastResult: { ok: true, action: "checkin", at, ...flags } }, at), false);
  }
});

test("balance, status and lottery results preserve the successful check-in through the Shanghai day", async () => {
  const at = Date.parse("2026-11-29T08:30:00+08:00");
  for (const action of ["me", "status", "lottery"]) {
    const signed = applyChannelResult(channel(), { ok: true, message: "signed in" }, { at });
    const latest = applyChannelResult(signed, { ok: true, message: "read result" }, { action, at: at + 1000 });
    assert.equal(latest.lastResult.action, action);
    assert.deepEqual(latest.lastCheckinResult, { ok: true, action: "checkin", at });
    assert.equal(checkinSucceededToday(latest, at + 2000), true);
    assert.equal(checkinSucceededToday(latest, Date.parse("2026-11-30T00:00:00+08:00")), false);
    const env = { CHECKIN_KV: memoryKV({ channels: [latest] }) };
    for (const result of [{ ok: false }, { ok: true, pending: true }, { ok: true, degraded: true }]) {
      const saved = await persistChannelOutcomes(env, [{ item: latest, result }], { at: at + 2000 });
      assert.equal(saved.ignored.length, 1);
      assert.deepEqual(env.CHECKIN_KV.read("channels"), [latest]);
      assert.equal(env.CHECKIN_KV.writes.length, 0);
    }
  }
});

test("persistence awaits a guard once and ignores an asynchronously stale result", async () => {
  const target = channel(), env = { CHECKIN_KV: memoryKV({ channels: [target] }) };
  let checks = 0;
  const saved = await persistChannelOutcomes(env, [{ item: target, result: { ok: true }, guard: async () => { checks++; return false; } }]);
  assert.equal(checks, 1);
  assert.equal(saved.ignored.length, 1);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});

test("fresh persistence preserves unrelated edits, new channels and channel settings", async () => {
  const before = channel();
  const env = { CHECKIN_KV: memoryKV({ channels: [{ ...before, options: { retryCount: 4 } }, channel({ id: "other", name: "edited" })] }) };
  const saved = await persistChannelOutcomes(env, [{ item: before, result: { ok: true, message: "success" } }]);
  assert.equal(saved.accepted.length, 1);
  assert.equal(env.CHECKIN_KV.read("channels")[0].options.retryCount, 4);
  assert.equal(env.CHECKIN_KV.read("channels")[1].name, "edited");
});

test("auth key ordering neither invalidates account bindings nor discards valid results", async () => {
  const before = channel(), latest = { ...before, auth: Object.fromEntries(Object.entries(before.auth).reverse()) };
  assert.equal(await channelAuthFingerprint(before), await channelAuthFingerprint(latest));
  const env = { CHECKIN_KV: memoryKV({ channels: [latest] }) };
  const saved = await persistChannelOutcomes(env, [{ item: before, result: { ok: true } }]);
  assert.equal(saved.accepted.length, 1);
});

test("Worker fallback retains safe diagnostics and attempt metadata on both dispatch outcomes", async () => {
  const { runScheduled } = await loadWorker();
  adapters.shared_fixture = { fields: [], async checkin() { return { ok: false, retryable: true,
    message: "upstream unavailable", diagnostic: { ...diagnostic, cookie: "private-marker" }, tokens: { accessToken: "fresh" } }; } };
  try {
    for (const dispatchOk of [true, false]) {
      globalThis.fetch = async url => {
        assert.equal(new URL(url).hostname, "api.github.com");
        return new Response(null, { status: dispatchOk ? 204 : 503 });
      };
      const env = { GH_TOKEN: "fixture", GH_REPO: "fixture/repo", CHECKIN_KV: memoryKV({ channels: [channel({ type: "shared_fixture" })] }) };
      const result = await runScheduled(env);
      const report = result.results[0], last = env.CHECKIN_KV.read("channels")[0].lastResult;
      for (const value of [report, last, env.CHECKIN_KV.read("last_run").results[0]]) {
        assert.equal(value.diagnostic.code, "UPSTREAM_ERROR");
        assert.equal(value.attempts, 1);
        assert.equal(value.maxAttempts, 1);
        assert.equal(value.pending, dispatchOk);
        assert.ok(!JSON.stringify(value).includes("private-marker"));
      }
    }
  } finally { delete adapters.shared_fixture; }
});

test("late outcomes cannot overwrite edited credentials, disabled accounts or a same-day manual success", async () => {
  const before = channel(), at = Date.now();
  for (const latest of [{ ...before, auth: { ...before.auth, token: "new-edit" } }, { ...before, enabled: false },
    { ...before, lastResult: { ok: true, action: "checkin", at } }]) {
    const env = { CHECKIN_KV: memoryKV({ channels: [latest], last_run: { marker: "preserved" } }) };
    const saved = await persistChannelOutcomes(env, [{ item: before, result: { ok: false, pending: true, message: "old failure" } }], { at });
    assert.equal(saved.ignored.length, 1);
    assert.equal(env.CHECKIN_KV.writes.length, 0);
  }
});

test("last-run persistence uses one compatible record shape", async () => {
  const env = { CHECKIN_KV: memoryKV() };
  const record = await saveRunResult(env, [{ name: "fixture", ok: true }], { runner: "worker-delayed", skipped: 0 });
  assert.deepEqual(env.CHECKIN_KV.read("last_run"), record);
  assert.equal(record.runner, "worker-delayed");
  assert.ok(Number.isFinite(Date.parse(record.at)));
});

test("cron and selected manual entry points save the same diagnostic and quota metadata", async () => {
  const { runScheduled, runSelectedCheckin } = await loadWorker();
  adapters.shared_fixture = { fields: [], async checkin() { return { ok: false, retryable: false, message: "unavailable", diagnostic, user: { quota: 0 } }; } };
  try {
    for (const execute of [env => runScheduled(env), env => runSelectedCheckin(env, { selection: channel({ type: "shared_fixture" }) })]) {
      const env = { CHECKIN_KV: memoryKV({ channels: [channel({ type: "shared_fixture" })] }) };
      const result = await execute(env);
      assert.equal(result.results[0].diagnostic.code, diagnostic.code);
      assert.equal(env.CHECKIN_KV.read("channels")[0].lastResult.action, "checkin");
      assert.equal(env.CHECKIN_KV.read("channels")[0].quotaInfo.quota, 0);
    }
  } finally { delete adapters.shared_fixture; }
});

test("ignored cron/manual results do not replace a fresher last-run report", async () => {
  const { runScheduled, runSelectedCheckin } = await loadWorker();
  const target = channel({ type: "shared_fixture" });
  for (const execute of [env => runScheduled(env), env => runSelectedCheckin(env, { selection: target })]) {
    const env = { CHECKIN_KV: memoryKV({ channels: [target], last_run: { marker: "new-report" } }) };
    adapters.shared_fixture = { fields: [], async checkin() {
      const latest = env.CHECKIN_KV.read("channels");
      latest[0].auth.username = "user-edited";
      await env.CHECKIN_KV.put("channels", JSON.stringify(latest));
      return { ok: false, retryable: false, message: "obsolete" };
    } };
    try {
      const result = await execute(env);
      assert.equal(result.ignored, 1);
      assert.deepEqual(env.CHECKIN_KV.read("last_run"), { marker: "new-report" });
    } finally { delete adapters.shared_fixture; }
  }
});

test("served panel embeds executable shared helpers, with browser and backend parity", async () => {
  const { default: worker } = await loadWorker();
  const html = await (await worker.fetch(new Request("https://hub.invalid/"), {})).text();
  assert.ok(!html.includes("/*__CHECKIN_SHARED_HELPERS__*/"));
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  const end = script.indexOf("    const STORAGE_KEY =");
  assert.ok(end > 0);
  const helpers = vm.runInNewContext(script.slice(0, end) + "; ({ quotaHelpers, credentialHelpers, routingHelpers, checkinStateHelpers, normalizeCookieValue })");
  const at = Date.now(), signed = { lastResult: { ok: true, action: "checkin", at } };
  assert.equal(helpers.checkinStateHelpers.checkinSucceededToday(helpers.checkinStateHelpers.withLastResult(signed, { ok: true, action: "me", at }), at), true);
  assert.equal(helpers.quotaHelpers.formatUsd(0.0005), formatUsd(0.0005));
  assert.deepEqual(JSON.parse(JSON.stringify(helpers.credentialHelpers.applyChannelTokens(channel(), { accessToken: "fresh", authSession: "" }))), applyChannelTokens(channel(), { accessToken: "fresh", authSession: "" }));
  assert.equal(helpers.routingHelpers.channelRunner(channel({ options: { proxyUrl: "http://proxy.invalid" } })), "gha_api");
  assert.equal(helpers.normalizeCookieValue("Cookie: session=example"), normalizeCookie("Cookie: session=example"));
  const functionSource = name => { const start = script.indexOf(`    function ${name}(`); return script.slice(start, script.indexOf("\n    }", start) + 6); };
  const ui = vm.runInNewContext(["numOrNull", "fmtNum", "pickQuotaPerUnit", "formatUsdAmount", "formatUsdFromQuota", "moneyLabel", "formatQuotaLine", "buildSummary"]
    .map(functionSource).join("\n") + "; ({ buildSummary, formatQuotaLine })", { quotaHelpers: helpers.quotaHelpers, actionLabel: x => x });
  const data = { ok: true, result: { reward: 10, balance: 89.99 } };
  const summary = ui.buildSummary("checkin", data, "sub2api");
  assert.match(summary, /奖励 \$10\.00/);
  assert.doesNotMatch(summary, /\$0\.0000/);
  assert.ok(!ui.buildSummary("checkin", { ok: true, result: { balance: 873, rewardPoints: 5 }, message: "5 鸡腿" }, "nodeseek").includes("$"));
  // 露娜（freeapi.site）每日签到发的是 Token：不能当美元写进 balance / lastReward，
  // 面板文案也不把它当噪声丢掉。
  const tokenData = { result: { unit: "Token", reward: null, balance: null, rewardTokens: 1462939, balanceTokens: 64466009,
    message: "每日签到成功，奖励 1,462,939 Token，免费余额 64,466,009 Token",
    raw: { code: 0, data: { balance: 64466009, reward: 1462939 } } } };
  const tokenInfo = extractQuotaInfo("sub2api", tokenData, null);
  assert.equal(tokenInfo.tokenBalance, 64466009);
  assert.equal(tokenInfo.balance, undefined);
  assert.equal(tokenInfo.lastReward, undefined);
  assert.match(ui.formatQuotaLine("sub2api", tokenInfo), /Token 余额 64,466,009/);
  const tokenSummary = ui.buildSummary("checkin", { ok: true, message: tokenData.result.message, result: tokenData.result }, "sub2api");
  assert.match(tokenSummary, /1,462,939 Token/);
  assert.doesNotMatch(tokenSummary, /\$/);
  assert.equal(ui.formatQuotaLine("sub2api", extractQuotaInfo("sub2api", { user: { balance: 12.34 } })), "余额 $12.34");
  const before = extractQuotaInfo("sub2api", { user: { raw: { balance: 9, free_balance: 80, activity_score: 3 } } });
  const after = extractQuotaInfo("sub2api", { result: { balance: 9, lottery: { result: { status: { balance: 7, freeBalance: 0 } } } } }, before);
  assert.equal(ui.formatQuotaLine("sub2api", after), "余额 $7.00 · 免费额度 0 · 活动分 3");
  const vip = extractQuotaInfo("sub2api", { user: { raw: { balance: 0, vip_balance: "10.25", unrelated: "ignore" } } });
  assert.equal(ui.formatQuotaLine("sub2api", extractQuotaInfo("sub2api", { quotaInfo: vip })), "普通余额 $0.00 · VIP 余额 $10.25");
  assert.equal(vip.unrelated, undefined);
  assert.equal(ui.formatQuotaLine("newapi", {walletQuota: 0, giftQuota: 200, totalQuota: 200, quotaPerUnit: 100}), "钱包 $0.00 · 赠送 $2.00 · 总额度 $2.00");
  const standalone = vm.runInNewContext(`(${createQuotaHelpers.toString()})(${JSON.stringify(CHANNEL_CAPABILITIES)})`);
  assert.equal(standalone.extractQuotaInfo("sub2api", data).lastReward, 10);
  assert.equal(createCredentialHelpers().applyChannelTokens(channel(), { token: "fresh" }).auth.accessToken, "fresh");
});

test("browser helper factories remain self-contained after Worker-style bundling and minification", async () => {
  // Resolve the bundler from Wrangler's own dependencies, including non-hoisted installations.
  const { build } = createRequire(import.meta.resolve("wrangler/package.json"))("esbuild");
  for (const minify of [false, true]) {
    const result = await build({ stdin: { contents: `
      export { createQuotaHelpers } from "./src/quota.js";
      export { createUsageHelpers } from "./src/usage.js";
      export { createCredentialHelpers } from "./src/channel-credentials.js";
      export { createRoutingHelpers } from "./src/channel-capabilities.js";
      export { createCheckinStateHelpers } from "./src/channel-state.js";
      export { normalizeCookie } from "./src/cookies.js";
      export { collectSecrets, redactText, redactValue } from "./src/redaction.js";
    `, resolveDir: fileURLToPath(new URL("../", import.meta.url)) },
    bundle: true, write: false, format: "iife", globalName: "shared", platform: "browser", target: "es2022", keepNames: true, minify });
    const bundled = vm.runInNewContext(result.outputFiles[0].text + "; shared;");
    const isolated = vm.runInNewContext(`({
      quota: (${bundled.createQuotaHelpers.toString()})(${JSON.stringify(CHANNEL_CAPABILITIES)}),
      usage: (${bundled.createUsageHelpers.toString()})(),
      credentials: (${bundled.createCredentialHelpers.toString()})(),
      routing: (${bundled.createRoutingHelpers.toString()})(${JSON.stringify(CHANNEL_CAPABILITIES)}),
      state: (${bundled.createCheckinStateHelpers.toString()})(),
      normalize: (${bundled.normalizeCookie.toString()}),
      collectSecrets: (${bundled.collectSecrets.toString()}),
      redactText: (${bundled.redactText.toString()}),
      redactValue: (${bundled.redactValue.toString()}),
    })`);
    const secrets = isolated.collectSecrets([{ auth: { cookie: "key=private-value", token: ["private token"] } }]);
    const masked = isolated.redactValue({ nested: [{ message: "private-value private%20token" }] },
      text => isolated.redactText(text, { secrets }));
    assert.equal(masked.nested[0].message, "[redacted] [redacted]");
    assert.equal(isolated.quota.formatUsd(0.0005), "$0.0005");
    assert.equal(isolated.quota.extractQuotaInfo("sub2api", { user: { balance: 10 } }).quotaPerUnit, 1);
    assert.equal(isolated.credentials.applyChannelTokens(channel(), { accessToken: "fresh" }).auth.token, "fresh");
    assert.equal(isolated.routing.channelRunner(channel({ options: { proxyUrl: "http://proxy.invalid" } })), "gha_api");
    assert.equal(isolated.routing.selectRunnerChannels([channel()], ["gha_api", "gha_browser"], ["fixture"], "gha_api").length, 1);
    assert.equal(isolated.routing.selectRunnerChannels([channel()], ["gha_api", "gha_browser"], [], "gha_api").length, 0);
    assert.equal(isolated.normalize("Cookie: session=fixture"), "session=fixture");
    const at = Date.now(), signed = { lastResult: { ok: true, action: "checkin", at } };
    assert.equal(isolated.usage.relative(at - 120000, at), "2 分钟前");
    assert.equal(isolated.state.checkinSucceededToday(isolated.state.withLastResult(signed, { ok: true, action: "me", at }), at), true);
  }
});
