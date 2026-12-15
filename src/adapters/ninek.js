import { channelFetch } from "../channel-transport.js";
import { readHttpResponse } from "../http-response.js";
import { classifyCheckinException, classifyCheckinFailure } from "../checkin-errors.js";
import { numberOrNull } from "../quota.js";

const ORIGIN = "https://ninek.eu.cc";
const CHECKIN = "/api/user/check-in";
const paths = { status: CHECKIN, checkin: CHECKIN, login: "/api/auth/login", me: "/api/relay/overview?section=profile" };
const failure = message => ({ ok: false, retryable: false, message });
const usd = amount => `$${amount.toFixed(6)}`;

async function request(channel, stage, token, body) {
  const url = new URL(paths[stage], ORIGIN);
  const method = stage === "login" || stage === "checkin" ? "POST" : "GET";
  const headers = { Accept: "application/json", Referer: `${ORIGIN}/relay` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === "GET") {
    url.searchParams.set("_refresh", Date.now());
    headers["Cache-Control"] = "no-cache";
    headers.Pragma = "no-cache";
  } else {
    headers.Origin = ORIGIN;
    if (body) headers["Content-Type"] = "application/json";
  }
  try {
    const res = await readHttpResponse(await channelFetch(channel, url.href, {
      method, headers, redirect: "manual", body: body && JSON.stringify(body),
    }));
    if (!res.ok || res.data?.code !== 200) {
      const error = classifyCheckinFailure(res, channel, { stage });
      // Ninek 过期令牌会收到空 403。HTML 验证页和明确的权限拒绝不触发重登。
      if (res.status === 401 || res.data?.code === 401 ||
          (token && res.status === 403 && res.responseKind === "empty")) error.unauthorized = true;
      return error;
    }
    return { ok: true, httpStatus: res.status, data: res.data.data };
  } catch (error) {
    return classifyCheckinException(error, channel, { stage });
  }
}

function checkinState(response) {
  const d = response.data;
  if (typeof d?.checkedIn !== "boolean" || typeof d.enabled !== "boolean") return null;
  return { enabled: d.enabled, checkedInToday: d.checkedIn, checkInDate: d.checkInDate,
    todayReward: d.checkedIn ? numberOrNull(d.rewardAmount) : null };
}

async function execute(channel, action, token) {
  const res = await request(channel, action === "me" ? "me" : "status", token);
  if (!res.ok) return res;
  if (action === "login") return checkinState(res) ? { ok: true, message: "Ninek 登录令牌有效" } : failure("无法确认登录状态");
  if (action === "me") {
    const balance = numberOrNull(res.data?.balance);
    if (balance == null) return failure("未获取到中转余额");
    return { ok: true, httpStatus: res.httpStatus, user: { balance }, message: `余额 ${usd(balance)}` };
  }

  let status = checkinState(res);
  if (!status) return failure("签到状态不完整，未提交签到");
  const alreadyCheckedIn = status.checkedInToday;
  let message = alreadyCheckedIn ? "今日已签到" : status.enabled ? "今日未签到" : "站点未开启签到";
  if (action === "checkin" && !alreadyCheckedIn) {
    if (!status.enabled) return failure(message);
    const post = await request(channel, "checkin", token);
    if (!post.ok) return post;
    status = checkinState(post);
    // A generic 200 is inconclusive. Let the shared retry handler verify with GET before retrying.
    if (!status?.checkedInToday) return { ok: false, message: "提交后未能确认签到状态" };
    message = "签到成功";
  }
  if (status.todayReward != null) message += `，今日赠送额度 ${usd(status.todayReward)}`;
  const result = { ok: true, httpStatus: res.httpStatus, status, message };
  if (action === "checkin") result.result = { success: true, alreadyCheckedIn, reward: status.todayReward, checkInDate: status.checkInDate };
  return result;
}

async function run(channel, action) {
  if (![ORIGIN, `${ORIGIN}/relay`].includes(String(channel.baseUrl).replace(/\/+$/, ""))) return failure(`请填写 ${ORIGIN}/relay`);
  const { username, password, accessToken } = channel.auth || {};
  const account = String(username || "").trim();
  const token = String(accessToken || "").trim().replace(/^Bearer\s+/i, "");
  const canLogin = account && password;
  if (token && (action !== "login" || !canLogin)) {
    const result = await execute(channel, action, token);
    if (!result.unauthorized) return result;
    if (!canLogin) return { ...result, retryable: false,
      message: `${result.message}。请更新 Ninek 网站登录令牌，或填写账号和密码以自动重新登录。` };
  }
  if (!canLogin) return failure("缺少凭证，请填写 Ninek 账号和密码，或网站登录令牌");
  const login = await request(channel, "login", null, { account, username: account, password });
  if (!login.ok) return login;
  const fresh = login.data?.token;
  if (typeof fresh !== "string" || !fresh.trim()) return failure("登录响应缺少网站令牌");
  const tokens = { accessToken: fresh };
  if (action === "login") return { ok: true, message: "登录成功", tokens };
  const active = { ...channel, auth: { ...channel.auth, ...tokens } };
  return { ...await execute(active, action, fresh), tokens };
}

export const ninekAdapter = {
  id: "ninek",
  name: "Ninek 中转",
  description: "ninek.eu.cc/relay 每日签到领赠送额度，支持账密或网站登录令牌",
  fields: [
    { key: "baseUrl", label: "站点地址", placeholder: `${ORIGIN}/relay`, required: true },
    { key: "auth.username", label: "账号（用户名或邮箱）" },
    { key: "auth.password", type: "password", label: "密码（令牌过期后自动重新登录）" },
    { key: "auth.accessToken", type: "password", label: "网站登录令牌（与账密二选一）", placeholder: "Local Storage 中的 imageCreater_token" },
  ],
  login: channel => run(channel, "login"),
  me: channel => run(channel, "me"),
  status: channel => run(channel, "status"),
  checkin: channel => run(channel, "checkin"),
};
