import { sub2apiAdapter } from "./sub2api.js";
import { channelFetch } from "../channel-transport.js";
import { readHttpResponse } from "../http-response.js";
import { classifyCheckinException, classifyCheckinFailure } from "../checkin-errors.js";
import { formatUsd } from "../quota.js";

export function isJarvisHost(value) {
  try { return new URL(value).hostname.toLowerCase() === "jarvisai.to"; }
  catch { return false; }
}

async function request(channel, path, token, method = "GET", body) {
  const origin = new URL(channel.baseUrl).origin;
  const headers = { Accept: "*/*", Referer: `${origin}/perks/` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === "GET") {
    headers["Cache-Control"] = "no-cache";
    headers.Pragma = "no-cache";
  } else {
    headers.Origin = origin;
    if (body !== undefined) headers["Content-Type"] = "application/json";
  }
  return readHttpResponse(await channelFetch(channel, origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual", signal: AbortSignal.timeout(15000),
  }));
}

async function passwordLogin(channel) {
  const auth = channel.auth || {};
  const account = String(auth.email || auth.username || "").trim();
  const password = String(auth.password || "");
  if (!account || !password) return { ok: false, retryable: false, message: "Jarvis 需要有效的 Bearer 令牌，或用户名/邮箱和密码" };
  let response;
  try {
    response = await request(channel, "/api/auth/login", null, "POST", { account, username: account, password });
  } catch (error) {
    return classifyCheckinException(error, channel, { stage: "login" });
  }
  const token = response.data?.data?.token;
  if (!response.ok || !response.parsed || response.data?.code !== 200 || typeof token !== "string" || !token.trim()) {
    return classifyCheckinFailure(response, channel, { stage: "login" });
  }
  return { ok: true, token, tokens: { accessToken: token.trim() } };
}

const expired = result => result?.httpStatus === 401 || result?.diagnostic?.code === "AUTH_REJECTED" ||
  /AUTH_REJECTED/.test(String(result?.raw?.code || ""));

async function withAuth(channel, operation) {
  const credentials = channel.auth || {};
  let token = String(credentials.accessToken || credentials.token || "").trim().replace(/^Bearer\s+/i, "");
  let tokens = null;
  if (!token) {
    const login = await passwordLogin(channel);
    if (!login.ok) return login;
    token = login.token;
    tokens = login.tokens;
  }
  let result = await operation(token);
  if (!result.ok && expired(result) && (credentials.email || credentials.username) && credentials.password) {
    const login = await passwordLogin(channel);
    if (!login.ok) return { ...result, message: `${result.message || "Jarvis 会话失效"}；重新登录失败：${login.message}` };
    token = login.token;
    tokens = login.tokens;
    result = await operation(token);
  }
  return tokens ? { ...result, tokens } : result;
}

function accountStatus(response, channel) {
  const d = response.data || {};
  if (!response.ok || !response.parsed || typeof d.checkin?.done !== "boolean") {
    return { error: classifyCheckinFailure(response, channel, { stage: "status" }) };
  }
  const status = {
    enabled: d.user?.banned !== true,
    checkedInToday: d.checkin.done,
    todayReward: d.checkin.done ? d.checkin.amount ?? null : null,
    currentStreak: d.checkin.streak ?? null,
    checkInDate: d.checkin.today || null,
    raw: {
      user: d.user ? { id: d.user.id, name: d.user.name || "", banned: d.user.banned === true } : undefined,
      checkin: { done: d.checkin.done, amount: d.checkin.amount ?? null,
        streak: d.checkin.streak ?? null, today: d.checkin.today || null },
    },
  };
  return { status, user: { id: d.user?.id, username: d.user?.name || "", status: d.user?.banned ? "banned" : "active" } };
}

export const jarvisAdapter = {
  async login(channel) {
    return withAuth(channel, async token => {
      const result = accountStatus(await request(channel, "/perks/api/status", token), channel);
      if (result.error) return result.error;
      return { ok: true, user: result.user, tokens: { accessToken: token }, message: "Jarvis 登录令牌有效" };
    });
  },
  async me(channel) {
    return withAuth(channel, async token => {
      const result = accountStatus(await request(channel, "/perks/api/status", token), channel);
      return result.error || { ok: true, user: result.user, message: "Jarvis 登录令牌有效" };
    });
  },
  async status(channel) {
    return withAuth(channel, async token => {
      const result = accountStatus(await request(channel, "/perks/api/status", token), channel);
      if (result.error) return result.error;
      const status = result.status;
      return { ok: true, status,
        message: !status.enabled ? "账号已停用" : status.checkedInToday
          ? `今日已签到${status.todayReward != null ? `，奖励 ${formatUsd(status.todayReward)}` : ""}`
          : "今日未签到" };
    });
  },
  async checkin(channel) {
    return withAuth(channel, async token => {
      const before = accountStatus(await request(channel, "/perks/api/status", token), channel);
      if (before.error) return { ...before.error, needsBrowser: false };
      if (!before.status.enabled) return { ok: false, retryable: false, needsBrowser: false, message: "Jarvis 账号已停用" };
      if (before.status.checkedInToday) {
        return { ok: true, status: before.status,
          result: { success: true, alreadyCheckedIn: true, reward: before.status.todayReward,
            currentStreak: before.status.currentStreak, checkInDate: before.status.checkInDate },
          message: `今日已签到${before.status.todayReward != null ? `，奖励 ${formatUsd(before.status.todayReward)}` : ""}` };
      }
      const response = await request(channel, "/perks/api/checkin", token, "POST");
      const d = response.data || {};
      if (!response.ok || !response.parsed || !Number.isFinite(d.amount) || d.amount < 0 || !Number.isFinite(d.streak)) {
        return { ...classifyCheckinFailure(response, channel, { stage: "checkin" }), raw: { keys: Object.keys(d) } };
      }
      const capped = d.capped === true;
      const result = { success: true, alreadyCheckedIn: false, reward: d.amount,
        currentStreak: d.streak, capped, cap: d.cap ?? null };
      return { ok: true, httpStatus: response.status, result,
        message: capped && d.amount === 0
          ? `签到成功，连续 ${d.streak} 天，累计赠送额度已达 ${formatUsd(d.cap)} 上限，本次未增加额度`
          : `签到成功，奖励 ${formatUsd(d.amount)}，连续 ${d.streak} 天${capped ? `，累计上限 ${formatUsd(d.cap)}` : ""}` };
    });
  },
};
