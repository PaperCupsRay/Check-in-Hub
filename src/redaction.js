/** Shared secret discovery and text/value sanitization; output surfaces supply their own policy. */
export function collectSecrets(value, { allValues = false } = {}) {
  const secrets = new Set();
  // This function is serialized into the panel. Nested named callbacks would depend on Wrangler's __name helper.
  const pending = [["", value]];
  while (pending.length) {
    const [key, item] = pending.pop();
    if (typeof item === "string") {
      const sensitive = /password|pass|cookie|session|token|secret|username|email|authorization|api.?key/i.test(key);
      if (item && (sensitive || allValues && item.length >= 4)) secrets.add(item);
      if (/cookie/i.test(key)) for (const pair of item.split(";")) {
        const separator = pair.indexOf("="), token = separator >= 0 ? pair.slice(separator + 1).trim() : "";
        if (token) secrets.add(token);
      }
    } else if (Array.isArray(item)) {
      for (const child of item) pending.push([key, child]);
    } else if (item && typeof item === "object") {
      for (const entry of Object.entries(item)) pending.push(entry);
    }
  }
  for (const secret of [...secrets]) {
    try { secrets.add(encodeURIComponent(secret)); } catch { /* malformed unicode still matches literally */ }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactText(value, { secrets = [], replacement = "[redacted]", stripUrls = false, urlReplacement = "[url]",
  stripEmails = false, stripHtml = false, assignments = false, collapseWhitespace = false, maxLength = Infinity } = {}) {
  let text = String(value ?? "");
  for (const secret of secrets) if (secret) text = text.split(secret).join(replacement);
  text = text.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, `$1 ${replacement}`)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, replacement);
  if (stripUrls) text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+/gi, urlReplacement);
  if (stripEmails) text = text.replace(/(?:[\w.-]+@)[\w.-]+\.[a-z]{2,}/gi, "[email]");
  if (assignments) text = text.replace(/(?:password|cookie|token|session|secret)\s*[=:]\s*[^\s,;]+/gi, `credential=${replacement}`);
  if (stripHtml) text = text.replace(/<[^>]*>/g, " ");
  if (collapseWhitespace) text = text.replace(/\s+/g, " ");
  return text.slice(0, maxLength);
}

export function redactValue(value, sanitizeText, { maxDepth = 5, maxItems = 20,
  excludedKeys = /^raw$|token|cookie|secret|password|authorization|^auth$|session|api.?key|^headers?$|credential|email|base.?url|^url$/i } = {}, depth = 0) {
  if (depth > maxDepth) return undefined;
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.slice(0, maxItems).map(item => redactValue(item, sanitizeText, { maxDepth, maxItems, excludedKeys }, depth + 1));
  if (typeof value !== "object") return undefined;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !excludedKeys.test(key)).map(([key, item]) =>
    [key, redactValue(item, sanitizeText, { maxDepth, maxItems, excludedKeys }, depth + 1)]).filter(([, item]) => item !== undefined));
}
