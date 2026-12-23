/** Node-only fixed-proxy transport for Actions; never falls back to direct fetch. */
import { execFile } from "node:child_process";
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib";
import { normalizeProxy } from "../src/proxy.js";
import { fixedProxyUrl, withChannelTransport, UNAVAILABLE_PROXY } from "../src/channel-transport.js";
import { executeStreamingProxy } from "./channel-proxy-stream.mjs";

const MAX_BYTES = 4 * 1024 * 1024;

function targetUrl(input, base) {
  let target;
  try { target = new URL(input, base); } catch { throw new Error("固定代理请求地址无效"); }
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("固定代理请求地址无效");
  return target;
}

function executeCurl(args, { input, ...options }) {
  return new Promise((resolve, reject) => {
    const child = execFile("curl", args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
    // The request body goes through stdin, never a shell or a command-line argument.
    child.stdin.on("error", () => {}); // Early curl failure is reported by its callback.
    child.stdin.end(input);
  });
}

function parseResponse(output, method) {
  const bytes = Buffer.from(output);
  let offset = 0;
  for (;;) {
    const end = bytes.indexOf("\r\n\r\n", offset);
    if (end < offset || end - offset > 65536) throw new Error("固定代理返回了无效的 HTTP 响应头");
    const lines = bytes.subarray(offset, end).toString("latin1").split("\r\n");
    const match = lines.shift().match(/^HTTP\/[\d.]+\s+(\d{3})(?:\s|$)/);
    if (!match) throw new Error("固定代理返回了无效的 HTTP 状态");
    offset = end + 4;
    const status = Number(match[1]);
    if (status >= 100 && status < 200) continue;
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    let body = method === "HEAD" || [204, 205, 304].includes(status) ? null : bytes.subarray(offset);
    const decoders = { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync, identity: value => value };
    if (body?.length) for (const encoding of (headers.get("content-encoding") || "identity").split(",").reverse()) {
      const decode = decoders[encoding.trim().toLowerCase()];
      if (!decode) throw new Error("固定代理响应使用了不支持的压缩格式");
      body = decode(body, { maxOutputLength: MAX_BYTES });
    }
    return new Response(body, { status, headers });
  }
}

export function createFixedProxyFetch(proxyUrl, { exec = executeCurl, timeoutMs = 15000, idleTimeoutMs = 0, stream = false } = {}) {
  const proxy = normalizeProxy(proxyUrl);
  if (!proxy) throw new Error("固定代理地址格式不合法，已阻止直连");
  // Resolve SOCKS destination names at the proxy, matching the browser route.
  const url = proxy.url.replace(/^socks5:/, "socks5h:").replace(/^socks4:/, "socks4a:");
  const duration = Math.min(stream ? 600000 : 60000, Math.max(1, Number(timeoutMs) || 15000));
  const idleDuration = Math.min(duration, Math.max(0, Number(idleTimeoutMs) || 0));
  return async (input, init = {}) => {
    let target = targetUrl(input), method = String(init.method || "GET").toUpperCase(), body = init.body;
    const headers = new Headers(init.headers);
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip, deflate, br");
    if (!/^[A-Z]+$/.test(method)) throw new Error("固定代理请求方法无效");
    if (body != null && !(typeof body === "string" || body instanceof URLSearchParams || Buffer.isBuffer(body) || body instanceof Uint8Array)) {
      throw new Error("固定代理不支持此请求体格式");
    }
    if (body != null && !headers.has("content-type")) headers.set("content-type", body instanceof URLSearchParams
      ? "application/x-www-form-urlencoded;charset=UTF-8" : "text/plain;charset=UTF-8");
    if (body instanceof URLSearchParams) body = body.toString();
    for (let redirects = 0; ; redirects++) {
      init.signal?.throwIfAborted();
      const args = ["--disable", "--silent", "--show-error", "--include", "--suppress-connect-headers",
        "--proxy", url, "--noproxy", "", "--proto", "=http,https", "--request", method,
        "--connect-timeout", String(Math.min(10, duration / 1000)), "--max-time", String(duration / 1000),
        ...(!stream && idleDuration > 0 ? ["--speed-limit", "1", "--speed-time", String(Math.max(1, Math.floor(idleDuration / 1000)))] : []),
        "--max-filesize", String(MAX_BYTES)];
      if (method === "HEAD") args.push("--head");
      for (const [name, value] of headers) args.push("--header", `${name}: ${value}`);
      if (body != null) args.push("--data-binary", "@-");
      args.push("--url", target.href);
      let response;
      if (stream) {
        response = await executeStreamingProxy(args, { input: body, method, signal: init.signal,
          timeoutMs: duration, idleTimeoutMs: idleDuration });
      } else {
        let output;
        try {
          output = await exec(args, { input: body ?? undefined, encoding: "buffer", maxBuffer: MAX_BYTES + 65536,
            timeout: duration + 1000, signal: init.signal, windowsHide: true });
        } catch (error) {
          if (init.signal?.aborted) throw init.signal.reason;
          const code = /^\d{1,3}$/.test(String(error.code)) ? `curl ${Number(error.code)}` : "curl 启动或传输失败";
          throw new Error(`固定代理请求失败（${code}），已阻止直连`);
        }
        try { response = parseResponse(output, method); }
        catch { throw new Error("固定代理返回了无效或过大的 HTTP 响应"); }
      }
      Object.defineProperty(response, "url", { value: target.href });
      if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has("location") || init.redirect === "manual") return response;
      if (stream) void response.body?.cancel().catch(() => {});
      if (init.redirect === "error" || redirects >= 10) throw new Error("固定代理请求重定向被拒绝或次数过多");
      const next = targetUrl(response.headers.get("location"), target);
      if (next.origin !== target.origin) for (const name of ["authorization", "cookie", "proxy-authorization", "host"]) headers.delete(name);
      if (response.status === 303 && method !== "HEAD" || [301, 302].includes(response.status) && method === "POST") {
        method = "GET";
        body = undefined;
        for (const name of ["content-type", "content-length"]) headers.delete(name);
      }
      target = next;
    }
  };
}

export function withFixedProxyTransport(channel, { timeoutMs = 15000, idleTimeoutMs = 0, stream = false } = {}) {
  const proxy = fixedProxyUrl(channel);
  if (!proxy && channel.options?.proxyId) throw Object.assign(new Error(UNAVAILABLE_PROXY), { code: "PROXY_UNAVAILABLE" });
  if (!proxy) return channel;
  // The existing request redactor also covers credentials resolved from the pool.
  const active = channel.options?.proxyId ? { ...channel, options: { ...channel.options, proxyUrl: proxy } } : channel;
  return withChannelTransport(active, createFixedProxyFetch(proxy, { timeoutMs, idleTimeoutMs, stream }));
}
