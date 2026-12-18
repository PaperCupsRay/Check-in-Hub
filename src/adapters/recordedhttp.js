import { joinUrl } from "../http-response.js";
import { channelFetch } from "../channel-transport.js";
import { readCheckinResponse } from "../checkin-errors.js";

const SECRET_PLACEHOLDER = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;
const HEADER_NAME = /^[a-z0-9-]{1,64}$/i;
const BLOCKED_HEADERS = /^(?:cookie|host|content-length|connection|origin|referer|user-agent|sec-.*|proxy-.*)$/i;
const BLOCKED_ROUTE_HEADERS = /^(?:authorization|cookie|host|content-length|connection|origin|referer|user-agent|sec-.*|proxy-.*)$/i;
const CHECKED_FIELDS = ["checked_in_today", "checkedInToday", "claimed_today", "claimedToday", "is_checked_in", "isCheckedIn", "checked_in", "signed_in_today", "is_signed_in"];
const BALANCE_FIELDS = ["balance", "available_balance", "availableBalance", "current_balance", "currentBalance", "quota"];
const REWARD_FIELDS = ["amount", "reward", "reward_amount", "rewardAmount", "claimed_amount", "claimedAmount", "today_reward", "todayReward"];
const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;.*)?$/i;
const FORM_CONTENT_TYPE = /^application\/x-www-form-urlencoded(?:\s*;.*)?$/i;

function routeOf(channel, name) {
  const route = channel.options?.recordedApi?.[name];
  if (!route || typeof route.path !== "string" || route.path.length > 4096 || !route.path.startsWith("/") ||
      route.path.startsWith("//") || /[\r\n\\]/.test(route.path)) return null;
  const method = String(route.method || (name === "checkin" ? "POST" : "GET")).toUpperCase();
  if (name === "checkin" ? !["POST", "PUT"].includes(method) : method !== "GET") return null;
  return { ...route, method };
}

function secretValue(auth, key) {
  if (auth.recordedSecrets && Object.hasOwn(auth.recordedSecrets, key)) return auth.recordedSecrets[key];
  if (key === "token" || key === "accessToken" || key === "access_token") return auth.accessToken || auth.token || "";
  if (key === "cookie") return auth.cookie || "";
  if (key === "email") return auth.email || "";
  if (key === "username" || key === "user_name") return auth.username || "";
  return "";
}

function materialize(value, auth) {
  if (Array.isArray(value)) return value.map(item => materialize(item, auth));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, materialize(item, auth)]));
  }
  if (typeof value !== "string") return value;
  const exact = value.match(/^\{\{secret:([a-zA-Z0-9_.-]+)\}\}$/);
  if (exact) return secretValue(auth, exact[1]);
  return value.replace(SECRET_PLACEHOLDER, (_match, key) => encodeURIComponent(String(secretValue(auth, key))));
}

function routeUrl(channel, route, auth) {
  const path = materialize(route.path, auth);
  const url = new URL(joinUrl(channel.baseUrl, path));
  const base = new URL(channel.baseUrl);
  if (url.origin !== base.origin) throw new Error("录制接口必须与站点同源");
  return url;
}

function serializeBody(route, auth) {
  if (route.body === undefined) return { body: undefined, contentType: "" };
  const value = materialize(route.body, auth);
  const contentType = String(route.contentType || route.headers?.["content-type"] || "application/json").trim();
  if (FORM_CONTENT_TYPE.test(contentType)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("录制的表单请求体格式无效");
    const params = new URLSearchParams();
    for (const [key, item] of Object.entries(value)) {
      for (const part of Array.isArray(item) ? item : [item]) {
        if (part != null) params.append(key, typeof part === "object" ? JSON.stringify(part) : String(part));
      }
    }
    return { body: params.toString(), contentType };
  }
  if (!JSON_CONTENT_TYPE.test(contentType)) throw new Error("录制型渠道只支持 JSON 或 URL 编码表单请求体");
  return { body: JSON.stringify(value), contentType };
}

function requestHeaders(channel, route, body) {
  const headers = new Headers({ Accept: "application/json" });
  const auth = channel.auth || {};
  const accessToken = String(auth.accessToken || auth.token || "").trim().replace(/^Bearer\s+/i, "");
  if (auth.cookie) headers.set("Cookie", String(auth.cookie));
  for (const [name, value] of Object.entries(auth.requestHeaders || {})) {
    if (!HEADER_NAME.test(name) || BLOCKED_HEADERS.test(name) || typeof value !== "string") continue;
    if (name.toLowerCase() === "authorization" && accessToken) continue;
    headers.set(name, value);
  }
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  for (const [name, value] of Object.entries(route.headers || {})) {
    if (!HEADER_NAME.test(name) || typeof value !== "string") continue;
    const recordedAuthorization = name.toLowerCase() === "authorization" && /^\{\{secret:[a-zA-Z0-9_.-]+\}\}$/.test(value);
    if (!BLOCKED_ROUTE_HEADERS.test(name) || recordedAuthorization) headers.set(name, String(materialize(value, auth)));
  }
  if (body !== undefined) headers.set("Content-Type", String(route.contentType || route.headers?.["content-type"] || "application/json"));
  return headers;
}

function findField(value, names, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return undefined;
  for (const name of names) if (Object.hasOwn(value, name)) return value[name];
  for (const child of Object.values(value)) {
    const found = findField(child, names, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function fieldAt(value, path) {
  if (typeof path !== "string" || !path) return undefined;
  const keys = path.replace(/\[\]/g, ".0").split(".").filter(Boolean);
  return keys.reduce((current, key) => current == null ? undefined : current[key], value);
}

function statusFrom(payload, route) {
  const fields = route?.fields || {};
  const checked = fieldAt(payload, fields.checkedIn) ?? findField(payload, CHECKED_FIELDS);
  if (typeof checked !== "boolean" && checked !== 0 && checked !== 1 && checked !== "true" && checked !== "false") return null;
  const balance = fieldAt(payload, fields.balance) ?? findField(payload, BALANCE_FIELDS);
  const reward = fieldAt(payload, fields.reward) ?? findField(payload, REWARD_FIELDS);
  const enabled = findField(payload, ["enabled", "checkin_enabled", "checkInEnabled"]);
  return {
    enabled: enabled !== false,
    checkedInToday: checked === true || checked === 1 || checked === "true",
    todayReward: typeof reward === "number" && Number.isFinite(reward) ? reward : null,
    balance: typeof balance === "number" && Number.isFinite(balance) ? balance : null,
  };
}

function payloadSucceeded(payload) {
  if (payload?.success === false || payload?.ok === false ||
      payload?.code != null && payload.code !== 0 && payload.code !== "0" && payload.code !== 200 && payload.code !== "200") return false;
  return payload?.success === true || payload?.ok === true || payload?.code === 0 || payload?.code === "0";
}

async function callRoute(channel, route) {
  const auth = channel.auth || {};
  const { body, contentType } = serializeBody(route, auth);
  if (body !== undefined && contentType && !route.contentType && !route.headers?.["content-type"]) route = { ...route, contentType };
  const url = routeUrl(channel, route, auth);
  const response = await channelFetch(channel, url.href, {
    method: route.method,
    headers: requestHeaders(channel, route, body),
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  return readCheckinResponse(response);
}

function routeFailure(name, status) {
  return { ok: false, httpStatus: status, message: `录制的${name}接口请求失败（HTTP ${status}）` };
}

async function recordedStatus(channel) {
  const route = routeOf(channel, "status");
  if (!route) return { ok: false, message: "未录制到安全的 GET 签到状态接口" };
  let response;
  try { response = await callRoute(channel, route); }
  catch { return { ok: false, message: "录制的签到状态接口无法访问" }; }
  if (response.status < 200 || response.status >= 300) return routeFailure("状态", response.status);
  const status = statusFrom(response.data, route);
  if (!status) return { ok: false, httpStatus: response.status, message: "录制的状态接口没有返回可识别的今日签到字段" };
  return { ok: true, httpStatus: response.status, status, message: status.checkedInToday ? "今日已签到" : "尚未签到" };
}

export const recordedHttpAdapter = {
  id: "recordedhttp",
  name: "自动录制的 HTTP API",
  description: "使用油猴脚本从当前站点同源请求中录制签到/余额路径及会话凭据；只执行已观测路径",
  actions: [],
  fields: [
    { key: "baseUrl", label: "站点地址", placeholder: "https://site.example", required: true },
    { key: "auth.accessToken", label: "自动读取的访问令牌", type: "password" },
    { key: "auth.cookie", label: "自动读取的登录 Cookie", type: "password" },
  ],

  async status(channel) { return recordedStatus(channel); },

  async me(channel) {
    const route = routeOf(channel, "balance") || routeOf(channel, "status");
    if (!route) return { ok: false, message: "未录制到安全的 GET 余额接口" };
    let response;
    try { response = await callRoute(channel, route); }
    catch { return { ok: false, message: "录制的余额接口无法访问" }; }
    if (response.status < 200 || response.status >= 300) return routeFailure("余额", response.status);
    const balance = fieldAt(response.data, route.fields?.balance) ?? findField(response.data, BALANCE_FIELDS);
    if (typeof balance !== "number" || !Number.isFinite(balance)) return { ok: false, httpStatus: response.status, message: "录制的接口没有返回可识别的余额" };
    return { ok: true, httpStatus: response.status, message: "ok", user: { balance } };
  },

  async login() { return { ok: false, message: "录制型渠道不支持自动密码登录；请在站点登录后重新读取会话" }; },

  async checkin(channel) {
    const statusRoute = routeOf(channel, "status");
    const checkinRoute = routeOf(channel, "checkin");
    if (!statusRoute || !checkinRoute) return { ok: false, retryable: false, message: "自动录制缺少安全的 GET 状态或 POST/PUT 签到请求；拒绝猜测路径" };
    const before = await recordedStatus(channel);
    if (!before.ok) return before;
    if (!before.status.enabled) return { ok: false, httpStatus: before.httpStatus, message: "站点当前未开放签到" };
    if (before.status.checkedInToday) {
      return { ok: true, httpStatus: before.httpStatus, status: before.status,
        result: { alreadyCheckedIn: true, reward: before.status.todayReward, balance: before.status.balance },
        message: `今日已签到${before.status.balance == null ? "" : `，余额 ${before.status.balance}`}` };
    }
    let response;
    try { response = await callRoute(channel, checkinRoute); }
    catch { return { ok: false, message: "录制的签到请求无法访问" }; }
    if (response.status < 200 || response.status >= 300) return routeFailure("签到", response.status);
    const after = await recordedStatus(channel);
    const reward = fieldAt(response.data, checkinRoute.fields?.reward) ?? findField(response.data, REWARD_FIELDS);
    if (!payloadSucceeded(response.data) && !(after.ok && after.status.checkedInToday)) {
      return { ok: false, httpStatus: response.status, message: "签到响应未能确认成功；未将请求当作签到完成" };
    }
    const balance = after.ok ? after.status.balance : before.status.balance;
    return {
      ok: true,
      httpStatus: response.status,
      status: after.ok ? after.status : { ...before.status, balance },
      result: { success: true, reward: typeof reward === "number" ? reward : null, balance, alreadyCheckedIn: false },
      message: `签到成功${typeof reward === "number" ? `，奖励 ${reward}` : ""}${balance == null ? "" : `，余额 ${balance}`}`,
    };
  },
};
