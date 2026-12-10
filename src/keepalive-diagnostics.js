import { collectSecrets, redactText } from "./redaction.js";

export const KEEPALIVE_ERROR_BODY_LIMIT = 8192;
const MAX_ERROR_BYTES = 32 * 1024;
const MAX_STREAM_BYTES = 1024 * 1024;
const HEADER_FIELDS = { contentType: "content-type", requestId: "x-request-id", cfRay: "cf-ray", server: "server" };

function streamErrorResponse(message, channel, response) {
  return normalizeKeepaliveErrorResponse({ source: "http", body: message,
    contentType: response.headers.get("content-type") || "", statusText: response.statusText }, channel);
}

/** Read only Responses terminal events; streamed model text is never retained. */
async function readResponsesStream(response, channel) {
  if (!response.body) return { payload: null, errorResponse: streamErrorResponse("Responses stream returned no body", channel, response) };
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, buffer = "", event = "", data = "", terminal = null, streamError = "";
  const consumeEvent = () => {
    if (!data) { event = ""; return; }
    let payload;
    try { payload = JSON.parse(data); } catch { event = ""; data = ""; return; }
    const type = typeof payload?.type === "string" ? payload.type : event;
    if (type === "response.completed" || type === "response.incomplete") terminal = payload.response ?? payload;
    else if (type === "response.failed") streamError = payload.response?.error?.message || "Responses stream reported a failed response";
    event = ""; data = "";
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_STREAM_BYTES) { streamError = "Responses stream exceeded the inspection limit"; break; }
      buffer += decoder.decode(value, { stream: true });
      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, lineEnd); buffer = buffer.slice(lineEnd + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) { consumeEvent(); if (terminal || streamError) break; continue; }
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
      }
      if (terminal || streamError) break;
    }
    if (!terminal && !streamError) {
      buffer += decoder.decode();
      if (buffer.trim() || data) consumeEvent();
    }
  } catch (error) {
    streamError = error instanceof Error ? error.message : "Responses stream read failed";
  } finally {
    if (terminal || streamError) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (terminal) return { payload: terminal, errorResponse: null };
  return { payload: null, errorResponse: streamErrorResponse(streamError || "Responses stream ended without a terminal completion event", channel, response) };
}

/** Preserve error formatting for inspection, but never expose saved credentials or echoed input. */
export function safeKeepaliveRawText(value, channel = {}) {
  if (typeof value !== "string") return "";
  const secrets = [...collectSecrets(channel.auth), String(channel.options?.keepaliveMessage || "").trim(),
    String(channel.options?.proxyUrl || "").trim()].filter(Boolean);
  try { const proxy = new URL(channel.options?.proxyUrl); secrets.push(decodeURIComponent(proxy.username), decodeURIComponent(proxy.password)); } catch { /* No proxy URL. */ }
  const variants = [...new Set(secrets.filter(Boolean).flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret), secret.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&#39;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")]))]
    .sort((left, right) => right.length - left.length);
  return redactText(value, { secrets: variants })
    .replace(/\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}\b/gi, "[email]")
    .replace(/("(?:authorization|proxy-authorization|cookie|set-cookie|password|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|prompt)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/(^|\n)([\t ]*(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, "$1$2[redacted]")
    .replace(/\b((?:api[_-]?key|password|access[_-]?token|refresh[_-]?token|token|secret)\s*[=:]\s*)[^\s,;"'<>}&]+/gi, "$1[redacted]")
    .replace(/\b(?:sk|pat)[-_][A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/<>]*@/gi, "$1[redacted]@")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function normalizeKeepaliveErrorResponse(value, channel = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !["http", "network"].includes(value.source)) return null;
  const body = safeKeepaliveRawText(value.body, channel);
  const result = { source: value.source, body: body.slice(0, KEEPALIVE_ERROR_BODY_LIMIT),
    truncated: value.truncated === true || body.length > KEEPALIVE_ERROR_BODY_LIMIT,
    ...(value.bodyReadError === true ? { bodyReadError: true } : {}) };
  for (const field of ["statusText", ...Object.keys(HEADER_FIELDS)]) {
    if (typeof value[field] === "string") result[field] = safeKeepaliveRawText(value[field], channel).replace(/\s+/g, " ").slice(0, 160);
  }
  return result;
}

async function readErrorBody(response) {
  if (!response.body) return { body: "", truncated: false };
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, body = "", truncated = false, bodyReadError = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_BYTES - bytes;
      body += decoder.decode(value.subarray(0, remaining), { stream: true });
      bytes += Math.min(remaining, value.byteLength);
      if (bytes >= MAX_ERROR_BYTES) { truncated = true; break; }
    }
  } catch { bodyReadError = true; }
  finally {
    body += decoder.decode();
    if (truncated || bodyReadError) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { body, truncated, bodyReadError };
}

/** Successful model output stays transient. Failed JSON, HTML and text retain their original format. */
export async function readKeepaliveModelResponse(response, channel, { responsesStream = false } = {}) {
  if (response.ok && responsesStream && response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    return readResponsesStream(response, channel);
  }
  if (response.ok) {
    const payload = await response.json().catch(() => null);
    return { payload, errorResponse: payload?.error ? normalizeKeepaliveErrorResponse({ source: "http",
      body: JSON.stringify({ error: payload.error }), contentType: response.headers.get("content-type") || "", statusText: response.statusText }, channel) : null };
  }
  const raw = await readErrorBody(response);
  let payload = null;
  if (!raw.truncated && !raw.bodyReadError) try { payload = JSON.parse(raw.body); } catch { /* Non-JSON errors remain inspectable. */ }
  const metadata = Object.fromEntries(Object.entries(HEADER_FIELDS).map(([field, header]) => [field,
    response.headers.get(header) || (field === "requestId" ? response.headers.get("request-id") || "" : "")]));
  return { payload, errorResponse: normalizeKeepaliveErrorResponse({ ...raw, ...metadata, source: "http", statusText: response.statusText }, channel) };
}

export function keepaliveNetworkDiagnostic(error, channel) {
  const text = typeof error?.message === "string" ? `${error.name || "Error"}: ${error.message}` : "Error: request failed";
  const cause = typeof error?.cause?.message === "string" ? `\nCause: ${error.cause.message}` : "";
  const code = typeof error?.cause?.code === "string" ? `\nCode: ${error.cause.code}` : "";
  return normalizeKeepaliveErrorResponse({ source: "network", body: text + cause + code }, channel);
}
