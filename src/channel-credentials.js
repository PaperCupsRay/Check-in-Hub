import { stripIpBoundCookies } from "./cookies.js";

/** Self-contained so the panel and server apply exactly the same credential rules. */
export function createCredentialHelpers(stripIpBoundCookies = value => value) {
  const TOKEN_FIELDS = ["cookie", "userId", "newApiUser", "token", "accessToken", "refreshToken", "authSession", "accessExpiresAt", "expiresIn", "tokenType", "csrfToken", "csrf"];
  const helpers = {
    channelTokenPatch(channel, tokens, { crossExit = false, expectedAuth = null } = {}) {
      if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return {};
      if (expectedAuth && ["username", "email", "password", "identifier"].some(key => channel.auth?.[key] !== expectedAuth[key])) return {};
      const patch = Object.fromEntries(TOKEN_FIELDS.filter(key => tokens[key] != null && ["string", "number"].includes(typeof tokens[key]))
        .map(key => [key, tokens[key]]));
      if (Object.hasOwn(tokens, "authSession") && tokens.authSession == null) patch.authSession = "";
      if (channel.type === "newapi") {
        if (Object.hasOwn(patch, "accessToken") || Object.hasOwn(patch, "token")) patch.token = patch.accessToken = patch.accessToken ?? patch.token;
        if (Object.hasOwn(patch, "userId") || Object.hasOwn(patch, "newApiUser")) patch.userId = patch.newApiUser = patch.userId ?? patch.newApiUser;
      }
      if (crossExit && Object.hasOwn(patch, "cookie")) {
        const fresh = stripIpBoundCookies(patch.cookie);
        if (fresh) patch.cookie = fresh;
        else delete patch.cookie;
      }
      if (expectedAuth) {
        const groups = channel.type === "newapi" ? [["token", "accessToken"], ["userId", "newApiUser"], ["authSession", "auth_session"]] : [["authSession", "auth_session"]];
        for (const keys of groups) {
          if (keys.some(key => channel.auth?.[key] !== expectedAuth[key])) for (const key of keys) delete patch[key];
        }
        for (const key of Object.keys(patch)) if (channel.auth?.[key] !== expectedAuth[key]) delete patch[key];
      }
      return patch;
    },

    applyChannelTokens(channel, tokens, options) {
      const patch = helpers.channelTokenPatch(channel, tokens, options);
      const auth = { ...(channel.auth || {}), ...patch };
      if (Object.hasOwn(patch, "authSession")) delete auth.auth_session;
      return { ...channel, auth };
    },
  };
  return helpers;
}

export const { channelTokenPatch, applyChannelTokens } = createCredentialHelpers(stripIpBoundCookies);

/** Compare JSON credentials by value rather than the order in which keys were saved. */
export function authSnapshot(auth) {
  const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
  return JSON.stringify(ordered(auth || {}));
}

/** Queue records bind to an account without storing its credentials a second time. */
export async function channelAuthFingerprint(channel) {
  const bytes = new TextEncoder().encode(authSnapshot(channel.auth));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
}
