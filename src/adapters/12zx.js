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

const exchangePath = "/api/user/exchange";
const positiveAmount = value => Number.isSafeInteger(value) && value > 0 && value <= 1000000;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validRequestId = value => typeof value === "string" && value.length === 36 && requestIdPattern.test(value);
const sameRequestId = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const validOrder = order => order?.id === "public-ai" && Object.keys(order).length === 5 && positiveAmount(order.points) && positiveAmount(order.units) &&
  typeof order.expectedUserId === "string" && order.expectedUserId.length > 0 && order.expectedUserId.length <= 128 && validRequestId(order.requestId);
const validReceipt = value => value?.id === "public-ai" && validRequestId(value.requestId) &&
  positiveAmount(value.points) && positiveAmount(value.units) && ["applied", "pending", "refunded"].includes(value.status);
function receipt(value) {
  return validReceipt(value) ? { id: "public-ai", requestId: value.requestId,
    points: value.points, units: value.units, status: value.status } : null;
}

async function dailyRequestId(expectedUserId, day) {
  // Account + Beijing day only: quote/rate/balance/channel/executor changes MUST NOT create a new order.
  const input = JSON.stringify(["checkin-hub:12zx:auto-exchange:v1", expectedUserId, day]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function exchangeOutcome(order, status) {
  const message = {
    applied: `已用 ${order.points} 算力兑换 ${order.units} 个公益 AI 代币，已到账`,
    pending: "兑换订单处理中，可刷新核对；请勿将同一笔兑换重复提交",
    refunded: "兑换未完成，官网已退回算力",
    rejected: "兑换被拒绝，未确认到账；原订单号会保留，请到官网核对原单",
    unconfirmed: "暂时无法确认兑换结果，原单会保留；请刷新订单或到官网核对，勿将同一笔兑换重复提交",
  }[status];
  return { ok: status === "applied", retryable: false, message,
    result: { exchange: { ...order, status } } };
}

async function exchange(channel, order, autoDay) {
  if (![ORIGIN, GROWTH].includes(String(channel.baseUrl).replace(/\/+$/, ""))) return failure(`请填写 ${ORIGIN}`);
  let cookie = normalizeCookie(channel.auth?.cookie);
  if (!cookie) return failure(cookieHint);
  if (order !== undefined && !validOrder(order)) return failure("兑换参数无效，请重新查看报价并确认数量");
  let tokens;
  const request = async body => {
    const headers = { Accept: "application/json", Cookie: cookie, Referer: `${ORIGIN}/products/exchange`, "Cache-Control": "no-store" };
    if (body) Object.assign(headers, { Origin: ORIGIN, "Content-Type": "application/json" });
    const res = await readResponse(await channelFetch(channel, ORIGIN + exchangePath + (body ? "" : "?page=1"), {
      method: body ? "POST" : "GET", headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    if (res.setCookies.length && res.status < 300) {
      cookie = mergeCookie(cookie, res.setCookies);
      tokens = { cookie };
    }
    return res;
  };
  let pre;
  try { pre = await request(); }
  catch (error) { return classifyCheckinException(error, channel, { stage: "status" }); }
  if (!pre.ok) return { ...failure(pre.status === 401 ? cookieHint : `读取兑换报价失败（HTTP ${pre.status}）`), tokens };
  const { account, offers, orders } = pre.data || {};
  if (!account || typeof account.userId !== "string" || !account.userId.length || account.userId.length > 128 ||
      !Number.isSafeInteger(account.available) || account.available < 0 || !Number.isSafeInteger(account.level) || account.level < 1 ||
      !Array.isArray(orders)) return { ...failure("官网兑换报价不完整，未提交兑换"), tokens };
  if (order && account.userId !== order.expectedUserId) return { ...failure("登录账号已变化，请到官网核对原单"), tokens };
  let requestId;
  if (autoDay) {
    try { requestId = await dailyRequestId(account.userId, autoDay); }
    catch { return { ...failure("无法生成每日固定订单号，未提交兑换"), tokens }; }
    const previous = orders.find(item => sameRequestId(item?.requestId, requestId));
    if (previous) {
      const original = receipt(previous);
      if (!original) return { ...failure("原单信息不一致，请到官网核对订单"), tokens,
        result: { exchange: { id: "public-ai", expectedUserId: account.userId, requestId, status: "unconfirmed" } } };
      order = { id: "public-ai", expectedUserId: account.userId, requestId, points: original.points, units: original.units };
    }
  }
  const matches = value => value?.id === order.id && sameRequestId(value.requestId, order.requestId) &&
    value.points === order.points && value.units === order.units;
  const previous = order ? orders.filter(item => sameRequestId(item?.requestId, order.requestId)) : [];
  if (previous.length) {
    if (previous.some(item => !validReceipt(item) || !matches(item) || item.status !== previous[0].status)) {
      return { ...exchangeOutcome(order, "unconfirmed"), message: "原单信息不一致，请到官网核对订单", tokens };
    }
    // Recovery is read-only, even after the live balance/rate/availability has changed.
    return { ...exchangeOutcome(order, previous[0].status), tokens, ...(autoDay ? { reused: true } : {}) };
  }
  const offer = Array.isArray(offers) && offers.find(item => item?.id === "public-ai");
  if (!offer || !positiveAmount(offer.rate) || !Number.isSafeInteger(offer.maxPoints) || offer.maxPoints < 0 ||
      !Number.isSafeInteger(offer.minLevel) || offer.minLevel < 1 ||
      ["enabled", "online", "linked", "pending"].some(key => typeof offer[key] !== "boolean")) {
    return { ...failure("官网兑换报价不完整，未提交兑换"), tokens };
  }
  const maxPoints = Math.min(offer.maxPoints, account.available, Math.floor(1000000 / offer.rate));
  const reason = !offer.enabled || !offer.online ? "公益 AI 兑换暂不可用" : !offer.linked ? "请先在官网授权绑定公益 AI 站账号" :
    account.level < offer.minLevel ? `兑换需达到 Lv.${offer.minLevel}` :
    maxPoints < 1 ? "可用算力、库存或今日兑换额度不足" : "";
  const pending = offer.pending || orders.some(item => validReceipt(item) && item.status === "pending");
  const warning = pending ? "已有兑换订单处理中，请核对原单；新订单是否可提交由官网决定" : "";
  if (!order && !autoDay) return { ok: true, tokens,
    message: [reason || `1 算力 = ${offer.rate} 个公益 AI 代币，本次最多 ${maxPoints} 算力`, warning].filter(Boolean).join("；"),
    result: { exchange: { expectedUserId: account.userId, available: account.available, rate: offer.rate, maxPoints,
      canExchange: !reason, reason, pending, warning, orders: orders.filter(validReceipt).slice(0, 20).map(receipt) } } };
  if (autoDay && !order) {
    if (reason) return { ...failure(reason), tokens,
      result: { exchange: { id: "public-ai", expectedUserId: account.userId, requestId, status: "skipped" } } };
    order = { id: "public-ai", expectedUserId: account.userId, requestId, points: maxPoints, units: maxPoints * offer.rate };
  }
  if (reason) return { ...failure(reason), tokens };
  if (order.points > maxPoints || order.units !== order.points * offer.rate) {
    return { ...exchangeOutcome(order, "rejected"), message: "报价或可兑换数量已变化，未提交本次兑换；请到官网核对原单", tokens };
  }
  // 原样沿用已确认的订单号；网络异常绝不自动重试或生成新单。
  const body = { id: "public-ai", points: order.points, units: order.units,
    requestId: order.requestId, expectedUserId: order.expectedUserId };
  try {
    const res = await request(body);
    const data = res.data;
    if (res.ok && matches(data) && ["applied", "pending", "refunded"].includes(data.status)) {
      return { ...exchangeOutcome(order, data.status), tokens };
    }
    if ([400, 401, 403, 409, 422].includes(res.status) && typeof data?.error === "string") {
      return { ...exchangeOutcome(order, "rejected"), tokens };
    }
  } catch { /* A lost response is not proof that no points were consumed. */ }
  return { ...exchangeOutcome(order, "unconfirmed"), tokens };
}

async function afterCheckin(channel, checkedIn) {
  if (![true, "true"].includes(channel.options?.autoExchange) || checkedIn?.ok !== true || checkedIn.pending || checkedIn.degraded) return checkedIn;
  let outcome;
  try {
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    outcome = await exchange(channel, undefined, day);
  } catch {
    outcome = failure("自动兑换暂时失败，请到官网核对原单；不会改用新订单号");
  }
  const autoExchange = { ...outcome.result?.exchange, ok: outcome.ok === true,
    status: outcome.result?.exchange?.status || "failed", message: outcome.message,
    ...(outcome.reused ? { reused: true } : {}) };
  return { ...checkedIn, message: `${checkedIn.message || "签到成功"} · 自动兑换：${outcome.message}`,
    result: { ...checkedIn.result, autoExchange },
    ...(outcome.tokens ? { tokens: { ...checkedIn.tokens, ...outcome.tokens } } : {}) };
}

export const forum12zxAdapter = {
  id: "12zx", name: "12ZX 论坛", description: "十二在线 · 成长中心签到，领取算力与经验",
  fields: [
    { key: "baseUrl", label: "论坛地址", placeholder: ORIGIN, required: true },
    { key: "auth.cookie", label: "12ZX 论坛登录 Cookie（www.12zx.net，含 HttpOnly 项）", type: "password", required: true },
    { key: "options.autoExchange", type: "checkbox", label: "每日签到成功后自动按官网实时上限兑换全部可用算力为公益 AI 代币（默认关闭；无人值守消耗算力，兑换不可撤销）" },
  ],
  actions: [{ action: "exchange", label: "兑换公益代币", title: "手动输入算力数量并确认，按官网最新比例兑换", panelOnly: true }],
  exchangeInfo: channel => exchange(channel),
  exchange: (channel, extra = {}) => extra.order ? exchange(channel, extra.order) : failure("请从面板确认兑换数量和订单"),
  login: channel => run(channel),
  me: channel => run(channel),
  status: channel => run(channel),
  afterCheckin,
  checkin: channel => run(channel, true),
};
