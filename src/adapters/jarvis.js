import { sub2apiAdapter } from "./sub2api.js";
import { channelFetch } from "../channel-transport.js";
import { readHttpResponse } from "../http-response.js";
import { classifyCheckinException, classifyCheckinFailure } from "../checkin-errors.js";
import { formatUsd } from "../quota.js";

export function isJarvisHost(value) {
  try { return new URL(value).hostname.toLowerCase() === "jarvisai.to"; }
  catch { return false; }
}

async function request(channel, path, token, method = "GET") {
  const origin = new URL(channel.baseUrl).origin;
  const headers = { Accept: "*/*", Referer: `${origin}/perks/` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === "GET") {
    headers["Cache-Control"] = "no-cache";
    headers.Pragma = "no-cache";
  } else {
    headers.Origin = origin;
  }
  return readHttpResponse(await channelFetch(channel, origin + path, {
    method, headers,
    redirect: "manual", signal: AbortSignal.timeout(15000),
  }));
}

// 福利页使用主站的 Sub2API 登录态，认证请求始终从站点根目录发出。
async function withAuth(channel, operation) {
  const auth = channel.auth || {};
  const accessToken = String(auth.accessToken || auth.token || "").trim().replace(/^Bearer\s+/i, "");
  const active = { ...channel, baseUrl: new URL(channel.baseUrl).origin,
    auth: { ...auth, accessToken, token: accessToken } };
  const result = await sub2apiAdapter.withAuthRetry(active, async token => {
    try { return await operation(token); }
    catch (error) { return classifyCheckinException(error, active, { stage: "status" }); }
  });
  // 普通 Sub2API 浏览器任务不支持 Jarvis 的 /perks 接口。
  if (!result.needsBrowser) return result;
  if (["login", "refresh"].includes(result.diagnostic?.stage)) {
    return { ...result, needsBrowser: false, retryable: false, deferRetry: false,
      message: "贾维斯续期失败，登录需要人机验证。请在 jarvisai.to 登录后，用油猴「一键添加当前站点」更新原账号凭据。" };
  }
  return { ...result, needsBrowser: false };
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
      let response;
      try { response = await request(channel, "/perks/api/checkin", token, "POST"); }
      catch (error) { return classifyCheckinException(error, channel, { stage: "checkin" }); }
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
