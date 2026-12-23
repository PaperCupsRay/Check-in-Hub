/** Read-only account diagnostics. Only an explicit balance job reports back to the hub. */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { runAction } from "../src/adapters/index.js";
import { isLizi } from "../src/adapters/sub2api.js";
import { executionContextMatches } from "../src/channel-execution.js";
import { formatUsd } from "../src/quota.js";
import { report } from "./gha-checkin.mjs";
import { applyChannelTokens } from "../src/channel-credentials.js";
import { collectSecrets, redactText } from "../src/redaction.js";
import { createFixedProxyFetch, withFixedProxyTransport } from "./channel-proxy.mjs";

export async function diagnoseChannel(channel, action = runAction) {
  let active = withFixedProxyTransport(channel);
  const secrets = collectSecrets(channel, { allValues: true });
  const results = [];
  for (const operation of ["me", "status", "usage"]) {
    try {
      const result = await action(channel.type, operation, active);
      active = applyChannelTokens(active, result.tokens || {});
      secrets.push(...collectSecrets(result.tokens, { allValues: true }));
      results.push({ action: operation, ok: !!result.ok, httpStatus: result.httpStatus || null,
        message: redactText(result.message || (result.ok ? "ok" : "failed"), { secrets, stripUrls: true, stripEmails: true, maxLength: 300 }),
        ...(result.usageInfo ? { usageStatus: result.usageInfo.status, lastUsedAt: result.usageInfo.lastUsedAt || null } : {}) });
    } catch { results.push({ action: operation, ok: false, message: "只读查询异常；已省略可能含凭据的原始错误" }); }
  }
  return { name: channel.name, type: channel.type, results };
}

export async function queryLiziBalance(channel, executionContext) {
  if (channel.type !== "sub2api" || !isLizi(channel) || channel.enabled === false ||
      !await executionContextMatches(channel, executionContext)) throw new Error("Channel changed");
  const identity = { name: channel.name, action: "me", executionContext };
  try {
    const active = withFixedProxyTransport({ ...channel, options: { ...channel.options, trackUsage: false } });
    const result = await runAction(channel.type, "me", active);
    const balance = result.user?.balance;
    const ok = result.ok && Number.isFinite(balance);
    return { ...identity, ok, newTokens: result.tokens, ...(ok ? { quotaInfo: { balance } } : {}),
      message: ok ? formatUsd(balance) : result.message || "余额查询失败" };
  } catch {
    return { ...identity, ok: false, message: "余额查询请求失败，请检查网络或固定代理配置" };
  }
}

// 独立网络诊断只请求公开资源，不加载渠道、不提交签到，也不在日志里打印地址。
export async function probeLiziNetwork(request) {
  async function probe(url, isConfig) {
    try {
      const res = await request(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return `HTTP ${res.status}`;
      const valid = isConfig ? (await res.json()).ok === true : /javascript/i.test(res.headers.get("content-type"));
      return valid ? "ok" : "unexpected response";
    } catch (e) {
      return /curl \d+/.exec(e.message)?.[0] || "network error";
    }
  }
  const [config, script] = await Promise.all([
    probe("https://tokenrouter.cv/checkin/api/config", true),
    probe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", false),
  ]);
  return { config, script };
}

async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const names = event.client_payload?.names;
  if (event.action !== "auth-test" || !Array.isArray(names) || names.length !== 1 || typeof names[0] !== "string") throw new Error("Invalid diagnostic request");
  const hub = (process.env.HUB_BASE_URL || "").replace(/\/+$/, "");
  if (!hub || !process.env.HUB_ACCESS_PASSWORD) throw new Error("Missing hub configuration");
  const network = event.client_payload.task === "lizi-network";
  const response = await fetch(hub + (network ? "/api/proxies" : "/api/kv/channels?execution=checkin"), { headers: { "X-Access-Password": process.env.HUB_ACCESS_PASSWORD,
    "User-Agent": "Mozilla/5.0 CheckinHub-Diagnostic" }, signal: AbortSignal.timeout(30000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) throw new Error("Cannot read saved channel");
  if (network) {
    console.log("lizi network", 0, JSON.stringify(await probeLiziNetwork(fetch)));
    for (const [index, proxy] of data.proxies.entries()) {
      if (proxy.enabled === false || !proxy.rawUrl) continue;
      const result = await probeLiziNetwork(createFixedProxyFetch(proxy.rawUrl));
      console.log("lizi network", index + 1, JSON.stringify(result));
    }
    return;
  }
  const channel = data.channels?.find(item => item.name === names[0]);
  if (!channel || !["newapi", "sub2api"].includes(channel.type)) throw new Error("Channel not supported");
  if (event.client_payload.task === "lizi-balance") {
    if (!process.env.HUB_SECRET) throw new Error("Missing callback configuration");
    const result = await queryLiziBalance(channel, event.client_payload.executionContext);
    await report([result]);
    return;
  }
  const result = await diagnoseChannel(channel);
  fs.writeFileSync("gha-results.json", JSON.stringify({ task: "auth-test", ...result }, null, 2));
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error("Read-only authentication diagnostic failed; credentials omitted."); process.exitCode = 1;
});
