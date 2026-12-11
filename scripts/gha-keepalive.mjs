import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { executeKeepaliveAttempt } from "../src/keepalive-runner.js";
import { KEEPALIVE_MODEL_TIMEOUT_MS } from "../src/keepalive.js";
import { KEEPALIVE_STREAM_IDLE_TIMEOUT_MS } from "../src/keepalive-diagnostics.js";
import { withFixedProxyTransport } from "./channel-proxy.mjs";

/** Each task is durably claimed before credentials are returned; a retried job cannot call twice. */
export async function runKeepaliveTasks(attempts, { hub, secret, request = fetch, execute = executeKeepaliveAttempt } = {}) {
  if (!hub || !secret || !Array.isArray(attempts) || !attempts.length) throw new Error("Missing keepalive runner configuration");
  const results = [];
  const send = async (path, body) => {
    const response = await request(`${hub.replace(/\/+$/, "")}/api/keepalive/${path}`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-Cron-Secret": secret, "User-Agent": "checkin-hub-keepalive" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) throw new Error(`Keepalive ${path}: HTTP ${response.status}`);
    return data;
  };
  for (const context of attempts) {
    const claimed = await send("task", { context });
    if (!claimed.accepted) { results.push({ name: context.name, ignored: true }); continue; }
    const result = await execute(withFixedProxyTransport(claimed.channel, {
      timeoutMs: KEEPALIVE_MODEL_TIMEOUT_MS, idleTimeoutMs: KEEPALIVE_STREAM_IDLE_TIMEOUT_MS, stream: true,
    }), { manual: claimed.context?.manual === true });
    const saved = await send("result", { context, result });
    results.push({ name: context.name, ok: !!result.ok, skipped: !!result.skipped, accepted: !!saved.accepted,
      status: result.keepaliveInfo?.status, reason: result.keepaliveInfo?.reason || null });
  }
  return results;
}
async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (event.action !== "keepalive-run" || event.client_payload?.task !== "keepalive") throw new Error("Invalid keepalive event");
  const results = await runKeepaliveTasks(event.client_payload.attempts, { hub: process.env.HUB_BASE_URL, secret: process.env.HUB_SECRET });
  fs.writeFileSync("gha-results.json", JSON.stringify({ task: "keepalive", results }, null, 2));
  console.log(`Keepalive: ${results.length} task(s) processed`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error("Keepalive runner failed; inspect hub status. Credentials and provider output are omitted.");
  process.exitCode = 1;
});
