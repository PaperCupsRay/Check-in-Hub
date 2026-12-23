/** Execution capabilities, independent of adapters and their business/login implementations. */
const capability = (browser, quotaPerUnit = null) => Object.freeze({ browser, quotaPerUnit });
export const CHANNEL_CAPABILITIES = Object.freeze({
  sub2api: capability(true, 1), newapi: capability(true, 500000),
  agentrouter: capability(false, 500000), anyrouter: capability(false, 500000),
  nodeseek: capability(true), linuxsb: capability(true), nodeloc: capability(false), onyxaxis: capability(false),
  "12zx": capability(false),
  oneimg: capability(false), // CNY is shown in adapter messages; never apply the USD quota formatter.
  ninek: capability(false, 1),
  recordedhttp: capability(false, 1), // Recorded JSON APIs expose currency units directly unless configured otherwise.
});
export const EXECUTION_RUNNERS = Object.freeze(["worker", "gha_api", "gha_browser"]);
export function createRoutingHelpers(capabilities) {
  const helpers = {
    supportsBrowser(type, baseUrl) {
      // The generic browser flow posts /api/v1/check-in, not the perks/claim APIs.
      if (type === "sub2api" && baseUrl) {
        try { return !["jarvisai.to", "openminds.one"].includes(new URL(baseUrl).hostname); }
        catch { return false; }
      }
      return capabilities[type]?.browser === true;
    },
    configuredRunner(channel) {
      return ["worker", "gha_api", "gha_browser"].includes(channel?.options?.runner) ? channel.options.runner : "worker";
    },
    channelRunner(channel) {
      const runner = helpers.configuredRunner(channel);
      if (runner === "gha_browser" && helpers.supportsBrowser(channel.type, channel.baseUrl)) return runner;
      if (channel?.options?.proxyId || String(channel?.options?.proxyUrl || "").trim() || runner === "gha_browser" && channel.type === "sub2api") return "gha_api";
      const prior = channel?.lastCheckinResult;
      if (prior?.ok === true && !prior.pending && !prior.degraded && prior.proxyRoute === "pool" && /^[a-f0-9]{64}$/.test(prior.proxyId) &&
          helpers.supportsBrowser(channel.type, channel.baseUrl) && !/^(1|true|yes|on)$/i.test(String(channel.options?.apiOnly).trim())) return "gha_browser";
      return runner;
    },
    executionRunner(channel, runners, named = false) {
      if (named && runners.length === 1) return runners[0];
      const runner = helpers.channelRunner(channel);
      return named && runner === "worker" && runners.includes("gha_api") ? "gha_api" : runner;
    },
    selectRunnerChannels(channels, runners, names, executor) {
      const wanted = names == null ? null : new Set(names);
      return channels.filter(channel => channel.enabled !== false && channel.baseUrl && (!wanted || wanted.has(channel.name)) &&
        helpers.executionRunner(channel, runners, wanted !== null) === executor);
    },
  };
  return helpers;
}
export const { supportsBrowser, configuredRunner, channelRunner, executionRunner, selectRunnerChannels } = createRoutingHelpers(CHANNEL_CAPABILITIES);
