export const SITE_ICON_PREFIX = "site-icon:v1:";
const SUCCESS_TTL = 7 * 24 * 60 * 60;
const FAILURE_TTL = 15 * 60;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_ICON_BYTES = 128 * 1024;

function publicUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname;
  if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host) ||
      /\.(?:localhost|local|lan|internal|invalid|test|onion|home|arpa)$/.test(host)) return null;
  return url;
}

export function normalizeSiteOrigin(value) {
  return publicUrl(value)?.origin || "";
}

function decodeHtml(value) {
  return value.replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, code) => {
      const n = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function tagAttributes(tag) {
  const attrs = Object.create(null);
  for (const match of tag.matchAll(/\s(rel|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    attrs[match[1].toLowerCase()] = decodeHtml(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

export function findSiteIconUrls(html, pageUrl) {
  const page = publicUrl(pageUrl);
  if (!page || typeof html !== "string") return [];
  const declared = { icon: [], apple: [] };
  for (const match of html.matchAll(/<link\b[^<>]*>/gi)) {
    const attrs = tagAttributes(match[0]);
    const rel = String(attrs.rel || "").toLowerCase().split(/\s+/);
    const kind = rel.includes("icon") ? "icon" : rel.includes("apple-touch-icon") ? "apple" : "";
    if (!kind || !attrs.href) continue;
    if (/^data:image\/(?:png|gif|jpeg|webp|svg\+xml|x-icon);base64,[a-z0-9+/]+=*$/i.test(attrs.href)) {
      declared[kind].push(attrs.href);
      continue;
    }
    try {
      const url = publicUrl(new URL(attrs.href, page).href);
      if (url && url.origin === page.origin) declared[kind].push(url.href);
    } catch { /* Ignore malformed or cross-origin declarations. */ }
  }
  return [...new Set([...declared.icon.slice(0, 2), ...declared.apple.slice(0, 1), new URL("/favicon.ico", page).href])];
}

async function readBounded(response, limit) {
  const length = Number(response.headers.get("content-length"));
  if (length > limit || !response.body) {
    await response.body?.cancel();
    throw new Error("invalid response size");
  }
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error("response too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock?.(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function getPublic(url, accept, fetcher, signal) {
  let target = publicUrl(url);
  for (let redirects = 0; target && redirects <= 3; redirects++) {
    const response = await fetcher(target.href, {
      method: "GET", credentials: "omit", redirect: "manual", signal,
      headers: { Accept: accept },
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: target };
    const location = response.headers.get("location");
    if (!location) return { response, url: target };
    const next = publicUrl(new URL(location, target).href);
    await response.body?.cancel();
    if (!next || next.origin !== target.origin) throw new Error("unsafe redirect");
    target = next;
  }
  throw new Error("too many redirects");
}

function iconType(response, url) {
  const type = String(response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (/^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(type)) return type;
  if (type !== "application/octet-stream") return "";
  const path = url.pathname.toLowerCase();
  return /\.ico$/.test(path) ? "image/x-icon" : /\.png$/.test(path) ? "image/png" :
    /\.jpe?g$/.test(path) ? "image/jpeg" : /\.gif$/.test(path) ? "image/gif" : /\.webp$/.test(path) ? "image/webp" : "";
}

function looksLikeImage(bytes, type) {
  const head = String.fromCharCode(...bytes.subarray(0, 20));
  if (type === "image/svg+xml") {
    const xml = new TextDecoder().decode(bytes.subarray(0, 4096));
    return /^\s*<svg\b/i.test(xml.replace(/<\?xml[^>]*>|<!--[\s\S]*?-->|<!DOCTYPE svg[^>]*>/gi, ""));
  }
  return /^(?:\x00\x00\x01\x00|\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF....WEBP|....ftypavif|BM)/s.test(head);
}

function encodeBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function decodeBase64(value) {
  const binary = atob(value), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function cacheKey(origin) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(origin));
  return SITE_ICON_PREFIX + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function imageResponse(bytes, type, maxAge) {
  return new Response(bytes, { headers: {
    "Content-Type": type, "Cache-Control": `private, max-age=${maxAge}`,
    "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
  } });
}

export async function getSiteIconResponse(value, kv, fetcher = fetch, now = Date.now()) {
  const origin = normalizeSiteOrigin(value);
  if (!origin) return new Response(null, { status: 400 });
  const key = kv?.get && kv?.put ? await cacheKey(origin) : "";
  if (key) {
    try {
      const entry = JSON.parse(await kv.get(key) || "null");
      if (entry?.expiresAt > now && entry.type && entry.data) return imageResponse(decodeBase64(entry.data), entry.type, Math.max(0, Math.floor((entry.expiresAt - now) / 1000)));
      if (entry?.failureUntil > now) return new Response(null, { status: 404, headers: { "Cache-Control": `private, max-age=${FAILURE_TTL}` } });
    } catch { /* A malformed icon cache entry is ignored and safely replaced. */ }
  }

  let urls = [origin + "/favicon.ico"];
  const signal = AbortSignal.timeout(10000);
  try {
    const { response, url } = await getPublic(origin, "text/html,application/xhtml+xml", fetcher, signal);
    if (response.ok && /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers.get("content-type") || "")) {
      const html = new TextDecoder().decode(await readBounded(response, MAX_HTML_BYTES));
      urls = findSiteIconUrls(html, url.href);
    } else await response.body?.cancel();
  } catch { /* An inaccessible home page may still have a public /favicon.ico. */ }
  for (const iconUrl of urls) {
    if (signal.aborted) break;
    try {
      let type, bytes;
      if (/^data:/i.test(iconUrl)) {
        type = iconUrl.slice(5, iconUrl.indexOf(";")).toLowerCase();
        bytes = decodeBase64(iconUrl.slice(iconUrl.indexOf(",") + 1));
      } else {
        const { response, url } = await getPublic(iconUrl, "image/*", fetcher, signal);
        type = iconType(response, url);
        if (!response.ok || !type) { await response.body?.cancel(); continue; }
        bytes = await readBounded(response, MAX_ICON_BYTES);
      }
      if (bytes.length > MAX_ICON_BYTES || !looksLikeImage(bytes, type)) continue;
      if (key) {
        const entry = { type, data: encodeBase64(bytes), expiresAt: now + SUCCESS_TTL * 1000 };
        try { await kv.put(key, JSON.stringify(entry), { expirationTtl: SUCCESS_TTL }); } catch { /* Serve the icon even if KV is busy. */ }
      }
      return imageResponse(bytes, type, SUCCESS_TTL);
    } catch { /* Try the next same-origin icon candidate. */ }
  }
  if (key) {
    try { await kv.put(key, JSON.stringify({ failureUntil: now + FAILURE_TTL * 1000 }), { expirationTtl: FAILURE_TTL }); } catch { /* Icons are optional. */ }
  }
  return new Response(null, { status: 404, headers: { "Cache-Control": `private, max-age=${FAILURE_TTL}` } });
}
