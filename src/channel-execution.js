import { applyChannelTokens, channelAuthFingerprint } from "./channel-credentials.js";
import { businessDay, isCheckinResult, resultPending } from "./channel-state.js";

/** Bind an executor's snapshot to both the account and its execution configuration. */
export function channelExecutionFingerprint(channel) {
  return channelAuthFingerprint({ auth: { id: channel.id || null, name: channel.name, type: channel.type,
    baseUrl: channel.baseUrl, auth: channel.auth || {}, options: channel.options || {} } });
}

export function safeExecutionContext(value) {
  if (!value || typeof value !== "object" || !/^[a-f\d-]{36}$/i.test(value.id || "") ||
      !Number.isSafeInteger(value.at) || value.at < 0 || !/^[a-f\d]{64}$/.test(value.fingerprint || "")) return null;
  return { id: value.id, at: value.at, fingerprint: value.fingerprint };
}

export async function withExecutionContext(channel, at = Date.now()) {
  return { ...channel, executionContext: { id: crypto.randomUUID(), at, fingerprint: await channelExecutionFingerprint(channel) } };
}

export async function executionContextMatches(channel, value, now = Date.now()) {
  const context = safeExecutionContext(value);
  if (!context || context.at > now || businessDay(context.at) !== businessDay(now)) return false;
  const last = channel.lastResult;
  // Completed callbacks are idempotent, including after a later balance query.
  if ([last, channel.lastCheckinResult, channel.lastCheckinAttempt].some(record => isCheckinResult(record) && !resultPending(record) &&
    (record.at > context.at || record.execution?.id === context.id))) return false;
  const fingerprint = await channelExecutionFingerprint(channel);
  if (fingerprint === context.fingerprint) return true;
  // A pending callback may already have persisted this same execution's refreshed tokens.
  // Its final dispatch-failure callback must still be able to clear the pending state.
  return [last, channel.lastCheckinAttempt].some(record => resultPending(record) &&
    record.execution?.id === context.id && record.execution.originFingerprint === context.fingerprint &&
    record.execution.savedFingerprint === fingerprint);
}

export async function executionResultRecord(channel, result) {
  const context = safeExecutionContext(result.executionContext);
  if (!context) return null;
  const saved = applyChannelTokens(channel, result.tokens || result.newTokens, { crossExit: true });
  return { id: context.id, at: context.at, originFingerprint: context.fingerprint,
    savedFingerprint: await channelExecutionFingerprint(saved) };
}
