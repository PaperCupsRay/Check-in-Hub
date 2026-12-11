import { applyChannelTokens } from "./channel-credentials.js";
import { channelFetch } from "./channel-transport.js";
import { usageHelpers } from "./usage.js";
import { collectSecrets, redactText } from "./redaction.js";
import { readKeepaliveModelResponse, normalizeKeepaliveErrorResponse, keepaliveNetworkDiagnostic } from "./keepalive-diagnostics.js";

export const KEEPALIVE_CRON = "*/5 * * * *";
export const KEEPALIVE_RETRY_MS = 5 * 60_000;
export const KEEPALIVE_PENDING_MS = 30 * 60_000;
export const KEEPALIVE_REQUEST_COOLDOWN_MS = 60 * 60_000;
export const KEEPALIVE_MODEL_TIMEOUT_MS = 10 * 60_000;
const PROTOCOLS = ["chat", "responses"];

/** Self-contained settings validation and status labels, also embedded in the panel. */
export function createKeepaliveHelpers() {
  return {
    supports(type) { return type === "newapi" || type === "sub2api"; },
    enabled(channel) {
      const value = channel?.options?.apiKeepalive;
      return this.supports(channel?.type) && (value === true || ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase()));
    },
    configError(channel, { manual = false } = {}) {
      if (!this.supports(channel?.type)) return "unsupported";
      if (!manual && !this.enabled(channel)) return "disabled";
      if (!String(channel.auth?.keepaliveToken || "").trim()) return "missing_api_key";
      const model = String(channel.options?.keepaliveModel || "").trim();
      if (!model || model.length > 128) return "invalid_model";
      if (!["auto", "chat", "responses"].includes(channel.options?.keepaliveProtocol || "auto")) return "invalid_protocol";
      if (!["", "none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(channel.options?.keepaliveReasoningEffort ?? "")) return "invalid_reasoning_effort";
      const budget = channel.options?.keepaliveMaxOutputTokens;
      if (budget != null && budget !== "" &&
          (!(typeof budget === "number" || typeof budget === "string" && /^\d+$/.test(budget.trim())) ||
           !Number.isInteger(Number(budget)) || Number(budget) < 16 || Number(budget) > 32768)) return "invalid_output_tokens";
      const hours = Number(channel.options?.keepaliveIdleHours);
      if (!manual && (!Number.isFinite(hours) || hours <= 0 || Math.round(hours * 3600000) < 1 || !Number.isSafeInteger(Math.round(hours * 3600000)))) return "invalid_idle_hours";
      const message = String(channel.options?.keepaliveMessage || "").trim();
      if (!message || message.length > 2000) return "invalid_message";
      try {
        const url = new URL(channel.baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "invalid_base_url";
      } catch { return "invalid_base_url"; }
      return "";
    },
    errorDetails(info) {
      if (info?.status !== "failed" || !info.errorResponse) return "";
      const error = info.errorResponse;
      return [error.source === "network" ? "网络异常（未收到完整 HTTP 响应）" : `HTTP ${info.httpStatus || "未知"}${error.statusText ? ` ${error.statusText}` : ""}`,
        ...[["contentType", "Content-Type"], ["requestId", "Request-ID"], ["cfRay", "CF-Ray"], ["server", "Server"]]
          .filter(([key]) => error[key]).map(([key, label]) => `${label}: ${error[key]}`),
        "", error.body || (error.bodyReadError ? "（响应正文未能读取）" : "（响应正文为空）"),
        ...(error.truncated ? ["", "（正文超过显示上限，已截断）"] : []),
        ...(error.bodyReadError ? ["", "（响应正文读取中断，以上为已收到内容）"] : [])].join("\n");
    },
    describe(channel) {
      const manual = channel.keepaliveInfo?.manual === true;
      if (!this.enabled(channel) && !manual) return "";
      const labels = { missing_api_key: "缺少模型 API Key", invalid_model: "请填写有效模型名", invalid_protocol: "请选择有效的保活接口协议",
        invalid_reasoning_effort: "请选择有效的思考强度", invalid_output_tokens: "输出 Token 上限须为 16–32768 的整数",
        invalid_idle_hours: "请填写大于 0 的空闲小时数", invalid_message: "请填写保活消息（最多 2000 字）",
        invalid_base_url: "站点地址无效", usage_query_failed: "调用记录查询失败",
        usage_endpoint_unsupported: "调用记录接口不可用", request_failed: "调用失败，请检查接口协议、模型和 Key", dispatch_failed: "Actions 分发失败" };
      const error = this.configError(channel, { manual });
      if (error) return `保活配置不完整：${labels[error] || error}`;
      const info = channel.keepaliveInfo;
      if (!info || info.status === "idle") return "保活已开启 · 等待空闲时段";
      if (info.status === "pending") return "保活任务已提交 · 等待结果";
      if (info.status === "succeeded") return `${manual ? "上次测试保活成功" : "上次保活"}：${new Date(info.lastSuccessAt).toLocaleString("zh-CN")}${info.apiProtocol === "responses" ? "（Responses）" : ""}`;
      const fallback = info.httpStatus >= 500 ? "站点或模型上游网关异常；执行结果不确定，请先查调用后再试"
        : info.httpStatus === 429 ? "站点限流，请稍后再试" : labels[info.reason] || "执行失败，请稍后再试";
      return `${manual ? "测试保活失败" : "保活暂不可用"}：${info.errorMessage || fallback}${info.httpStatus ? `（HTTP ${info.httpStatus}）` : ""}`;
    },
  };
}
export const keepaliveHelpers = createKeepaliveHelpers();
export function keepaliveSettings(channel, { manual = false } = {}) {
  const reason = keepaliveHelpers.configError(channel, { manual });
  const hours = Number(channel.options?.keepaliveIdleHours), idleMs = Math.round(hours * 3600000);
  return reason ? { ok: false, reason } : { ok: true,
    apiKey: String(channel.auth.keepaliveToken).trim(), model: String(channel.options.keepaliveModel).trim(),
    message: String(channel.options.keepaliveMessage).trim(), protocol: channel.options.keepaliveProtocol || "auto",
    reasoningEffort: channel.options.keepaliveReasoningEffort || "",
    maxOutputTokens: channel.options.keepaliveMaxOutputTokens == null || channel.options.keepaliveMaxOutputTokens === "" ? null : Number(channel.options.keepaliveMaxOutputTokens),
    idleMs: Number.isSafeInteger(idleMs) && idleMs > 0 ? idleMs : KEEPALIVE_REQUEST_COOLDOWN_MS };
}
const timestamp = (value, max = Date.now() + 60000) =>
  Number.isSafeInteger(value) && value > 0 && value <= max ? value : null;
const REASONS = new Set(["missing_api_key", "invalid_model", "invalid_protocol", "invalid_reasoning_effort", "invalid_output_tokens",
  "invalid_idle_hours", "invalid_message", "invalid_base_url", "usage_query_failed", "usage_endpoint_unsupported", "request_failed", "dispatch_failed"]);

/** Only structured error text is exposed; prompts, credentials and provider output are never persisted. */
export function safeKeepaliveError(value, channel = {}) {
  if (typeof value !== "string") return "";
  const secrets = [...collectSecrets(channel.auth), ...collectSecrets({ proxy: channel.options?.proxyUrl }, { allValues: true }),
    String(channel.options?.keepaliveMessage || "").trim()].filter(Boolean);
  return redactText(value, { secrets, stripUrls: true, stripEmails: true, stripHtml: true, assignments: true,
    collapseWhitespace: true, maxLength: 240 }).replace(/\b(?:sk|pat)[-_][A-Za-z0-9_-]{8,}\b/g, "[redacted]");
}
export function keepaliveFailure(now, reason, { usageInfo, tokens, httpStatus, modelRequested = false, apiProtocol, errorMessage, errorResponse } = {}) {
  const cooldown = reason.startsWith("invalid_") || reason === "missing_api_key" ? 6 * 3600000
    : modelRequested ? KEEPALIVE_REQUEST_COOLDOWN_MS : KEEPALIVE_RETRY_MS;
  return { ok: false, ...(usageInfo ? { usageInfo } : {}), ...(tokens ? { tokens } : {}), keepaliveInfo: {
    status: "failed", reason, lastAttemptAt: now, nextAt: now + cooldown,
    ...(PROTOCOLS.includes(apiProtocol) ? { apiProtocol } : {}), ...(errorMessage ? { errorMessage } : {}),
    ...(errorResponse ? { errorResponse } : {}),
    ...(Number.isInteger(httpStatus) ? { httpStatus } : {}) } };
}

function modelEndpoint(channel, protocol) {
  const endpoint = new URL(channel.baseUrl), prefix = endpoint.pathname.replace(/\/+$/, "");
  endpoint.pathname = `${prefix.endsWith("/v1") ? prefix : `${prefix}/v1`}/${protocol === "responses" ? "responses" : "chat/completions"}`;
  endpoint.search = endpoint.hash = "";
  return endpoint.toString();
}
function modelSucceeded(payload, protocol) {
  if (payload?.error) return false;
  if (protocol === "chat") return !!payload?.choices?.[0]?.message && typeof payload.choices[0].finish_reason === "string";
  return payload?.object === "response" && typeof payload.id === "string" && !!payload.id && Array.isArray(payload.output) &&
    (payload.status === "completed" || payload.status === "incomplete" && payload.incomplete_details?.reason === "max_output_tokens");
}

/** Automatic calls require fresh logs; an explicit manual test validates the model API directly. */
export async function runKeepaliveAttempt(channel, { queryUsage, request = channelFetch, now = Date.now(), clock = Date.now, manual = false } = {}) {
  const settings = keepaliveSettings(channel, { manual });
  if (!settings.ok) return keepaliveFailure(now, settings.reason);
  let usageInfo = channel.usageInfo, tokens;
  if (!manual) {
    let usage;
    try { usage = await queryUsage(channel); }
    catch { return keepaliveFailure(now, "usage_query_failed"); }
    const incoming = usageHelpers.merge(null, usage?.usageInfo, now);
    usageInfo = usageHelpers.merge(channel.usageInfo, incoming, now);
    tokens = usage?.tokens;
    if (!usage?.ok || !incoming || !["ready", "empty"].includes(incoming.status) ||
        incoming.status === "ready" && !timestamp(incoming.lastUsedAt, now + 60000)) {
      return keepaliveFailure(now, incoming?.status === "unsupported" ? "usage_endpoint_unsupported" : "usage_query_failed",
        { usageInfo, tokens, httpStatus: usage?.httpStatus });
    }
    const idleSinceAt = Math.max(timestamp(usageInfo.lastUsedAt, now + 60000) || 0,
      timestamp(channel.keepaliveInfo?.lastSuccessAt, now + 60000) || 0,
      timestamp(channel.keepaliveInfo?.idleSinceAt, now + 60000) || 0) || now;
    if (now - idleSinceAt < settings.idleMs) {
      return { ok: true, skipped: true, usageInfo, ...(tokens ? { tokens } : {}),
        keepaliveInfo: { status: "idle", lastAttemptAt: now, idleSinceAt, nextAt: idleSinceAt + settings.idleMs } };
    }
  }
  const active = applyChannelTokens(channel, tokens || {});
  let protocol = settings.protocol === "auto" ? channel.keepaliveInfo?.apiProtocol === "responses" ? "responses" : "chat" : settings.protocol;
  const signal = AbortSignal.timeout(KEEPALIVE_MODEL_TIMEOUT_MS);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = protocol === "responses"
        ? { model: settings.model, input: [{ role: "user", content: [{ type: "input_text", text: settings.message }] }],
          max_output_tokens: settings.maxOutputTokens ?? 16, stream: true, store: false,
          ...(settings.reasoningEffort ? { reasoning: { effort: settings.reasoningEffort } } : {}) }
        : { model: settings.model, messages: [{ role: "user", content: settings.message }], stream: false,
          ...(settings.reasoningEffort || settings.maxOutputTokens !== null
            ? { max_completion_tokens: settings.maxOutputTokens ?? 8 } : { max_tokens: 8 }),
          ...(settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}) };
      const response = await request(active, modelEndpoint(channel, protocol), { method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${settings.apiKey}` },
        body: JSON.stringify(body), redirect: "manual", signal });
      const { payload, errorResponse, streamFailure } = await readKeepaliveModelResponse(response, active, { responsesStream: protocol === "responses", signal });
      // This code explicitly rejects the route before inference. Other failures never cause another call.
      if (attempt === 0 && settings.protocol === "auto" && protocol === "chat" && response.status === 400 &&
          payload?.error?.code === "chat_completions_disabled") {
        protocol = "responses";
        continue;
      }
      if (!response.ok || !modelSucceeded(payload, protocol)) {
        const detail = [payload?.error?.message, payload?.message, payload?.detail, payload?.error?.code, payload?.error]
          .find(value => typeof value === "string" && value.trim());
        return keepaliveFailure(now, "request_failed", { usageInfo, tokens, httpStatus: response.status, modelRequested: true,
          apiProtocol: protocol, errorResponse, errorMessage: safeKeepaliveError(detail, channel) || (response.status >= 500
            ? "站点或模型上游网关异常；执行结果不确定，请先查调用后再试" : streamFailure
              ? "已收到 HTTP 响应，但模型流未正常完成；执行结果不确定，请先查调用再试" : response.ok ? "接口未返回有效的模型完成结果" : "") });
      }
      const completedAt = Math.max(now, clock());
      return { ok: true, skipped: false, usageInfo: { status: "ready", lastUsedAt: completedAt, checkedAt: completedAt },
        ...(tokens ? { tokens } : {}), keepaliveInfo: { status: "succeeded", apiProtocol: protocol, lastAttemptAt: completedAt,
          lastSuccessAt: completedAt, idleSinceAt: completedAt, nextAt: completedAt + settings.idleMs } };
    }
  } catch (error) { return keepaliveFailure(now, "request_failed", { usageInfo, tokens, modelRequested: true, apiProtocol: protocol,
    errorMessage: "请求网络失败或超时，执行结果不确定；请先查调用，再决定是否重新测试", errorResponse: keepaliveNetworkDiagnostic(error, active) }); }
}

export function normalizeKeepaliveInfo(value, now = Date.now(), channel = {}) {
  if (!value || !["idle", "pending", "succeeded", "failed"].includes(value.status)) return null;
  const lastAttemptAt = timestamp(value.lastAttemptAt, now + 60000), nextAt = timestamp(value.nextAt, Number.MAX_SAFE_INTEGER);
  if (!lastAttemptAt || !nextAt) return null;
  const idleSinceAt = timestamp(value.idleSinceAt, now + 60000), lastSuccessAt = timestamp(value.lastSuccessAt, now + 60000);
  const errorMessage = value.status === "failed" ? safeKeepaliveError(value.errorMessage, channel) : "";
  const errorResponse = value.status === "failed" ? normalizeKeepaliveErrorResponse(value.errorResponse, channel) : null;
  return { status: value.status, lastAttemptAt, nextAt, ...(REASONS.has(value.reason) ? { reason: value.reason } : {}),
    ...(errorMessage ? { errorMessage } : {}), ...(PROTOCOLS.includes(value.apiProtocol) ? { apiProtocol: value.apiProtocol } : {}),
    ...(errorResponse ? { errorResponse } : {}),
    ...(value.manual === true ? { manual: true } : {}),
    ...(idleSinceAt ? { idleSinceAt } : {}), ...(lastSuccessAt ? { lastSuccessAt } : {}),
    ...(value.status === "pending" && /^[a-f\d-]{36}$/i.test(value.attemptId || "") ? { attemptId: value.attemptId } : {}),
    ...(Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? { httpStatus: value.httpStatus } : {}) };
}
