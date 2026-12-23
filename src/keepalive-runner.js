import { applyChannelTokens } from "./channel-credentials.js";
import { configuredRunner } from "./channel-capabilities.js";
import { createRequestBudget, withRequestPolicy } from "./request-policy.js";
import { hasFixedProxy, channelFetch, UNAVAILABLE_PROXY } from "./channel-transport.js";
import { getChannels, putChannels, resolveChannelProxies } from "./kv.js";
import { usageHelpers, queryRecentUsage } from "./usage.js";
import { keepaliveHelpers, KEEPALIVE_PENDING_MS, KEEPALIVE_REQUEST_COOLDOWN_MS, KEEPALIVE_MODEL_TIMEOUT_MS,
  keepaliveSettings, keepaliveFailure, normalizeKeepaliveInfo, runKeepaliveAttempt } from "./keepalive.js";
import { newapiAdapter } from "./adapters/newapi.js";
import { sub2apiAdapter } from "./adapters/sub2api.js";
import { channelExecutionFingerprint } from "./channel-execution.js";

const ADAPTERS = { newapi: newapiAdapter, sub2api: sub2apiAdapter };
export const keepaliveIdentity = channel => ({ id: channel.id || null, name: channel.name, type: channel.type, baseUrl: channel.baseUrl });
const sameChannel = (channel, identity) => channel && identity && channel.name === identity.name && channel.type === identity.type &&
  channel.baseUrl === identity.baseUrl && (channel.id || null) === identity.id;
function stub(env, identity) {
  if (!env.KEEPALIVE_COORDINATOR) throw new Error("KEEPALIVE_COORDINATOR not bound");
  const key = identity.id || JSON.stringify(identity);
  return env.KEEPALIVE_COORDINATOR.get(env.KEEPALIVE_COORDINATOR.idFromName(key));
}
export async function coordinateKeepalive(env, operation, identity, payload = {}) {
  const response = await stub(env, identity).fetch(`https://keepalive.internal/${operation}`, {
    method: "POST", body: JSON.stringify({ identity, ...payload }) });
  if (!response.ok) throw new Error("Keepalive coordination failed");
  return response.json();
}

/** Per-channel durable claim. KV is a display/config store, never an atomic billing lock. */
export class KeepaliveCoordinator {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    return this.state.blockConcurrencyWhile(async () => {
      const input = await request.json();
      const operation = new URL(request.url).pathname;
      const now = Date.now();
      const channels = await getChannels(this.env);
      const channel = channels.find(item => sameChannel(item, input.identity));
      const record = await this.state.storage.get("attempt");
      const manual = operation === "/reserve" ? input.manual === true : record?.context?.manual === true;
      const active = channel && (manual ? keepaliveHelpers.supports(channel.type) : channel.enabled !== false && keepaliveHelpers.enabled(channel));
      const fingerprint = active ? await channelExecutionFingerprint(channel) : null;
      if (operation === "/status") {
        if (!record || input.attemptId !== record.context.attemptId || !active || fingerprint !== record.fingerprint) {
          return Response.json({ ok: false, ignored: true, message: "任务已过期或渠道配置已变更，请刷新后查看" });
        }
        return Response.json(keepaliveResultView(channel, record, now));
      }
      if (operation === "/reserve") {
        if (!active) return Response.json({ accepted: false });
        if (manual && record?.context?.requestId === input.requestId) return Response.json({ accepted: false, ...keepaliveResultView(channel, record, now) });
        if (manual && record && (["queued", "executing"].includes(record.phase) && record.nextAt > now || record.lastTestAt + 60000 > now)) {
          return Response.json({ accepted: false, ...keepaliveResultView(channel, record, now), ok: false, message: "已有任务执行中或刚完成测试，请稍后再试" });
        }
        // Executing claims survive config edits and process crashes for at least one hour.
        if (record?.phase === "executing" && record.nextAt > now ||
            !manual && (record?.fingerprint === fingerprint && record.nextAt > now || !record && channel.keepaliveInfo?.nextAt > now)) return Response.json({ accepted: false });
        const previous = record?.fingerprint === fingerprint ? record.info : channel.keepaliveInfo;
        const context = { ...keepaliveIdentity(channel), attemptId: crypto.randomUUID(), requestedAt: now, fingerprint,
          ...(manual ? { manual: true, requestId: input.requestId } : {}) };
        const info = { ...previous, manual, status: "pending", lastAttemptAt: now, attemptId: context.attemptId, nextAt: now + KEEPALIVE_PENDING_MS };
        await this.state.storage.put("attempt", { fingerprint, context, phase: "queued", nextAt: info.nextAt, info,
          lastTestAt: manual ? now : record?.lastTestAt || 0 });
        if (configuredRunner(channel) !== "worker" || hasFixedProxy(channel)) await this.save(channel, fingerprint, { keepaliveInfo: info });
        return Response.json({ accepted: true, context, channel: { ...channel, keepaliveInfo: info } });
      }
      const context = input.context;
      if (!record || !context || record.context.attemptId !== context.attemptId || record.context.requestedAt !== context.requestedAt ||
          record.fingerprint !== context.fingerprint || !sameChannel(record.context, input.identity)) return Response.json({ accepted: false });
      if (operation === "/claim") {
        if (!active || fingerprint !== record.fingerprint || record.phase !== "queued" || record.nextAt <= now) return Response.json({ accepted: false });
        record.phase = "executing";
        record.nextAt = now + KEEPALIVE_REQUEST_COOLDOWN_MS;
        await this.state.storage.put("attempt", record);
        return Response.json({ accepted: true, channel: { ...channel, keepaliveInfo: record.info }, context: record.context });
      }
      if (operation === "/complete") {
        if (record.phase !== "executing" && !(record.phase === "queued" && input.result?.keepaliveInfo?.reason === "dispatch_failed")) return Response.json({ accepted: false });
        const info = normalizeKeepaliveInfo(input.result?.keepaliveInfo, now, channel);
        if (!info || info.status === "pending" || info.status === "succeeded" && !info.lastSuccessAt) return Response.json({ accepted: false });
        const combined = { ...record.info, ...info };
        delete combined.attemptId;
        for (const key of ["errorMessage", "errorResponse", "reason", "httpStatus"]) if (!Object.hasOwn(info, key)) delete combined[key];
        // Only this attempt can consume its claim; duplicates and stale callbacks are ignored.
        await this.state.storage.put("attempt", { ...record, phase: "completed", nextAt: Math.max(now + 60000, info.nextAt), info: combined });
        if (!active || fingerprint !== record.fingerprint) return Response.json({ accepted: false });
        const saved = await this.save(channel, fingerprint, { ...input.result, keepaliveInfo: combined }, true);
        return Response.json({ accepted: saved });
      }
      return new Response(null, { status: 404 });
    });
  }
  async save(channel, fingerprint, result, crossExit = false) {
    const channels = await getChannels(this.env);
    const index = channels.findIndex(item => sameChannel(item, keepaliveIdentity(channel)));
    if (index < 0 || await channelExecutionFingerprint(channels[index]) !== fingerprint) return false;
    const next = applyChannelTokens(channels[index], result.tokens, { crossExit, expectedAuth: channel.auth || {} });
    const usage = usageHelpers.merge(next.usageInfo, result.usageInfo);
    channels[index] = { ...next, keepaliveInfo: result.keepaliveInfo, ...(usage ? { usageInfo: usage } : {}) };
    await putChannels(this.env, channels);
    // Credential refresh changes the fingerprint; keep the completed schedule bound to the new credentials.
    if (result.tokens) {
      const record = await this.state.storage.get("attempt");
      if (record?.phase === "completed") await this.state.storage.put("attempt", { ...record, fingerprint: await channelExecutionFingerprint(channels[index]) });
    }
    return true;
  }
}

export async function executeKeepaliveAttempt(channel, { request = channelFetch, now = Date.now(), manual = false } = {}) {
  const adapter = ADAPTERS[channel.type];
  try {
    const active = withRequestPolicy(channel, { budget: createRequestBudget(8), timeoutMs: KEEPALIVE_MODEL_TIMEOUT_MS });
    return await runKeepaliveAttempt(active, { now, manual,
      queryUsage: target => queryRecentUsage(adapter, withRequestPolicy(target, { timeoutMs: 15000 })), request });
  } catch { return keepaliveFailure(now, "usage_query_failed"); }
}

/** One channel per five-minute tick. GHA events contain identity/context only. */
export async function runKeepaliveCron(env, { maxChannels = 1, dispatch } = {}) {
  if (!env.CHECKIN_KV || !env.KEEPALIVE_COORDINATOR) return { ok: true, results: [] };
  const channels = await getChannels(env), results = [], github = [];
  const enabled = channels.filter(item => item.enabled !== false && keepaliveHelpers.enabled(item))
    .sort((left, right) => (left.keepaliveInfo?.lastAttemptAt || 0) - (right.keepaliveInfo?.lastAttemptAt || 0));
  for (const channel of enabled) {
    if (results.length + github.length >= maxChannels) break;
    const identity = keepaliveIdentity(channel);
    const reserved = await coordinateKeepalive(env, "reserve", identity);
    if (!reserved.accepted) continue;
    const { context } = reserved;
    if (keepaliveSettings(channel).ok && (configuredRunner(channel) !== "worker" || hasFixedProxy(channel))) {
      github.push(context); continue;
    }
    const claimed = await coordinateKeepalive(env, "claim", identity, { context });
    if (!claimed.accepted) continue;
    const result = await executeKeepaliveAttempt(claimed.channel);
    await coordinateKeepalive(env, "complete", identity, { context, result });
    results.push({ name: channel.name, ok: result.ok, skipped: !!result.skipped });
  }
  if (github.length) {
    try {
      if (!dispatch) throw new Error("GitHub unavailable");
      await dispatch(github);
      results.push(...github.map(context => ({ name: context.name, ok: true, pending: true })));
    } catch {
      for (const context of github) {
        await coordinateKeepalive(env, "complete", keepaliveIdentity(context), { context, result: keepaliveFailure(Date.now(), "dispatch_failed") });
        results.push({ name: context.name, ok: false });
      }
    }
  }
  return { ok: true, results };
}

/** Shared-secret runner endpoints never use panel-login authentication. */
export async function handleKeepaliveRunnerRequest(request, env) {
  if (!env.CRON_SECRET || request.headers.get("X-Cron-Secret") !== env.CRON_SECRET) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  let body;
  try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 }); }
  const context = body?.context;
  if (!context || typeof context.name !== "string" || !["newapi", "sub2api"].includes(context.type) ||
      typeof context.baseUrl !== "string" || !/^[a-f\d-]{36}$/i.test(context.attemptId || "") ||
      !/^[a-f\d]{64}$/.test(context.fingerprint || "") || !Number.isSafeInteger(context.requestedAt)) {
    return Response.json({ ok: false, error: "Invalid task context" }, { status: 400 });
  }
  const operation = new URL(request.url).pathname.endsWith("/task") ? "claim" : "complete";
  const outcome = await coordinateKeepalive(env, operation, keepaliveIdentity(context), { context, ...(operation === "complete" ? { result: body.result } : {}) });
  if (operation === "claim" && outcome.accepted && outcome.channel?.options?.proxyId) {
    const [active] = await resolveChannelProxies(env, [outcome.channel]);
    if (!active.selectedProxyUrl) {
      const result = keepaliveFailure(Date.now(), "request_failed", { errorMessage: UNAVAILABLE_PROXY });
      await coordinateKeepalive(env, "complete", keepaliveIdentity(context), { context, result });
      return Response.json({ ok: true, accepted: false });
    }
    outcome.channel = active;
  }
  return Response.json({ ok: true, ...outcome }, { headers: { "Cache-Control": "no-store" } });
}

function keepaliveResultView(channel, record, now = Date.now()) {
  const pending = ["queued", "executing"].includes(record.phase) && record.nextAt > now;
  const expired = record.phase !== "completed" && !pending;
  const info = normalizeKeepaliveInfo(record.info, now, channel);
  return { ok: !expired && record.phase === "completed" && info?.status === "succeeded", pending,
    attemptId: record.context.attemptId, keepaliveInfo: info,
    usageInfo: usageHelpers.merge(null, channel.usageInfo, now),
    message: expired ? "任务等待超时，请刷新状态后再试" : pending ? "保活任务已提交，等待执行结果"
      : keepaliveHelpers.describe({ ...channel, keepaliveInfo: info }) };
}

/** Explicit panel action: ignore idle schedule, but share the durable claim and transport. */
export async function runKeepaliveTest(env, { id, requestId, dispatch } = {}) {
  const channel = (await getChannels(env)).find(item => item.id === id);
  if (!channel) return { ok: false, message: "渠道不存在，请先保存并刷新列表" };
  const settings = keepaliveSettings(channel, { manual: true });
  if (!settings.ok) return { ok: false, message: "请先保存保活模型 API Key、模型名和消息，再测试", reason: settings.reason };
  const identity = keepaliveIdentity(channel);
  const reserved = await coordinateKeepalive(env, "reserve", identity, { manual: true, requestId });
  if (!reserved.accepted) return reserved;
  const { context } = reserved;
  if (configuredRunner(channel) !== "worker" || hasFixedProxy(channel)) {
    try {
      if (!dispatch) throw new Error("GitHub unavailable");
      await dispatch([context]);
    } catch {
      await coordinateKeepalive(env, "complete", identity, { context, result: keepaliveFailure(Date.now(), "dispatch_failed") });
    }
  } else {
    const claimed = await coordinateKeepalive(env, "claim", identity, { context });
    if (claimed.accepted) {
      const result = await executeKeepaliveAttempt(claimed.channel, { manual: true });
      await coordinateKeepalive(env, "complete", identity, { context, result });
    }
  }
  return coordinateKeepalive(env, "status", identity, { attemptId: context.attemptId });
}

export async function handleKeepalivePanelRequest(request, env, { dispatch } = {}) {
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const channel = (await getChannels(env)).find(item => item.id === url.searchParams.get("id"));
      if (!channel) return Response.json({ ok: false, error: "渠道不存在" }, { status: 404 });
      const result = await coordinateKeepalive(env, "status", keepaliveIdentity(channel), { attemptId: url.searchParams.get("attemptId") });
      return Response.json({ ok: true, result }, { headers: { "Cache-Control": "no-store" } });
    }
    let body;
    try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 }); }
    if (typeof body?.id !== "string" || !/^[a-f\d-]{36}$/i.test(body?.requestId || "")) {
      return Response.json({ ok: false, error: "id and requestId are required" }, { status: 400 });
    }
    const result = await runKeepaliveTest(env, { id: body.id, requestId: body.requestId, dispatch });
    return Response.json({ ok: true, result }, { headers: { "Cache-Control": "no-store" } });
  } catch { return Response.json({ ok: false, error: "保活任务服务暂不可用，请稍后重试" }, { status: 503 }); }
}
