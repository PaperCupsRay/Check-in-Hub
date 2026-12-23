import { getChannels, putChannels, putLastRun } from "./kv.js";
import { applyChannelTokens, authSnapshot } from "./channel-credentials.js";
import { safeCheckinDiagnostic } from "./checkin-errors.js";
import { extractQuotaInfo } from "./quota.js";
import { usageHelpers } from "./usage.js";

/** Self-contained so read-only panel actions cannot erase a confirmed check-in. */
export function createCheckinStateHelpers() {
  const helpers = {
    businessDay(at) { return new Date(at + 8 * 3600000).toISOString().slice(0, 10); },
    isCheckinResult(last) { return last?.action === "checkin" || !last?.action && /^(?:checkin|gha):/.test(last?.summary || ""); },
    isSuccessfulCheckin(last) {
      return !!last && helpers.isCheckinResult(last) && last.ok === true && !last.pending && !last.degraded && Number.isFinite(last.at);
    },
    checkinSucceededToday(channel, at = Date.now()) {
      return [channel?.lastResult, channel?.lastCheckinResult].some(last => helpers.isSuccessfulCheckin(last) && helpers.businessDay(last.at) === helpers.businessDay(at));
    },
    failedCheckinAt(channel) {
      const last = channel.lastResult;
      let attempt = channel.lastCheckinAttempt;
      // Older channels may have only an unlabelled lastResult. Later read-only actions aren't check-ins.
      if (Number.isFinite(last?.at) && (helpers.isCheckinResult(last) || !last.action && !attempt) && !(attempt?.at > last.at)) {
        attempt = last;
      }
      if (attempt?.ok !== false || attempt.pending || attempt.degraded || !Number.isFinite(attempt.at)) return 0;
      return channel.lastCheckinResult?.at >= attempt.at ? 0 : attempt.at;
    },
    withLastResult(channel, lastResult) {
      const successful = [lastResult, channel.lastResult, channel.lastCheckinResult].filter(helpers.isSuccessfulCheckin)
        .sort((left, right) => right.at - left.at)[0];
      const attempt = [lastResult, channel.lastResult, channel.lastCheckinAttempt]
        .filter(record => helpers.isCheckinResult(record) && Number.isFinite(record.at))
        .sort((left, right) => right.at - left.at)[0];
      return { ...channel, lastResult,
        ...(successful ? { lastCheckinResult: { ok: true, action: "checkin", at: successful.at,
          ...(["pool", "fixed", "direct"].includes(successful.proxyRoute) ? { proxyRoute: successful.proxyRoute } : {}),
          ...(/^[a-f0-9]{64}$/.test(successful.proxyId || "") ? { proxyId: successful.proxyId } : {}),
          ...(successful.liziProxyId ? { liziProxyId: successful.liziProxyId } : {}) } } : {}),
        ...(attempt ? { lastCheckinAttempt: { ok: attempt.ok === true, action: "checkin", at: attempt.at,
          ...(attempt.pending || attempt.degraded ? { pending: true } : {}),
          ...(attempt.execution ? { execution: { ...attempt.execution } } : {}) } } : {}) };
    },
  };
  return helpers;
}
export const { businessDay, isCheckinResult, checkinSucceededToday, withLastResult } = createCheckinStateHelpers();
export const sameChannel = (channel, target) => !!channel && !!target && channel.type === target.type &&
  channel.name === target.name && channel.baseUrl === target.baseUrl && (target.id ? channel.id === target.id : !channel.id);
export const resultPending = result => !!(result?.pending || result?.degraded);

export function lastResultRecord(result, { action = "checkin", source = action, at = Date.now(), deferredRetry = null, execution = null } = {}) {
  const diagnostic = safeCheckinDiagnostic(result?.diagnostic);
  return { ok: !!result?.ok, pending: resultPending(result), action,
    attempts: result?.attempts ?? null, maxAttempts: result?.maxAttempts ?? null,
    summary: `${source}: ${result?.message || (result?.ok ? "ok" : "failed")}`, at,
    ...(action === "checkin" && ["pool", "fixed", "direct"].includes(result?.proxyRoute) ? { proxyRoute: result.proxyRoute } : {}),
    ...(action === "checkin" && result?.ok === true && !resultPending(result) && ["pool", "fixed"].includes(result.proxyRoute) &&
      typeof result.proxyId === "string" && /^[a-f0-9]{64}$/.test(result.proxyId) ? { proxyId: result.proxyId } : {}),
    ...(action === "checkin" && result.ok && /^[a-f0-9]{64}$/.test(result.liziProxyId || "") ? { liziProxyId: result.liziProxyId } : {}),
    ...(diagnostic ? { diagnostic } : {}), ...(deferredRetry ? { deferredRetry } : {}), ...(execution ? { execution } : {}) };
}

export function reportResult(channel, result, { via, includeChannel = true } = {}) {
  const diagnostic = safeCheckinDiagnostic(result?.diagnostic);
  return { name: channel.name, ...(includeChannel ? { type: channel.type, baseUrl: channel.baseUrl } : {}),
    ok: !!result?.ok, pending: resultPending(result), attempts: result?.attempts ?? null, maxAttempts: result?.maxAttempts ?? null,
    message: result?.message || (result?.ok ? "签到成功" : "签到失败"),
    ...(result?.result?.lottery || result?.lottery ? { lottery: result.result?.lottery || result.lottery } : {}),
    ...usageHelpers.report(channel, result),
    ...(via && via !== "worker" ? { via } : {}), ...(diagnostic ? { diagnostic } : {}) };
}

export function applyChannelResult(channel, result, options = {}) {
  const { at = Date.now(), crossExit = false, expectedAuth, ...recordOptions } = options;
  const next = applyChannelTokens(channel, result?.tokens || result?.newTokens, { crossExit, expectedAuth });
  Object.assign(next, withLastResult(next, lastResultRecord(result, { ...recordOptions, at })));
  const quota = extractQuotaInfo(channel.type, result, channel.quotaInfo, at);
  if (quota) next.quotaInfo = quota;
  if (usageHelpers.enabled(channel) || recordOptions.action === "usage" && usageHelpers.supports(channel.type)) {
    const usage = usageHelpers.merge(channel.usageInfo, result?.usageInfo, at);
    if (usage) next.usageInfo = usage;
  }
  return next;
}

/** Re-read after execution; merge only targeted, unchanged accounts into the freshest snapshot. */
export async function persistChannelOutcomes(env, outcomes, options = {}) {
  const channels = await getChannels(env), accepted = [], ignored = [];
  for (const outcome of outcomes) {
    const { item, result, guard, ...localOptions } = outcome;
    const index = channels.findIndex(channel => sameChannel(channel, item));
    const latest = channels[index];
    const action = localOptions.action || options.action || "checkin", at = localOptions.at ?? options.at ?? Date.now();
    const changedAuth = latest && authSnapshot(latest.auth) !== authSnapshot(item.auth);
    if (!latest || latest.enabled === false && item.enabled !== false || changedAuth ||
        action === "checkin" && (!result.ok || resultPending(result)) && checkinSucceededToday(latest, at)) {
      ignored.push(outcome);
      continue;
    }
    if (guard && !await guard(latest)) { ignored.push(outcome); continue; }
    const next = applyChannelResult(latest, result, { ...options, ...localOptions, action, at, expectedAuth: item.auth || {} });
    channels[index] = next;
    accepted.push({ ...outcome, item: next });
  }
  if (accepted.length) await putChannels(env, channels);
  return { channels, accepted, ignored };
}

export async function saveRunResult(env, results, extra = {}) {
  const record = { at: new Date().toISOString(), ...extra, results };
  await putLastRun(env, record);
  return record;
}
