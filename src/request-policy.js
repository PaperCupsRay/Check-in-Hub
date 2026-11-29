import { withChannelTransport, hasFixedProxy, channelFetch } from "./channel-transport.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
export function createRequestBudget(limit = 32) {
  const max = Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 32;
  return { limit: max, used: 0, deferred: false, acquire() {
    if (this.used >= this.limit) { this.deferred = true; return false; }
    this.used++;
    return true;
  } };
}

/** Wrap the existing transport so a configured proxy can never silently become direct. */
export function withRequestPolicy(channel, { budget = null, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, skipFixedProxy = false } = {}) {
  if (skipFixedProxy && hasFixedProxy(channel)) return channel;
  return withChannelTransport(channel, (url, init = {}) => {
    if (budget && !budget.acquire()) {
      const error = new Error("Worker 子请求预算已用尽");
      error.code = "CHANNEL_SUBREQUEST_BUDGET";
      throw error;
    }
    const timeout = Number(timeoutMs) > 0 ? AbortSignal.timeout(Number(timeoutMs)) : null;
    const signal = timeout && init.signal ? AbortSignal.any([init.signal, timeout]) : timeout || init.signal;
    return channelFetch(channel, url, { ...init, ...(signal ? { signal } : {}) });
  });
}
