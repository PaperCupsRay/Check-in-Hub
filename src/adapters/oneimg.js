import { channelFetch } from "../channel-transport.js";
import { joinUrl, readHttpResponse } from "../http-response.js";
import { classifyCheckinFailure, classifyCheckinException } from "../checkin-errors.js";
import { numberOrNull } from "../quota.js";

/**
 * OneImg / 玩图 (oneimg.cc), based on HAR and its bundled portal client.
 * Portal session: localStorage.aipai_portal_session = { id, token, ... }.
 * Login: POST /api/backend/api/users/login { email, password } -> { data: { id, token, credits } }.
 * Check-in: POST /api/backend/api/checkins {} -> { data: { record, credits, alreadyClaimed } }.
 * Status: GET /api/backend/api/checkins/status; profile: GET /api/backend/api/users/:id/profile.
 * credits / rewardCredits are CNY in this portal (formatCNY), never USD quota units.
 */
const PREFIX = "/api/backend/api";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const cny = value => {
  const n = numberOrNull(value);
  return n == null ? null : `¥${n.toFixed(Math.abs(n) > 0 && Math.abs(n) < 0.01 ? 4 : 2)}`;
};
const authOf = channel => ({
  email: String(channel.auth?.email || channel.auth?.username || "").trim(),
  password: String(channel.auth?.password || ""),
  accessToken: String(channel.auth?.accessToken || channel.auth?.token || "").trim(),
  userId: String(channel.auth?.userId || "").trim(),
});
const dataOf = response => response.ok && response.parsed && object(response.data) &&
  !response.data.error && response.data.success !== false && object(response.data.data) ? response.data.data : null;
const localFailure = message => ({ ok: false, retryable: false, message });
const userOf = d => ({ id: d.id, email: d.email, username: d.email || "", credits: numberOrNull(d.credits), currency: "CNY" });

function stateOf(d) {
  return {
    enabled: d.enabled !== false,
    checkedInToday: d.checkedIn,
    todayReward: d.checkedIn ? numberOrNull(d.todayReward) : null,
    currentStreak: numberOrNull(d.streak),
    checkinCount: numberOrNull(d.monthCount),
    monthReward: numberOrNull(d.monthReward),
    checkInDate: d.today || null,
    nextResetAt: d.nextResetAt || null,
    spendEligible: d.spendEligible,
    remainingSpend: numberOrNull(d.remainingSpend),
    currency: "CNY",
  };
}

function statusMessage(status) {
  const parts = [status.checkedInToday ? "今日已签到（未重复发放）" : "今日未签到"];
  if (!status.enabled) parts.push("站点未开启签到");
  if (status.checkedInToday && status.todayReward != null) parts.push(`今日奖励 ${cny(status.todayReward)}`);
  if (status.currentStreak != null) parts.push(`连续 ${status.currentStreak} 天`);
  if (status.checkinCount != null) parts.push(`本月 ${status.checkinCount} 次`);
  if (status.monthReward != null) parts.push(`本月奖励 ${cny(status.monthReward)}`);
  if (!status.checkedInToday && status.spendEligible === false) {
    parts.push(`未满足签到消费条件${status.remainingSpend != null ? `，还需消费 ${cny(status.remainingSpend)}` : ""}`);
  }
  return parts.join("，");
}

export const oneimgAdapter = {
  id: "oneimg",
  name: "OneImg（玩图）",
  description: "独立门户签到，支持邮箱密码或会话 Token；奖励及余额按人民币显示",
  fields: [
    { key: "baseUrl", label: "站点地址", placeholder: "https://oneimg.cc", required: true },
    { key: "auth.email", label: "邮箱", placeholder: "user@example.com" },
    { key: "auth.password", label: "密码（令牌失效时自动重登）", type: "password" },
    { key: "auth.accessToken", label: "会话 Token（可选；不是 API Key）", type: "password", placeholder: "aipai_portal_session 中的 token" },
    { key: "auth.userId", label: "用户 ID（Token 登录查询余额时需要）", placeholder: "aipai_portal_session 中的 id；账密登录会自动保存" },
  ],

  async request(channel, path, { token, method = "GET", body } = {}) {
    const origin = new URL(channel.baseUrl).origin;
    const headers = { Accept: "application/json", Referer: `${origin}/checkin` };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers.Origin = origin;
    }
    return readHttpResponse(await channelFetch(channel, joinUrl(channel.baseUrl, PREFIX + path), {
      method, headers, redirect: "manual", body: body === undefined ? undefined : JSON.stringify(body),
    }));
  },

  async passwordLogin(channel) {
    const auth = authOf(channel);
    if (!auth.email || !auth.password) return localFailure("缺少凭证：请填邮箱和密码，或填写 OneImg 会话 Token");
    try {
      const res = await this.request(channel, "/users/login", { method: "POST", body: { email: auth.email, password: auth.password } });
      const d = dataOf(res);
      if (res.data?.data?.verificationRequired === true) return localFailure("OneImg 需要先在站点完成邮箱验证，再登录签到");
      if (!d || typeof d.token !== "string" || !d.token.trim() || typeof d.id !== "string" || !d.id.trim()) {
        return classifyCheckinFailure(res, channel, { stage: "login", deferRetry: true });
      }
      // Never expose the login response (which contains the token) via raw or user.
      return { ok: true, httpStatus: res.status, message: "登录成功", user: userOf(d),
        tokens: { accessToken: d.token, userId: d.id } };
    } catch (error) {
      return classifyCheckinException(error, channel, { stage: "login", deferRetry: true });
    }
  },

  async withSession(channel, stage, operation, { requireUserId = false } = {}) {
    let active = { ...channel, auth: { ...channel.auth } };
    let auth = authOf(active);
    let tokens = null;
    let loggedIn = false;
    if (!auth.accessToken || requireUserId && !auth.userId && auth.email && auth.password) {
      const login = await this.passwordLogin(active);
      if (!login.ok) return login;
      tokens = login.tokens;
      active = { ...active, auth: { ...active.auth, ...tokens } };
      auth = authOf(active);
      loggedIn = true;
    }
    if (requireUserId && !auth.userId) return localFailure("查询余额需要用户 ID：请填 aipai_portal_session 中的 id，或填写邮箱和密码自动获取");
    const invoke = async () => {
      try { return await operation(active, auth); }
      catch (error) { return classifyCheckinException(error, active, { stage }); }
    };
    let result = await invoke();
    // Only an explicit 401 warrants credential repair. Business errors never trigger another login/POST.
    if (!result.ok && result.httpStatus === 401 && !loggedIn && auth.email && auth.password) {
      const login = await this.passwordLogin(active);
      if (!login.ok) return login;
      tokens = login.tokens;
      active = { ...active, auth: { ...active.auth, ...tokens } };
      auth = authOf(active);
      result = await invoke();
    }
    return tokens ? { ...result, tokens } : result;
  },

  async login(channel) {
    const auth = authOf(channel);
    if (auth.email && auth.password) return this.passwordLogin(channel);
    if (!auth.accessToken) return localFailure("缺少凭证：请填邮箱和密码，或填写 OneImg 会话 Token");
    const result = await this.status(channel);
    return result.ok ? { ...result, message: "会话 Token 有效" } : result;
  },

  async status(channel) {
    return this.withSession(channel, "status", async (active, auth) => {
      const res = await this.request(active, "/checkins/status", { token: auth.accessToken });
      const d = dataOf(res);
      if (!d || typeof d.checkedIn !== "boolean") return classifyCheckinFailure(res, active, { stage: "status" });
      const status = stateOf(d);
      return { ok: true, httpStatus: res.status, status, message: statusMessage(status) };
    });
  },

  async me(channel) {
    return this.withSession(channel, "me", async (active, auth) => {
      const res = await this.request(active, `/users/${encodeURIComponent(auth.userId)}/profile`, { token: auth.accessToken });
      const d = dataOf(res);
      if (!d || d.id !== auth.userId || numberOrNull(d.credits) == null) return classifyCheckinFailure(res, active, { stage: "me" });
      return { ok: true, httpStatus: res.status, user: userOf(d), message: `余额 ${cny(d.credits)}` };
    }, { requireUserId: true });
  },

  async checkin(channel) {
    return this.withSession(channel, "checkin", async (active, auth) => {
      const res = await this.request(active, "/checkins", { method: "POST", body: {}, token: auth.accessToken });
      const d = dataOf(res);
      const alreadyClaimed = d?.alreadyClaimed === true;
      const record = object(d?.record) ? d.record : null;
      const reward = numberOrNull(record?.rewardCredits);
      // A record with date + reward is evidence of a grant; an empty/HTML 200 is not.
      if (!d || (!alreadyClaimed && (d.alreadyClaimed !== false || !record?.date || reward == null))) {
        return classifyCheckinFailure(res, active, { stage: "checkin" });
      }
      const credits = numberOrNull(d.credits);
      const parts = [alreadyClaimed ? "今日已签到（未重复发放）" : `签到成功，奖励 ${cny(reward)}`];
      if (credits != null) parts.push(`余额 ${cny(credits)}`);
      return {
        ok: true, httpStatus: res.status, message: parts.join("，"),
        result: { success: true, alreadyCheckedIn: alreadyClaimed, reward, credits, currency: "CNY", checkInDate: record?.date || null },
        ...(credits != null ? { user: { credits, currency: "CNY" } } : {}),
      };
    });
  },
};
