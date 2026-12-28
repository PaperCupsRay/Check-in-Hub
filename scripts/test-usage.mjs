/** Offline model usage timestamps, real action boundary, callback and panel regressions. */
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import vm from "node:vm";
import fs from "node:fs/promises";
import { createUsageHelpers, usageHelpers, withRecentUsage } from "../src/usage.js";
import { listAdapters, runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";
import { createRequestBudget, withRequestPolicy } from "../src/request-policy.js";
import { applyChannelResult, reportResult } from "../src/channel-state.js";
import { formatCheckinReport } from "../src/tg.js";
import { runOne } from "./gha-checkin.mjs";
import { loadWorker, memoryKV } from "./test-helpers.mjs";

const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const now = Date.now();
const last = Math.floor((now - 7200000) / 1000) * 1000;
const channel = (type = "newapi", auth = { cookie: "session=fixture", userId: "7" }) => ({
  id: "usage-fixture", name: "fixture", type, baseUrl: "https://usage.invalid", auth, options: { retryCount: 0, trackUsage: true },
});
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
const { default: worker, runScheduled, runWorkerBatchCron } = await loadWorker();

test("New API refreshes credentials before querying only the latest consumption log", async () => {
  const calls = [];
  const fresh = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 900,
    token_use: "access", aud: ["new-api-dashboard"] })).toString("base64url")}.signature`;
  const ch = channel("newapi", { cookie: "new_api_refresh=old", authSession: "sid" });
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), headers = new Headers(init.headers);
    calls.push(u.pathname);
    if (u.pathname === "/api/user/auth/refresh") return json({ success: true, data: {
      access_token: fresh, session: { sid: "sid" }, user: { id: 7 } } }, 200,
      { "Set-Cookie": "new_api_refresh=rotated; HttpOnly; Path=/" });
    assert.equal(headers.get("Authorization"), `Bearer ${fresh}`);
    assert.equal(headers.get("Cookie"), "new_api_refresh=rotated");
    if (u.pathname === "/api/user/self") return json({ success: true, data: { id: 7, quota: 10 } });
    assert.equal(u.pathname, "/api/log/self");
    assert.equal(u.searchParams.get("type"), "2");
    assert.equal(u.searchParams.get("p"), "1");
    assert.equal(u.searchParams.get("page_size"), "1");
    return json({ success: true, data: { items: [{ type: 2, created_at: last / 1000,
      token_name: "private-token", content: "private-log" }] } });
  };
  const result = await runAction("newapi", "me", ch);
  assert.equal(result.ok, true);
  assert.equal(result.usageInfo.lastUsedAt, last);
  assert.equal(result.usageInfo.status, "ready");
  assert.equal(result.tokens.cookie, "new_api_refresh=rotated");
  assert.doesNotMatch(JSON.stringify(result.usageInfo), /private/);
  assert.deepEqual(calls, ["/api/user/auth/refresh", "/api/user/self", "/api/log/self"]);
});

test("Sub2API uses refreshed Bearer and requests the newest usage across all API keys", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), token = new Headers(init.headers).get("Authorization");
    calls.push(u.pathname);
    if (u.pathname === "/api/v1/auth/refresh") return json({ code: 0, data: {
      access_token: "fresh-access", refresh_token: "rotated-refresh" } });
    if (token === "Bearer old-access") return json({ code: 401, message: "Unauthorized" }, 401);
    assert.equal(token, "Bearer fresh-access");
    if (u.pathname === "/api/v1/auth/me") return json({ code: 0, data: { id: 7, balance: 3 } });
    assert.equal(u.pathname, "/api/v1/usage");
    assert.equal(u.searchParams.get("page_size"), "1");
    assert.equal(u.searchParams.get("sort_by"), "created_at");
    assert.equal(u.searchParams.get("sort_order"), "desc");
    assert.equal(u.searchParams.has("api_key_id"), false);
    return json({ code: 0, data: { items: [{ created_at: new Date(last).toISOString() }] } });
  };
  const result = await runAction("sub2api", "me", channel("sub2api", {
    accessToken: "old-access", refreshToken: "old-refresh" }));
  assert.equal(result.ok, true);
  assert.equal(result.usageInfo.lastUsedAt, last);
  assert.equal(result.tokens.accessToken, "fresh-access");
  assert.deepEqual(calls, ["/api/v1/auth/me", "/api/v1/auth/refresh", "/api/v1/auth/me", "/api/v1/usage"]);
});

test("one optional log request never changes a confirmed check-in, including errors and unsupported sites", async () => {
  for (const reply of [json({ success: false }, 403), json({ success: false }, 404),
    new Response("<html>login</html>"), json({ success: true, data: {} }),
    json({ success: true, data: [{ type: 1, created_at: last / 1000 }] }),
    json({ success: true, data: [{ type: 2, created_at: "invalid" }] }), new Error("timeout")]) {
    let posts = 0, logs = 0;
    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/api/user/checkin") {
        if (init.method === "POST") { posts++; return json({ success: true, data: { quota_awarded: 5 } }); }
        return json({ success: true, data: { enabled: true, stats: { checked_in_today: false } } });
      }
      assert.equal(u.pathname, "/api/log/self"); logs++;
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const result = await runAction("newapi", "checkin", channel());
    assert.equal(result.ok, true);
    assert.equal(posts, 1);
    assert.equal(logs, 1);
    assert.ok(["failed", "unsupported"].includes(result.usageInfo.status));
  }
});

test("empty and legacy arrays work; unrelated or failed actions never request logs", async () => {
  for (const data of [[], { items: [], total: 0 }, { items: null, total: 0 }]) {
    const result = await withRecentUsage({ request: async () => ({ status: 200, data: { success: true, data } }) },
      channel(), { ok: true }, "me");
    assert.equal(result.usageInfo.status, "empty");
  }
  const result = await withRecentUsage({ request: async () => ({ status: 200,
    data: { success: true, data: [{ created_at: last / 1000 }] } }) }, channel(), { ok: true }, "me");
  assert.equal(result.usageInfo.lastUsedAt, last);
  const adapter = { request: () => assert.fail("must not request logs") };
  for (const [type, action, outcome] of [["newapi", "me", { ok: false }], ["newapi", "status", { ok: true }],
    ["newapi", "checkin", { ok: true, pending: true }], ["oneimg", "me", { ok: true }]]) {
    assert.equal(await withRecentUsage(adapter, channel(type), outcome, action), outcome);
  }
});

test("optional requests preserve proxy transport and the shared Worker request budget", async () => {
  let requests = 0;
  const budget = createRequestBudget(1);
  const ch = withRequestPolicy(withChannelTransport({ ...channel(), options: { trackUsage: true, proxyUrl: "http://proxy.invalid" } },
    async (url, init) => { requests++; assert.ok(init.signal instanceof AbortSignal);
      return json({ success: true, data: [] }); }), { budget });
  const adapter = { request: async (target, path) => {
    const { channelFetch } = await import("../src/channel-transport.js");
    const res = await channelFetch(target, target.baseUrl + path);
    return { status: res.status, data: await res.json() };
  } };
  assert.equal((await withRecentUsage(adapter, ch, { ok: true }, "me")).usageInfo.status, "empty");
  assert.equal((await withRecentUsage(adapter, ch, { ok: true }, "me")).usageInfo.status, "failed");
  assert.equal(requests, 1);
  assert.equal(budget.used, 1);
});

test("timestamp parsing, relative ages and stale updates distinguish empty, unknown and failed states", () => {
  const helpers = vm.runInNewContext(`(${createUsageHelpers.toString()})()`);
  for (const value of [null, false, "", "bad", "2026-01-01 12:00:00", Infinity, now + 120000]) {
    assert.equal(helpers.timestamp(value, now), null);
  }
  for (const value of [last, String(last / 1000), new Date(last).toISOString()]) assert.equal(helpers.timestamp(value, now), last);
  for (const [age, expected] of [[0, "刚刚"], [120000, "2 分钟前"], [7200000, "2 小时前"], [172800000, "2 天前"]]) {
    assert.equal(helpers.relative(now - age, now), expected);
  }
  const previous = { status: "ready", lastUsedAt: last, checkedAt: now - 2000 };
  assert.equal(helpers.merge(previous, { status: "empty", checkedAt: now - 3000 }, now), previous);
  const failed = helpers.merge(previous, { status: "failed", checkedAt: now, raw: "private" }, now);
  assert.equal(failed.lastUsedAt, last);
  assert.match(helpers.describe(failed, now).text, /2 小时前（同步失败）/);
  assert.equal(helpers.merge(null, failed, now).lastUsedAt, last);
  assert.equal(helpers.merge(previous, { status: "empty", checkedAt: now }, now).lastUsedAt, null);
  assert.match(helpers.describe(null).text, /未同步/);
  assert.match(helpers.describe({ status: "empty" }).text, /暂无记录/);
  assert.equal(failed.raw, undefined);
});

test("GHA serializes usage and callback/ordinary KV saves retain only timestamp metadata", async () => {
  const info = { status: "ready", lastUsedAt: last, checkedAt: now, raw: "private-log" };
  const ch = channel();
  const outcome = await runOne(ch, "gha_api", async () => ({ ok: true, message: "signed", usageInfo: info }));
  assert.equal(outcome.usageInfo.lastUsedAt, last);
  const env = { CRON_SECRET: "fixture-secret", CHECKIN_KV: memoryKV({ channels: [ch] }) };
  const response = await worker.fetch(new Request("https://hub.invalid/api/gh/result", { method: "POST",
    body: JSON.stringify({ secret: "fixture-secret", results: [outcome] }) }), env);
  assert.equal((await response.json()).merged, 1);
  const saved = env.CHECKIN_KV.read("channels")[0];
  assert.deepEqual(saved.usageInfo, { status: "ready", lastUsedAt: last, checkedAt: now });
  const save = await worker.fetch(new Request("https://hub.invalid/api/kv/channels", { method: "PUT",
    body: JSON.stringify({ channels: [{ ...saved, usageInfo: { status: "failed", lastUsedAt: last, checkedAt: now } }] }) }), env);
  assert.equal(save.status, 200);
  assert.equal(env.CHECKIN_KV.read("channels")[0].usageInfo.lastUsedAt, last);
  const updated = applyChannelResult(saved, { ok: true, usageInfo: { status: "failed", checkedAt: now + 1 } });
  assert.equal(updated.usageInfo.lastUsedAt, last);
});

test("HTTP response and rendered panel expose usage, escaping metadata and updating relative ages", async () => {
  globalThis.fetch = async url => new URL(url).pathname === "/api/user/self"
    ? json({ success: true, data: { id: 7, quota: 1 } })
    : json({ success: true, data: { items: [{ type: 2, created_at: last / 1000 }] } });
  const response = await worker.fetch(new Request("https://hub.invalid/api/checkin", { method: "POST",
    body: JSON.stringify({ action: "me", channel: channel() }) }), {});
  assert.equal((await response.json()).usageInfo.lastUsedAt, last);
  const page = await worker.fetch(new Request("https://hub.invalid/"), {});
  const script = (await page.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  const start = script.indexOf("    function usageMarkup(");
  const end = script.indexOf("    function formatQuotaLine(", start);
  const elements = [{ dataset: { usageId: "usage-fixture" }, textContent: "" }];
  const context = { usageHelpers, channels: [{ ...channel(), usageInfo: { status: "ready", lastUsedAt: last, checkedAt: now } }],
    escapeHtml: text => String(text).replaceAll('"', '&quot;').replaceAll('<', '&lt;'),
    document: { querySelectorAll: () => elements }, saveChannels() {}, log() {}, showToast() {} };
  const ui = vm.runInNewContext(script.slice(start, end) + "; ({usageMarkup,refreshUsageTimes})", context);
  assert.match(ui.usageMarkup(context.channels[0]), /最近调用：2 小时前/);
  assert.equal(ui.usageMarkup(channel("oneimg")), "");
  assert.doesNotMatch(ui.usageMarkup({ ...context.channels[0], id: '\"><script>' }), /id=""><script>/);
  ui.refreshUsageTimes();
  assert.match(elements[0].textContent, /最近调用：2 小时前/);
  assert.match(elements[0].title, /最近调用时间：.*\n同步时间：/);
  const html = await fs.readFile(new URL("../src/ui.html", import.meta.url), "utf8");
  assert.match(html, /setInterval\(refreshDashboardTime, 60000\)/);
  assert.match(html, /function refreshDashboardTime\(\) \{\s*refreshUsageTimes\(\)/);
});

test("automatic balance refresh preserves the just-fetched usage when its secondary log query fails", async () => {
  const html = await fs.readFile(new URL("../src/ui.html", import.meta.url), "utf8");
  const start = html.indexOf("    async function maybeRefreshUser(");
  const end = html.indexOf("\n    }", start) + 6;
  const context = { usageHelpers, api: async () => ({ ok: true, user: { quota: 1 },
    usageInfo: { status: "failed", checkedAt: now + 1 } }) };
  const refresh = vm.runInNewContext(html.slice(start, end) + "; maybeRefreshUser", context);
  const data = { ok: true, usageInfo: { status: "ready", lastUsedAt: last, checkedAt: now } };
  const result = await refresh(channel(), data, "checkin");
  assert.equal(result.ok, true);
  assert.equal(result.usageInfo.status, "failed");
  assert.equal(result.usageInfo.lastUsedAt, last);
  assert.equal(data.usageInfo.status, "ready");
});

test("usage tracking is opt-in for both adapters; disabled actions keep their original requests and cached values", async () => {
  for (const type of ["newapi", "sub2api"]) {
    for (const value of [undefined, false, "false", 0, "0", "", "off"]) {
      const ch = { ...channel(type, { token: "fixture", accessToken: "fixture" }),
        options: { retryCount: 0, trackUsage: value }, usageInfo: { status: "ready", lastUsedAt: last, checkedAt: now } };
      const paths = [];
      globalThis.fetch = async url => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (type === "newapi") {
          assert.equal(path, "/api/user/self");
          return json({ success: true, data: { id: 7, quota: 1 } });
        }
        assert.equal(path, "/api/v1/auth/me");
        return json({ code: 0, data: { id: 7, balance: 1 } });
      };
      const result = await runAction(type, "me", ch);
      assert.equal(result.ok, true);
      assert.equal(result.usageInfo, undefined);
      assert.equal(paths.length, 1);
      const unexpected = { status: "empty", checkedAt: now + 1 };
      assert.deepEqual(applyChannelResult(ch, { ok: true, usageInfo: unexpected }).usageInfo, ch.usageInfo);
      assert.equal(reportResult(ch, { ok: true, usageInfo: unexpected }).usageInfo, undefined);
    }
  }
  for (const value of [true, "true", 1, "1", "yes", "on"]) {
    assert.equal(usageHelpers.enabled({ ...channel(), options: { trackUsage: value } }), true);
  }
  for (const adapter of listAdapters()) {
    assert.equal(adapter.fields.some(field => field.key === "options.trackUsage"), usageHelpers.supports(adapter.id));
  }
});

test("card toggle saves per-channel settings immediately, hides disabled times and preserves cache", async () => {
  const html = await fs.readFile(new URL("../src/ui.html", import.meta.url), "utf8");
  const start = html.indexOf("    function usageMarkup(");
  const end = html.indexOf("    function formatQuotaLine(", start);
  const cached = { status: "ready", lastUsedAt: last, checkedAt: now };
  const original = { ...channel(), options: { runner: "gha_api", autoLottery: "true" }, usageInfo: cached };
  const saves = [];
  const context = { channels: [original, channel("oneimg")], usageHelpers,
    escapeHtml: value => String(value), saveChannels: options => saves.push(options), log() {}, showToast() {} };
  const ui = vm.runInNewContext(html.slice(start, end) + "; ({ usageMarkup, setUsageTracking })", context);
  assert.equal(ui.usageMarkup(original), "");
  ui.setUsageTracking(original.id, true);
  assert.equal(context.channels[0].options.trackUsage, "true");
  assert.equal(context.channels[0].options.runner, "gha_api");
  assert.equal(context.channels[0].options.autoLottery, "true");
  assert.match(ui.usageMarkup(context.channels[0]), /最近调用：2 小时前/);
  ui.setUsageTracking(original.id, false);
  assert.equal(context.channels[0].options.trackUsage, undefined);
  assert.equal(context.channels[0].usageInfo, cached);
  assert.equal(ui.usageMarkup(context.channels[0]), "");
  assert.equal(saves.length, 2);
  assert.ok(saves.every(options => options.immediateKv));
  assert.equal(original.options.trackUsage, undefined);
  const editStart = html.indexOf("    function deleteByPath(");
  const editEnd = html.indexOf("    function getByPath(", editStart);
  const edit = vm.runInNewContext(html.slice(editStart, editEnd) + "; mergeChannelEdit");
  const enabled = edit(original, { options: { trackUsage: "true" } });
  assert.equal(enabled.options.trackUsage, "true");
  assert.equal(edit(enabled, { options: {}, _clearedKeys: ["options.trackUsage"] }).options.trackUsage, undefined);
});

test("reports keep usage separate from truncated messages and lottery, marking failures and cached browser results", () => {
  const cached = { status: "ready", lastUsedAt: last, checkedAt: now - 1 };
  const ch = { ...channel(), name: "fixture<safe>", usageInfo: cached };
  const results = [
    { ok: true, usageInfo: { ...cached, checkedAt: now } },
    { ok: true, usageInfo: { status: "failed", checkedAt: now } },
    { ok: true, usageInfo: { status: "unsupported", checkedAt: now } },
    { ok: true, usageInfo: { status: "empty", checkedAt: now } },
    { ok: false },
    { ok: true },
  ].map(result => reportResult(ch, { message: "x".repeat(100), ...result }));
  const text = formatCheckinReport("daily", results, "", { showLottery: false });
  assert.equal((text.match(/最近调用：/g) || []).length, 6);
  assert.match(text, /2 小时前（同步失败）/);
  assert.match(text, /2 小时前（接口不可用）/);
  assert.match(text, /最近调用：暂无记录/);
  assert.equal((text.match(/本次未同步/g) || []).length, 2);
  assert.doesNotMatch(text, /fixture<safe>/);
  assert.match(text, /fixture&lt;safe&gt;/);
  assert.doesNotMatch(formatCheckinReport("daily", [reportResult({ ...ch, options: {} }, { ok: true, usageInfo: cached })]), /最近调用/);
  assert.doesNotMatch(formatCheckinReport("daily", [reportResult(ch, { ok: false, pending: true, usageInfo: cached })]), /最近调用/);
  assert.match(formatCheckinReport("daily", [reportResult(channel(), { ok: false })]), /最近调用：未同步/);
});

test("daily Worker reports and later batches include usage only for enabled New API/Sub2API channels", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const list = [channel(), channel("sub2api", { accessToken: "fixture" }),
    { ...channel(), options: {} }, { ...channel("sub2api", { accessToken: "fixture" }), options: {} }, channel()]
    .map((ch, i) => ({ ...ch, id: `daily-${i}`, name: `daily-${i}` }));
  const messages = [], logs = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "api.telegram.org") { messages.push(JSON.parse(init.body).text); return json({ ok: true, result: {} }); }
    if (u.pathname === "/api/user/checkin") return json({ success: true,
      data: { enabled: true, stats: { checked_in_today: true } } });
    if (u.pathname === "/api/v1/check-in") return json({ code: 0, data: { reward_amount: 1 } });
    logs.push(u.pathname);
    if (u.pathname === "/api/log/self") return json({ success: true, data: { items: [{ type: 2, created_at: last / 1000 }] } });
    assert.equal(u.pathname, "/api/v1/usage");
    return json({ code: 0, data: { items: [] } });
  };
  const env = { CHECKIN_KV: memoryKV({ channels: list }), TG_BOT_TOKEN: "fixture-token", TG_CHAT_ID: "7" };
  const first = await runScheduled(env);
  assert.equal(first.ok, true);
  assert.equal(logs.length, 2);
  assert.match(messages[0], /定时签到报告/);
  assert.equal((messages[0].match(/最近调用：/g) || []).length, 2);
  assert.match(messages[0], /最近调用：2 小时前/);
  assert.match(messages[0], /最近调用：暂无记录/);
  assert.equal(env.CHECKIN_KV.read("channels")[2].usageInfo, undefined);
  clock += 60001;
  const next = await runWorkerBatchCron(env);
  assert.equal(next.ok, true);
  assert.equal(logs.length, 3);
  assert.match(messages.at(-1), /Worker 分批签到报告/);
  assert.equal((messages.at(-1).match(/最近调用：/g) || []).length, 1);
  assert.match(messages.at(-1), /最近调用：2 小时前/);
});

test("GHA final reports obey the current switch and preserve cached time when browser execution has no usage", async () => {
  const cached = { status: "ready", lastUsedAt: last, checkedAt: now };
  for (const [enabled, incoming, expected] of [[true, cached, "最近调用：2 小时前"],
    [true, null, "本次未同步"], [false, cached, null]]) {
    const ch = { ...channel(), options: { trackUsage: enabled, runner: "gha_api" }, usageInfo: cached };
    const messages = [];
    globalThis.fetch = async (_url, init) => { messages.push(JSON.parse(init.body).text); return json({ ok: true, result: {} }); };
    const env = { CRON_SECRET: "fixture-secret", CHECKIN_KV: memoryKV({ channels: [ch] }),
      TG_BOT_TOKEN: "fixture-token", TG_CHAT_ID: "7" };
    const result = { name: ch.name, type: ch.type, baseUrl: ch.baseUrl, ok: true, runner: "gha_api",
      message: "signed", ...(incoming ? { usageInfo: incoming } : {}) };
    const response = await worker.fetch(new Request("https://hub.invalid/api/gh/result", { method: "POST",
      body: JSON.stringify({ secret: "fixture-secret", results: [result] }) }), env);
    assert.equal((await response.json()).merged, 1);
    assert.match(messages[0], /GitHub Actions 签到报告/);
    if (expected) assert.ok(messages[0].includes(expected));
    else assert.doesNotMatch(messages[0], /最近调用/);
  }
});

test("manual usage queries bypass the switch on both adapters without check-in, duplicate logs or option edits", async () => {
  for (const type of ["newapi", "sub2api"]) {
    for (const trackUsage of [undefined, false, true]) {
      const ch = { ...channel(type, { token: "fixture", accessToken: "fixture", cookie: "session=fixture", userId: "7" }),
        options: { trackUsage, autoLottery: true } };
      const before = JSON.stringify(ch), paths = [];
      globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        paths.push(u.pathname);
        assert.equal(init.method, "GET");
        if (u.pathname === "/api/user/self") return json({ success: true, data: { id: 7, quota: 5 } });
        if (u.pathname === "/api/v1/auth/me") return json({ code: 0, data: { id: 7, balance: 5 } });
        if (type === "newapi") {
          assert.equal(u.pathname, "/api/log/self");
          return json({ success: true, data: { items: [{ type: 2, created_at: last / 1000 }] } });
        }
        assert.equal(u.pathname, "/api/v1/usage");
        return json({ code: 0, data: { items: [{ created_at: new Date(last).toISOString() }] } });
      };
      const result = await runAction(type, "usage", ch);
      assert.equal(result.ok, true);
      assert.equal(result.usageInfo.lastUsedAt, last);
      assert.equal(result.user, undefined);
      assert.equal(result.raw, undefined);
      assert.match(result.message, /最近调用：2 小时前/);
      assert.deepEqual(paths, type === "newapi" ? ["/api/user/self", "/api/log/self"]
        : ["/api/v1/auth/me", "/api/v1/usage"]);
      assert.equal(JSON.stringify(ch), before);
      const saved = applyChannelResult(ch, result, { action: "usage" });
      assert.equal(saved.usageInfo.lastUsedAt, last);
      assert.deepEqual(saved.options, ch.options);
    }
  }
  for (const adapter of listAdapters()) {
    assert.equal(adapter.actions.some(action => action.action === "usage"), usageHelpers.supports(adapter.id));
  }
});

test("manual query reports empty/error outcomes truthfully and keeps cached timestamps on failure", async () => {
  const cached = { status: "ready", lastUsedAt: last, checkedAt: now - 1 };
  for (const [reply, expected, ok] of [[json({ success: true, data: { items: [] } }), "empty", true],
    [json({ success: false }, 404), "unsupported", false], [json({ success: false }, 403), "failed", false],
    [new Error("timeout"), "failed", false]]) {
    const ch = { ...channel(), options: {}, usageInfo: cached };
    globalThis.fetch = async url => {
      if (new URL(url).pathname === "/api/user/self") return json({ success: true, data: { id: 7 } });
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const result = await runAction("newapi", "usage", ch);
    assert.equal(result.ok, ok);
    assert.equal(result.usageInfo.status, expected);
    assert.equal(result.usageInfo.lastUsedAt, expected === "empty" ? null : last);
    assert.equal(result.tokens?.cookie, "session=fixture");
  }
});

test("manual query refreshes expired dashboard credentials and writes back the complete session bundle", async () => {
  const paths = [];
  const ch = { ...channel("newapi", { cookie: "new_api_refresh=old", authSession: "fixture-sid" }), options: {} };
  const fresh = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 900 })).toString("base64url")}.signature`;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/api/user/auth/refresh") return json({ success: true, data: { access_token: fresh,
      session: { sid: "fixture-sid" }, user: { id: 7 } } }, 200, { "Set-Cookie": "new_api_refresh=fresh; HttpOnly; Path=/" });
    assert.equal(new Headers(init.headers).get("Authorization"), `Bearer ${fresh}`);
    assert.equal(new Headers(init.headers).get("Cookie"), "new_api_refresh=fresh");
    return path === "/api/user/self" ? json({ success: true, data: { id: 7 } })
      : json({ success: true, data: [{ type: 2, created_at: last / 1000 }] });
  };
  const result = await runAction("newapi", "usage", ch);
  assert.equal(result.ok, true);
  assert.equal(result.tokens.accessToken, fresh);
  assert.equal(result.tokens.cookie, "new_api_refresh=fresh");
  assert.equal(result.tokens.authSession, "fixture-sid");
  assert.deepEqual(paths, ["/api/user/auth/refresh", "/api/user/self", "/api/log/self"]);
});

test("manual Worker action works with tracking off, saves/shows its result, and never dispatches or notifies", async () => {
  const ch = { ...channel(), options: {} };
  globalThis.fetch = async url => {
    const u = new URL(url);
    assert.equal(u.hostname, "usage.invalid");
    if (u.pathname === "/api/user/self") return json({ success: true, data: { id: 7 } });
    assert.equal(u.pathname, "/api/log/self");
    return json({ success: true, data: [{ type: 2, created_at: last / 1000 }] });
  };
  const response = await worker.fetch(new Request("https://hub.invalid/api/checkin", { method: "POST",
    body: JSON.stringify({ action: "usage", channel: ch }) }), { TG_BOT_TOKEN: "fixture", TG_CHAT_ID: "7" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.action, "usage");
  assert.equal(data.usageInfo.lastUsedAt, last);
  const page = await worker.fetch(new Request("https://hub.invalid/"), {});
  const script = (await page.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
  const markupStart = script.indexOf("    function usageMarkup(");
  const markupEnd = script.indexOf("    function formatQuotaLine(", markupStart);
  const saved = applyChannelResult(ch, data, { action: "usage" });
  const context = { usageHelpers, escapeHtml: value => String(value) };
  const markup = vm.runInNewContext(script.slice(markupStart, markupEnd) + "; usageMarkup", context);
  assert.match(markup(saved), /最近调用：2 小时前/);
  assert.equal(saved.options.trackUsage, undefined);
  assert.equal(reportResult(saved, { ok: true }).usageInfo, undefined);
});
