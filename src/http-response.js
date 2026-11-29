import { parseSetCookie } from "./cookies.js";

export function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Reading/parsing is shared; a valid response is never itself proof of business success. */
export async function readHttpResponse(res) {
  const text = await res.text();
  let data = null, parsed = true;
  try { data = text ? JSON.parse(text) : null; }
  catch { data = { raw: text }; parsed = false; }
  return {
    status: res.status, ok: res.ok, data, parsed, jsonOk: parsed, text,
    responseKind: !text ? "empty" : parsed ? "json" : /^\s*</.test(text) ? "html" : "text",
    contentType: (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(),
    location: res.headers.get("location"), headers: res.headers, setCookies: parseSetCookie(res),
  };
}
