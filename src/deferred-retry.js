import { getChannels, putChannels, kvBound } from "./kv.js";
import { channelRunner } from "./channel-capabilities.js";
import { withRequestPolicy, createRequestBudget } from "./request-policy.js";
import { adapters, runAction } from "./adapters/index.js";
import { isDeferredCheckinFailure } from "./checkin-errors.js";
import { applyChannelTokens, authSnapshot, channelAuthFingerprint } from "./channel-credentials.js";
import { businessDay as day, isCheckinResult as isCheckin, checkinSucceededToday, sameChannel, persistChannelOutcomes, reportResult } from "./channel-state.js";
export { checkinSucceededToday } from "./channel-state.js";

export const DEFERRED_RETRY_CRON = "*/15 * * * *";
export const DEFERRED_RETRY_DELAYS = [15, 30, 60].map(minutes => minutes * 60000);
export const DEFERRED_CHANNEL_REQUEST_LIMIT = 8;
const LEASE_MS = 5 * 60000;
const eligible = ch => !!ch && typeof adapters[ch.type]?.checkin === "function" && ch.enabled !== false &&
  channelRunner(ch) === "worker";
const transient = isDeferredCheckinFailure;

export async function deferredRetryKey(ch) {
  const bytes = new TextEncoder().encode(JSON.stringify([ch.type, ch.id || ch.name, ch.baseUrl]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "checkin_retry:" + Array.from(hash, n => n.toString(16).padStart(2, "0")).join("");
}
const readJob = async (env, key) => {
  const raw = await env.CHECKIN_KV.get(key);
  return raw ? JSON.parse(raw) : null;
};
const writeJob = (env, key, job) => env.CHECKIN_KV.put(key, JSON.stringify(job), { expirationTtl: 86400 });
const publicPlan = job => ({ id: job.id, attempts: job.attempts, maxAttempts: DEFERRED_RETRY_DELAYS.length,
  dueAt: job.dueAt, running: job.status === "running" });
export function deferredRetryNote(plan) {
  if (plan.running) return `延后补试 ${plan.attempts}/${plan.maxAttempts} 正在执行，等待结果`;
  const local = new Date(plan.dueAt + 8 * 3600000).toISOString();
  return `已安排延后补试 ${plan.attempts + 1}/${plan.maxAttempts}，北京时间 ${local.slice(11, 16)}（${local.slice(0, 10)}起，下一轮定时检查执行）`;
}

/** Only terminal, explicitly transient GHA failures of Worker-configured channels enter this queue. */
export async function scheduleDeferredRetry(env, ch, result, now = Date.now()) {
  if (!kvBound(env) || !eligible(ch) || !transient(result) || checkinSucceededToday(ch, now)) return null;
  const key = await deferredRetryKey(ch);
  // Callback tokens are persisted with cross-exit filtering immediately after scheduling.
  const authFingerprint = await channelAuthFingerprint(applyChannelTokens(ch, result.tokens || result.newTokens, { crossExit: true }));
  let job = await readJob(env, key);
  if (!job || job.day !== day(now)) {
    job = { id: crypto.randomUUID(), day: day(now), name: ch.name, createdAt: now,
      authFingerprint, attempts: 0, status: "queued", dueAt: now + DEFERRED_RETRY_DELAYS[0] };
    if (day(job.dueAt) !== job.day) return null;
    await writeJob(env, key, job);
  }
  if (job.authFingerprint !== authFingerprint || !["queued", "running"].includes(job.status) || job.attempts > DEFERRED_RETRY_DELAYS.length ||
      job.status === "queued" && job.attempts >= DEFERRED_RETRY_DELAYS.length) return null;
  return publicPlan(job);
}

function superseded(ch, job, now) {
  return !eligible(ch) || checkinSucceededToday(ch, now) || isCheckin(ch.lastResult) &&
    (ch.lastResult?.pending || ch.lastResult?.at > job.createdAt) && ch.lastResult?.deferredRetry?.id !== job.id;
}

async function finishJob(env, key, job, target, summary, now) {
  await writeJob(env, key, { ...job, status: "done" });
  if (!summary) return;
  // The queue write can interleave with a manual action: only edit a fresh snapshot.
  const channels = await getChannels(env);
  const ch = channels.find(channel => sameChannel(channel, target));
  if (ch?.lastResult?.deferredRetry?.id !== job.id || checkinSucceededToday(ch, now)) return;
  ch.lastResult = { ...ch.lastResult, pending: false, summary };
  delete ch.lastResult.deferredRetry;
  await putChannels(env, channels);
}

async function executeDeferredCheckin(ch) {
  const active = withRequestPolicy(ch, { budget: createRequestBudget(DEFERRED_CHANNEL_REQUEST_LIMIT) });
  return runAction(ch.type, "checkin", { ...active, options: { ...active.options, retryCount: 0 } }, {}, { defaultRetryCount: 0 });
}

/** Bound request count/time for each resumed channel; no Worker sleeps or GHA redispatch chain. */
export async function runDeferredRetries(env, { now = Date.now, execute = executeDeferredCheckin } = {}) {
  if (!kvBound(env)) return { ok: false, results: [], message: "CHECKIN_KV not bound" };
  const candidates = (await getChannels(env)).filter(ch => typeof adapters[ch.type]?.checkin === "function");
  const results = [];
  let attempted = 0;
  for (const target of candidates) {
    if (attempted >= 2) break; // Reserve request budget for persistence and reporting.
    const key = await deferredRetryKey(target);
    let job = await readJob(env, key);
    if (!job || job.status === "done") continue;
    if (job.day !== day(now()) || superseded(target, job, now())) {
      await finishJob(env, key, job, target, job.day !== day(now()) ? "已过当日补试期限，已停止自动补试" :
        !eligible(target) ? "渠道已停用或执行通道已变更，已停止旧的补试任务" : null, now());
      continue;
    }
    if (job.dueAt > now()) continue;
    if (job.attempts >= DEFERRED_RETRY_DELAYS.length) {
      await finishJob(env, key, job, target, "延后补试中断且次数已用尽，请手动检查", now());
      continue;
    }
    job = { ...job, status: "running", attempts: job.attempts + 1, leaseId: crypto.randomUUID(), dueAt: now() + LEASE_MS };
    await writeJob(env, key, job);
    if ((await readJob(env, key))?.leaseId !== job.leaseId) continue;
    const before = (await getChannels(env)).find(ch => sameChannel(ch, target));
    if (!before || superseded(before, job, now())) {
      await finishJob(env, key, job, target, before && !eligible(before) ? "渠道已停用或执行通道已变更，已停止旧的补试任务" : null, now());
      continue;
    }
    if (job.authFingerprint !== await channelAuthFingerprint(before)) {
      await finishJob(env, key, job, target, "登录配置已变更或旧任务缺少账号校验，已取消旧的补试任务", now());
      continue;
    }
    let result;
    attempted++;
    try { result = await execute(before); }
    catch { result = { ok: false, message: "延后补试请求未完成，请手动检查" }; }
    const channels = await getChannels(env);
    const ch = channels.find(c => sameChannel(c, target));
    if (!ch || superseded(ch, job, now())) {
      await finishJob(env, key, job, target, ch && !eligible(ch) ? "渠道已停用或执行通道已变更，已停止旧的补试任务" : null, now());
      continue;
    }
    if (authSnapshot(ch.auth) !== authSnapshot(before.auth)) {
      await finishJob(env, key, job, target, "登录配置已变更，已取消旧的补试结果", now());
      continue;
    }
    const dueAt = now() + (DEFERRED_RETRY_DELAYS[job.attempts] || 0);
    const again = transient(result) && job.attempts < DEFERRED_RETRY_DELAYS.length && day(dueAt) === job.day;
    job = { ...job, status: again ? "queued" : "done", dueAt,
      authFingerprint: await channelAuthFingerprint(applyChannelTokens(before, result.tokens || result.newTokens)) };
    await writeJob(env, key, job);
    const plan = again ? publicPlan(job) : null;
    const message = `${result.message || (result.ok ? "签到成功" : "签到失败")}（延后补试 ${job.attempts}/${DEFERRED_RETRY_DELAYS.length}）${plan ? ` · ${deferredRetryNote(plan)}` : ""}`;
    const outcome = { item: before, result: { ...result, pending: !!plan, message, attempts: 1, maxAttempts: 1 },
      at: now(), deferredRetry: plan, guard: latest => !superseded(latest, job, now()) };
    const { accepted } = await persistChannelOutcomes(env, [outcome]);
    if (accepted.length) results.push(reportResult(accepted[0].item, outcome.result, { includeChannel: false }));
    else await finishJob(env, key, job, target, "登录或执行配置已变更，已取消旧的补试任务", now());
  }
  return { ok: true, results };
}
