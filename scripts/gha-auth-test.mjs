/** Read-only account diagnostics. No check-in, model completion, callback or notification. */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { runAction } from "../src/adapters/index.js";
import { applyChannelTokens } from "../src/channel-credentials.js";
import { collectSecrets, redactText } from "../src/redaction.js";
import { withFixedProxyTransport } from "./channel-proxy.mjs";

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
async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const names = event.client_payload?.names;
  if (event.action !== "auth-test" || !Array.isArray(names) || names.length !== 1 || typeof names[0] !== "string") throw new Error("Invalid diagnostic request");
  const hub = (process.env.HUB_BASE_URL || "").replace(/\/+$/, "");
  if (!hub || !process.env.HUB_ACCESS_PASSWORD) throw new Error("Missing hub configuration");
  const response = await fetch(`${hub}/api/kv/channels`, { headers: { "X-Access-Password": process.env.HUB_ACCESS_PASSWORD,
    "User-Agent": "Mozilla/5.0 CheckinHub-Diagnostic" }, signal: AbortSignal.timeout(30000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) throw new Error("Cannot read saved channel");
  const channel = data.channels?.find(item => item.name === names[0]);
  if (!channel || !["newapi", "sub2api"].includes(channel.type)) throw new Error("Channel not supported");
  const result = await diagnoseChannel(channel);
  fs.writeFileSync("gha-results.json", JSON.stringify({ task: "auth-test", ...result }, null, 2));
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error("Read-only authentication diagnostic failed; credentials omitted."); process.exitCode = 1;
});
