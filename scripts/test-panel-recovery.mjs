import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { collectSecrets, redactText, redactValue } from "../src/redaction.js";

const html = readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");
function source(start) {
  const index = html.indexOf(`    ${start}`);
  assert.ok(index >= 0, start);
  return html.slice(index, html.indexOf("\n    }", index) + 6);
}
function listen(ui, id) {
  const start = `$("${id}").addEventListener(`;
  vm.runInContext(source(start) + ");", ui);
  return ui.$(id).click;
}
const remote = { id: "existing", name: "remote" };
function panel(overrides = {}) {
  const elements = new Map();
  const ui = vm.createContext({
    $(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener: (name, fn) => { elements.get(id)[name] = fn; } });
      return elements.get(id);
    },
    log() {}, showToast() {}, renderList() {}, setTimeout: () => 1, clearTimeout() {},
    localStorage: { getItem: () => "[]", setItem: (_, value) => { ui.cache = JSON.parse(value); } },
    STORAGE_KEY: "channels", collectSecrets, redactText, redactValue,
    ...overrides,
  });
  vm.runInContext(`let kvState = {}; let kvDirty = false, kvRecovered = false, kvEditRevision = 0;
    let kvPersistTimer, kvPersistFlight; let channels = [];
    this.state = () => ({ kvState, kvDirty, kvRecovered, channels });`, ui);
  vm.runInContext([
    "function loadChannelsLocal(", "function writeChannelsLocal(", "function updateKvHint(", "function scheduleKvPersist(",
    "async function hydrateChannelsFromKv(", "async function persistChannelsToKv(", "function saveChannels(",
    "function channelResultText(", "function channelResultData(",
  ].map(source).join("\n"), ui);
  return ui;
}

test("channel actions stay locked through KV loading and can recover from a failed load", async () => {
  let respond, entered;
  const requested = new Promise(resolve => { entered = resolve; });
  const ui = panel({ apiRequest: async url => url.endsWith("status") ? { kvBound: true }
    : new Promise((_, reject) => { respond = () => reject(new Error("offline")); entered(); }) });
  const loading = ui.hydrateChannelsFromKv();
  await requested;
  assert.equal(ui.$("channelActions").inert, true);
  assert.equal(ui.$("channelList").inert, true);
  assert.equal(ui.$("btnImport").disabled, true);
  respond();
  assert.equal(await loading, false);
  assert.equal(ui.$("btnRetryKv").hidden, false);
  assert.equal(ui.$("btnRetryKv").textContent, "重试连接");
  assert.match(ui.$("kvHint").textContent, /读取失败/);
  ui.apiRequest = async url => url.endsWith("status") ? { kvBound: true } : { channels: [remote] };
  await listen(ui, "btnRetryKv")();
  assert.equal(ui.$("channelList").inert, false);
  assert.equal(ui.$("btnImport").disabled, false);
  assert.equal(ui.state().channels[0], remote);
});

test("KV flush serializes writes and waits for changes made during the first write", async () => {
  const writes = [];
  const ui = panel({ apiRequest: async (url, opts) => {
    if (opts?.method === "PUT") return new Promise(resolve => writes.push({ resolve, channels: JSON.parse(opts.body).channels }));
    return url.endsWith("status") ? { kvBound: true } : { channels: [{ ...remote }] };
  } });
  await ui.hydrateChannelsFromKv();
  ui.state().channels[0].name = "first";
  ui.saveChannels();
  const flushing = ui.persistChannelsToKv();
  const concurrent = ui.persistChannelsToKv();
  ui.state().channels[0].name = "latest";
  ui.saveChannels();
  assert.equal(writes.length, 1);
  assert.equal(ui.cache.pending, true);
  writes[0].resolve({ ok: true, count: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(w => w.channels[0].name), ["first", "latest"]);
  assert.equal(ui.cache.pending, true);
  writes[1].resolve({ ok: true, count: 1 });
  await Promise.all([flushing, concurrent]);
  assert.equal(ui.state().kvDirty, false);
  assert.equal(ui.cache[0].name, "latest");
  assert.match(ui.$("kvHint").textContent, /已同步/);
});

test("failed writes stay recoverable after reload and never replace the remote list without consent", async () => {
  const ui = panel({ apiRequest: async (url, opts) => {
    if (opts?.method === "PUT") throw new Error("offline");
    return url.endsWith("status") ? { kvBound: true } : { channels: [remote] };
  } });
  await ui.hydrateChannelsFromKv();
  ui.state().channels.push({ id: "new", name: "draft" });
  ui.saveChannels();
  await assert.rejects(ui.persistChannelsToKv(), /offline/);
  assert.match(ui.$("kvHint").textContent, /同步失败/);
  assert.equal(ui.cache.pending, true);
  const writes = [];
  const reload = panel({ confirm: () => false, localStorage: { getItem: () => JSON.stringify(ui.cache), setItem() {} },
    apiRequest: async (url, opts) => {
      if (opts?.method === "PUT") { writes.push(JSON.parse(opts.body).channels); return { ok: true, count: 2 }; }
      return url.endsWith("status") ? { kvBound: true } : { channels: [remote] };
    } });
  vm.runInContext("const cache = loadChannelsLocal(); channels = cache.channels; kvRecovered = kvDirty = cache.pending;", reload);
  await reload.hydrateChannelsFromKv();
  assert.equal(reload.state().channels[1].name, "draft");
  assert.equal(writes.length, 0);
  await assert.rejects(reload.persistChannelsToKv(), /未同步/);
  const retry = listen(reload, "btnRetryKv");
  await retry();
  assert.equal(writes.length, 0);
  reload.confirm = () => true;
  await retry();
  assert.equal(writes[0][1].name, "draft");
  assert.equal(reload.state().kvDirty, false);
});

test("new and existing form tests do not save and never expose rotated credentials", async () => {
  for (const id of ["existing", "new"]) {
    const notices = [];
    const draft = { id, name: "draft", baseUrl: "https://draft.invalid", type: "fixture", auth: { token: "old-secret-value" } };
    const ui = panel({ readForm: () => draft, validChannelProxy: () => true, mergeChannelEdit: (_, ch) => ch,
      buildSummary: (_, data) => data.message, showToast: (...args) => notices.push(args),
      api: async (action, channel, opts) => {
        assert.equal(action, "me");
        assert.equal(channel, draft);
        assert.equal(opts.draft, true);
        return { ok: false, message: "failed old-secret-value new-secret-value", tokens: { accessToken: "new-secret-value" } };
      } });
    ui.state().channels.push(remote);
    ui.$("checkinTime").reportValidity = () => true;
    vm.runInContext("let channelCopyDraft = null;", ui);
    await listen(ui, "btnTestForm")();
    assert.equal(ui.state().channels[0], remote);
    assert.equal(ui.state().channels.length, 1);
    assert.equal(ui.cache, undefined);
    assert.match(notices[0][0], /表单测试失败/);
    assert.doesNotMatch(notices[0][1], /secret-value/);
  }
});

test("channel logs redact legacy nested results while preserving quota and statuses", () => {
  const ui = panel();
  const details = ui.channelResultData({
    tokens: { refreshToken: "synthetic-rotated" }, raw: { payload: "should-not-appear" },
    message: "failed synthetic-rotated synthetic-current", status: { flag: true, cookie: "test=value" },
    result: { quota: 17, headers: { key: "should-not-appear" }, child: { apiKey: "should-not-appear" } },
  }, { auth: { cookie: "test=synthetic-current" } });
  assert.doesNotMatch(JSON.stringify(details), /synthetic-|should-not-appear|cookie|tokens/);
  assert.equal(details.status.flag, true);
  assert.equal(details.result.quota, 17);
});

test("batch check-in distinguishes pending from success and stops can be repeated", async () => {
  const toasts = [];
  const ui = panel({ lotteryState: {}, lotteryLogLine() {}, isChannelEnabled: () => true,
    runChannel: async id => id === "queued" ? { ok: true, pending: true } : id === "ok" ? { ok: true } : { ok: false },
    showToast: (...args) => toasts.push(args) });
  ui.state().channels.push(...["queued", "ok", "fail"].map(id => ({ id })));
  await listen(ui, "btnRunAll")();
  assert.match(toasts.at(-1)[1], /成功 1 · 待确认 1 · 失败 1/);
  vm.runInContext(source("function setLotteryRunning("), ui);
  ui.setLotteryRunning(true);
  listen(ui, "btnLotteryStop")();
  assert.equal(ui.$("btnLotteryStop").disabled, true);
  ui.setLotteryRunning(false);
  ui.setLotteryRunning(true);
  assert.equal(ui.$("btnLotteryStop").disabled, false);
});
