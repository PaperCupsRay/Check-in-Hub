import { collectSecrets, redactText } from "./redaction.js";
export { readHttpResponse as readCheckinResponse } from "./http-response.js";
/** Shared failure contract. Adapters decide business success and when auth repair is exhausted. */
const RETRYABLE_CODES = new Set([
  "WAF_CHALLENGE", "RATE_LIMITED", "UPSTREAM_ERROR", "UNEXPECTED_RESPONSE", "LOGIN_REJECTED", "NETWORK_ERROR",
]);
const CODES = new Set([...RETRYABLE_CODES, "AUTH_REJECTED", "BUSINESS_REJECTED", "ENDPOINT_NOT_FOUND", "WORKER_BUDGET_EXCEEDED", "EXECUTION_ERROR"]);
const STAGES = ["login", "session", "refresh", "checkin", "status", "me"];
const JSON_FIELDS = ["success", "data", "message", "msg", "error", "code", "detail", "reason"];

/** Only bounded metadata may cross callbacks, logs and persisted diagnostics. */
export function safeCheckinDiagnostic(value) {
  if (!value || typeof value !== "object" || !CODES.has(value.code)) return null;
  return {
    code: value.code,
    stage: STAGES.includes(value.stage) ? value.stage : "unknown",
    httpStatus: Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null,
    contentType: ["application/json", "text/json", "text/html", "text/plain"].includes(value.contentType) ? value.contentType : "unknown",
    responseKind: ["json", "html", "text", "empty"].includes(value.responseKind) ? value.responseKind : "unknown",
    provider: ["cloudflare", "aliyun-acw"].includes(value.provider) ? value.provider : null,
    ...(value.code === "WAF_CHALLENGE" && value.verification === "turnstile" ? { verification: "turnstile" } : {}),
    jsonFields: Array.isArray(value.jsonFields) ? [...new Set(value.jsonFields.filter(key => JSON_FIELDS.includes(key)))] : [],
  };
}

/** Presentation only: never infer verification from a site setting, HTTP 403, or a previous attempt. */
export function turnstileNotice(result, message = result?.message || result?.summary) {
  if (result?.ok !== false || result.pending || result.degraded) return "";
  const text = String(message || "").split("｜ 各出口：", 1)[0];
  const diagnostic = result.diagnostic;
  if (diagnostic?.code && !["WAF_CHALLENGE", "NETWORK_ERROR"].includes(diagnostic.code)) return "";
  if (diagnostic?.verification !== "turnstile" && !/turnstile/i.test(text)) return "";
  if (!diagnostic?.verification && /turnstile_check\b|登录.{0,10}turnstile|turnstile.{0,10}(?:登录|disabled|not required)|无需.{0,10}turnstile/i.test(text) && !/签到接口明确要求/.test(text)) return "";
  if (/签到接口明确要求 Turnstile/.test(text)) return "签到接口要求 Turnstile，请在站点手动签到";
  if (/验证脚本.*加载失败|(?:script|widget) (?:load failed|failed to load)/i.test(text)) return "Turnstile 验证脚本加载失败";
  if (/等待验证组件加载超时|未能确认验证组件|组件未就绪/.test(text)) return "未能确认 Turnstile 验证组件是否就绪";
  if (/等待验证完成超时/.test(text)) return "已检测到 Turnstile 组件，但验证未完成";
  if (/验证失败|校验失败|verification[_ -]failed/i.test(text)) return "Turnstile 验证未通过";
  return "需要在站点完成 Turnstile 验证";
}

/** Also embedded in the panel so older browser reports can be explained without rewriting KV. */
export function checkinFailureHint(result, message = result?.message) {
  if (!result || result.ok || result.pending || result.degraded) return "";
  const code = result.diagnostic?.code;
  if (code && code !== "UPSTREAM_ERROR" && code !== "NETWORK_ERROR") return "";
  // Browser reports append prior attempts. Diagnose the final outcome, not a previous exit.
  const text = String(message || "").split("｜ 各出口：", 1)[0];
  if (!code && /turnstile|captcha|人机验证|验证组件|验证脚本|just a moment|cf[-_]chl|挑战页|job 时间预算|分发请求/i.test(text)) return "";
  const status = result.diagnostic?.httpStatus ?? result.httpStatus ?? Number(/\bHTTP\s*[:：]?\s*(\d{3})\b/i.exec(text)?.[1]);
  if (status >= 500 && status < 600) {
    if (/USER NOT FOUND|会话已失效|账号已停用|余额不足|资格不足/i.test(text)) return "";
    const reason = {
      521: "源站拒绝连接，可能已停机", 522: "连接源站超时", 523: "无法连接源站",
      524: "源站响应超时", 525: "与源站的 TLS 握手失败", 526: "源站 TLS 证书无效",
    }[status] || "源站或网关可能暂时不可用";
    return `${reason}，请稍后重试`;
  }
  if (/connection[_ ]refused|ECONNREFUSED|拒绝连接/i.test(text)) return "连接被拒绝，源站或网络可能不可用，请稍后重试";
  if (code === "NETWORK_ERROR" || /Page\.goto: Timeout|ERR_(?:NAME_NOT_RESOLVED|CONNECTION_(?:RESET|TIMED_OUT))|NS_ERROR_(?:UNKNOWN_HOST|NET_TIMEOUT)|ETIMEDOUT|ECONNRESET|ENOTFOUND|fetch failed|请求超时|网络超时/i.test(text)) {
    return "源站或网络可能暂时不可用，请稍后重试";
  }
  return "";
}

export function withCheckinFailureHint(result) {
  const hint = checkinFailureHint(result);
  if (!hint || String(result.message).includes(hint)) return result;
  return { ...result, message: `${hint} · ${result.message || result.error || "签到失败"}` };
}

/** Call only on a failed operation, after the adapter's own credential recovery. */
export function classifyCheckinFailure(res, channel, { stage = "checkin", deferRetry = false, preferDetail = false } = {}) {
  const data = res?.data || {};
  let detail = [data.message, data.msg, data.error?.message, data.error, data.detail, data.reason]
    .find(value => typeof value === "string" && value.trim()) || "";
  if (typeof data.reason === "string" && data.reason && !detail.includes(data.reason)) detail += `（${data.reason}）`;
  const body = typeof data.raw === "string" ? data.raw : "";
  const challenge = `${body} ${detail} ${typeof data.code === "string" ? data.code : ""}`;
  const cfChallenge = res?.headers?.get?.("cf-mitigated") === "challenge" ||
    /cf[-_]chl|cf-browser-verification|just a moment|cdn-cgi\/challenge|challenge-platform|enable javascript and cookies|\berror\s+code:\s*1003\b/i.test(challenge);
  const provider = cfChallenge || /cloudflare/i.test(challenge) ? "cloudflare"
    : /acw_sc__v2|acw_tc|aliyun.*waf/i.test(challenge) ? "aliyun-acw" : null;
  const status = res?.status ?? null;
  const businessCode = String(data.code ?? "");
  const responseKind = res?.responseKind || (body ? (/^\s*</.test(body) ? "html" : "text") : res?.data != null ? "json" : "unknown");
  const authStage = ["login", "session", "refresh"].includes(stage);
  let code = stage === "login" ? "LOGIN_REJECTED" : "BUSINESS_REJECTED";
  if (/too many subrequests|subrequests by single worker invocation|Worker 子请求预算已用尽/i.test(detail)) code = "WORKER_BUDGET_EXCEEDED";
  else if (res?.executionError) code = "EXECUTION_ERROR";
  else if (res?.networkError) code = "NETWORK_ERROR";
  else if (cfChallenge || provider === "aliyun-acw" || (provider && status < 500) || /captcha|turnstile|人机验证|人机校验|waf.*challenge/i.test(challenge)) code = "WAF_CHALLENGE";
  else if (status >= 500) code = "UPSTREAM_ERROR";
  else if (status === 429 || /^(?:429|RATE_LIMITED|TOO_MANY_REQUESTS)$/i.test(businessCode) || /too many|rate.?limit|频繁|限流|稍后再试/i.test(detail)) code = "RATE_LIMITED";
  else if (status === 404) code = "ENDPOINT_NOT_FOUND";
  else if (status === 401 || /^(?:401|(?:AUTH_)?(?:UNAUTHORIZED|SESSION_REVOKED|SESSION_EXPIRED|TOKEN_EXPIRED|INVALID_TOKEN|INVALID_CREDENTIALS|INVALID_PASSWORD)|PASSWORD_(?:ERROR|INCORRECT)|ACCOUNT_(?:DISABLED|BANNED|NOT_FOUND)|USER_(?:DISABLED|NOT_FOUND)|REFRESH_TOKEN_INVALID)$/i.test(businessCode) ||
    /密码.*(?:错误|不正确)|(?:用户|账号|账户).*(?:不存在|禁用|封禁)|invalid.*(?:password|credential)|incorrect.*(?:password|credential)|unauthorized|two.?factor|二次验证|两步验证/i.test(detail)) code = "AUTH_REJECTED";
  else if (["html", "text", "empty"].includes(responseKind)) code = "UNEXPECTED_RESPONSE";
  else if (authStage && [400, 403].includes(status)) code = "AUTH_REJECTED";
  const diagnostic = safeCheckinDiagnostic({ code, stage, httpStatus: status, contentType: res?.contentType,
    verification: /turnstile/i.test(`${businessCode} ${detail}`) ? "turnstile" : null,
    responseKind, provider, jsonFields: typeof data === "object" && data ? Object.keys(data) : [] });
  const labels = {
    WAF_CHALLENGE: "被人机验证或 WAF 拦截", AUTH_REJECTED: "凭证或账号状态被拒绝", RATE_LIMITED: "请求被限流",
    UPSTREAM_ERROR: "服务暂时异常", UNEXPECTED_RESPONSE: "接口返回了非 JSON 或空响应", LOGIN_REJECTED: "被拒绝（站点未给出明确原因）",
    NETWORK_ERROR: "请求网络失败或超时", BUSINESS_REJECTED: "业务请求被拒绝", ENDPOINT_NOT_FOUND: "接口不存在", WORKER_BUDGET_EXCEEDED: "Worker 子请求预算已用尽", EXECUTION_ERROR: "执行异常，请检查适配器",
  };
  const prefix = { login: "登录", session: "会话验证", refresh: "刷新凭证", checkin: "签到", status: "查询签到状态", me: "查询用户" }[stage] || "请求";
  const retryable = RETRYABLE_CODES.has(code);
  const safeDetail = safeCheckinMessage(detail, channel);
  return withCheckinFailureHint({
    ok: false, httpStatus: diagnostic.httpStatus, retryable, deferRetry: retryable && deferRetry, diagnostic,
    message: preferDetail && safeDetail && code !== "UPSTREAM_ERROR" ? safeDetail : `${prefix}${labels[code]}${status ? ` · HTTP ${diagnostic.httpStatus}` : ""} · ${diagnostic.responseKind}/${diagnostic.contentType}${safeDetail ? ` · ${safeDetail}` : ""}`,
    raw: { code },
  });
}

export function classifyCheckinException(error, channel, options) {
  const message = String(error?.message || "");
  const networkError = ["AbortError", "TimeoutError"].includes(error?.name) ||
    /fetch failed|network\s+(?:error|failure)|timed?\s*out|timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND/i.test(message);
  return classifyCheckinFailure({ status: error?.status, networkError, executionError: !networkError,
    data: { message: error?.code === "CHANNEL_SUBREQUEST_BUDGET" ? "Worker 子请求预算已用尽" : message },
  }, channel, options);
}

/** Unknown/legacy business failures retain their adapter's existing retry policy. */
export function withCheckinDiagnostic(result, stage = "checkin") {
  if (!result || result.ok) return result;
  const message = result.message || result.error || "";
  const data = result.raw && typeof result.raw === "object" ? { ...result.raw } :
    typeof result.raw === "string" ? { raw: result.raw } : {};
  if (!data.message && !data.msg) data.message = message;
  const diagnostic = safeCheckinDiagnostic(result.diagnostic) || classifyCheckinFailure({
    status: result.httpStatus, data,
    networkError: /fetch failed|network\s+(?:error|failure)|timed?\s*out|timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND/i.test(String(message)),
  }, {}, { stage }).diagnostic;
  return withCheckinFailureHint({ ...result, diagnostic });
}

/** Explicit opt-in only; browser handoffs and permanent failures never enter the delayed queue. */
export function isDeferredCheckinFailure(result) {
  return (!result?.action || result.action === "checkin") && !result?.ok && !result?.pending && !result?.degraded && !result?.needsBrowser &&
    result?.retryable === true && result?.deferRetry === true && RETRYABLE_CODES.has(safeCheckinDiagnostic(result.diagnostic)?.code);
}

export function safeCheckinMessage(value, channel = {}) {
  return redactText(value, { secrets: collectSecrets(channel.auth), stripUrls: true, stripEmails: true,
    stripHtml: true, assignments: true, collapseWhitespace: true, maxLength: 160 });
}
