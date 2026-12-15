import { channelFetch } from "../channel-transport.js";
import { classifyCheckinException, classifyCheckinFailure } from "../checkin-errors.js";
import { mergeCookie, normalizeCookie, readResponse } from "./forum.js";
import { numberOrNull } from "../quota.js";

const ORIGIN = "https://www.12zx.net";
const GROWTH = `${ORIGIN}/account/growth`;
const cookieHint = "请登录 www.12zx.net 并更新 12ZX 论坛 Cookie（含 HttpOnly 项），原 API 站的登录信息不适用。";
const failure = message => ({ ok: false, retryable: false, message });

function summary(data, claimed) {
  const c = data.checkin;
  const done = c.checked_in_today;
  const status = {
    checkedInToday: done, checkInDate: c.date,
    rewardPoints: done ? numberOrNull(data.awarded_points ?? c.reward_points) : null,
    rewardExperience: done ? numberOrNull(data.awarded_experience ?? c.reward_experience) : null,
    currentStreak: numberOrNull(c.consecutive_days ?? data.consecutive_days),
    totalCheckInDays: numberOrNull(c.total_checkin_days),
    availablePoints: numberOrNull(data.available_points ?? data.points?.available),
  };
  const parts = [claimed ? "签到成功" : done ? "今日已签到" : "今日未签到"];
  if (status.rewardPoints != null) parts.push(`奖励 ${status.rewardPoints} 算力`);
  if (status.rewardExperience != null) parts.push(`${status.rewardExperience} 经验`);
  if (status.currentStreak != null) parts.push(`连续 ${status.currentStreak} 天`);
  if (status.availablePoints != null) parts.push(`可用 ${status.availablePoints} 算力`);
  return { status, message: parts.join(" · ") };
}

async function run(channel, claim = false) {
  if (![ORIGIN, GROWTH].includes(String(channel.baseUrl).replace(/\/+$/, ""))) return failure(`请填写 ${ORIGIN}`);
  let cookie = normalizeCookie(channel.auth?.cookie);
  if (!cookie) return failure(cookieHint);
  let tokens;
  for (const stage of claim ? ["status", "checkin"] : ["status"]) {
    const post = stage === "checkin";
    const url = ORIGIN + (post ? "/api/users/me/checkin" : "/api/users/me/points-tasks");
    const headers = { Accept: "application/json", Referer: GROWTH, Cookie: cookie, "Cache-Control": "no-cache" };
    if (post) headers.Origin = ORIGIN;
    let res;
    try {
      res = await readResponse(await channelFetch(channel, url, {
        method: post ? "POST" : "GET", headers, redirect: "manual",
      }));
    } catch (error) {
      return { ...classifyCheckinException(error, channel, { stage }), tokens };
    }
    const data = res.data;
    if (!res.ok || data?.success === false) {
      const error = classifyCheckinFailure(res, channel, { stage });
      if (res.status === 401 || res.status >= 300 && res.status < 400) {
        return { ...error, ...failure(cookieHint), tokens };
      }
      // 业务错误文字（例如「已签到」）不能替代论坛的状态标志。
      return { ...error, message: `12ZX 论坛${post ? "领取" : "查询"}失败（HTTP ${res.status}）`, tokens };
    }
    const done = data?.checkin?.checked_in_today;
    if (!post && typeof done !== "boolean") return failure("无法确认 12ZX 论坛签到状态，未提交签到");
    if (post && (data?.success !== true || done !== true)) {
      return { ok: false, message: "12ZX 论坛未确认签到结果", tokens };
    }
    if (res.setCookies.length) {
      cookie = mergeCookie(cookie, res.setCookies);
      tokens = { cookie };
    }
    if (claim && !done) continue;
    const { status, message } = summary(data, post);
    return { ok: true, httpStatus: res.status, status, message, tokens,
      ...(claim ? { result: { success: true, alreadyCheckedIn: !post, ...status } } : {}),
    };
  }
}

export const forum12zxAdapter = {
  id: "12zx", name: "12ZX 论坛", description: "十二在线 · 成长中心签到，领取算力与经验",
  fields: [
    { key: "baseUrl", label: "论坛地址", placeholder: ORIGIN, required: true },
    { key: "auth.cookie", label: "12ZX 论坛登录 Cookie（www.12zx.net，含 HttpOnly 项）", type: "password", required: true },
  ],
  login: channel => run(channel),
  me: channel => run(channel),
  status: channel => run(channel),
  checkin: channel => run(channel, true),
};
