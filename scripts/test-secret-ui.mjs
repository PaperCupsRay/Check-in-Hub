import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { listAdapters } from "../src/adapters/index.js";
import { normalizeCookie } from "../src/cookies.js";
import { createCheckinStateHelpers } from "../src/channel-state.js";
import { checkinFailureHint, turnstileNotice } from "../src/checkin-errors.js";
import { supportsBrowser } from "../src/channel-capabilities.js";

const html = readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");

test("appearance follows the browser by default and stores only explicit overrides", () => {
  const init = html.match(/<script id="appearance-init">([\s\S]*?)<\/script>/)[1];
  const start = html.indexOf('    const appearanceMode = $("appearanceMode");');
  const binding = html.slice(start, html.indexOf('    $("btnOpenSettings")', start));
  function mount(store, dark) {
    const dataset = {}, select = { addEventListener(_event, callback) { this.change = callback; } };
    const media = { matches: dark, addEventListener(_event, callback) { this.change = callback; } };
    vm.runInNewContext(init + binding, { document: { documentElement: { dataset } }, localStorage: store,
      matchMedia(query) { assert.equal(query, "(prefers-color-scheme: dark)"); return media; }, $: () => select });
    return { dataset, select, media };
  }
  const prefs = new Map();
  const store = { getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value), removeItem: key => prefs.delete(key) };
  const { dataset, select, media } = mount(store, false);
  assert.equal(select.value, "system");
  assert.equal(dataset.theme, "light");
  media.matches = true; media.change();
  assert.equal(dataset.theme, "dark");
  select.value = "light"; select.change();
  assert.equal(dataset.theme, "light");
  assert.equal(mount(store, true).dataset.theme, "light");
  media.change();
  assert.equal(dataset.theme, "light");
  select.value = "system"; select.change();
  assert.equal(dataset.theme, "dark");
  assert.equal(prefs.size, 0);
  const blocked = mount({}, true);
  assert.equal(blocked.dataset.theme, "dark");
  blocked.select.value = "light"; blocked.select.change();
  assert.equal(blocked.dataset.theme, "light");
});
function source(name) {
  const start = html.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf("\n    }", start) + 6);
}
function render(adapter) {
  const box = { innerHTML: "" };
  const context = vm.createContext({ $: () => box, adapterOf: () => adapter, currentType: () => adapter.id });
  vm.runInContext(source("escapeHtml") + source("renderFields") + "\nrenderFields();", context);
  return box.innerHTML;
}
function secret(value = "  fixture secret  ") {
  const button = { textContent: "显示", pressed: "false", setAttribute(key, value) { assert.equal(key, "aria-pressed"); this.pressed = value; } };
  const input = { type: "password", value, closest: () => ({ querySelector: () => button }) };
  return { input, button };
}
const controls = vm.runInNewContext(source("setSecretVisibility") + source("concealSecrets") + "\n({ setSecretVisibility, concealSecrets })");

test("access password starts concealed, with a native labelled toggle and autocomplete", () => {
  const input = html.match(/<input\b[^>]*\bid="accessPassword"[^>]*>/)?.[0];
  assert.match(input, /type="password"/);
  assert.match(input, /data-secret-input/);
  assert.match(input, /autocomplete="current-password"/);
  const button = html.match(/<button\b[^>]*aria-controls="accessPassword"[^>]*>/)?.[0];
  for (const attribute of ['type="button"', 'aria-label="显示/隐藏访问密码"', 'aria-pressed="false"', "data-secret-toggle"]) assert.ok(button.includes(attribute));
  assert.ok(input.includes('aria-describedby="authError"'));
  assert.match(html, /function focusAuthGate\(\)/);
  assert.match(html, /if \(trapAuthGateTab\(ev\)\) return;/);
});
test("all adapter password fields, including shared proxy credentials, get isolated controls", () => {
  for (const adapter of listAdapters()) {
    const output = render(adapter), fields = adapter.fields.filter(field => field.key !== "baseUrl");
    const inputs = [...output.matchAll(/<input\b[^>]*data-secret-input[^>]*>/g)];
    assert.equal(inputs.length, fields.filter(field => field.type === "password").length, adapter.id);
    assert.ok(inputs.some(([tag]) => tag.includes('data-field="options.proxyUrl"')), adapter.id);
    assert.equal([...output.matchAll(/data-secret-toggle/g)].length, inputs.length);
    const ids = [...output.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    for (const [tag] of inputs) {
      const id = tag.match(/\bid="([^"]+)"/)[1];
      assert.ok(output.includes(`<label for="${id}">`));
      assert.ok(output.includes(`aria-controls="${id}"`));
      assert.match(tag, /type="password"/);
      assert.match(tag, /spellcheck="false"/);
    }
  }
});

test("schema labels and placeholders cannot inject markup into secret controls", () => {
  const output = render({ fields: [{ key: 'auth.x" bad="x', type: "password", label: '<img src=x> "test"', placeholder: '" onfocus="bad()' }] });
  assert.ok(!output.includes("<img"));
  assert.ok(!output.includes('placeholder="" onfocus='));
  assert.ok(output.includes("&lt;img"));
  assert.ok(output.includes("&quot;"));
});

test("toggling preserves the exact value, affects only its own field and updates accessible state", () => {
  const first = secret(), second = secret("");
  controls.setSecretVisibility(first.input, true);
  assert.equal(first.input.type, "text");
  assert.equal(first.input.value, "  fixture secret  ");
  assert.equal(first.button.pressed, "true");
  assert.equal(first.button.textContent, "隐藏");
  assert.equal(second.input.type, "password");
  controls.concealSecrets({ querySelectorAll: () => [first.input, second.input] });
  for (const control of [first, second]) {
    assert.equal(control.input.type, "password");
    assert.equal(control.button.pressed, "false");
    assert.equal(control.button.textContent, "显示");
  }
  assert.equal(first.input.value, "  fixture secret  ");
  assert.equal(second.input.value, "");
});

test("saving revealed and concealed account passwords preserves spaces while normalizing tokens and Cookie", () => {
  for (const type of ["password", "text"]) {
    const nodes = { editId: { value: "fixture" }, name: { value: "fixture" }, baseUrl: { value: "https://fixture.invalid/" },
      channelEnabled: { checked: true }, runnerSel: { value: "worker" }, tsSiteKey: { value: "" }, rcCheck: { checked: false } };
    const values = { "auth.password": "  fixture phrase  ", "auth.token": " token ", "auth.cookie": "Cookie: fixture=value;" };
    const fields = Object.entries(values).map(([key, value]) => ({ type, value, getAttribute: () => key }));
    const context = vm.createContext({ $: id => nodes[id], currentType: () => "newapi", document: { querySelectorAll: () => fields },
      normalizeCookieInput: normalizeCookie });
    const result = vm.runInContext(source("setByPath") + source("readForm") + "\nreadForm();", context);
    assert.equal(result.auth.password, values["auth.password"]);
    assert.equal(result.auth.token, "token");
    assert.equal(result.auth.cookie, normalizeCookie(values["auth.cookie"]));
    assert.ok(!JSON.stringify(result).includes("secret-toggle"));
  }
});

test("closing the editor and changing auth gate state conceal their sensitive fields", () => {
  const events = [], nodes = {};
  for (const id of ["channelModal", "modalBackdrop", "authGate", "appRoot", "btnLogout", "authError"]) nodes[id] = {
    style: {}, classList: { add() {}, remove() {} }, querySelectorAll: () => [],
  };
  nodes.settingsDialog = { close: () => events.push("settings closed") };
  const doc = {};
  const context = vm.createContext({ $: id => nodes[id], concealSecrets: root => events.push(root), document: doc, authState: { authRequired: true } });
  vm.runInContext(source("closeChannelModal") + source("showGate") + '\ncloseChannelModal();showGate(true);showGate(false);', context);
  assert.deepEqual(events, [nodes.channelModal, doc, "settings closed", nodes.authGate]);
  assert.equal(nodes.appRoot.inert, false);
});

test("dashboard counts only today's enabled check-ins and keeps pending distinct from failure", () => {
  const now = Date.parse("2026-12-10T16:20:00Z");
  const today = Date.parse("2026-12-10T16:00:00Z"), yesterday = today - 1;
  const result = (at, ok, more = {}) => ({ at, ok, action: "checkin", ...more });
  const channels = [
    { lastCheckinResult: result(today, true), lastResult: { at: now, ok: false, action: "me" } },
    { lastCheckinAttempt: result(today, false), lastResult: { at: now, ok: true, action: "login" } },
    { lastResult: result(now, false, { pending: true }), lastCheckinAttempt: result(today, false) },
    { lastCheckinResult: result(yesterday, true) },
    { enabled: false, lastCheckinResult: result(today, true) },
  ];
  const nodes = {};
  const context = vm.createContext({ channels, now, checkinStateHelpers: createCheckinStateHelpers(),
    $: id => nodes[id] ??= { setAttribute(key, value) { this[key] = value; } } });
  const states = vm.runInContext(["isChannelEnabled", "todayCheckinState", "renderCheckinSummary"].map(source).join("\n") +
    "\nconst states = channels.map(ch => todayCheckinState(ch, now)); renderCheckinSummary(states); states.map(([state]) => state);", context);
  assert.deepEqual(Array.from(states), ["ok", "fail", "pending", "todo", "off"]);
  assert.equal(nodes.checkinOk.textContent, 1);
  assert.equal(nodes.checkinFail.textContent, 1);
  assert.equal(nodes.checkinTodo.textContent, 2);
  assert.equal(nodes.checkinRate.textContent, "25%");
  assert.equal(nodes.checkinRing["stroke-dasharray"], "25 100");
  assert.match(nodes.checkinTotal.textContent, /已启用 4 个渠道 · 1 个待确认/);
  channels.length = 0;
  vm.runInContext("renderCheckinSummary([])", context);
  assert.equal(nodes.checkinRate.textContent, "—");
});

test("recently updated is the default and sorts edits independently of recent execution", () => {
  assert.match(html, /<option value="updated" selected>最近更新<\/option>/);
  assert.match(html, /let sortBy = "updated"/);
  const channels = [
    { id: "old", name: "Z", type: "newapi", updatedAt: 100, lastResult: { at: 900 } },
    { id: "new", name: "A", type: "sub2api", updatedAt: 200, lastResult: { at: 10 } },
    { id: "legacy-1", name: "Z legacy", type: "newapi" }, { id: "legacy-2", name: "A legacy", type: "newapi" },
  ];
  const context = vm.createContext({ channels, filterType: "", sortBy: "updated" });
  const getVisible = vm.runInContext(source("isChannelEnabled") + source("getVisibleChannels") + "\ngetVisibleChannels", context);
  assert.deepEqual(Array.from(getVisible(), ch => ch.id), ["new", "old", "legacy-1", "legacy-2"]);
  channels[0].updatedAt = 300;
  assert.equal(getVisible()[0].id, "old");
  context.sortBy = "recent"; assert.equal(getVisible()[0].id, "old");
  context.filterType = "sub2api"; assert.deepEqual(Array.from(getVisible(), ch => ch.id), ["new"]);
  assert.deepEqual(channels.map(ch => ch.id), ["old", "new", "legacy-1", "legacy-2"]);
});

test("disabled channels always follow active ones without changing stored order", () => {
  const channels = [
    { id: 1, name: "A", type: "newapi", enabled: false, updatedAt: 500, lastResult: { ok: true, at: 800 } },
    { id: 2, name: "Y", type: "sub2api", updatedAt: 100, lastResult: { ok: false, at: 500 } },
    { id: 3, name: "B", type: "sub2api", enabled: false, updatedAt: 900 },
    { id: 4, name: "X", type: "sub2api", enabled: true, updatedAt: 300, lastResult: { ok: true, at: 10 } },
  ];
  const context = vm.createContext({ channels, filterType: "", sortBy: "updated" });
  const visible = vm.runInContext(source("isChannelEnabled") + source("getVisibleChannels") + "\ngetVisibleChannels", context);
  for (const [sort, ids] of Object.entries({ updated: [4,2,3,1], recent: [2,4,1,3], created: [2,4,1,3],
    name: [4,2,1,3], type: [4,2,1,3], status: [4,2,1,3] })) {
    context.sortBy = sort;
    assert.deepEqual(visible().map(c => c.id), ids, sort);
  }
  context.filterType = "sub2api";
  assert.deepEqual(visible().map(c => c.id), [4,2,3]);
  channels[3].enabled = false;
  assert.deepEqual(visible().map(c => c.id), [2,4,3]);
  assert.deepEqual(channels.map(c => c.id), [1,2,3,4]);
});

test("recent failures use check-in time, not the last balance query, and skip pending or recovered accounts", () => {
  assert.match(html, /<option value="failed">最近失败优先<\/option>/);
  const checkinStateHelpers = createCheckinStateHelpers();
  const failed = at => ({ ok: false, action: "checkin", at });
  const channels = [
    { id: "disabled", enabled: false, lastResult: failed(1100) },
    { id: "pending", lastResult: { ...failed(950), pending: true }, lastCheckinAttempt: failed(800) },
    { id: "recovered", lastResult: { ...failed(850), ok: true }, lastCheckinAttempt: failed(810) },
    { id: "balance", lastResult: { ...failed(990), action: "me" } },
    { id: "legacy", lastResult: { ok: false, at: 250 } },
    { id: "new", type: "newapi", lastResult: failed(500) },
    { id: "older", type: "newapi", lastResult: { ok: true, at: 1000, action: "me" }, lastCheckinAttempt: failed(300) },
    { id: "success", lastCheckinAttempt: failed(700), lastCheckinResult: { ok: true, action: "checkin", at: 800 } },
    { id: "never" },
  ];
  const context = vm.createContext({ channels, filterType: "", sortBy: "failed", checkinStateHelpers });
  const visible = vm.runInContext(source("isChannelEnabled") + source("getVisibleChannels") + "\ngetVisibleChannels", context);
  assert.deepEqual(visible().map(ch => ch.id), ["new", "older", "legacy", "balance", "pending", "recovered", "success", "never", "disabled"]);
  context.filterType = "newapi";
  assert.deepEqual(visible().map(ch => ch.id), ["new", "older"]);
  assert.equal(channels[0].id, "disabled");
});

test("manual verification links use the saved HTTPS site only and keep legacy details accessible", () => {
  const detail = vm.runInNewContext(source("escapeHtml") + source("resultDetail") + "\nresultDetail", { URL, checkinFailureHint, turnstileNotice });
  const last = { ok: false, action: "checkin" };
  const text = 'gha: lizi Cloudflare Turnstile：等待验证组件加载超时，未提交签到。请打开 https://foreign.invalid/ <b>test</b>';
  const note = detail(last, text, { baseUrl: "https://tokenrouter.cv/old?secret=discard" });
  assert.match(note, /未能确认 Turnstile 验证组件是否就绪/);
  assert.match(note, /href="https:\/\/tokenrouter.cv\/checkin\/" target="_blank" rel="noopener noreferrer"/);
  assert.match(note, /查看原始提示.*&lt;b&gt;test&lt;\/b&gt;/);
  assert.doesNotMatch(note, /href="https:\/\/foreign|secret=|<b>/);
  const other = detail({ ...last, diagnostic: { code: "WAF_CHALLENGE", verification: "turnstile" } }, "拒绝", { baseUrl: "https://other.invalid/api?q=1" });
  assert.match(other, /href="https:\/\/other.invalid\/"/);
  for (const baseUrl of ["javascript:alert(1)", "http://other.invalid", "https://user@other.invalid/", "invalid"]) {
    assert.doesNotMatch(detail(last, text, { baseUrl }), /href=/);
  }
  for (const patch of [{ ok: true }, { pending: true }, { degraded: true }]) {
    assert.doesNotMatch(detail({ ...last, ...patch }, text, { baseUrl: "https://other.invalid" }), /verification-note|href=/);
  }
});

test("long channel errors collapse without losing saved details or rendering upstream HTML", () => {
  const detail = vm.runInNewContext(source("escapeHtml") + source("resultDetail") + "\nresultDetail", { checkinFailureHint, turnstileNotice, routingHelpers: { supportsBrowser } });
  const text = 'gha: 异常: Page.goto: NS_ERROR_CONNECTION_REFUSED\nCall log: <script>bad()</script> ｜ 各出口：直连 → 超时';
  const folded = detail({ ok: false }, text);
  assert.match(folded, /^<details class="result-detail"><summary>连接被拒绝，源站或网络可能不可用，请稍后重试 · 异常详情<\/summary>/);
  assert.ok(folded.includes('NS_ERROR_CONNECTION_REFUSED\nCall log: &lt;script&gt;bad()&lt;/script&gt; ｜ 各出口：直连 → 超时'));
  assert.doesNotMatch(folded, /<script>|<details[^>]* open/);
  assert.match(detail({ ok: false }, '网络超时'.repeat(18)), /源站或网络可能暂时不可用.*异常详情/);
  assert.match(detail({ ok: false }, 'gha: HTTP 526'), /源站 TLS 证书无效.*HTTP 526/);
  const old = 'gha: 登录成功但签到失败 HTTP 404: {}';
  for (const host of ["jarvisai.to", "openminds.one"]) {
    assert.match(detail({ ok: false }, old, { type: "sub2api", baseUrl: `https://${host}` }), /旧浏览器任务.*通用接口.*HTTP 404/);
    assert.doesNotMatch(detail({ ok: false }, old, { type: "sub2api", baseUrl: `https://${host}.invalid` }), /旧浏览器任务/);
  }
  assert.match(detail({ ok: false }, '请重新登录'), /^<div/);
  assert.match(detail({ ok: true }, '签到成功'.repeat(20)), /^<div/);
  assert.match(detail({ pending: true }, '等待回传'.repeat(20)), /^<div/);
  assert.equal(detail(null, ''), '');
});

test("keepalive reasoning and budget controls have associated labels, safe defaults and numeric bounds", () => {
  for (const adapter of listAdapters()) {
    const output = render(adapter);
    if (!["newapi", "sub2api"].includes(adapter.id)) {
      assert.ok(!output.includes('data-field="options.keepaliveReasoningEffort"')); continue;
    }
    for (const key of ["keepaliveReasoningEffort", "keepaliveMaxOutputTokens"]) {
      const tag = output.match(new RegExp(`<(?:select|input)\\b[^>]*data-field="options\\.${key}"[^>]*>`))?.[0];
      assert.ok(tag, key);
      assert.ok(output.includes(`<label for="${tag.match(/\bid="([^"]+)"/)[1]}">`));
    }
    const select = output.match(/<select\b[^>]*data-field="options.keepaliveReasoningEffort"[^>]*>([\s\S]*?)<\/select>/)[1];
    assert.match(select, /^<option value="">默认（不发送参数/);
    for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) assert.ok(select.includes(`value="${effort}"`));
    const budget = output.match(/<input\b[^>]*data-field="options.keepaliveMaxOutputTokens"[^>]*>/)[0];
    for (const attribute of ['type="number"', 'min="16"', 'max="32768"', 'step="1"']) assert.ok(budget.includes(attribute));
    assert.match(output, /含思考/); assert.match(budget, /1024/);
  }
});

test("editing loads, saves and clears reasoning options without restoring old values or losing check-in history", () => {
  const nodes = {};
  for (const id of ["editId", "name", "type", "baseUrl", "runnerSel", "tsSiteKey", "rcCheck", "channelEnabled"]) nodes[id] = { value: "" };
  const fields = [
    { type: "select-one", value: "", getAttribute: () => "options.keepaliveReasoningEffort" },
    { type: "number", value: "", getAttribute: () => "options.keepaliveMaxOutputTokens" },
  ];
  const context = vm.createContext({ $: id => nodes[id], currentType: () => nodes.type.value, renderFields() {},
    routingHelpers: { configuredRunner: () => "worker" }, document: { querySelectorAll: () => fields } });
  const functions = ["getByPath", "setByPath", "deleteByPath", "isFlagOn", "isChannelEnabled", "readForm", "fillForm", "mergeChannelEdit"];
  const ui = vm.runInContext(functions.map(source).join("\n") + "\n({ readForm, fillForm, mergeChannelEdit })", context);
  const prev = { id: "reasoning-fixture", name: "fixture", type: "sub2api", baseUrl: "https://fixture.test", auth: {},
    options: { keepaliveReasoningEffort: "medium", keepaliveMaxOutputTokens: 1024, keepaliveModel: "fixture-model" },
    keepaliveInfo: { status: "succeeded" }, lastCheckinResult: { ok: true, action: "checkin" }, usageInfo: { status: "ready" } };
  ui.fillForm(prev);
  assert.deepEqual(fields.map(field => field.value), ["medium", "1024"]);
  const unchanged = ui.mergeChannelEdit(prev, ui.readForm());
  assert.equal(unchanged.options.keepaliveReasoningEffort, "medium");
  assert.equal(unchanged.options.keepaliveMaxOutputTokens, "1024");
  for (let i = 0; i < fields.length; i++) {
    ui.fillForm(prev); fields[i].value = i === 0 ? "high" : "2048";
    const changed = ui.mergeChannelEdit(prev, ui.readForm());
    assert.equal(changed.keepaliveInfo, undefined);
    assert.equal(changed.lastCheckinResult, prev.lastCheckinResult);
    assert.equal(changed.usageInfo, prev.usageInfo);
  }
  ui.fillForm(prev); fields.forEach(field => { field.value = ""; });
  const cleared = ui.mergeChannelEdit(prev, ui.readForm());
  assert.ok(!("keepaliveReasoningEffort" in cleared.options));
  assert.ok(!("keepaliveMaxOutputTokens" in cleared.options));
  assert.equal(cleared.options.keepaliveModel, "fixture-model");
  assert.equal(cleared.keepaliveInfo, undefined);
  assert.equal(cleared.lastCheckinResult, prev.lastCheckinResult);
});

test("pool selection, manual URL, and automatic mode clear conflicting saved proxy settings", () => {
  const nodes = { editId: { value: "x" }, name: { value: "fixture" }, baseUrl: { value: "https://fixture.test" }, channelProxy: { value: "a".repeat(64) } };
  const field = { value: "https://manual.invalid:443", type: "password", getAttribute: () => "options.proxyUrl" };
  const context = vm.createContext({ $: key => nodes[key], currentType: () => "newapi", document: { querySelectorAll: () => [field] } });
  const form = vm.runInContext(["readForm", "setByPath", "deleteByPath", "mergeChannelEdit"].map(source).join("\n") + "\n({readForm, mergeChannelEdit})", context);
  const selected = form.mergeChannelEdit({ options: { proxyUrl: field.value } }, form.readForm());
  assert.equal(selected.options.proxyId, "a".repeat(64));
  assert.ok(!JSON.stringify(selected).includes(field.value));
  nodes.channelProxy.value = "manual";
  const manual = form.mergeChannelEdit(selected, form.readForm());
  assert.equal(manual.options.proxyId, undefined);
  assert.equal(manual.options.proxyUrl, field.value);
  nodes.channelProxy.value = "";
  for (const prev of [selected, manual]) {
    const automatic = form.mergeChannelEdit(prev, form.readForm());
    assert.equal(automatic.options.proxyUrl, undefined);
    assert.equal(automatic.options.proxyId, undefined);
  }
});

test("channel filter and sort share the toolbar picker, including its arrow and options", () => {
  const toolbar = html.slice(html.indexOf('<div class="filters glass">'), html.indexOf('</select>', html.indexOf('<select id="sortBy">')));
  assert.deepEqual([...toolbar.matchAll(/<select id="(\w+)"/g)].map(match => match[1]), ["filterType", "sortBy"]);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.doesNotMatch(css, /#(?:filterType|sortBy)\b/);
  assert.match(css, /\.filters select\)::picker\(select\)\s*\{\s*appearance: base-select/);
  assert.match(css, /\.filters select::picker-icon/);
  assert.match(css, /\.filters select\) option:checked/);
});

test("channel type options stay compact while the selected description remains available", () => {
  assert.match(html, /<select id="type" aria-describedby="channelTypeHint">/);
  const adapters = listAdapters();
  const [first, second] = adapters;
  const type = { value: first.id }, filterType = { value: second.id };
  const channelTypeHint = {}, dynamicFields = {};
  const nodes = { type, filterType, channelTypeHint, dynamicFields };
  const context = vm.createContext({ adapters, $: id => nodes[id] });
  const functions = ["escapeHtml", "currentType", "adapterOf", "renderTypeOptions", "renderFields"].map(source).join("\n");
  vm.runInContext(functions + "\nlet filterType; renderTypeOptions();", context);
  const options = [...type.innerHTML.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)];
  assert.deepEqual(options.map(option => [option[1], option[2]]), adapters.map(a => [a.id, a.name]));
  assert.equal(filterType.value, second.id);
  assert.equal(channelTypeHint.textContent, first.description);
  type.value = second.id;
  vm.runInContext("renderFields();", context);
  assert.equal(channelTypeHint.textContent, second.description);
});

test("component markup uses shared primitives instead of inline styling", () => {
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /<\/(section|summary)>\s*<\/\1>/);
  assert.match(html, /class="field"/);
  assert.match(html, /<summary class="channel-summary">/);
  assert.match(html, /class="channel-summary-state"/);
  assert.match(html, /class="proxy-actions"/);
  assert.match(html, /class="proxy-detail"/);
  assert.match(html, /manual-proxy-field/);
});
