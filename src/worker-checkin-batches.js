import { channelRunner } from "./channel-capabilities.js";
import { adapters } from "./adapters/index.js";
import { withExecutionContext, executionContextMatches } from "./channel-execution.js";
import {
  businessDay,
  isCheckinResult,
  persistChannelOutcomes,
  reportResult,
  resultPending,
  sameChannel,
} from "./channel-state.js";
import { getChannels, kvBound } from "./kv.js";

export const WORKER_BATCH_CRON = "* * * * *";
export const WORKER_CHECKIN_BATCH_SIZE = 4;
export const WORKER_CHECKIN_BATCH_INTERVAL_MS = 60_000;
export const WORKER_CHECKIN_BATCH_KEY = "checkin_worker_batches";

const QUEUE_TTL_SECONDS = 2 * 24 * 60 * 60;
const BATCH_LEASE_MS = 20 * 60_000;

function validQueue(value) {
  return !!value && value.version === 1 && typeof value.id === "string" &&
    typeof value.day === "string" && Array.isArray(value.batches);
}

async function readQueue(env) {
  const raw = await env.CHECKIN_KV.get(WORKER_CHECKIN_BATCH_KEY);
  if (!raw) return null;
  let queue;
  try { queue = JSON.parse(raw); }
  catch { throw new Error("Worker 分批队列数据无效"); }
  if (!validQueue(queue)) throw new Error("Worker 分批队列结构无效");
  return queue;
}

async function writeQueue(env, queue) {
  await env.CHECKIN_KV.put(WORKER_CHECKIN_BATCH_KEY, JSON.stringify(queue), {
    expirationTtl: QUEUE_TTL_SECONDS,
  });
}

function batchEntry(channel, sequence, total) {
  return {
    id: channel.id || null,
    name: channel.name,
    type: channel.type,
    baseUrl: channel.baseUrl,
    executionContext: channel.executionContext,
    sequence,
    total,
  };
}

function queueEntries(queue) {
  const entries = [
    ...(queue.active?.entries || []),
    ...queue.batches.flatMap(batch => batch.status === "done" || batch.status === "interrupted" ? [] : batch.entries),
  ];
  return [...new Map(entries.map(entry => [entry.executionContext?.id, entry])).values()];
}

function hasPendingExecution(channel, executionContext) {
  return [channel?.lastResult, channel?.lastCheckinAttempt].some(record =>
    isCheckinResult(record) && resultPending(record) && record.execution?.id === executionContext?.id);
}

function queuedOutcome(entry, channel, message, at, guard = null) {
  return {
    item: channel,
    result: { ok: false, pending: false, message },
    execution: entry.executionContext,
    at,
    ...(guard ? { guard } : {}),
  };
}

async function clearPendingEntries(env, entries, message, at, guardQueue = null) {
  if (!entries.length) return [];
  const channels = await getChannels(env);
  const outcomes = [];
  for (const entry of entries) {
    const channel = channels.find(item => sameChannel(item, entry));
    if (!channel || !hasPendingExecution(channel, entry.executionContext)) continue;
    outcomes.push(queuedOutcome(entry, channel, message, at, async latest =>
      hasPendingExecution(latest, entry.executionContext) &&
      (!guardQueue || await guardQueue())));
  }
  const { accepted } = await persistChannelOutcomes(env, outcomes);
  return accepted.map(outcome => reportResult(outcome.item, outcome.result, { includeChannel: false }));
}

async function currentQueueLease(env, queueId, batchId, leaseId) {
  const queue = await readQueue(env);
  return queue?.id === queueId && queue.active?.batchId === batchId && queue.active?.leaseId === leaseId;
}

function emptyPlan() {
  return { firstBatch: [], pendingOutcomes: [], delayedBatches: 0, delayedChannels: 0, totalBatches: 0 };
}

/** Append a later time slot without replacing the remaining batches of an earlier slot. */
async function appendWorkerBatches(env, queue, workers, now) {
  const snapshots = await Promise.all(workers.map(channel => withExecutionContext(channel, now)));
  const previousTotal = Math.max(queue.active?.total || 0, ...queue.batches.map(batch => batch.sequence), 0);
  const addedCount = Math.ceil(snapshots.length / WORKER_CHECKIN_BATCH_SIZE);
  const total = previousTotal + addedCount;
  const pendingOutcomes = [];
  const dueAt = Math.max(now, ...queue.batches.filter(batch => batch.status === "queued").map(batch => batch.dueAt + WORKER_CHECKIN_BATCH_INTERVAL_MS));
  for (let index = 0; index < snapshots.length; index += WORKER_CHECKIN_BATCH_SIZE) {
    const sequence = previousTotal + Math.floor(index / WORKER_CHECKIN_BATCH_SIZE) + 1;
    const group = snapshots.slice(index, index + WORKER_CHECKIN_BATCH_SIZE);
    queue.batches.push({
      id: crypto.randomUUID(), sequence, total, status: "queued",
      dueAt: dueAt + Math.floor(index / WORKER_CHECKIN_BATCH_SIZE) * WORKER_CHECKIN_BATCH_INTERVAL_MS,
      entries: group.map(channel => batchEntry(channel, sequence, total)),
    });
    for (const channel of group) pendingOutcomes.push({
      item: channel,
      result: { ok: false, pending: true, message: `Worker 分批 ${sequence}/${total}，排队等待执行` },
      execution: channel.executionContext,
      at: now,
    });
  }
  for (const batch of queue.batches) batch.total = total;
  if (queue.active) queue.active.total = total;
  queue.updatedAt = now;
  await writeQueue(env, queue);
  return { ...emptyPlan(), queueId: queue.id, appended: true, pendingOutcomes,
    delayedBatches: addedCount, delayedChannels: workers.length, totalBatches: total };
}

export async function createWorkerCheckinBatches(env, channels, { now = Date.now(), append = false } = {}) {
  if (!kvBound(env)) throw new Error("CHECKIN_KV not bound");

  const workers = channels.filter(channel => channel.enabled !== false && channelRunner(channel) === "worker");
  if (append && !workers.length) return emptyPlan();
  const previous = await readQueue(env);
  if (append && previous?.day === businessDay(now) &&
      (previous.active || previous.batches.some(batch => batch.status === "queued"))) {
    return appendWorkerBatches(env, previous, workers, now);
  }
  if (previous?.active?.leaseUntil > now && (!append || previous.day === businessDay(now))) {
    throw new Error("已有 Worker 分批正在执行，本次定时签到未启动");
  }
  if (previous) {
    await clearPendingEntries(env, queueEntries(previous),
      "旧 Worker 分批已由新的签到计划替代，未执行的旧任务已停止", now,
      () => currentQueueLease(env, previous.id, previous.active?.batchId, previous.active?.leaseId));
  }

  const total = Math.ceil(workers.length / WORKER_CHECKIN_BATCH_SIZE);
  const snapshots = await Promise.all(workers.map(channel => withExecutionContext(channel, now)));
  const firstDueAt = (Math.floor(now / WORKER_CHECKIN_BATCH_INTERVAL_MS) + 1) * WORKER_CHECKIN_BATCH_INTERVAL_MS;
  const groups = [];
  for (let index = 0; index < snapshots.length; index += WORKER_CHECKIN_BATCH_SIZE) {
    groups.push(snapshots.slice(index, index + WORKER_CHECKIN_BATCH_SIZE));
  }

  const queueId = crypto.randomUUID();
  const firstBatchLeaseId = groups.length ? crypto.randomUUID() : null;
  const laterBatches = groups.slice(1).map((entries, index) => ({
    id: crypto.randomUUID(),
    sequence: index + 2,
    total,
    dueAt: firstDueAt + index * WORKER_CHECKIN_BATCH_INTERVAL_MS,
    status: "queued",
    entries: entries.map(channel => batchEntry(channel, index + 2, total)),
  }));
  const queue = {
    version: 1,
    id: queueId,
    day: businessDay(now),
    createdAt: now,
    batches: laterBatches,
    active: groups.length ? {
      batchId: "initial",
      leaseId: firstBatchLeaseId,
      leaseUntil: now + BATCH_LEASE_MS,
      sequence: 1,
      total,
      entries: groups[0].map(channel => batchEntry(channel, 1, total)),
    } : null,
  };
  await writeQueue(env, queue);

  const firstBatch = groups[0] || [];
  const pendingOutcomes = snapshots.map((channel, index) => {
    const batchNumber = Math.floor(index / WORKER_CHECKIN_BATCH_SIZE) + 1;
    if (batchNumber === 1) return null;
    return {
      item: channel,
      result: { ok: false, pending: true, message: `Worker 分批 ${batchNumber}/${total}，排队等待执行` },
      execution: channel.executionContext,
      at: now,
    };
  }).filter(Boolean);

  return {
    queueId,
    firstBatchLeaseId,
    firstBatch,
    pendingOutcomes,
    delayedBatches: laterBatches.length,
    delayedChannels: laterBatches.reduce((totalChannels, batch) => totalChannels + batch.entries.length, 0),
    totalBatches: total,
  };
}

export async function finishInitialWorkerBatch(env, plan) {
  if (!plan?.firstBatchLeaseId) return;
  const queue = await readQueue(env);
  if (queue?.id !== plan.queueId || queue.active?.batchId !== "initial" ||
      queue.active?.leaseId !== plan.firstBatchLeaseId) return;
  queue.active = null;
  queue.updatedAt = Date.now();
  await writeQueue(env, queue);
}

export async function initialWorkerBatchCurrent(env, plan) {
  return !!plan?.firstBatchLeaseId && await currentQueueLease(env, plan.queueId, "initial", plan.firstBatchLeaseId);
}

async function expireActiveBatch(env, queue, now, message) {
  const active = queue.active;
  const results = await clearPendingEntries(env, active?.entries || [], message, now,
    () => currentQueueLease(env, queue.id, active?.batchId, active?.leaseId));
  const batch = queue.batches.find(item => item.id === active?.batchId);
  if (batch) {
    batch.status = "interrupted";
    batch.finishedAt = now;
  }
  queue.active = null;
  queue.updatedAt = now;
  await writeQueue(env, queue);
  return results;
}

export async function runNextWorkerCheckinBatch(env, { now = Date.now, execute } = {}) {
  if (!kvBound(env)) return { ok: false, results: [], message: "CHECKIN_KV not bound" };
  const currentTime = now();
  const queue = await readQueue(env);
  if (!queue) return { ok: true, results: [] };

  if (queue.day !== businessDay(currentTime)) {
    const entries = queueEntries(queue);
    const results = await clearPendingEntries(env, entries,
      "已跨北京时间日期，停止旧 Worker 分批任务", currentTime,
      () => currentQueueLease(env, queue.id, queue.active?.batchId, queue.active?.leaseId));
    queue.active = null;
    queue.batches = queue.batches.map(batch => ({ ...batch, status: "interrupted", finishedAt: currentTime }));
    queue.updatedAt = currentTime;
    await writeQueue(env, queue);
    return { ok: true, results };
  }

  if (queue.active) {
    if (queue.active.leaseUntil > currentTime) return { ok: true, results: [], busy: true };
    const { sequence, total } = queue.active;
    const results = await expireActiveBatch(env, queue, currentTime,
      "Worker 分批执行超时，为避免重复签到未自动重放，请检查渠道状态");
    return { ok: true, results, sequence, total };
  }

  const batch = queue.batches.find(item => item.status === "queued");
  if (!batch || batch.dueAt > currentTime) return { ok: true, results: [] };

  const leaseId = crypto.randomUUID();
  batch.status = "running";
  batch.startedAt = currentTime;
  queue.active = {
    batchId: batch.id,
    leaseId,
    leaseUntil: currentTime + BATCH_LEASE_MS,
    sequence: batch.sequence,
    total: batch.total,
    entries: batch.entries,
  };
  await writeQueue(env, queue);
  if (!await currentQueueLease(env, queue.id, batch.id, leaseId)) return { ok: true, results: [], busy: true };

  const channels = await getChannels(env);
  const ready = [];
  const cancelled = [];
  for (const entry of batch.entries) {
    const channel = channels.find(item => sameChannel(item, entry));
    if (!channel) continue;
    let reason = "";
    if (channel.enabled === false) reason = "渠道已停用，停止旧 Worker 分批任务";
    else if (channelRunner(channel) !== "worker") reason = "执行通道已变更，停止旧 Worker 分批任务";
    else if (typeof adapters[channel.type]?.checkin !== "function") reason = "渠道类型已不可用，停止旧 Worker 分批任务";
    else if (!await executionContextMatches(channel, entry.executionContext, currentTime)) reason = "账号或执行配置已变更，停止旧 Worker 分批任务";

    if (reason) {
      if (hasPendingExecution(channel, entry.executionContext)) cancelled.push(queuedOutcome(entry, channel, reason, currentTime));
      continue;
    }
    ready.push({ ...channel, executionContext: entry.executionContext });
  }

  let outcomes = [];
  if (ready.length) {
    try {
      outcomes = await execute(ready, { sequence: batch.sequence, total: batch.total });
    } catch {
      outcomes = ready.map(item => ({ item, via: "worker", result: {
        ok: false,
        message: "Worker 分批签到异常，为避免重复提交未自动重放",
      } }));
    }
  }

  const guarded = outcomes.map(outcome => {
    const executionContext = outcome.item.executionContext;
    return {
      ...outcome,
      execution: executionContext,
      at: currentTime,
      guard: async latest => await currentQueueLease(env, queue.id, batch.id, leaseId) &&
        latest.enabled !== false && channelRunner(latest) === "worker" &&
        await executionContextMatches(latest, executionContext, currentTime),
    };
  });
  const cancellationGuards = cancelled.map(outcome => ({
    ...outcome,
    guard: async latest => await currentQueueLease(env, queue.id, batch.id, leaseId) &&
      hasPendingExecution(latest, outcome.execution),
  }));
  const { accepted } = await persistChannelOutcomes(env, [...guarded, ...cancellationGuards]);
  const results = accepted.map(outcome => reportResult(outcome.item, outcome.result, { via: outcome.via, includeChannel: false }));

  const latestQueue = await readQueue(env);
  if (latestQueue?.id === queue.id && latestQueue.active?.batchId === batch.id && latestQueue.active?.leaseId === leaseId) {
    const latestBatch = latestQueue.batches.find(item => item.id === batch.id);
    if (latestBatch) {
      latestBatch.status = "done";
      latestBatch.finishedAt = now();
    }
    latestQueue.active = null;
    latestQueue.updatedAt = now();
    await writeQueue(env, latestQueue);
  }

  return { ok: true, results, sequence: batch.sequence, total: batch.total };
}
