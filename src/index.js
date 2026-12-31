import { listAdapters, runAction, getAdapter } from "./adapters/index.js";
import { isLizi } from "./adapters/sub2api.js";
import { createCredentialHelpers, applyChannelTokens, authSnapshot } from "./channel-credentials.js";
import { normalizeCookie } from "./cookies.js";
import { createRequestBudget, withRequestPolicy } from "./request-policy.js";
import { CHANNEL_CAPABILITIES, createRoutingHelpers, supportsBrowser, channelRunner } from "./channel-capabilities.js";
import { collectSecrets, redactText, redactValue } from "./redaction.js";
import { createKeepaliveHelpers, keepaliveHelpers, normalizeKeepaliveInfo, KEEPALIVE_CRON } from "./keepalive.js";
import { createQuotaHelpers, quotaPerUnit } from "./quota.js";
import { createUsageHelpers, usageHelpers } from "./usage.js";
import { runKeepaliveCron as runApiKeepaliveCron, handleKeepaliveRunnerRequest, handleKeepalivePanelRequest } from "./keepalive-runner.js";
export { KeepaliveCoordinator } from "./keepalive-runner.js";
import { createCheckinStateHelpers, persistChannelOutcomes, reportResult, saveRunResult, resultPending, sameChannel } from "./channel-state.js";
import { isPermanentCheckinFailure } from "./checkin-retry.js";
import { hasFixedProxy } from "./channel-transport.js";
import { checkinFailureHint, safeCheckinDiagnostic, turnstileNotice, withCheckinFailureHint } from "./checkin-errors.js";
import { DEFERRED_RETRY_CRON, checkinSucceededToday, scheduleDeferredRetry, deferredRetryNote, runDeferredRetries } from "./deferred-retry.js";
import { channelCheckinTime, planChannelSchedule } from "./channel-schedule.js";
import {
  WORKER_BATCH_CRON,
  createWorkerCheckinBatches,
  finishInitialWorkerBatch,
  initialWorkerBatchCurrent,
  runNextWorkerCheckinBatch,
} from "./worker-checkin-batches.js";
import {
  authRequired,
  isAuthenticated,
  verifyPassword,
  createSessionToken,
  sessionCookieHeader,
  COOKIE_NAME,
} from "./auth.js";
import {
  kvBound,
  getChannels,
  putChannels,
  getLastRun,
  getProxies,
  identifiedProxies,
  resolveChannelProxies,
  putProxies,
} from "./kv.js";
import {
  normalizeProxy,
  maskProxyUrl,
  testProxy,
  parseProxyUrl,
  browserAuthSupported,
} from "./proxy.js";
import uiHtml from "./ui.html";
import { appVersion } from "./version.js";
import { getSiteIconResponse, normalizeSiteOrigin } from "./site-icons.js";
import { withExecutionContext, executionContextMatches, executionResultRecord, safeExecutionContext } from "./channel-execution.js";
import { sendTelegram, formatCheckinReport, redactTelegramText } from "./tg.js";
import { startProxyTest, getProxyTestStatus, getProxyTestTask, completeProxyTest, proxyRunnerAuthenticated } from "./proxy-test.js";
import { handleTelegramWebhook, setupTelegramWebhook, getTelegramStatus } from "./tg-bot.js";
import _nacl from "tweetnacl";
import _naclUtil from "tweetnacl-util";
const { box } = _nacl;
const util = _naclUtil;
import { blake2b } from "@noble/hashes/blake2.js";

const appUiHtml = uiHtml.replaceAll("__CHECKIN_HUB_VERSION__", appVersion)
  .replace("/*__CHECKIN_SHARED_HELPERS__*/", () => `
    const quotaHelpers = (${createQuotaHelpers.toString()})(${JSON.stringify(CHANNEL_CAPABILITIES)});
    const usageHelpers = (${createUsageHelpers.toString()})();
    const keepaliveHelpers = (${createKeepaliveHelpers.toString()})();
    const credentialHelpers = (${createCredentialHelpers.toString()})();
    const routingHelpers = (${createRoutingHelpers.toString()})(${JSON.stringify(CHANNEL_CAPABILITIES)});
    const checkinStateHelpers = (${createCheckinStateHelpers.toString()})();
    const checkinFailureHint = (${checkinFailureHint.toString()});
    const turnstileNotice = (${turnstileNotice.toString()});
    const normalizeCookieValue = (${normalizeCookie.toString()});
    const collectSecrets = (${collectSecrets.toString()});
    const redactText = (${redactText.toString()});
    const redactValue = (${redactValue.toString()});
  `);

export const SCHEDULED_CHANNEL_FETCH_BUDGET = 32;
const GH_DISPATCH_TIMEOUT_MS = 10000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Cron-Secret, X-Access-Password",
  "Access-Control-Allow-Credentials": "true",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function html(content, status = 200, extraHeaders = {}) {
  return new Response(content, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function unauthorized(message = "需要访问密码") {
  return json({ ok: false, error: message, authRequired: true }, 401);
}

function isChannelEnabled(input = {}) {
  // Missing field → enabled (backward compatible with old exports)
  return input.enabled !== false;
}

function normalizeChannel(input = {}) {
  const channel = {
    id: input.id || null,
    name: input.name || "channel",
    type: input.type || input.adapter || "",
    baseUrl: String(input.baseUrl || input.base_url || input.url || "").replace(/\/+$/, ""),
    enabled: isChannelEnabled(input),
    auth: { ...(input.auth || {}) },
    options: { ...(input.options || {}) },
  };

  const flat = [
    "email",
    "password",
    "username",
    "cookie",
    "token",
    "accessToken",
    "refreshToken",
    "authSession",
    "accessExpiresAt",
    "userId",
    "newApiUser",
    "turnstileToken",
  ];
  for (const k of flat) {
    if (input[k] != null && input[k] !== "" && channel.auth[k] == null) {
      channel.auth[k] = input[k];
    }
  }
  if (input.timezone && !channel.options.timezone) {
    channel.options.timezone = input.timezone;
  }
  if (input.turnstileSiteKey && !channel.options.turnstileSiteKey) {
    channel.options.turnstileSiteKey = input.turnstileSiteKey;
  }
  if (Number.isSafeInteger(input.updatedAt) && input.updatedAt > 0 && input.updatedAt <= Date.now() + 60000) channel.updatedAt = input.updatedAt;
  if (input.lastResult != null) channel.lastResult = input.lastResult;
  const keepaliveInfo = keepaliveHelpers.supports(channel.type) ? normalizeKeepaliveInfo(input.keepaliveInfo, Date.now(), channel) : null;
  if (keepaliveInfo) channel.keepaliveInfo = keepaliveInfo;
  if (usageHelpers.supports(channel.type)) {
    const usage = usageHelpers.merge(null, input.usageInfo);
    if (usage) channel.usageInfo = usage;
  }
  if (input.lastCheckinResult != null) channel.lastCheckinResult = input.lastCheckinResult;
  if (input.lastCheckinAttempt != null) channel.lastCheckinAttempt = input.lastCheckinAttempt;
  return channel;
}

/** Keep fields the UI stores (lastResult etc.) while normalizing core fields. */
function storeChannel(input = {}) {
  const ch = normalizeChannel(input);
  if (input.lastResult != null) ch.lastResult = input.lastResult;
  if (input.quotaInfo != null) ch.quotaInfo = input.quotaInfo;
  if (!ch.id && input.id) ch.id = input.id;
  ch.enabled = isChannelEnabled(input);
  return ch;
}
function publicResult(action, result) {
  return {
    ok: !!result?.ok,
    pending: resultPending(result),
    attempts: result?.attempts ?? null,
    maxAttempts: result?.maxAttempts ?? null,
    action,
    message: result?.message || (result?.ok ? "ok" : "failed"),
    user: result?.user || null,
    status: result?.status || null,
    result: result?.result || null,
    tokens: result?.tokens || null,
    raw: result?.raw ?? null,
    httpStatus: result?.httpStatus ?? null,
    ...(result?.usageInfo ? { usageInfo: usageHelpers.merge(null, result.usageInfo) } : {}),
    ...(safeCheckinDiagnostic(result?.diagnostic) ? { diagnostic: safeCheckinDiagnostic(result.diagnostic) } : {}),
  };
}

/**
 * 签到降级链：worker 直连（同时验证 token/凭证可用性）→ GitHub Actions API 出口
 * → GitHub Actions CloakBrowser 模拟登录。每一级失败（IP 被封 / CF 挑战 / 凭证
 * 失效）才降到下一级；降级是异步 fire-and-forget：dispatch 返回后 GHA 结果经
 * /api/gh/result 回传写 KV + TG 通知，本次调用先返回「已降级分发」状态。
 */
async function ghDispatchChannels(env, runners, names, extraPayload = {}) {
  let resp;
  try {
    resp = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GH_TOKEN}`,
        "User-Agent": "checkin-hub",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        event_type: extraPayload.task === "keepalive" ? "keepalive-run" :
          extraPayload.task === "lizi-balance" ? "auth-test" : "checkin-run",
        client_payload: {
          runners,
          names,
          callbackSecret: crypto.randomUUID(),
          requestedAt: new Date().toISOString(),
          ...extraPayload,
        },
      }),
      signal: AbortSignal.timeout(GH_DISPATCH_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("GitHub Actions 分发请求超时（10 秒）");
    }
    throw new Error("GitHub Actions 分发请求失败");
  }
  if (resp.status !== 204) {
    const gBody = await resp.text().catch(() => "");
    throw new Error(`GitHub API 返回 ${resp.status}: ${gBody.slice(0, 200)}`);
  }
}

/** 降级分发是否可用（未配 GitHub 集成时只能停在 worker 级） */
function ghFallbackAvailable(env) {
  return !!(env.GH_TOKEN && env.GH_REPO);
}

// 换出口也不会成功的失败（凭证缺失/接口不存在/类型配错）不降级，避免浪费 Actions 运行。
// 例外见下面的 browserOnly：适配器明确标了 needsBrowser 时以它为准，文案里的「需要」
// 不该把「恰好只有浏览器能解」的失败拦在降级之外。
const PERMANENT_FAIL_RE = /缺少|需要|未配置|不存在|404|无可用|未知渠道|不支持/;

async function tryWorkerCheckin(channel, budget = null) {
  try {
    const result = await runAction(
      channel.type,
      "checkin",
      budget ? withRequestPolicy(channel, { budget, skipFixedProxy: true }) : channel,
      {},
      { defaultRetryCount: 0 },
    );
    if (budget?.deferred && !result?.ok) {
      return {
        ...result,
        ok: false,
        deferToGha: true,
        retryable: false,
        message: "Worker 子请求预算已用尽，已转 GitHub Actions",
      };
    }
    return result;
  } catch (err) {
    if (budget?.deferred || err?.code === "CHANNEL_SUBREQUEST_BUDGET") {
      return {
        ok: false,
        deferToGha: true,
        retryable: false,
        message: "Worker 子请求预算已用尽，已转 GitHub Actions",
      };
    }
    return { ok: false, message: err.message || String(err) };
  }
}

/**
 * 批量签到降级核心（runScheduled / handleBatch / 单渠道共用）。
 *
 * 每个渠道按 worker → gha_api / gha_browser 降级：
 * - options.runner = gha_api / gha_browser 的渠道：站点已知封 CF IP 或需浏览器，
 *   跳过注定失败的 worker 直连，直接按配置通道分发；
 * - worker 渠道：Worker 出口真实请求一次（这本身就是 token 有效性验证），
 *   失败且非永久性错误 → 降级；适配器标了 needsBrowser 的失败（登录要 Turnstile/WAF，
 *   纯 HTTP 换出口无解）直接进 gha_browser 组，其余进 gha_api 组；
 * - 全部收集完再按通道各发一次 dispatch（一次 workflow run 承载整组渠道，
 *   避免逐渠道分发造成 N 次运行 N 份报告）；gha_api 内失败后只把已确认接收的
 *   适用渠道转交浏览器，不重新分发常规浏览器组。
 *
 * 返回 [{ item, result, via }]：via = "worker" 为真实结果；via = "gha_api" /
 * "gha_browser" 是待确认占位（ok=false, pending=true），真实结果由 GHA 回传覆盖
 * KV lastResult + TG 通知。占位保留 worker 尝试刷新出的 tokens 供持久化。
 */
async function batchCheckinCore(items, env, { budget = null } = {}) {
  const out = [];
  const canFallback = !!(env && ghFallbackAvailable(env));
  const groups = new Map(); // runner -> [{ item, reason, tokens }]

  for (const item of items) {
    const channel = normalizeChannel(item);
    if (item?.executionContext) channel.executionContext = item.executionContext;
    const runner = channelRunner(channel);
    if (runner !== "worker") {
      if (canFallback) {
        if (!groups.has(runner)) groups.set(runner, []);
        groups.get(runner).push({ item, reason: null, tokens: null });
        out.push({
          item,
          via: runner,
          result: { ok: false, pending: true, degraded: true, message: `已按配置通道 ${runner} 分发（结果回传后更新）` },
        });
      } else {
        // 未配 GitHub 集成：退回 worker 直连尽力而为
        out.push({ item, via: "worker", result: await tryWorkerCheckin(channel) });
      }
      continue;
    }

    const result = await tryWorkerCheckin(channel, budget);
    // 需要浏览器才能过的失败（登录接口要 Turnstile / WAF）直接进浏览器通道：这类失败
    // 换出口没用，而 gha_api 与 Worker 跑的是同一份纯 HTTP 适配器，分发过去只会再失败
    // 一次。2026-09-24「林夕」实测：worker 与 gha_api 双失败，浏览器通道根本没被触发。
    const browserOnly = !!result.needsBrowser && supportsBrowser(channel.type, channel.baseUrl);
    const permanent = !browserOnly && (isPermanentCheckinFailure(result) || PERMANENT_FAIL_RE.test(String(result.message || "")));
    const deferToGha = result.deferToGha === true;
    if (!result.ok && canFallback && (deferToGha || !permanent)) {
      const target = browserOnly ? "gha_browser" : "gha_api";
      if (!groups.has(target)) groups.set(target, []);
      // 适配器的回退说明（刷新/重登失败原因）就在 message 里，别截得太短以致丢失原因
      const reason = String(result.message || "").slice(0, 400) || "worker 直连失败";
      groups.get(target).push({ item, reason, tokens: result.tokens || null });
      out.push({
        item,
        via: target,
        result: {
          ok: false,
          pending: true,
          degraded: true,
          tokens: result.tokens || null,
          attempts: result.attempts ?? null,
          maxAttempts: result.maxAttempts ?? null,
          ...(result.diagnostic ? { diagnostic: safeCheckinDiagnostic(result.diagnostic) } : {}),
          ...(browserOnly ? { needsBrowser: true } : {}),
          message: `worker 失败（${reason}），已降级 GitHub Actions · ${
            target === "gha_browser" ? "浏览器通道" : "纯 HTTP 通道"
          }（结果回传后更新）`,
        },
      });
      continue;
    }
    out.push({ item, via: "worker", result });
  }

  for (const [runner, entries] of groups) {
    const names = [...new Set(entries.map((e) => e.item.name))];
    try {
      await ghDispatchChannels(env, [runner], names);
    } catch (err) {
      // dispatch 整组失败（GitHub API 不可用等）：占位回退为真实失败说明
      for (const o of out) {
        if (o.via !== runner || !o.result?.degraded) continue;
        const entry = entries.find((e) => e.item === o.item);
        o.via = "worker";
        o.result = {
          ok: false,
          attempts: o.result.attempts ?? null,
          maxAttempts: o.result.maxAttempts ?? null,
          ...(o.result.diagnostic ? { diagnostic: o.result.diagnostic } : {}),
          ...(entry?.tokens ? { tokens: entry.tokens } : {}),
          message: entry?.reason
            ? `worker 失败（${entry.reason}），且 GHA 分发失败：${err.message || err}`
            : `GHA 分发失败：${err.message || err}`,
        };
      }
    }
  }
  return out;
}

/** 单渠道便捷封装（保持既有导出签名） */
async function checkinWithFallback(channel, env) {
  const [out] = await batchCheckinCore([channel], env);
  return { result: out.result, via: out.via };
}

async function handleCheckin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const action = body.action || "checkin";
  const channel = normalizeChannel(body.channel || body);
  if (!channel.type) return json({ ok: false, error: "channel.type is required" }, 400);
  if (!channel.baseUrl) return json({ ok: false, error: "channel.baseUrl is required" }, 400);
  if (!/^https?:\/\//i.test(channel.baseUrl)) {
    return json({ ok: false, error: "channel.baseUrl must start with http(s)://" }, 400);
  }

  // lottery = 手动/自动抽奖；lotteryInfo = 抽奖弹窗用的只读状态（sub2api 系站点，见 adapters/sub2api.js）
  const allowed = new Set([
    "login",
    "me",
    "usage",
    "status",
    "checkin",
    "refresh",
    "gacha",
    "claim",
    "lottery",
    "lotteryInfo",
    "exchangeInfo",
    "exchange",
  ]);
  if (!allowed.has(action)) {
    return json({ ok: false, error: `unsupported action: ${action}` }, 400);
  }

  try {
    getAdapter(channel.type);
    // lizi 拒绝 Worker 出口（公开配置也返回 403）。只下发已保存账号的只读诊断任务。
    if (action === "me" && channel.type === "sub2api" && isLizi(channel) && ghFallbackAvailable(env) && kvBound(env)) {
      if (body.draft === true) return json({ ok: false, message: "此渠道不能测试未保存的配置，请先保存并从渠道卡片查询余额" }, 422);
      const matches = (await getChannels(env)).filter(item => item.name === channel.name);
      const saved = matches[0];
      if (matches.length !== 1 || saved.enabled === false || !sameChannel(saved, channel) ||
          authSnapshot(saved.auth) !== authSnapshot(channel.auth)) {
        return json({ ok: false, message: "请先保存并启用唯一名称的 lizi 渠道，再查询余额" }, 422);
      }
      const { executionContext } = await withExecutionContext(saved);
      await ghDispatchChannels(env, ["gha_api"], [saved.name], { task: "lizi-balance", executionContext });
      return json({ ok: false, pending: true, action, via: "gha_api", balanceJob: executionContext.id,
        message: "GitHub Actions 正在查询余额，结果将自动更新" });
    }
    let result, via = "worker";
    if (action === "checkin") {
      ({ result, via } = await checkinWithFallback(channel, env));
    } else {
      const extra = action === "exchange" ? { order: body.order } : body.count != null ? { count: body.count } : {};
      result = await runAction(channel.type, action, channel, extra);
    }
    // 签到推送 TG（余额/状态查询不打扰）。降级分发（via=gfa_*）的真实结果
    // 由 GHA 回传时推送，此处只在 worker 直连出结果时推送，避免重复。
    if (action === "checkin" && env && via === "worker" && channelRunner(channel) === "worker") {
      await sendTelegram(
        env,
        formatCheckinReport("📌 单渠道签到", [
          reportResult(channel, result, { includeChannel: false }),
        ])
      );
    }
    const payload = publicResult(action, result);
    payload.via = via;
    return json(payload, result?.ok || payload.pending ? 200 : 422);
  } catch (err) {
    const status = err.status || 500;
    return json(
      {
        ok: false,
        error: err.message || String(err),
        stack: err.stack,
      },
      status
    );
  }
}

async function handleBatch(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const action = body.action || "checkin";
  const list = Array.isArray(body.channels) ? body.channels : [];
  if (!list.length) return json({ ok: false, error: "channels[] is required" }, 400);

  const results = [];
  if (action === "checkin") {
    // 批量核心：worker 直连 + 统一降级分发（整组一次 dispatch）
    const outcomes = await batchCheckinCore(list, env);
    for (const { item, result, via } of outcomes) {
      const pushed = {
        id: item.id,
        name: item.name,
        type: item.type,
        baseUrl: item.baseUrl,
        ...publicResult(action, result),
        via,
        ...usageHelpers.report(item, result),
      };
      results.push(pushed);
    }
  } else {
    for (const raw of list) {
      const channel = normalizeChannel(raw);
      try {
        getAdapter(channel.type);
        const result = await runAction(channel.type, action, channel);
        results.push({
          id: channel.id,
          name: channel.name,
          type: channel.type,
          baseUrl: channel.baseUrl,
          ...publicResult(action, result),
        });
        // 适配器降级刷新出的新 token 写回请求体，供调用方（UI/KV 同步）持久化
        if (result.tokens) {
          results[results.length - 1].tokens = result.tokens;
        }
      } catch (err) {
        results.push({
          id: channel.id,
          name: channel.name,
          type: channel.type,
          baseUrl: channel.baseUrl,
          ok: false,
          action,
          message: err.message || String(err),
        });
      }
    }
  }
  // 签到动作推送 TG 报告（余额/状态查询不打扰）
  if (action === "checkin" && env) {
    await sendTelegram(
      env,
      formatCheckinReport(
        "📋 全部签到报告",
        results.map(({ name, ok, pending, message, result: res, usageInfo, usageStale }) => ({
          name,
          ok,
          pending,
          message,
          lottery: res?.lottery || null,
          ...(usageInfo !== undefined ? { usageInfo, usageStale } : {}),
        }))
      )
    );
  }
  return json({
    ok: results.every((r) => r.ok || r.pending),
    count: results.length,
    results,
  });
}

async function handleKvStatus(env) {
  const bound = kvBound(env);
  let count = null;
  let lastRun = null;
  if (bound) {
    try {
      const channels = await getChannels(env);
      count = channels.length;
      lastRun = await getLastRun(env);
    } catch {
      count = null;
    }
  }
  return json({
    ok: true,
    kvBound: bound,
    channelsKey: "channels",
    channelCount: count,
    lastRun,
  });
}

async function handleKvGetChannels(request, env) {
  try {
    const channels = await getChannels(env);
    const lastRun = await getLastRun(env);
    const execution = new URL(request.url).searchParams.get("execution") === "checkin";
    const snapshot = execution ? await resolveChannelProxies(env, await Promise.all(channels.map(channel => withExecutionContext(channel)))) : channels;
    return json({
      ok: true,
      kvBound: true,
      count: channels.length,
      channels: snapshot,
      lastRun,
    });
  } catch (err) {
    return json(
      {
        ok: false,
        error: err.message || String(err),
        code: err.code || null,
        kvBound: kvBound(env),
      },
      err.status || 500
    );
  }
}

async function handleKvPutChannels(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const list = Array.isArray(body.channels)
    ? body.channels
    : Array.isArray(body)
      ? body
      : null;
  if (!list) {
    return json({ ok: false, error: "channels[] is required" }, 400);
  }

  const channels = list.map((item) => storeChannel(item));
  if (channels.some(channel => channelCheckinTime(channel) === null)) {
    return json({ ok: false, error: "每日签到时间必须为北京时间 HH:mm（00:00–23:59），留空使用默认 08:30" }, 400);
  }

  try {
    const previous = await getChannels(env);
    const now = Date.now();
    for (const [index, channel] of channels.entries()) {
      const old = previous.find(item => item.id && item.id === channel.id);
      // 迁移前打开的面板保存其他渠道时，不能把论坛改回已停用的 API 签到。
      if (old?.type === "12zx" && channel.type === "newapi" && channel.baseUrl === "https://api.12zx.net" &&
          (channel.updatedAt || 0) < old.updatedAt) {
        channels[index] = old;
        continue;
      }
      // 仅合并同一账号更新的签到结果，用户更换账号时不继承旧记录。
      if (sameChannel(old, channel) && old.lastCheckinResult?.at > (channel.lastCheckinResult?.at || 0) &&
          authSnapshot(old.auth) === authSnapshot(channel.auth)) {
        channel.lastCheckinResult = old.lastCheckinResult;
        if (old.lastCheckinAttempt?.at > (channel.lastCheckinAttempt?.at || 0)) channel.lastCheckinAttempt = old.lastCheckinAttempt;
        if (old.lastResult?.at > (channel.lastResult?.at || 0)) channel.lastResult = old.lastResult;
        if (old.quotaInfo?.updatedAt > (channel.quotaInfo?.updatedAt || 0)) channel.quotaInfo = old.quotaInfo;
      }
      if (!channel.updatedAt && (old?.updatedAt || !old)) channel.updatedAt = old?.updatedAt || now;
    }
    await putChannels(env, channels);
    return json({
      ok: true,
      kvBound: true,
      count: channels.length,
      message: `已写入 ${channels.length} 个渠道到 KV`,
    });
  } catch (err) {
    return json(
      {
        ok: false,
        error: err.message || String(err),
        code: err.code || null,
        kvBound: kvBound(env),
      },
      err.status || 500
    );
  }
}

async function handleKvDeleteChannels(env) {
  try {
    await putChannels(env, []);
    return json({ ok: true, kvBound: true, count: 0, message: "已清空 KV 渠道列表" });
  } catch (err) {
    return json(
      {
        ok: false,
        error: err.message || String(err),
        code: err.code || null,
        kvBound: kvBound(env),
      },
      err.status || 500
    );
  }
}

/**
 * 代理池管理（住宅 SOCKS5 出口）。
 *
 * 用途：GHA 机房 IP 拿不到 Turnstile token（Cloudflare 静默不签发挑战），
 * 住宅 IP 可以。浏览器通道带上代理后才能过这类站。
 *
 * GET  /api/proxies        列出（凭证打码）
 * PUT  /api/proxies        整表覆盖写入（body.proxies 支持字符串或对象数组）
 * POST /api/proxies/test   测连通性（body.url 测单条；body.all=true 测全部并回写结果）
 */
async function handleProxiesGet(env) {
  try {
    const proxies = await identifiedProxies(env);
    return json({
      ok: true,
      count: proxies.length,
      // scheme/browserAuth 是给面板显示用的派生字段：SOCKS 的凭证 Chromium 用不了，
      // HTTP(S) 的能用，面板要能一眼看出区别。老数据没存 scheme，这里现算。
      proxies: proxies.map((p) => {
        const parsed = parseProxyUrl(p.url);
        return {
          ...p,
          url: maskProxyUrl(p.url),
          rawUrl: p.url,
          scheme: p.scheme || parsed?.scheme || null,
          browserAuth: parsed ? browserAuthSupported(parsed.scheme) : null,
        };
      }),
    });
  } catch (err) {
    return json({ ok: false, error: err.message || String(err) }, err.status || 500);
  }
}

async function handleProxiesPut(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const list = Array.isArray(body.proxies) ? body.proxies : Array.isArray(body) ? body : null;
  if (!list) return json({ ok: false, error: "proxies[] is required" }, 400);

  const seen = new Set();
  const proxies = [];
  const rejected = [];
  for (const item of list) {
    const norm = normalizeProxy(item);
    if (!norm) {
      rejected.push(typeof item === "string" ? item.slice(0, 60) : JSON.stringify(item).slice(0, 60));
      continue;
    }
    if (seen.has(norm.url)) continue; // 同一代理填两次只留一条
    seen.add(norm.url);
    proxies.push(norm);
  }
  try {
    await putProxies(env, proxies);
    return json({
      ok: true,
      count: proxies.length,
      rejected,
      message: `已保存 ${proxies.length} 个代理${rejected.length ? `，${rejected.length} 条格式不合法已忽略` : ""}`,
    });
  } catch (err) {
    return json({ ok: false, error: err.message || String(err) }, err.status || 500);
  }
}

async function handleProxiesTest(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "请求体必须是对象" }, 400);
  const runner = body.runner || (body.url ? "worker" : "github");
  if (runner === "github") {
    try {
      const urls = body.urls ?? (body.url ? [normalizeProxy(body.url)?.url] : undefined);
      return json(await startProxyTest(env, { urls }), 202);
    } catch (err) {
      return json({ ok: false, error: err.message }, err.status || 500);
    }
  }
  if (runner !== "worker") return json({ ok: false, error: "runner 必须是 github 或 worker" }, 400);
  const requestedAt = Date.now();
  const timeoutMs = Math.min(20000, Math.max(1000, Number(body.timeoutMs) || 12000));

  // 单条测试：不落库，用于「填之前先试一下」
  if (body.url) {
    const r = await testProxy(String(body.url), {
      targetHost: body.targetHost || "api.ipify.org",
      timeoutMs,
    });
    return json({ ok: true, result: { url: maskProxyUrl(String(body.url)), ...r } });
  }

  // 全量测试：并发跑完后把结果写回 KV，面板直接显示每条的状态
  let proxies;
  try {
    proxies = await getProxies(env);
  } catch (err) {
    return json({ ok: false, error: err.message || String(err) }, err.status || 500);
  }
  proxies = proxies.filter((p) => p.enabled !== false);
  if (!proxies.length) return json({ ok: false, error: "没有可检测的启用代理" }, 422);
  if (proxies.length > 100) return json({ ok: false, error: "单次最多检测 100 个代理" }, 422);

  const targetHost = body.targetHost || "api.ipify.org";
  const results = await Promise.all(
    proxies.map(async (p) => {
      const r = await testProxy(p.url, { targetHost, timeoutMs });
      return { entry: p, r };
    })
  );
  const at = Date.now();
  for (const { entry, r } of results) {
    entry.lastCheck = {
      source: "worker",
      requestedAt,
      ok: r.ok,
      ms: r.ms ?? null,
      authUsed: r.authUsed || null,
      browserUsable: r.browserUsable ?? null,
      // 「端口通但 Worker 校验不了证书」要单独记：GHA 侧据此把它当「未测过」而不是
      // 「测失败」排序（见 browser-checkin.py 的 fetch_proxies），否则面板测一遍
      // 反而把真正能用的 https 代理排到最后。
      certUntrusted: r.certUntrusted === true ? true : null,
      error: r.error || null,
      at,
    };
  }
  let persisted = true;
  try {
    const current = await getProxies(env);
    const byUrl = new Map(proxies.map((p) => [p.url, p.lastCheck]));
    for (const p of current) {
      if (byUrl.has(p.url) && (p.lastCheck?.requestedAt ?? p.lastCheck?.at ?? 0) <= requestedAt) p.lastCheck = byUrl.get(p.url);
    }
    await putProxies(env, current);
  } catch {
    persisted = false;
  }
  const okCount = results.filter((x) => x.r.ok).length;
  const usable = results.filter((x) => x.r.ok && x.r.browserUsable).length;
  const certUntrusted = results.filter((x) => x.r.certUntrusted).length;
  return json({
    ok: true,
    source: "worker",
    persisted,
    count: results.length,
    okCount,
    browserUsable: usable,
    certUntrusted,
    message:
      `Worker 握手连通 ${okCount}/${results.length}${persisted ? "" : "（结果保存失败）"}` +
      (okCount ? `，浏览器通道可用 ${usable} 个` : "") +
      // 只有 SOCKS 会出现「连通但浏览器用不了」（Chromium 不支持 SOCKS 认证）；
      // HTTP(S) 的凭证 Chromium 能用，不该被算进这一类。
      (okCount > usable ? `；${okCount - usable} 个连通但需 SOCKS 认证，Chromium 用不了` : "") +
      // 这一类不是失败：Worker 校验不了代理自己的证书而已，浏览器通道通常能用
      (certUntrusted ? `；${certUntrusted} 个证书本地校验不了（浏览器通道可能仍可用）` : ""),
    results: results.map(({ entry, r }) => ({
      url: maskProxyUrl(entry.url),
      ok: r.ok,
      ms: r.ms ?? null,
      scheme: r.scheme || null,
      authUsed: r.authUsed || null,
      browserUsable: r.browserUsable ?? null,
      certUntrusted: r.certUntrusted === true ? true : null,
      error: r.error || null,
    })),
  });
}

async function runScheduled(env, { scheduledTime = null } = {}) {
  if (!kvBound(env)) {
    return { ok: false, message: "CHECKIN_KV not bound" };
  }
  let channels;
  try {
    channels = await getChannels(env);
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
  const schedule = scheduledTime == null ? null : await planChannelSchedule(env, channels, scheduledTime);
  if (schedule) {
    channels = schedule.channels;
    if (!channels.length) return { ok: true, results: [], skipped: 0 };
  }
  if (!channels.length) return { ok: false, message: "KV key `channels` is empty" };

  const results = [];
  let skipped = 0;
  // enabled[i] 与 outcomes[i] 一一对应，跑完后统一处理降级分发与 KV 回写
  const enabled = [];
  for (const item of channels) {
    if (!isChannelEnabled(item)) {
      skipped += 1;
      results.push({
        name: item.name || "channel",
        type: item.type || "",
        baseUrl: item.baseUrl || "",
        ok: true,
        skipped: true,
        message: "未启用，已跳过",
      });
      continue;
    }
    enabled.push(item);
  }

  const normalized = enabled.map(normalizeChannel);
  const workerChannels = normalized.filter(channel => channelRunner(channel) === "worker");
  const workerPlan = await createWorkerCheckinBatches(env, workerChannels, { append: !!schedule });
  const firstBatchChannels = workerPlan.firstBatch;
  const targets = enabled.flatMap(item => {
    const channel = normalizeChannel(item);
    if (channelRunner(channel) !== "worker") return [item];
    const firstBatchChannel = firstBatchChannels.find(candidate => sameChannel(channel, candidate));
    return firstBatchChannel ? [firstBatchChannel] : [];
  });

  const queued = await persistChannelOutcomes(env, workerPlan.pendingOutcomes);
  if (schedule) await schedule.markStarted();
  const budget = ghFallbackAvailable(env) ? createRequestBudget(SCHEDULED_CHANNEL_FETCH_BUDGET) : null;
  const outcomes = await batchCheckinCore(targets, env, { budget });
  const guarded = outcomes.map(outcome => {
    const executionContext = outcome.item?.executionContext;
    if (!executionContext) return outcome;
    return {
      ...outcome,
      execution: executionContext,
      guard: async latest => await initialWorkerBatchCurrent(env, workerPlan) && latest.enabled !== false &&
        channelRunner(latest) === "worker" && await executionContextMatches(latest, executionContext),
    };
  });
  const { accepted, ignored } = await persistChannelOutcomes(env, guarded);
  const queuedResults = queued.accepted.map(({ item, result }) => reportResult(item, result));
  const completedResults = accepted.map(({ item, result, via }) => reportResult(item, result, { via }));
  results.push(...queuedResults, ...completedResults);
  if (enabled.length && !accepted.length && !queued.accepted.length) {
    await finishInitialWorkerBatch(env, workerPlan);
    return { ok: true, results, skipped, ignored: outcomes.length,
      workerBatchStarted: workerPlan.firstBatch.length > 0 };
  }
  const lastRun = await saveRunResult(env, results, { skipped, workerBatches: workerPlan.totalBatches });
  if (!enabled.length && skipped) {
    await finishInitialWorkerBatch(env, workerPlan);
    return { ok: false, message: "全部渠道均未启用", results, skipped, lastRun };
  }

  const reportResults = [
    ...results.filter(result => result.skipped),
    ...completedResults.filter(result => !result.pending || !["gha_api", "gha_browser"].includes(result.via)),
  ];
  const extra = workerPlan.delayedChannels
    ? `后续 ${workerPlan.delayedChannels} 个 Worker 渠道分 ${workerPlan.delayedBatches} 批，每分钟最多执行一批并单独回报`
    : "";
  const title = workerPlan.appended
    ? "📋 定时签到报告 · 已加入 Worker 队列"
    : workerPlan.totalBatches > 1
      ? `📋 定时签到报告 · Worker 第 1/${workerPlan.totalBatches} 批`
      : "📋 定时签到报告";
  const tg = reportResults.length || extra
    ? await sendScheduledTelegram(env, formatCheckinReport(
      title,
      reportResults,
      extra,
    ))
    : null;
  await finishInitialWorkerBatch(env, workerPlan);
  return { ok: true, results, skipped, lastRun, tg, ignored: ignored.length,
    workerBatchStarted: workerPlan.firstBatch.length > 0 };
}

function scheduledFailureReport(message) {
  return formatCheckinReport("⚠️ 定时签到任务异常", [{
    name: "Cloudflare Cron",
    ok: false,
    message: String(message || "签到任务未正常完成"),
  }], "", { showLottery: false });
}

async function sendScheduledTelegram(env, text) {
  let result = await sendTelegram(env, text);
  if (!result.ok && !result.skipped) {
    console.log("Cron Telegram 通知失败，短暂等待后重试:", result.error || result.status);
    await new Promise((resolve) => setTimeout(resolve, 500));
    result = await sendTelegram(env, text);
  }
  if (!result.ok && !result.skipped) console.log("Cron Telegram 重试失败:", result.error || result.status);
  return result;
}

export async function runScheduledCron(env, scheduledTime = null) {
  try {
    const result = await runScheduled(env, { scheduledTime });
    if (!result?.ok) {
      const tg = await sendScheduledTelegram(env, scheduledFailureReport(result?.message));
      return { ...result, tg };
    }
    return result;
  } catch (error) {
    const message = error?.message || String(error);
    console.error("Cron 签到任务异常:", message);
    const tg = await sendScheduledTelegram(env, scheduledFailureReport(message));
    return { ok: false, message, tg };
  }
}

export async function runDeferredRetryCron(env) {
  try {
    const result = await runDeferredRetries(env);
    if (result.results.length) {
      await saveRunResult(env, result.results, { runner: "worker-delayed" });
      await sendScheduledTelegram(env, formatCheckinReport("🔁 延后补试报告", result.results));
    }
    return result;
  } catch {
    // Exception text can contain transport URLs or credentials; keep cron logs bounded.
    console.error("延后补试任务未完成，请检查 KV 与 Worker 状态");
    return { ok: false, results: [], message: "延后补试任务未完成" };
  }
}

export async function runWorkerBatchCron(env, { fetchBudget = SCHEDULED_CHANNEL_FETCH_BUDGET } = {}) {
  try {
    const result = await runNextWorkerCheckinBatch(env, {
      execute: async items => {
        const budget = ghFallbackAvailable(env) ? createRequestBudget(fetchBudget) : null;
        return batchCheckinCore(items, env, { budget });
      },
    });
    if (result.results.length) {
      await saveRunResult(env, result.results, {
        runner: "worker-batch",
        batch: result.sequence,
        totalBatches: result.total,
      });
      await sendScheduledTelegram(env, formatCheckinReport(
        `🔁 Worker 分批签到报告 · 第 ${result.sequence}/${result.total} 批`, result.results,
      ));
    }
    return result;
  } catch {
    console.error("Worker 分批签到任务未完成，请检查 KV 与 Worker 状态");
    return { ok: false, results: [], message: "Worker 分批签到任务未完成" };
  }
}

async function runMinuteCheckinCron(env, scheduledTime) {
  const scheduled = Number.isFinite(scheduledTime) ? await runScheduledCron(env, scheduledTime) : null;
  // Reserve KV/reporting requests when this invocation also enqueues a new time slot.
  if (scheduled && (!scheduled.ok || scheduled.workerBatchStarted)) return scheduled;
  const fetchBudget = scheduled?.results.length ? 16 : SCHEDULED_CHANNEL_FETCH_BUDGET;
  const batch = await runWorkerBatchCron(env, { fetchBudget });
  return { ...batch, ok: batch.ok && scheduled?.ok !== false,
    results: [...(scheduled?.results || []), ...batch.results] };
}

function isDailyCheckinCronMinute(scheduledTime) {
  if (!Number.isFinite(scheduledTime)) return false;
  const scheduledAt = new Date(scheduledTime);
  return scheduledAt.getUTCHours() === 0 && scheduledAt.getUTCMinutes() === 30;
}

/** Run only selected enabled channels, or channels whose latest check-in failed. */
async function runSelectedCheckin(env, { selection = null, failedOnly = false } = {}) {
  if (!kvBound(env)) return { ok: false, message: "CHECKIN_KV 未绑定" };
  let channels;
  try {
    channels = await getChannels(env);
  } catch {
    return { ok: false, message: "读取渠道配置失败" };
  }

  let targets;
  if (failedOnly) {
    const lastRun = await getLastRun(env).catch(() => null);
    const lastByName = new Map((Array.isArray(lastRun?.results) ? lastRun.results : []).map((r) => [r.name, r]));
    targets = channels.filter((channel) => {
      if (!isChannelEnabled(channel)) return false;
      const latest = channel.lastResult ?? lastByName.get(channel.name);
      return latest?.ok === false && !latest?.pending;
    });
    if (!targets.length) return { ok: true, message: "没有最近签到失败的已启用渠道", results: [] };
  } else {
    const matches = channels.filter((channel) => {
      if (!isChannelEnabled(channel) || !selection || typeof selection !== "object") return false;
      if (selection.id && channel.id) return channel.id === selection.id && channel.name === selection.name;
      return channel.name === selection.name && channel.type === selection.type && channel.baseUrl === selection.baseUrl;
    });
    if (matches.length !== 1) return { ok: false, message: "该渠道已不存在、已停用或配置发生变化，请重新选择" };
    targets = matches;
  }

  const outcomes = await batchCheckinCore(targets, env);
  const { accepted } = await persistChannelOutcomes(env, outcomes);
  const results = accepted.map(({ item, result, via }) => reportResult(item, result, { via }));
  if (!results.length) return { ok: true, message: "配置或签到状态已更新，已忽略旧结果", results, ignored: outcomes.length };
  await saveRunResult(env, results, { runner: "telegram-manual" });
  const failed = results.filter((r) => !r.ok && !r.pending).length;
  const pending = results.filter((r) => r.pending).length;
  const title = failedOnly ? "🔁 失败渠道重试报告" : "📌 单渠道签到报告";
  const tg = await sendScheduledTelegram(env, formatCheckinReport(title, results, "", { showLottery: false }));
  return { ok: failed === 0,
    message: failed ? `完成 ${results.length} 个渠道，${failed} 个仍失败${pending ? `，待确认${pending}` : ""}`
      : pending ? `完成 ${results.length} 个渠道，待确认${pending}` : `成功完成 ${results.length} 个渠道`,
    results, tg };
}

async function runFailedCheckins(env) {
  return runSelectedCheckin(env, { failedOnly: true });
}

async function runChannelCheckin(env, selection) {
  return runSelectedCheckin(env, { selection });
}

function channelMatchesTelegramTarget(channel, target) {
  if (typeof target === "string") return !!target && channel.id === target;
  if (!target || typeof target !== "object") return false;
  if (typeof target.id === "string" && target.id) return channel.id === target.id;
  if (channel.id) return false;
  const normalized = normalizeChannel(channel);
  return typeof target.name === "string" && target.name === normalized.name &&
    typeof target.type === "string" && target.type === normalized.type &&
    typeof target.baseUrl === "string" && target.baseUrl.replace(/\/+$/, "") === normalized.baseUrl;
}

async function resolveTelegramChannel(env, target) {
  const channels = await getChannels(env);
  const matches = channels
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item && channelMatchesTelegramTarget(item, target));
  if (matches.length !== 1) return { ok: false, error: "渠道不存在或选择已失效，请重新选择" };
  const { item, index } = matches[0];
  if (!isChannelEnabled(item)) return { ok: false, error: "该渠道已停用" };
  try {
    const channel = normalizeChannel(item);
    return { ok: true, channels, index, original: item, channel, adapter: getAdapter(channel.type) };
  } catch {
    return { ok: false, error: "该渠道类型不可用" };
  }
}

function telegramChannelActions(adapter) {
  const options = [];
  for (const action of ["me", "status"]) {
    if (typeof adapter[action] === "function") options.push({ action, label: action === "me" ? "余额" : "状态" });
  }
  for (const declared of Array.isArray(adapter.actions) ? adapter.actions : []) {
    if (!declared || declared.panelOnly || typeof declared.action !== "string" || typeof adapter[declared.action] !== "function") continue;
    options.push({
      action: declared.action,
      label: String(declared.label || declared.action).slice(0, 32),
      title: String(declared.title || "").slice(0, 120),
      count: !!declared.count,
    });
  }
  if (options.some((option) => option.action === "lottery")) {
    options.push({ action: "lotteryInfo", label: "抽奖状态" });
  }
  return options;
}

function safeTelegramText(value, channel, env) {
  const text = redactText(value, { secrets: collectSecrets(channel.auth, { allValues: true }), replacement: "[已隐藏]" });
  return redactTelegramText(text, env).slice(0, 500);
}

function safeTelegramValue(value, channel, env) {
  return redactValue(value, text => safeTelegramText(text, channel, env));
}

async function persistTelegramActionTokens(env, original, channel, tokens) {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens) || !Object.keys(tokens).length) return;
  const latest = await resolveTelegramChannel(env, original);
  if (!latest.ok || latest.channel.type !== channel.type || latest.channel.baseUrl !== channel.baseUrl) return;
  const updated = applyChannelTokens(latest.original, tokens, { expectedAuth: channel.auth });
  if (JSON.stringify(updated.auth) === JSON.stringify(latest.original.auth || {})) return;
  latest.channels[latest.index] = updated;
  await putChannels(env, latest.channels);
}

async function getTelegramChannelActionOptions(env, target) {
  let resolved;
  try { resolved = await resolveTelegramChannel(env, target); }
  catch { return { ok: false, error: "读取渠道失败" }; }
  if (!resolved.ok) return resolved;
  const { channel, adapter, original } = resolved;
  const last = original.lastResult && typeof original.lastResult === "object" ? original.lastResult : null;
  const action = typeof last?.action === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test(last.action) ? last.action : "";
  return {
    ok: true,
    channel: { id: channel.id || null, name: String(channel.name || "渠道").slice(0, 80), type: channel.type },
    actions: telegramChannelActions(adapter),
    lastResult: last ? {
      action,
      ok: last.ok === true ? true : last.ok === false ? false : null,
      pending: !!last.pending,
      at: Number.isFinite(Number(last.at)) ? Number(last.at) : null,
      summary: safeTelegramText(last.summary || last.message || last.short ||
        (last.pending ? "等待结果" : last.ok === false ? "最近操作失败" : "最近操作成功"), channel, env),
    } : null,
  };
}

async function runTelegramChannelAction(env, target, action, extra = {}) {
  let resolved;
  try { resolved = await resolveTelegramChannel(env, target); }
  catch { return { ok: false, action, message: "读取渠道失败" }; }
  if (!resolved.ok) return { ok: false, action, message: resolved.error };
  const { original, channel, adapter } = resolved;
  const redactionChannel = { auth: { original: { ...channel.auth } } };
  const declared = (Array.isArray(adapter.actions) ? adapter.actions : []).find((item) => item?.action === action);
  const readOnlyLotteryInfo = action === "lotteryInfo" && typeof adapter.lotteryInfo === "function" &&
    (Array.isArray(adapter.actions) ? adapter.actions : []).some((item) => item?.action === "lottery");
  if (declared?.panelOnly || action === "checkin" || !(action === "me" || action === "status" || declared || readOnlyLotteryInfo) || typeof adapter[action] !== "function") {
    return { ok: false, action, message: "该渠道不再支持此操作" };
  }

  try {
    const options = extra && typeof extra === "object" && !Array.isArray(extra) ? extra : { count: extra };
    if (options.requestId != null && (typeof options.requestId !== "string" || !/^[a-f0-9]{32}$/.test(options.requestId))) {
      return { ok: false, action, message: "操作确认已失效，请重新选择" };
    }
    let count = options.count;
    if (declared?.count) {
      const costMode = String(channel.options?.lotteryCost ?? "").trim().toLowerCase();
      const currentMode = ["free", "auto", "all"].includes(costMode) ? costMode : "free";
      const confirmedMode = options.costMode || "free";
      if (confirmedMode !== currentMode) return { ok: false, action, message: "抽奖消耗方式已变化，请重新查看状态并确认" };
      const lotteryInfo = await runAction(channel.type, "lotteryInfo", channel);
      await persistTelegramActionTokens(env, original, channel, lotteryInfo?.tokens);
      redactionChannel.auth.refreshed = lotteryInfo?.tokens;
      if (lotteryInfo?.tokens) channel.auth = applyChannelTokens(channel, lotteryInfo.tokens).auth;
      if (!lotteryInfo?.ok) {
        return { ok: false, action, message: safeTelegramText(lotteryInfo?.message || "读取抽奖状态失败", redactionChannel, env) };
      }
      const maxDraws = Number(lotteryInfo.result?.maxDraws);
      const requested = Number(count);
      if (lotteryInfo.result?.canDraw !== true || !Number.isSafeInteger(requested) || requested < 1 || !Number.isSafeInteger(maxDraws) || maxDraws < 1) {
        return { ok: false, action, message: safeTelegramText(lotteryInfo.message || "当前没有可用抽奖次数", redactionChannel, env), result: safeTelegramValue(lotteryInfo.result, redactionChannel, env) };
      }
      if (lotteryInfo.result?.costMode && lotteryInfo.result.costMode !== confirmedMode) {
        return { ok: false, action, message: "抽奖消耗方式已变化，请重新查看状态并确认" };
      }
      if (requested > maxDraws) {
        return { ok: false, action, message: `当前最多可抽 ${maxDraws} 次，请重新选择`, result: safeTelegramValue(lotteryInfo.result, redactionChannel, env) };
      }
      count = Math.min(requested, 5);
    }

    const result = await runAction(channel.type, action, channel, {
      ...(count == null ? {} : { count }),
      ...(options.requestId == null ? {} : { requestId: options.requestId }),
    });
    await persistTelegramActionTokens(env, original, channel, result?.tokens);
    redactionChannel.auth.returned = result?.tokens;
    if (result?.tokens) channel.auth = applyChannelTokens(channel, result.tokens).auth;
    return {
      ok: !!result?.ok,
      action,
      pending: resultPending(result),
      skipped: !!result?.skipped,
      message: safeTelegramText(result?.message || (result?.ok ? "操作完成" : "操作失败"), redactionChannel, env),
      ...(result?.user ? { user: {
        ...safeTelegramValue(result.user, redactionChannel, env),
        quotaPerUnit: quotaPerUnit(result.user.raw, result.user, CHANNEL_CAPABILITIES[channel.type]?.quotaPerUnit ?? 500000),
      } } : {}),
      ...(result?.status ? { status: safeTelegramValue(result.status, redactionChannel, env) } : {}),
      ...(result?.result ? { result: safeTelegramValue(result.result, redactionChannel, env) } : {}),
    };
  } catch (error) {
    return { ok: false, action, message: safeTelegramText(error?.message || "操作失败", redactionChannel, env) };
  }
}

function cookieSecureFlag(request) {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}

async function handleAuthLogin(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const password = body.password || "";
  if (!authRequired(env)) {
    return json({ ok: true, authRequired: false, message: "未启用访问密码" });
  }
  const ok = await verifyPassword(password, env);
  if (!ok) {
    return json({ ok: false, error: "访问密码错误" }, 401);
  }
  const token = await createSessionToken(env);
  const secure = cookieSecureFlag(request);
  return json(
    {
      ok: true,
      authRequired: true,
      token,
      message: "登录成功",
      cookieName: COOKIE_NAME,
    },
    200,
    { "Set-Cookie": sessionCookieHeader(token, env, { secure }) }
  );
}

function handleAuthLogout(request, env) {
  return json(
    { ok: true, message: "已退出" },
    200,
    { "Set-Cookie": sessionCookieHeader("", env, { clear: true, secure: cookieSecureFlag(request) }) }
  );
}

async function handleAuthStatus(request, env) {
  const required = authRequired(env);
  const authenticated = await isAuthenticated(request, env);
  return json({
    ok: true,
    authRequired: required,
    authenticated: required ? authenticated : true,
  });
}

/** Paths that stay reachable without access password */
function isPublicPath(pathname, method) {
  if (pathname === "/api/auth/status" && method === "GET") return true;
  if (pathname === "/api/auth/login" && method === "POST") return true;
  if (pathname === "/api/auth/logout" && method === "POST") return true;
  if (pathname === "/api/health" && method === "GET") return true;
  if (pathname === "/api/cron/run" && method === "POST") return true;
  if (pathname === "/api/gh/result" && method === "POST") return true;
  if (["/api/keepalive/task", "/api/keepalive/result"].includes(pathname) && method === "POST") return true;
  if (pathname === "/api/proxies/test/task" && method === "GET") return true;
  if (pathname === "/api/proxies/test/result" && method === "POST") return true;
  if (pathname === "/api/tg/webhook" && method === "POST") return true;
  return false;
}

/**
 * 签到通道：每渠道可独立选择
 *   worker      — Worker 出口直连（默认，多数站可用）
 *   gha_api     — GitHub Actions 纯 HTTP（Azure 出口，过「封 CDN IP」站）
 *   gha_browser — GitHub Actions + CloakBrowser 反检测浏览器（过 WAF/CF 挑战站）
 */

/**
 * GitHub Actions 执行端：签到不再从 Worker 出口直连目标站（部分站点封禁
 * Cloudflare CDN IP），改为 Worker 通过 repository_dispatch 触发 GitHub
 * Actions（Azure 出口 IP），Actions 执行完成后把结果回传到 /api/gh/result。
 * payload.runners 指定本次要跑的通道（如 ["gha_api"] 或 ["gha_api","gha_browser"]），
 * 下发渠道名单，Actions 端据此过滤执行。
 */
async function handleGhDispatch(request, env) {
  if (!env.GH_TOKEN || !env.GH_REPO) {
    return json(
      {
        ok: false,
        error:
          "未配置 GitHub 集成。请设置 secrets: GH_TOKEN（需 repo scope 的 PAT）、GH_REPO（owner/repo 格式）",
      },
      400
    );
  }
  // 允许 body 指定本次通道与渠道名单；names 缺省时按通道推全部启用渠道。
  // names 必须原样透传（降级链靠它精确分发单个渠道）——不能按 runner 重新过滤，
  // 否则 worker 渠道的降级请求会被「没有属于该通道的渠道」拒绝或偷换成整组重跑。
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "请求体必须是对象" }, 400);
  if (Object.hasOwn(body, "runners") && (!Array.isArray(body.runners) || !body.runners.length ||
    body.runners.some(runner => !["gha_api", "gha_browser"].includes(runner)))) {
    return json({ ok: false, error: "runners 必须是非空的 Actions 通道数组" }, 400);
  }
  if (Object.hasOwn(body, "names") && (!Array.isArray(body.names) || body.names.some(name => typeof name !== "string" || !name.trim()))) {
    return json({ ok: false, error: "names 必须是渠道名称数组" }, 400);
  }
  const requested = body.runners ? [...new Set(body.runners)] : null;
  const requestedNames = body.names ?? null;

  let channels = [];
  try {
    channels = await getChannels(env);
  } catch (err) {
    return json({ ok: false, error: `读取 KV 失败: ${err.message}` }, 500);
  }
  let names = requestedNames
    ? [...new Set(requestedNames)]
    : channels
        .filter((c) => c.enabled !== false)
        .filter((c) => (requested ? requested.includes(channelRunner(c)) : channelRunner(c) !== "worker"))
        .map((c) => c.name);
  if (!names.length) {
    return json({ ok: false, error: "没有属于所选通道的启用渠道" }, 422);
  }
  const byName = new Map(channels.filter(channel => channel.enabled !== false).map(channel => [channel.name, channel]));
  if (names.some(name => !byName.has(name))) return json({ ok: false, error: "所选渠道已删除或停用，请刷新后重试" }, 422);
  const continuations = [];
  if (Object.hasOwn(body, "continuations")) {
    if (!Array.isArray(body.continuations) || body.continuations.length !== names.length ||
      new Set(body.continuations.map(entry => entry?.name)).size !== names.length ||
      body.continuations.some(entry => !names.includes(entry?.name) || !safeExecutionContext(entry.executionContext))) {
      return json({ ok: false, error: "continuations 必须逐个对应所选渠道及其执行快照" }, 400);
    }
    for (const entry of body.continuations) {
      const channel = byName.get(entry.name);
      if (await executionContextMatches(channel, entry.executionContext)) {
        continuations.push({ name: entry.name, executionContext: safeExecutionContext(entry.executionContext) });
      }
    }
    names = names.filter(name => continuations.some(entry => entry.name === name));
    if (!names.length) return json({ ok: true, dispatched: false, names: [], message: "旧任务已结束或配置已变更，未继续分发浏览器签到" });
  }

  const resp = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "User-Agent": "checkin-hub",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      event_type: "checkin-run",
      client_payload: {
        runners: requested || ["gha_api", "gha_browser"],
        names,
        ...(continuations.length ? { continuations } : {}),
        callbackSecret: crypto.randomUUID(),
        requestedAt: new Date().toISOString(),
      },
    }),
  });
  if (resp.status === 204) {
    return json({
      ok: true,
      dispatched: true,
      names,
      message: `已触发 GitHub Actions（${(requested || ["gha_api", "gha_browser"]).join(" + ")}），渠道 ${names.length} 个：${names.join("、")}`,
    });
  }
  const gBody = await resp.text().catch(() => "");
  return json(
    { ok: false, error: `GitHub API 返回 ${resp.status}`, body: gBody.slice(0, 400) },
    resp.status
  );
}

async function handleGhResult(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  if (!env.CRON_SECRET || body.secret !== env.CRON_SECRET) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const results = Array.isArray(body.results) ? body.results : [];
  if (!results.length) {
    return json({ ok: false, error: "results[] is required" }, 400);
  }
  // 将 Actions 回传的结果合并进 KV 渠道的 lastResult
  let channels = [];
  try {
    channels = await getChannels(env);
  } catch (err) {
    return json({ ok: false, error: `读取 KV 失败: ${err.message}` }, 500);
  }
  const byName = new Map(channels.map(channel => [channel.name, channel]));
  // 只读查询和已签到记录同步不触发新一轮签到、补试或 Telegram 推送。
  if (results.some(r => r?.action === "me" || r?.action === "lizi-sync")) {
    const result = results[0];
    const item = byName.get(result?.name);
    const context = safeExecutionContext(result?.executionContext);
    const sync = result?.action === "lizi-sync";
    if (results.length !== 1 || !context || item?.type !== "sub2api" || !isLizi(item) || item.enabled === false ||
        (result.ok && !Number.isFinite(result.quotaInfo?.balance)) ||
        (sync && (result.ok !== true || !Number.isFinite(result.quotaInfo?.lastReward) || !/^[a-f0-9]{64}$/.test(result.liziProxyId)))) {
      return json({ ok: false, error: "无效的 lizi 查询结果" }, 400);
    }
    const { accepted } = await persistChannelOutcomes(env, [{ item, result, action: sync ? "checkin" : "me",
      source: sync ? "gha" : "余额", crossExit: true,
      execution: await executionResultRecord(item, result),
      guard: latest => latest.lastResult?.execution?.id !== context.id && !(latest.lastResult?.at > context.at) &&
        executionContextMatches(latest, context),
    }]);
    return json({ ok: true, merged: accepted.length });
  }
  const outcomes = [], ordered = [];
  let stale = 0;
  for (const entry of results) {
    const result = withCheckinFailureHint(entry);
    const item = result && typeof result === "object" && !Array.isArray(result) ? byName.get(result.name) : null;
    if (!item) { stale++; continue; }
    if (item.enabled === false || result.type != null && result.type !== item.type || result.baseUrl != null && result.baseUrl !== item.baseUrl ||
        result.channelId != null && result.channelId !== item.id) { stale++; continue; }
    if (result.executionContext != null && !await executionContextMatches(item, result.executionContext)) { stale++; continue; }
    if ((!result.ok || resultPending(result)) && checkinSucceededToday(item)) { stale++; continue; }
    if (result.ok && !result.proxyRoute && item.type === "sub2api" && isLizi(item) && item.lastCheckinResult?.liziProxyId) {
      result.liziProxyId = item.lastCheckinResult.liziProxyId;
    }
    const execution = await executionResultRecord(item, result);
    const retry = await scheduleDeferredRetry(env, item, result);
    const outcome = { item, result: retry ? { ...result, pending: true,
      message: `${result.message || "签到失败"} · ${deferredRetryNote(retry)}` } : result,
      crossExit: true, source: "gha", deferredRetry: retry, execution,
      ...(result.executionContext != null ? { guard: latest => executionContextMatches(latest, result.executionContext) } : {}) };
    outcomes.push(outcome);
    ordered.push(outcome);
  }
  const { accepted, ignored } = await persistChannelOutcomes(env, outcomes);
  const acceptedResults = new Set(accepted.map(outcome => outcome.result));
  const flat = ordered.filter(outcome => acceptedResults.has(outcome.result))
    .map(({ item, result }) => reportResult(item, result, { includeChannel: false }));
  const merged = accepted.length;
  const receipts = accepted.map(({ item }) => {
    const execution = item.lastResult?.execution;
    return { name: item.name, ...(execution ? { executionContext: { id: execution.id, at: execution.at, fingerprint: execution.savedFingerprint } } : {}) };
  });
  if (!flat.length) return json({ ok: true, merged, count: results.length, ignored: results.length, accepted: [] });
  await saveRunResult(env, flat, { runner: "github-actions" });
  await sendTelegram(env, formatCheckinReport("🤖 GitHub Actions 签到报告", flat));
  return json({ ok: true, merged, count: results.length, accepted: receipts, ...(ignored.length + stale ? { ignored: ignored.length + stale } : {}) });
}

/**
 * 仓库 Secrets 管理：通过 GitHub API 写入 Actions Secrets。
 * GitHub 要求 secret 值用仓库公钥加密（libsodium sealed box）。
 * 需要面板登录；GH_TOKEN 需 repo 权限。GET 读取现有名称，PUT 写入。
 */
async function ghRepoPublicKey(env) {
  const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/secrets/public-key`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "User-Agent": "checkin-hub",
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`获取仓库公钥失败: ${res.status} ${data.message || ""}`);
  return { key: data.key, keyId: data.key_id };
}

async function handleGhSecrets(request, env) {
  if (!env.GH_TOKEN || !env.GH_REPO) {
    return json({ ok: false, error: "未配置 GH_TOKEN / GH_REPO" }, 400);
  }
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${env.GH_TOKEN}`,
    "User-Agent": "checkin-hub",
    "Content-Type": "application/json",
  };

  if (request.method === "GET") {
    const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/secrets`, { headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return json({ ok: false, error: `GitHub API ${res.status}`, body: data }, res.status);
    return json({ ok: true, secrets: (data.secrets || []).map((s) => s.name) });
  }

  if (request.method === "PUT") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const { name, value } = body || {};
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(String(name || "")) || !String(value || "")) {
      return json({ ok: false, error: "需要 name（字母数字下划线）和 value" }, 400);
    }
    let pk;
    try {
      pk = await ghRepoPublicKey(env);
    } catch (e) {
      return json({ ok: false, error: e.message }, 502);
    }
    // libsodium sealed box：Worker 无 sodium 依赖，用纯 JS 实现（tweetnacl 方式）
    // 这里选择交给 GitHub 的 secret 加密需要 sodium；为避免引依赖，改用
    // @noble/secrets 不行——GitHub 只接受 sealed box。因此内置一个最小 sealed box。
    let sealed;
    try {
      sealed = sealBox(pk.key, String(value));
    } catch (e) {
      return json({ ok: false, error: `sealBox 加密失败: ${e.message || e}` }, 500);
    }
    const res = await fetch(
      `https://api.github.com/repos/${env.GH_REPO}/actions/secrets/${encodeURIComponent(name)}`,
      { method: "PUT", headers, body: JSON.stringify({ encrypted_value: sealed, key_id: pk.keyId }) }
    );
    if (res.status === 201 || res.status === 204) {
      return json({ ok: true, message: `已写入仓库 Secret ${name}` });
    }
    const t = await res.text().catch(() => "");
    return json({ ok: false, error: `GitHub API ${res.status}`, body: t.slice(0, 300) }, res.status);
  }

  return json({ ok: false, error: "method not allowed" }, 405);
}

/**
 * libsodium crypto_box_seal（GitHub Actions Secrets 要求的加密格式）。
 * sealed = epk(32B) || crypto_box(m, nonce, rpk, esk)；
 * nonce = crypto_generichash_blake2b(epk||rpk, 24)，与 libsodium 一致。
 * 依赖（esm.sh，纯 JS）：tweetnacl + @noble/hashes 的 blake2b。
 */

function sealBox(publicKeyB64, message) {
  const eph = box.keyPair();
  const nonceIn = new Uint8Array(eph.publicKey.length + rpk.length);
  nonceIn.set(eph.publicKey, 0);
  nonceIn.set(rpk, eph.publicKey.length);
  const nonce = blake2b(nonceIn, { dkLen: 24 });
  const sealed = box(util.decodeUTF8(message), nonce, rpk, eph.secretKey);
  const out = new Uint8Array(32 + sealed.length);
  out.set(eph.publicKey, 0);
  out.set(sealed, 32);
  return util.encodeBase64(out);
}

// 命名导出仅供本地单测/脚本复用；Worker 入口仍是 default export
export {
  handleCheckin, handleBatch, runScheduled, runSelectedCheckin, checkinWithFallback, batchCheckinCore,
  getTelegramChannelActionOptions, runTelegramChannelAction,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (pathname === "/api/auth/status" && request.method === "GET") {
      return handleAuthStatus(request, env);
    }
    if (pathname === "/api/auth/login" && request.method === "POST") {
      return handleAuthLogin(request, env);
    }
    if (pathname === "/api/auth/logout" && request.method === "POST") {
      return handleAuthLogout(request, env);
    }

    if (request.method === "GET" && pathname === "/api/health") {
      return json({
        ok: true,
        service: "checkin-hub",
        version: appVersion,
        authRequired: authRequired(env),
        kvBound: kvBound(env),
        adapters: listAdapters().map((a) => a.id),
        time: new Date().toISOString(),
      });
    }

    // 所有管理/诊断接口先鉴权；公开回调在各自 handler 强制校验专用 secret。
    if (authRequired(env) && !isPublicPath(pathname, request.method)) {
      const ok = await isAuthenticated(request, env);
      if (!ok) {
        if (pathname === "/" || pathname === "/index.html") return html(appUiHtml);
        return unauthorized();
      }
    }

    if (pathname === "/api/site-icon" && request.method === "GET") {
      const origin = normalizeSiteOrigin(url.searchParams.get("origin"));
      if (!origin || !kvBound(env)) return new Response(null, { status: 404 });
      try {
        const saved = await getChannels(env);
        if (saved.some(ch => normalizeSiteOrigin(ch.baseUrl) === origin)) {
          return await getSiteIconResponse(origin, env.CHECKIN_KV);
        }
      } catch { /* Never surface channel or network details in an image response. */ }
      return new Response(null, { status: 404 });
    }

    if (pathname === "/api/keepalive/test" && request.method === "POST" || pathname === "/api/keepalive/status" && request.method === "GET") {
      return handleKeepalivePanelRequest(request, env, {
        dispatch: async attempts => {
          if (!env.GH_TOKEN || !env.GH_REPO) throw new Error("GitHub not configured");
          await ghDispatchChannels(env, ["gha_api"], attempts.map(item => item.name), { task: "keepalive", attempts });
        },
      });
    }

    if (["/api/keepalive/task", "/api/keepalive/result"].includes(pathname) && request.method === "POST") {
      return handleKeepaliveRunnerRequest(request, env);
    }

    if (pathname === "/api/tg/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx, {
        checkinAll: () => runScheduled(env),
        retryFailed: () => runFailedCheckins(env),
        checkinChannel: (selection) => runChannelCheckin(env, selection),
        getChannelActionOptions: (target) => getTelegramChannelActionOptions(env, target),
        channelAction: (target, action, extra) => runTelegramChannelAction(env, target, action, extra),
        testProxies: () => startProxyTest(env),
      });
    }

    if ((pathname === "/api/proxies/test/task" && request.method === "GET") ||
        (pathname === "/api/proxies/test/result" && request.method === "POST")) {
      if (!proxyRunnerAuthenticated(request, env)) return unauthorized("runner secret 不正确");
      try {
        if (request.method === "GET") return json(await getProxyTestTask(env, url.searchParams.get("id")));
        let body;
        try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
        const { notify, ...result } = await completeProxyTest(env, body);
        if (notify && !result.duplicate) {
          const report = sendTelegram(env, `🔎 <b>代理检测完成</b>\n${result.job.message}`);
          if (ctx?.waitUntil) ctx.waitUntil(report); else await report;
        }
        return json(result);
      } catch (err) {
        return json({ ok: false, error: err.message }, err.status || 500);
      }
    }

    if (request.method === "POST" && pathname === "/api/cron/run") {
      const secret = request.headers.get("X-Cron-Secret") || url.searchParams.get("secret") || "";
      if (!env.CRON_SECRET || secret !== env.CRON_SECRET) {
        return json({ ok: false, error: "unauthorized" }, 401);
      }
      const result = await runScheduled(env);
      return json(result, result.ok ? 200 : 500);
    }

    // 出站探测（诊断用，需登录）：POST /api/probe {url, headers} -> 状态/类型
    if (request.method === "POST" && pathname === "/api/probe") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const target = String(body.url || "");
      if (!/^https:\/\//.test(target)) return json({ ok: false, error: "url required" }, 400);
      try {
        const r = await fetch(target, {
          method: body.method || "GET",
          headers: body.headers || { Accept: "application/json", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0.0.0 Safari/537.36" },
          body: body.body || undefined,
          redirect: "manual",
        });
        const text = await r.text();
        return json({
          ok: true,
          status: r.status,
          cfMitigated: r.headers.get("cf-mitigated"),
          server: r.headers.get("server"),
          isBlockPage: /sorry, you have been blocked|attention required/i.test(text),
          isChallenge: /just a moment|cf-browser-verification|cdn-cgi\//i.test(text),
          bodyHead: text.slice(0, Number(body.maxLen) || 300),
        });
      } catch (e) {
        return json({ ok: false, error: e.message }, 502);
      }
    }

    // GHA 运行日志（诊断用，需登录）：GET /api/gh/runs -> 最近 runs；GET /api/gh/jobs/:id -> jobs 与结论
    if (pathname === "/api/gh/runs" && request.method === "GET") {
      const r = await fetch(
        `https://api.github.com/repos/${env.GH_REPO}/actions/runs?per_page=3`,
        { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.GH_TOKEN}`, "User-Agent": "checkin-hub" } }
      );
      const d = await r.json().catch(() => ({}));
      return json({ ok: r.ok, runs: (d.workflow_runs || []).map((w) => ({ id: w.id, status: w.status, conclusion: w.conclusion, at: w.created_at })), status: r.status });
    }
    if (pathname.startsWith("/api/gh/jobs/") && request.method === "GET") {
      const runId = pathname.split("/").pop();
      const r = await fetch(
        `https://api.github.com/repos/${env.GH_REPO}/actions/runs/${runId}/jobs?per_page=5`,
        { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.GH_TOKEN}`, "User-Agent": "checkin-hub" } }
      );
      const d = await r.json().catch(() => ({}));
      return json({ ok: r.ok, jobs: (d.jobs || []).map((j) => ({ id: j.id, name: j.name, status: j.status, conclusion: j.conclusion, steps: (j.steps || []).map((st) => ({ name: st.name, conclusion: st.conclusion })) })), status: r.status });
    }

    // GHA job 日志内容（诊断用，需登录）：/api/gh/joblog/:jobId
    if (pathname.startsWith("/api/gh/joblog/") && request.method === "GET") {
      const jobId = pathname.split("/").pop();
      const r = await fetch(
        `https://api.github.com/repos/${env.GH_REPO}/actions/jobs/${jobId}/logs`,
        { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.GH_TOKEN}`, "User-Agent": "checkin-hub" }, redirect: "follow" }
      );
      const text = r.text().catch(() => "");
      return new Response(await text, { status: r.status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    // 仓库 Secrets 管理：GET 列名称 / PUT 写入（需登录）
    if (pathname === "/api/gh/repo-secrets") {
      return handleGhSecrets(request, env);
    }

    // 触发 GitHub Actions 执行签到（需登录）
    if (request.method === "POST" && pathname === "/api/gh/dispatch") {
      return handleGhDispatch(request, env);
    }

    // GitHub Actions 回传签到结果（用 CRON_SECRET 鉴权，公开路径但需口令）
    if (request.method === "POST" && pathname === "/api/gh/result") {
      return handleGhResult(request, env);
    }

    if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return html(appUiHtml);
    }

    if (request.method === "GET" && pathname === "/api/adapters") {
      return json({ ok: true, adapters: listAdapters() });
    }

    if (request.method === "GET" && pathname === "/api/tg/status") {
      const result = await getTelegramStatus(env);
      return json(result, result.ok ? 200 : 400);
    }
    if (request.method === "POST" && pathname === "/api/tg/setup") {
      const result = await setupTelegramWebhook(request, env);
      return json(result, result.ok ? 200 : 400);
    }

    // TG 通知连通性测试（需登录；发送一条测试消息）
    if (request.method === "POST" && pathname === "/api/tg/test") {
      const r = await sendTelegram(env, "✅ <b>Check-in Hub</b> TG 通知配置成功");
      return json(
        { ok: r.ok, skipped: !!r.skipped, detail: r.reason || r.error || r.status || null, error: r.ok ? null : r.reason || r.error || "Telegram 通知发送失败" },
        r.ok ? 200 : 400
      );
    }

    if (request.method === "POST" && pathname === "/api/checkin") {
      return handleCheckin(request, env);
    }

    if (request.method === "POST" && pathname === "/api/batch") {
      return handleBatch(request, env);
    }

    if (pathname === "/api/kv/status" && request.method === "GET") {
      return handleKvStatus(env);
    }
    if (pathname === "/api/kv/channels" && request.method === "GET") {
      return handleKvGetChannels(request, env);
    }
    if (pathname === "/api/kv/channels" && (request.method === "PUT" || request.method === "POST")) {
      return handleKvPutChannels(request, env);
    }
    if (pathname === "/api/kv/channels" && request.method === "DELETE") {
      return handleKvDeleteChannels(env);
    }

    // 代理池（住宅 SOCKS5 出口，供 GHA 浏览器通道过 Turnstile）
    if (pathname === "/api/proxies" && request.method === "GET") {
      return handleProxiesGet(env);
    }
    if (pathname === "/api/proxies" && (request.method === "PUT" || request.method === "POST")) {
      return handleProxiesPut(request, env);
    }
    if (pathname === "/api/proxies/test" && request.method === "POST") {
      return handleProxiesTest(request, env);
    }
    if (pathname === "/api/proxies/test" && request.method === "GET") {
      try {
        return json(await getProxyTestStatus(env, url.searchParams.get("id") || ""));
      } catch (err) {
        return json({ ok: false, error: err.message }, err.status || 500);
      }
    }

    return json({ ok: false, error: "Not Found", path: pathname }, 404);
  },

  async scheduled(event, env, ctx) {
    if (event.cron === WORKER_BATCH_CRON && isDailyCheckinCronMinute(event.scheduledTime)) return;
    const task = event.cron === KEEPALIVE_CRON ? runApiKeepaliveCron(env, {
      dispatch: async attempts => {
        if (!env.GH_TOKEN || !env.GH_REPO) throw new Error("GitHub not configured");
        await ghDispatchChannels(env, ["gha_api"], attempts.map(item => item.name), { task: "keepalive", attempts });
      },
    }) : event.cron === DEFERRED_RETRY_CRON ? runDeferredRetryCron(env)
      : event.cron === WORKER_BATCH_CRON ? runMinuteCheckinCron(env, event.scheduledTime)
        : runScheduledCron(env, event.scheduledTime ?? Date.now());
    ctx.waitUntil(task);
  },
};
