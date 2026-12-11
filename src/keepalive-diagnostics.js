import { collectSecrets, redactText } from "./redaction.js";

export const KEEPALIVE_ERROR_BODY_LIMIT = 8192;
const MAX_ERROR_BYTES = 32 * 1024;
const MAX_STREAM_BYTES = 1024 * 1024;
export const KEEPALIVE_STREAM_IDLE_TIMEOUT_MS = 180_000;
const HEADER_FIELDS = { contentType: "content-type", requestId: "x-request-id", cfRay: "cf-ray", server: "server" };

function responseMetadata(response) {
  return { source: "http", statusText: response.statusText,
    ...Object.fromEntries(Object.entries(HEADER_FIELDS).map(([field, header]) => [field,
      response.headers.get(header) || (field === "requestId" ? response.headers.get("request-id") || "" : "")])) };
}
function readWithIdleTimeout(reader, idleTimeoutMs, signal) {
  let timer, onAbort;
  const stopped = new Promise((_, reject) => {
    if (idleTimeoutMs > 0) timer = setTimeout(() => reject(Object.assign(
      new Error(`Responses stream idle for ${idleTimeoutMs}ms`), { name: "TimeoutError" })), idleTimeoutMs);
    if (signal) {
      onAbort = () => reject(signal.reason || new Error("Responses stream aborted"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return Promise.race([reader.read(), stopped]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

/** Heartbeats keep the connection alive; only an explicit terminal response confirms inference. */
async function readResponsesStream(response, channel, { idleTimeoutMs, signal }) {
  const startedAt = Date.now(), reader = response.body?.getReader(), decoder = new TextDecoder();
  let bytes = 0, events = 0, heartbeats = 0, malformed = 0, buffer = "", event = "", data = [];
  let terminal = null, providerError = null, stopped = false, streamError = "", skipLF = false;
  const types = new Set();
  const consumeEvent = () => {
    const raw = data.join("\n"), namedType = event;
    data = []; event = "";
    if (!raw) return;
    if (raw.trim() === "[DONE]") { stopped = true; return; }
    let payload;
    try { payload = JSON.parse(raw); } catch { malformed++; return; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) { malformed++; return; }
    events++;
    const type = typeof payload.type === "string" && payload.type ? payload.type : namedType;
    if (type.length <= 80 && /^(?:response\.[a-z_.]+|error|keepalive|ping)$/.test(type) && types.size < 16) types.add(type);
    if (type === "keepalive" || type === "ping") heartbeats++;
    const value = payload.response;
    if (payload.error || value?.error || ["error", "response.error", "response.failed", "response.cancelled", "response.canceled"].includes(type)) {
      const error = value?.error || payload.error || payload;
      providerError = Object.fromEntries(["code", "type", "message"].filter(key => typeof error?.[key] === "string").map(key => [key, error[key]]));
      if (!providerError.message) providerError.message = typeof error === "string" ? error : `Responses stream reported ${type || "an error"}`;
      stopped = true;
    } else if (["response.completed", "response.done", "response.incomplete"].includes(type)) {
      // Project only validation fields. Never retain terminal model text or encrypted reasoning.
      const result = value || payload;
      terminal = { object: result.object, id: result.id, status: result.status,
        output: Array.isArray(result.output) ? [] : null,
        ...(result.incomplete_details ? { incomplete_details: { reason: result.incomplete_details.reason } } : {}) };
      stopped = true;
    }
  };
  const consumeLine = line => {
    if (!line) { consumeEvent(); return; }
    if (line.startsWith(":")) { heartbeats++; return; }
    const colon = line.indexOf(":"), field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };
  const consumeLines = (eof = false) => {
    while (!stopped && buffer) {
      if (skipLF) { if (buffer[0] === "\n") buffer = buffer.slice(1); skipLF = false; }
      const end = buffer.search(/[\r\n]/);
      if (end < 0) break;
      const line = buffer.slice(0, end);
      skipLF = buffer[end] === "\r";
      buffer = buffer.slice(end + 1);
      consumeLine(line);
    }
    if (eof && !stopped) {
      if (buffer) consumeLine(buffer);
      buffer = "";
      consumeEvent();
    }
  };
  try {
    if (!reader) throw new Error("Responses stream returned no body");
    for (;;) {
      const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs, signal);
      if (done) { buffer += decoder.decode(); consumeLines(true); break; }
      bytes += value.byteLength;
      if (bytes > MAX_STREAM_BYTES) throw new Error("Responses stream exceeded the inspection limit");
      buffer += decoder.decode(value, { stream: true });
      consumeLines();
      if (stopped) break;
    }
  } catch (error) {
    streamError = `${error?.name || "Error"}: ${error?.message || "Responses stream read failed"}`;
  } finally {
    // Cancellation must not wait for an upstream that keeps its socket open after a terminal event.
    if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  if (terminal) return { payload: terminal, errorResponse: null };
  const detail = providerError ? JSON.stringify({ error: providerError }, null, 2)
    : streamError || "Responses stream ended without a terminal completion event";
  const body = `${detail}\n\nResponses SSE diagnostic\nElapsed: ${Date.now() - startedAt}ms\nBytes: ${bytes}\nData events: ${events}\nHeartbeats: ${heartbeats}\nMalformed events: ${malformed}\nEvent types: ${[...types].join(", ") || "(none)"}`;
  return { payload: providerError ? { error: providerError } : null, streamFailure: true,
    errorResponse: normalizeKeepaliveErrorResponse({ ...responseMetadata(response), body }, channel) };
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
export async function readKeepaliveModelResponse(response, channel, { responsesStream = false, idleTimeoutMs = KEEPALIVE_STREAM_IDLE_TIMEOUT_MS, signal } = {}) {
  if (response.ok && responsesStream && response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    return readResponsesStream(response, channel, { idleTimeoutMs, signal });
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
