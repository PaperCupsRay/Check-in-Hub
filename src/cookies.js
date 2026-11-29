/** Cookie mechanics only. Session invalidation and WAF policy belong to callers. */
export function parseSetCookie(res) {
  const headers = res.headers;
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") || ""];
  const pairs = [];
  for (const value of values) {
    let start = 0, quoted = false;
    const text = String(value);
    for (let i = 0; i <= text.length; i++) {
      if (text[i] === '"' && text[i - 1] !== "\\") quoted = !quoted;
      if (i === text.length || !quoted && text[i] === "," && /^\s*[^\s;,=]+\s*=/.test(text.slice(i + 1))) {
        const first = text.slice(start, i).split(";")[0].trim();
        if (first.indexOf("=") > 0) pairs.push(first);
        start = i + 1;
      }
    }
  }
  return pairs;
}

export function mergeCookie(existing, setPairs = []) {
  const map = new Map();
  for (const part of [...String(existing || "").split(";"), ...setPairs]) {
    const item = String(part).trim(), separator = item.indexOf("=");
    if (separator > 0) map.set(item.slice(0, separator).trim(), item.slice(separator + 1));
  }
  return [...map].map(([key, value]) => `${key}=${value}`).join("; ");
}

export function normalizeCookie(input) {
  let text = String(input || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim().replace(/^cookie\s*:\s*/i, "");
  if (text.includes("\n")) {
    text = text.split("\n").map(line => {
      line = line.trim();
      if (!line || /^(name|cookie)\b/i.test(line) && !line.includes("=")) return "";
      if (line.includes("\t")) {
        const [name, ...value] = line.split("\t");
        return name && value.length ? `${name.trim()}=${value.join("\t").trim()}` : "";
      }
      return line.includes("=") ? line.replace(/;\s*$/, "") : "";
    }).filter(Boolean).join("; ");
  }
  return text.split(";").map(part => part.trim()).filter(part => {
    const name = part.split("=")[0].trim().toLowerCase();
    return name && !name.startsWith("_cfpre_");
  }).join("; ");
}

/** Apply only when moving credentials to another execution exit/IP. */
export function stripIpBoundCookies(cookie) {
  return String(cookie || "").split(";").map(part => part.trim()).filter(Boolean).filter(part => {
    const name = part.split("=")[0].trim().toLowerCase();
    return !(name === "cf_clearance" || name.startsWith("__cf") || name.startsWith("_cf"));
  }).join("; ");
}
