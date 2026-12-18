import { CHANNEL_CAPABILITIES } from "../channel-capabilities.js";
import { withRequestPolicy } from "../request-policy.js";
import { requireChannelTransport } from "../channel-transport.js";
import { applyCheckinTokens, runCheckinWithRetry } from "../checkin-retry.js";
import { withCheckinDiagnostic } from "../checkin-errors.js";
import { usageHelpers, withRecentUsage } from "../usage.js";
import { keepaliveHelpers } from "../keepalive.js";
import { sub2apiAdapter } from "./sub2api.js";
import { newapiAdapter } from "./newapi.js";
import { agentrouterAdapter } from "./agentrouter.js";
import { anyrouterAdapter } from "./anyrouter.js";
import { nodeseekAdapter } from "./nodeseek.js";
import { linuxsbAdapter } from "./linuxsb.js";
import { nodelocAdapter } from "./nodeloc.js";
import { forum12zxAdapter } from "./12zx.js";
import { onyxaxisAdapter } from "./onyxaxis.js";
import { jarvisAdapter, isJarvisHost } from "./jarvis.js";
import { oneimgAdapter } from "./oneimg.js";
import { ninekAdapter } from "./ninek.js";
import { recordedHttpAdapter } from "./recordedhttp.js";

export const adapters = {
  sub2api: sub2apiAdapter,
  newapi: newapiAdapter,
  agentrouter: agentrouterAdapter,
  anyrouter: anyrouterAdapter,
  // 社区论坛（Cookie 鉴权）
  nodeseek: nodeseekAdapter, // POST /api/attendance?random=true
  linuxsb: linuxsbAdapter, // 打开页面即自动签到；另有「抽称号」动作
  nodeloc: nodelocAdapter, // Discourse + discourse-checkin：POST /checkin
  "12zx": forum12zxAdapter,
  onyxaxis: onyxaxisAdapter, // Obsidian Arc（Axis AI）：会话 Cookie 或账密登录
  oneimg: oneimgAdapter, // OneImg / 玩图：独立门户 Bearer 会话 + 人民币签到余额
  ninek: ninekAdapter,
  recordedhttp: recordedHttpAdapter,
};

export function listAdapters() {
  return Object.values(adapters).map((a) => ({
    id: a.id,
    name: a.name,
    description: a.description,
    capabilities: CHANNEL_CAPABILITIES[a.id] || {},
    fields: [...a.fields,
      ...(usageHelpers.supports(a.id) ? [{
        key: "options.trackUsage", type: "checkbox",
        label: "最近调用统计（签到时同步并汇报；默认关闭）",
      }] : []),
      ...(keepaliveHelpers.supports(a.id) ? [
        { key: "auth.keepaliveToken", type: "password", label: "保活专用模型 API Key（sk-…；建议设置预算上限）" },
        { key: "options.keepaliveModel", label: "保活模型", placeholder: "例如 gpt-4o-mini" },
        { key: "options.keepaliveProtocol", type: "select", label: "保活接口协议", options: [
          { value: "", label: "自动（站点明确停用 Chat 时切换 Responses）" },
          { value: "chat", label: "Chat Completions（/v1/chat/completions）" },
          { value: "responses", label: "Responses（/v1/responses）" },
        ] },
        { key: "options.keepaliveReasoningEffort", type: "select", label: "保活思考强度（需模型支持；开启时请设置输出 Token 上限）", options: [
          { value: "", label: "默认（不发送参数，使用模型默认值）" },
          { value: "none", label: "关闭（none）" },
          { value: "minimal", label: "最少（minimal）" },
          { value: "low", label: "低（low）" },
          { value: "medium", label: "中（medium）" },
          { value: "high", label: "高（high）" },
          { value: "xhigh", label: "极高（xhigh）" },
          { value: "max", label: "最大（max）" },
        ] },
        { key: "options.keepaliveMaxOutputTokens", type: "number", min: 16, max: 32768, step: 1,
          label: "保活输出 Token 上限（含思考；留空 Chat 8 / Responses 16）", placeholder: "16–32768；开启思考时建议先填 1024，可能增加费用" },
        { key: "options.keepaliveIdleHours", type: "number", min: 0.001, step: "any", label: "空闲多久后保活（小时，必填；支持小数）", placeholder: "填写所需小时数" },
        { key: "options.keepaliveMessage", type: "textarea", label: "保活输入消息（最多 2000 字，每次调用都会发送）", placeholder: "请输入保活消息" },
        { key: "options.apiKeepalive", type: "checkbox", label: "启用自动 API 保活（调用会产生模型费用）" },
      ] : []),
      { key: "options.proxyUrl", type: "password", label: "固定代理（所有渠道通用；填写后强制 Actions 执行，失败不直连、不轮换）", placeholder: "http(s)://user:pass@host:port 或 socks5://proxy:port" },
      { key: "options.retryCount", type: "number", min: 0, max: 5, step: 1, label: "失败重试次数（0–5；Worker 默认 0，Actions 默认 2）", placeholder: "留空使用渠道默认值；0 表示不重试" },
      { key: "options.apiOnly", type: "checkbox", label: "HTTP API only（gha_api 失败不自动转浏览器通道）" }],
    // 适配器自报的额外动作（目前只有 linux.sb 的「抽称号」）：面板按它在卡片上
    // 渲染按钮，src/ui.html 的 actionLabel / extraButtons 据此工作。
    actions: a.actions || [],
  }));
}

export function getAdapter(type) {
  const a = adapters[type];
  if (!a) {
    const err = new Error(`未知渠道类型: ${type}`);
    err.status = 400;
    throw err;
  }
  return a;
}

/**
 * 执行适配器动作。
 *
 * extra 是本次动作的附加参数（目前只有抽奖的 { count }）：适配器按需读，
 * 不读的适配器忽略即可 —— 这样加参数不用改每个适配器的签名。
 */
export async function runAction(type, action, channel, extra = {}, retryOptions = {}) {
  const jarvisAction = ["checkin", "status", "me", "login"].includes(action);
  const adapter = type === "sub2api" && jarvisAction && isJarvisHost(channel?.baseUrl) ? jarvisAdapter : getAdapter(type);
  requireChannelTransport(channel);
  channel = withRequestPolicy(channel);
  if (action === "afterCheckin" || typeof adapter[action] !== "function") {
    const err = new Error(`渠道 ${type} 不支持动作 ${action}`);
    err.status = 400;
    throw err;
  }
  let result = action === "checkin"
    ? await runCheckinWithRetry(adapter, channel, extra, retryOptions)
    : withCheckinDiagnostic(await adapter[action](channel, extra), action);
  // Enrichment is outside the retry loop, including success recovered by a status query.
  if (action === "checkin" && result?.ok === true && !result.pending && !result.degraded &&
      typeof adapter.afterCheckin === "function") {
    try { result = await adapter.afterCheckin(applyCheckinTokens(channel, result.tokens), result, extra); }
    catch { /* An optional after-success action must never fail or repeat a check-in. */ }
  }
  return action === "usage" || type === "sub2api" && jarvisAction && isJarvisHost(channel?.baseUrl)
    ? result : withRecentUsage(adapter, channel, result, action);
}
