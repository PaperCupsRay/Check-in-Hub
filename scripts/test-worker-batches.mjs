import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { adapters } from "../src/adapters/index.js";
import { channelFetch } from "../src/channel-transport.js";
import { WORKER_BATCH_CRON, WORKER_CHECKIN_BATCH_KEY } from "../src/worker-checkin-batches.js";
import { applyChannelResult } from "../src/channel-state.js";
import { getChannels, putChannels } from "../src/kv.js";
import { loadWorker, memoryKV } from "./test-helpers.mjs";

const { default: worker, runScheduled } = await loadWorker();
const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const start = Date.parse("2026-11-30T00:30:00Z");

function channels(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `worker-${index + 1}`,
    name: `Worker ${index + 1}`,
    type: "worker_batch_fixture",
    baseUrl: `https://worker-${index + 1}.example`,
    enabled: true,
    auth: {},
    options: { runner: "worker" },
  }));
}

function installAdapter(calls) {
  const previous = adapters.worker_batch_fixture;
  adapters.worker_batch_fixture = {
    fields: [],
    async checkin(channel) {
      const response = await channelFetch(channel, `${channel.baseUrl}/check-in`, { method: "POST" });
      calls.push(channel.name);
      return { ok: response.ok, message: "签到成功" };
    },
  };
  return () => {
    if (previous) adapters.worker_batch_fixture = previous;
    else delete adapters.worker_batch_fixture;
  };
}

function installFetch(requests, messages) {
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("api.telegram.org")) {
      messages.push(JSON.parse(init.body).text);
      return Response.json({ ok: true, result: { message_id: messages.length } });
    }
    requests.push(target);
    return Response.json({ ok: true });
  };
}

test("daily cron runs the first Worker batch and later cron reports a separate batch", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const calls = [], requests = [], messages = [];
  const restore = installAdapter(calls);
  installFetch(requests, messages);
  try {
    const env = {
      TG_BOT_TOKEN: "synthetic-token",
      TG_CHAT_ID: "123",
      CHECKIN_KV: memoryKV({ channels: channels(6) }),
    };

    const first = await runScheduled(env);
    assert.equal(first.ok, true);
    assert.deepEqual(calls, ["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Worker 第 1\/2 批/);
    assert.match(messages[0], /后续 2 个 Worker 渠道分 1 批/);
    assert.ok(!messages[0].includes("<b>Worker 5</b>"));
    assert.ok(!messages[0].includes("<b>Worker 6</b>"));

    const queued = env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY);
    assert.equal(queued.batches.length, 1);
    assert.equal(queued.batches[0].dueAt, start + 60_000);
    assert.equal(queued.batches[0].entries.length, 2);
    const stored = env.CHECKIN_KV.read("channels");
    assert.ok(stored.slice(0, 4).every(channel => channel.lastResult.ok && !channel.lastResult.pending));
    assert.ok(stored.slice(4).every(channel => channel.lastResult.pending));

    now = start + 5 * 60_000;
    let task;
    worker.scheduled({ cron: WORKER_BATCH_CRON }, env, { waitUntil(promise) { task = promise; } });
    const second = await task;
    assert.deepEqual(second.results.map(result => result.name), ["Worker 5", "Worker 6"]);
    assert.equal(messages.length, 2);
    assert.match(messages[1], /Worker 分批签到报告 · 第 2\/2 批/);
    assert.ok(messages[1].includes("<b>Worker 5</b>"));
    assert.ok(messages[1].includes("<b>Worker 6</b>"));
    assert.ok(!messages[1].includes("<b>Worker 1</b>"));
    assert.ok(env.CHECKIN_KV.read("channels").every(channel => channel.lastResult.ok && !channel.lastResult.pending));
    assert.equal(env.CHECKIN_KV.read("last_run").runner, "worker-batch");
    assert.equal(env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).batches[0].status, "done");
    assert.equal(requests.length, 6);
  } finally {
    restore();
  }
});

test("per-minute batch cron skips the daily check-in minute", async () => {
  const env = { CHECKIN_KV: memoryKV({ channels: [] }) };
  let task;
  await worker.scheduled({
    cron: WORKER_BATCH_CRON,
    scheduledTime: Date.parse("2026-11-30T00:30:00Z"),
  }, env, { waitUntil(promise) { task = promise; } });
  assert.equal(task, undefined);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});

test("queued Worker batches stop cleanly when their execution configuration changes", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const calls = [], requests = [], messages = [];
  const restore = installAdapter(calls);
  installFetch(requests, messages);
  try {
    const env = { CHECKIN_KV: memoryKV({ channels: channels(5) }) };
    await runScheduled(env);
    const stored = await getChannels(env);
    stored[4].options.runner = "gha_api";
    await putChannels(env, stored);

    now = start + 5 * 60_000;
    let task;
    worker.scheduled({ cron: WORKER_BATCH_CRON }, env, { waitUntil(promise) { task = promise; } });
    const result = await task;
    assert.equal(calls.length, 4);
    assert.equal(result.results.length, 1);
    assert.match(result.results[0].message, /执行通道已变更/);
    assert.equal(env.CHECKIN_KV.read("channels")[4].lastResult.pending, false);
  } finally {
    restore();
  }
});

test("newer manual check-in results supersede queued Worker batches", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const calls = [], requests = [], messages = [];
  const restore = installAdapter(calls);
  installFetch(requests, messages);
  try {
    const env = { CHECKIN_KV: memoryKV({ channels: channels(5) }) };
    await runScheduled(env);
    const stored = await getChannels(env);
    stored[4] = applyChannelResult(stored[4], { ok: true, message: "手动签到成功" }, { at: start + 60_000 });
    await putChannels(env, stored);

    now = start + 5 * 60_000;
    let task;
    worker.scheduled({ cron: WORKER_BATCH_CRON }, env, { waitUntil(promise) { task = promise; } });
    const result = await task;
    assert.deepEqual(calls, ["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);
    assert.deepEqual(result.results, []);
    assert.match(env.CHECKIN_KV.read("channels")[4].lastResult.summary, /手动签到成功/);
    assert.equal(env.CHECKIN_KV.read(WORKER_CHECKIN_BATCH_KEY).batches[0].status, "done");
  } finally {
    restore();
  }
});
