import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { adapters } from "../src/adapters/index.js";
import { channelCheckinTime } from "../src/channel-schedule.js";
import { channelFetch } from "../src/channel-transport.js";
import { WORKER_BATCH_CRON, WORKER_CHECKIN_BATCH_KEY, createWorkerCheckinBatches } from "../src/worker-checkin-batches.js";
import { getChannels, putChannels } from "../src/kv.js";
import { loadWorker, memoryKV } from "./test-helpers.mjs";

const { default: worker, runScheduled } = await loadWorker();
const morning = Date.parse("2026-11-30T00:30:00Z");
const noon = Date.parse("2026-11-30T04:00:00Z");
const minute = 60_000;
function channel(name, time, options = {}) {
  return { id: name, name, type: "schedule_fixture", baseUrl: `https://${name}.example`, enabled: true,
    auth: {}, options: { ...(time === undefined ? {} : { checkinTime: time }), ...options } };
}
function fixture(t, channels, start = noon) {
  let now = start;
  const calls = [], dispatches = [];
  t.mock.method(Date, "now", () => now);
  adapters.schedule_fixture = { fields: [], async checkin(ch) { calls.push(ch.name); return { ok: true, message: "签到成功" }; } };
  t.after(() => delete adapters.schedule_fixture);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(String(url).startsWith("https://api.github.com/repos/"), String(url));
    dispatches.push(JSON.parse(init.body).client_payload);
    return new Response(null, { status: 204 });
  });
  const env = { CHECKIN_KV: memoryKV({ channels }), GH_REPO: "fixture/repo", GH_TOKEN: "fixture-token" };
  return {
    env, calls, dispatches,
    async tick(at, cron = WORKER_BATCH_CRON, deliveredAt = at) {
      now = deliveredAt;
      let task;
      await worker.scheduled({ cron, scheduledTime: at }, env, { waitUntil(value) { task = value; } });
      return task;
    },
  };
}

test("time validation preserves the default and accepts only HH:mm Beijing times", () => {
  for (const value of [undefined, null, "", "08:30"]) assert.equal(channelCheckinTime(channel("test", value)), "08:30");
  for (const value of ["00:00", "12:00", "23:59"]) assert.equal(channelCheckinTime(channel("test", value)), value);
  for (const value of ["24:00", "12:60", "8:30", "12:00:00", " 12:00 ", 1200, false, {}, []]) {
    assert.equal(channelCheckinTime(channel("test", value)), null, JSON.stringify(value));
  }
});

test("08:30 keeps legacy channels and Chatflow waits until 12:00, once per day", async t => {
  const f = fixture(t, [channel("legacy"), channel("chatflow", "12:00"), { ...channel("disabled", "12:00"), enabled: false }]);
  await f.tick(morning, "30 0 * * *");
  assert.deepEqual(f.calls, ["legacy"]);
  await f.tick(noon - minute);
  assert.deepEqual(f.calls, ["legacy"]);
  await f.tick(noon);
  assert.deepEqual(f.calls, ["legacy", "chatflow"]);
  await f.tick(noon);
  await f.tick(noon + minute);
  assert.deepEqual(f.calls, ["legacy", "chatflow"]);
  await f.tick(noon + 86400_000);
  assert.deepEqual(f.calls, ["legacy", "chatflow", "chatflow"]);
});

test("midnight and 23:59 follow the Beijing day, independent of host timezone", async t => {
  const midnight = Date.parse("2026-11-30T16:00:00Z");
  const f = fixture(t, [channel("midnight", "00:00"), channel("late", "23:59")]);
  await f.tick(midnight - minute);
  await f.tick(midnight);
  await f.tick(midnight);
  assert.deepEqual(f.calls, ["late", "midnight"]);
  await f.tick(midnight + 86400_000);
  assert.deepEqual(f.calls, ["late", "midnight", "midnight"]);
});

test("delayed delivery uses scheduledTime, but yesterday's events are ignored", async t => {
  const f = fixture(t, [channel("chatflow", "12:00")]);
  await f.tick(noon, WORKER_BATCH_CRON, noon + 3 * minute);
  assert.deepEqual(f.calls, ["chatflow"]);
  const old = channel("old", "12:00");
  await putChannels(f.env, [old]);
  await f.tick(noon, WORKER_BATCH_CRON, noon + 86400_000);
  assert.deepEqual(f.calls, ["chatflow"]);
});

test("adjacent time slots append to the queue and execute at most four workers per tick", async t => {
  const first = Array.from({ length: 6 }, (_, index) => channel(`first-${index}`, "12:00"));
  const f = fixture(t, [...first, channel("next", "12:01")]);
  await f.tick(noon);
  assert.deepEqual(f.calls, first.slice(0, 4).map(ch => ch.name));
  const initialQueueId = f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).id;
  await f.tick(noon + minute);
  assert.deepEqual(f.calls, first.map(ch => ch.name));
  const queue = f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY);
  assert.equal(queue.id, initialQueueId);
  assert.equal(queue.batches.at(-1).entries[0].name, "next");
  await f.tick(noon + 2 * minute);
  assert.deepEqual(f.calls, [...first.map(ch => ch.name), "next"]);
  assert.ok((await getChannels(f.env)).every(ch => ch.lastResult.ok && !ch.lastResult.pending));
});

test("a time slot can append while the previous Worker batch is still active", async t => {
  const first = channel("first", "12:00"), next = channel("next", "12:01");
  const f = fixture(t, [first, next]);
  const active = await createWorkerCheckinBatches(f.env, [first], { now: noon });
  await f.tick(noon + minute);
  assert.deepEqual(f.calls, []);
  const queue = f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY);
  assert.equal(queue.id, active.queueId);
  assert.equal(queue.active.leaseId, active.firstBatchLeaseId);
  assert.equal(queue.batches[0].entries[0].name, "next");
});

test("GHA receives only due channel names and leaves the existing Worker queue intact", async t => {
  const workers = Array.from({ length: 5 }, (_, index) => channel(`worker-${index}`, "12:00"));
  const f = fixture(t, [...workers, channel("api", "12:01", { runner: "gha_api" }),
    channel("browser", "12:01", { runner: "gha_browser" }), channel("later", "14:00", { runner: "gha_api" })]);
  await f.tick(noon);
  const queueId = f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).id;
  await f.tick(noon + minute);
  assert.deepEqual(f.dispatches.map(payload => [payload.runners, payload.names]), [
    [["gha_api"], ["api"]], [["gha_browser"], ["browser"]],
  ]);
  assert.deepEqual(f.calls, workers.map(ch => ch.name));
  assert.equal(f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).id, queueId);
  await f.tick(noon + minute);
  assert.equal(f.dispatches.length, 2);
});

test("changing the time cancels the channel's old queued execution", async t => {
  const entries = Array.from({ length: 5 }, (_, index) => channel(`worker-${index}`, "12:00"));
  const f = fixture(t, entries);
  await f.tick(noon);
  const stored = await getChannels(f.env);
  stored[4].options.checkinTime = "14:00";
  await putChannels(f.env, stored);
  await f.tick(noon + minute);
  assert.equal(f.calls.length, 4);
  assert.equal(f.env.CHECKIN_KV.read("channels")[4].lastResult.pending, false);
  await f.tick(noon + 2 * 60 * minute);
  assert.equal(f.calls.at(-1), "worker-4");
});

test("manual all-channel and single-channel check-ins ignore the automatic time", async t => {
  const ch = channel("chatflow", "12:00");
  const f = fixture(t, [ch], morning);
  assert.equal((await runScheduled(f.env)).ok, true);
  const response = await worker.fetch(new Request("https://hub.example/api/checkin", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channel: ch }),
  }), f.env);
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls, ["chatflow", "chatflow"]);
  assert.ok(!f.env.CHECKIN_KV.writes.some(entry => entry.key.startsWith("checkin_schedule:")));
});

test("a failed scheduled attempt is not retried by every minute tick", async t => {
  const f = fixture(t, [channel("failure", "12:00")]);
  delete f.env.GH_TOKEN;
  adapters.schedule_fixture.checkin = async ch => { f.calls.push(ch.name); return { ok: false, retryable: false, message: "failed" }; };
  await f.tick(noon);
  await f.tick(noon);
  await f.tick(noon + minute);
  assert.deepEqual(f.calls, ["failure"]);
});

test("idle schedule does not write status or issue outbound requests", async t => {
  const f = fixture(t, [channel("chatflow", "12:00")], morning);
  const result = await f.tick(morning, "30 0 * * *");
  assert.equal(result.ok, true);
  assert.deepEqual(result.results, []);
  assert.equal(f.env.CHECKIN_KV.writes.length, 0);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.dispatches, []);
});

test("schedule persistence rejects invalid times atomically and round-trips custom and cleared values", async () => {
  const env = { CHECKIN_KV: memoryKV({ channels: [channel("original")] }) };
  async function save(ch) {
    return worker.fetch(new Request("https://hub.example/api/kv/channels", { method: "PUT",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channels: [ch] }) }), env);
  }
  for (const time of ["24:00", "12:99", "12:00:00", "noon", 12]) {
    const result = await save(channel("bad", time));
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /北京时间 HH:mm/);
    assert.equal(env.CHECKIN_KV.read("channels")[0].name, "original");
  }
  for (const time of ["12:00", "", undefined]) {
    assert.equal((await save(channel("chatflow", time))).status, 200);
    const response = await worker.fetch(new Request("https://hub.example/api/kv/channels"), env);
    const saved = (await response.json()).channels[0];
    assert.equal(saved.options.checkinTime, time);
    assert.equal(channelCheckinTime(saved), time || "08:30");
  }
});

test("editor saves, restores, and clears the time while preserving other channel options", () => {
  const html = readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");
  function source(name) {
    const start = html.indexOf(`    function ${name}(`);
    assert.ok(start >= 0, name);
    return html.slice(start, html.indexOf("\n    }", start) + 6);
  }
  assert.match(html, /<label for="checkinTime">每日签到时间（北京时间）<\/label>/);
  assert.match(html, /id="checkinTime" type="time" step="60" data-field="options.checkinTime" aria-describedby="checkinTimeHint"/);
  const time = { type: "time", value: "12:00", getAttribute: () => "options.checkinTime" };
  const nodes = { editId: { value: "chatflow" }, name: { value: "chatflow" }, type: { value: "schedule_fixture" },
    baseUrl: { value: "https://chatflow.example" }, channelEnabled: { checked: true }, runnerSel: { value: "worker" },
    tsSiteKey: { value: "" }, rcCheck: { checked: false } };
  const context = vm.createContext({ $: id => nodes[id], currentType: () => "schedule_fixture",
    document: { querySelectorAll: () => [time] }, renderFields() {}, routingHelpers: { configuredRunner: () => "worker" } });
  const names = ["setByPath", "deleteByPath", "getByPath", "readForm", "mergeChannelEdit", "fillForm", "resetForm", "isChannelEnabled"];
  const controls = vm.runInContext(names.map(source).join("\n") + "\n({ readForm, mergeChannelEdit, fillForm, resetForm });", context);
  const previous = channel("chatflow", "11:00", { timezone: "Asia/Shanghai", autoLottery: true });
  const edited = controls.mergeChannelEdit(previous, controls.readForm());
  assert.equal(edited.options.checkinTime, "12:00");
  assert.equal(edited.options.autoLottery, true);
  time.value = "";
  controls.fillForm(edited);
  assert.equal(time.value, "12:00");
  controls.resetForm();
  assert.equal(time.value, "");
  nodes.editId.value = "chatflow";
  const cleared = controls.mergeChannelEdit(edited, controls.readForm());
  assert.equal(cleared.options.checkinTime, undefined);
  assert.equal(channelCheckinTime(cleared), "08:30");
  assert.equal(cleared.options.timezone, "Asia/Shanghai");
});

test("enqueueing a new time slot leaves request headroom for an expensive resumed batch", async t => {
  const first = Array.from({ length: 6 }, (_, index) => channel(`first-${index}`, "12:00"));
  const f = fixture(t, [...first, channel("next", "12:01")]);
  await f.tick(noon);
  let requests = 0;
  for (const method of ["get", "put"]) {
    const original = f.env.CHECKIN_KV[method].bind(f.env.CHECKIN_KV);
    t.mock.method(f.env.CHECKIN_KV, method, async (...args) => {
      requests++;
      return original(...args);
    });
  }
  const dispatchFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests++;
    return String(url).includes("api.github.com") ? dispatchFetch(url, init) : Response.json({ ok: true });
  });
  adapters.schedule_fixture.checkin = async ch => {
    for (let i = 0; i < 20; i++) await channelFetch(ch, `${ch.baseUrl}/step-${i}`);
    return { ok: true, message: "签到成功" };
  };
  const result = await f.tick(noon + minute);
  assert.equal(result.ok, true);
  assert.ok(requests <= 50, `used ${requests} subrequests`);
  assert.deepEqual(f.dispatches.map(payload => payload.names), [["first-4", "first-5"]]);
  assert.equal(f.env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).batches.at(-1).entries[0].name, "next");
});
