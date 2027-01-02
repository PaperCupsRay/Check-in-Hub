import { CHANNEL_CAPABILITIES } from "./channel-capabilities.js";

/** Self-contained factory also embedded in the existing browser UI. */
export function createQuotaHelpers(capabilities = {}) {
  const helpers = {
    isMonetary(type) { return !Object.hasOwn(capabilities, type) || capabilities[type].quotaPerUnit != null; },
    defaultQuotaPerUnit(type) { return Object.hasOwn(capabilities, type) ? capabilities[type].quotaPerUnit : 500000; },
    numberOrNull(value) {
      if (!["number", "string"].includes(typeof value) || typeof value === "string" && !value.trim()) return null;
      return Number.isFinite(Number(value)) ? Number(value) : null;
    },
    quotaPerUnit(raw = {}, user = {}, fallback = 500000) {
      for (const value of [user?.quotaPerUnit, raw?.quota_per_unit, raw?.QuotaPerUnit, raw?.quotaPerUnit, fallback]) {
        const number = helpers.numberOrNull(value);
        if (number != null && number > 0) return number;
      }
      return 500000;
    },
    formatUsd(value, { perUnit = 1, digits = 2, grouped = false } = {}) {
      const amount = helpers.numberOrNull(value), unit = helpers.numberOrNull(perUnit);
      if (amount == null || unit == null || unit <= 0) return null;
      const number = amount / unit;
      const precision = Math.abs(number) > 0 && Math.abs(number) < 0.01 ? 4 : Number.isInteger(digits) && digits >= 0 && digits <= 20 ? digits : 2;
      if (!Number.isFinite(number)) return null;
      return `$${grouped ? number.toLocaleString("en-US", { minimumFractionDigits: Math.min(2, precision), maximumFractionDigits: precision }) : number.toFixed(precision)}`;
    },
    walletProfile(baseUrl) {
      try {
        const origin = new URL(baseUrl).origin;
        if (origin === "https://ai.chatflowsai.com") return "chatflow";
        if (origin === "https://k40.shengqainbang.cn") return "k40";
      } catch { /* No site-specific balance labels. */ }
      return "";
    },
    // Only persist known asset amounts. Draw receipts are newer than check-in results.
    sub2Assets(data, tokenPriced = false) {
      const { quotaInfo, user, result, status, raw } = data;
      const sources = [quotaInfo, user, user?.raw, result?.lottery?.result?.status, data.lottery?.status,
        result?.status, status, status?.raw, result, result?.raw?.data, raw?.data, raw];
      const amounts = {};
      for (const [key, field] of Object.entries({ balance: "balance", vipBalance: "vip_balance",
        freeBalance: "free_balance", activityScore: "activity_score" })) {
        // Token 计价的每日签到（露娜）里 balance 是 Token 数量，不能当美元余额。
        if (tokenPriced && key === "balance") continue;
        for (const source of sources) {
          const n = helpers.numberOrNull(source?.[key] ?? source?.[field + "_after"] ?? source?.[field]);
          if (n != null) { amounts[key] = n; break; }
        }
      }
      return amounts;
    },
    extractQuotaInfo(type, data = {}, previous = null, at = Date.now()) {
      const user = data.user || {}, status = data.status || {}, result = data.result || {};
      const raw = user.raw || data.raw?.data || data.raw || {}, supplied = data.quotaInfo || {};
      // Forum rewards are points, chicken legs or cards, never dollar quotas.
      if (!helpers.isMonetary(type)) return previous ? { ...previous } : null;
      // Token 计价的每日签到（露娜 freeapi.site）：reward / balance 是 Token 数量，
      // 不能当美元写进 balance / lastReward，单独记到 tokenBalance。
      const tokenPriced = result.unit === "Token" || status.unit === "Token";
      const info = { ...(previous || {}) };
      const numeric = {
        quota: supplied.quota ?? user.quota ?? user.giftQuota ?? user.totalQuota ?? raw.gift_quota ?? raw.total_quota ?? raw.quota,
        balance: supplied.balance ?? user.balance ?? (tokenPriced ? null : (status.balance ?? result.balance ?? raw.balance ?? raw.balance_after)),
        usedQuota: supplied.usedQuota ?? user.usedQuota ?? user.used_quota ?? raw.used_quota,
        giftQuota: supplied.giftQuota ?? user.giftQuota ?? raw.gift_quota,
        totalQuota: supplied.totalQuota ?? user.totalQuota ?? raw.total_quota,
        walletQuota: supplied.walletQuota ?? user.walletQuota ?? raw.quota,
        lastReward: supplied.lastReward ?? (tokenPriced ? null : (result.reward ?? result.quota_awarded ?? status.todayReward)),
        rewardPoints: supplied.rewardPoints ?? result.rewardPoints,
        streak: supplied.streak ?? result.currentStreak ?? status.currentStreak,
        tokenBalance: supplied.tokenBalance ?? (tokenPriced ? (result.balanceTokens ?? status.balanceTokens) : null),
        ...(type === "sub2api" ? helpers.sub2Assets(data, tokenPriced) : {}),
      };
      let found = false;
      for (const [key, value] of Object.entries(numeric)) {
        const number = helpers.numberOrNull(value);
        if (number != null) { info[key] = number; found = true; }
      }
      if (!found) return previous ? { ...previous } : null;
      if (type === "sub2api" && numeric.quota == null && info.balance != null) info.quota = info.balance;
      info.quotaPerUnit = helpers.quotaPerUnit(raw, { ...user, quotaPerUnit: supplied.quotaPerUnit ?? user.quotaPerUnit },
        type === "sub2api" && numeric.quota == null ? 1 : previous?.quotaPerUnit ?? capabilities[type]?.quotaPerUnit ?? 500000);
      const account = supplied.account || user.displayName || user.username || user.email;
      if (typeof account === "string" && account) info.account = account;
      info.updatedAt = at;
      return info;
    },
  };
  return helpers;
}

export const { numberOrNull, quotaPerUnit, formatUsd, extractQuotaInfo, walletProfile } = createQuotaHelpers(CHANNEL_CAPABILITIES);
