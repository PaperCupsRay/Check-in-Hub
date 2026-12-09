import { applyChannelTokens } from "./channel-credentials.js";
import { mergeCookie } from "./cookies.js";
import { withRequestPolicy } from "./request-policy.js";

/** Shared with the panel. Timestamps are milliseconds; source logs are never stored. */
export function createUsageHelpers() {
  const helpers = {
    supports(type) { return type === "newapi" || type === "sub2api"; },
    enabled(channel) {
      return helpers.supports(channel?.type) &&
        (channel.options?.trackUsage === true || ["1", "true", "yes", "on"].includes(String(channel.options?.trackUsage ?? "").trim().toLowerCase()));
    },
    timestamp(value, now = Date.now()) {
      let at = null;
      if (typeof value === "number" || typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) {
        const number = Number(value);
        at = number < 1e12 ? number * 1000 : number;
      } else if (typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
        at = Date.parse(value);
      }
      return Number.isFinite(at) && at > 0 && at <= now + 60000 ? Math.trunc(at) : null;
    },
    merge(previous, incoming, now = Date.now()) {
      if (!incoming || !["ready", "empty", "failed", "unsupported"].includes(incoming.status)) return previous || null;
      const checkedAt = helpers.timestamp(incoming.checkedAt, now);
      if (!checkedAt || previous?.checkedAt > checkedAt) return previous || null;
      if (incoming.status === "ready") {
        const lastUsedAt = helpers.timestamp(incoming.lastUsedAt, now);
        return lastUsedAt ? { status: "ready", lastUsedAt, checkedAt } : previous || null;
      }
      return { status: incoming.status, checkedAt,
        lastUsedAt: incoming.status === "empty" ? null : helpers.timestamp(previous?.lastUsedAt ?? incoming.lastUsedAt, now) };
    },
    relative(at, now = Date.now()) {
      const timestamp = helpers.timestamp(at, now);
      if (!timestamp) return "时间未知";
      const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
      if (seconds < 60) return "刚刚";
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
      if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
      return `${Math.floor(seconds / 86400)} 天前`;
    },
    describe(info, now = Date.now()) {
      if (!info) return { text: "最近调用：未同步", title: "点击「查调用」手动查询；自动统计开启后，也会随余额查询和 API 签到同步。" };
      const last = helpers.timestamp(info.lastUsedAt, now);
      const issue = info.status === "failed" ? "同步失败" : info.status === "unsupported" ? "接口不可用" : "";
      const text = last ? `最近调用：${helpers.relative(last, now)}${issue ? `（${issue}）` : ""}`
        : `最近调用：${issue || (info.status === "empty" ? "暂无记录" : "未同步")}`;
      const details = ["仅统计账号的模型调用；受站点日志保留范围限制。"];
      if (last) details.push(`最近调用时间：${new Date(last).toLocaleString("zh-CN")}`);
      if (info.checkedAt) details.push(`同步时间：${new Date(info.checkedAt).toLocaleString("zh-CN")}`);
      if (issue) details.push("保留上次记录；可点击「查调用」重试，不受自动统计开关影响。");
      return { text, title: details.join("\n") };
    },
    report(channel, result, now = Date.now()) {
      if (!helpers.enabled(channel) || result?.pending || result?.degraded) return {};
      const incoming = helpers.merge(null, result?.usageInfo, now);
      const usageInfo = helpers.merge(helpers.merge(null, channel.usageInfo, now), incoming, now);
      return { usageInfo, ...(!incoming ? { usageStale: true } : {}) };
    },
    reportText(info, stale = false, now = Date.now()) {
      return helpers.describe(info, now).text + (stale && info ? "（本次未同步）" : "");
    },
  };
  return helpers;
}
export const usageHelpers = createUsageHelpers();

/** Manual queries reuse credential recovery and bypass only the automatic tracking switch. */
export async function queryRecentUsage(adapter, channel) {
  const authenticated = await adapter.me(channel);
  if (!authenticated.ok) return { ...authenticated, usageInfo: { status: "failed", checkedAt: Date.now() } };
  return withRecentUsage(adapter, channel, authenticated, "usage");
}

/** Optional, single-request enrichment after business success; never retries a check-in. */
export async function withRecentUsage(adapter, channel, result, action) {
  const manual = action === "usage";
  if (!usageHelpers.supports(channel.type) || (!manual && !usageHelpers.enabled(channel)) ||
      !["me", "checkin", "usage"].includes(action) || !result?.ok || result.pending || result.degraded) return result;
  const active = withRequestPolicy(applyChannelTokens(channel, result.tokens || {}), { timeoutMs: 5000 });
  const checkedAt = Date.now();
  let usageInfo = { status: "failed", checkedAt };
  let tokens = result.tokens;
  let httpStatus = null;
  try {
    const modern = channel.type === "newapi";
    const path = modern ? "/api/log/self?type=2&p=1&page_size=1"
      : "/api/v1/usage?page=1&page_size=1&sort_by=created_at&sort_order=desc";
    const token = modern ? undefined : active.auth?.accessToken || active.auth?.token;
    const res = await adapter.request(active, path, { token });
    httpStatus = res.status;
    const payload = res.data;
    const success = res.status >= 200 && res.status < 300 &&
      (modern ? payload?.success === true : payload?.code === 0);
    if ([404, 405].includes(res.status)) usageInfo.status = "unsupported";
    if (success) {
      const data = payload.data;
      const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items
        : data?.items === null && data?.total === 0 ? [] : null;
      if (items) {
        const valid = items.filter(item => item && (!modern || item.type == null || Number(item.type) === 2));
        const timestamps = valid.map(item => usageHelpers.timestamp(item.created_at, checkedAt));
        if (!items.length) usageInfo = { status: "empty", checkedAt, lastUsedAt: null };
        else if (valid.length === items.length && timestamps.every(at => at != null)) {
          usageInfo = { status: "ready", checkedAt, lastUsedAt: Math.max(...timestamps) };
        }
      }
      if (modern && res.setCookies?.length) {
        tokens = { ...(tokens || {}), cookie: mergeCookie(active.auth?.cookie, res.setCookies) };
      }
    }
  } catch { /* Optional logs must never turn a successful balance query/check-in into a failure. */ }
  if (manual) {
    usageInfo = usageHelpers.merge(channel.usageInfo, usageInfo);
    return { ok: ["ready", "empty"].includes(usageInfo.status), usageInfo,
      message: usageHelpers.describe(usageInfo).text, httpStatus, ...(tokens ? { tokens } : {}) };
  }
  return { ...result, ...(tokens ? { tokens } : {}), usageInfo };
}
