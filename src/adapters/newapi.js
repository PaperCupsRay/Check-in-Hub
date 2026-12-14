import { formatUsd as sharedFormatUsd, numberOrNull } from "../quota.js";
import { readHttpResponse as readJson, joinUrl } from "../http-response.js";
import { mergeCookie, normalizeCookie } from "../cookies.js";
import { channelFetch } from "../channel-transport.js";
import { applyChannelTokens } from "../channel-credentials.js";
import { classifyCheckinFailure } from "../checkin-errors.js";
import { queryRecentUsage } from "../usage.js";
/**
 * New API (one-api fork) check-in adapter
 * Observed from:
 *  - https://free.lyclaude.site
 *  - https://api.gemai.cc (哈基米)
 *  - https://api.pie-xian.com (v1.0.1, OAuth-only, no password login)
 *
 * Auth differs by upstream version, and this is the usual cause of failures:
 *  - v0.9.x and earlier: session Cookie, with `New-Api-User: <id>` required
 *    alongside it. `Authorization` was only a fallback when no session existed.
 *  - Modern dashboard auth (e.g. FreeGG rc.49): short-lived access JWTs,
 *    renewed with POST /api/user/auth/refresh using the refresh Cookie.
 *    The optional X-Auth-Session header checks identity; it is not a credential.
 *    These versions need not expose the legacy GET /api/user/token UI.
 *    Model API keys are separate from dashboard authentication.
 *
 * Login (optional): POST /api/user/login { username, password }
 * Self: GET /api/user/self
 * Status: GET /api/user/checkin?month=YYYY-MM
 * Check-in: POST /api/user/checkin  (?turnstile= only when the site enables it;
 *           check /api/status → turnstile_checkin before assuming it is needed)
 */

function siteHost(channel) {
  try { return new URL(channel.baseUrl).hostname.toLowerCase(); }
  catch { return ""; }
}

function dailyAllowanceProof(payload, tz) {
  const items = payload?.data?.items;
  if (!Array.isArray(items)) return null;
  const today = currentDate(tz);
  for (const record of items) {
    const timestamp = Number(record.created_at);
    if (Number(record.type) !== 1 || !Number.isFinite(timestamp) || timestamp <= 0 ||
        timestamp > Date.now() / 1000 + 60) continue;
    let date;
    try {
      date = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date(timestamp * 1000));
    } catch { date = new Date(timestamp * 1000).toISOString().slice(0, 10); }
    if (date !== today) continue;
    let other = record.other;
    if (typeof other === "string") {
      try { other = JSON.parse(other); } catch { other = null; }
    }
    const part = Array.isArray(other?.content_parts)
      ? other.content_parts.find(p => p?.key === "Daily allowance {{quota}}") : null;
    const content = String(record.content || "");
    if (!part && !/^\s*Daily allowance\s+/i.test(content)) continue;
    // FreeGG logs quota:0 even when $20 was granted. Parse the explicit currency value,
    // not record.quota and not a hard-coded $20, to report the real reward.
    const amount = String(part?.params?.quota || content).match(/[$＄]\s*(\d+(?:\.\d+)?)/);
    const dollars = amount ? Number(amount[1]) : null;
    const reward = dollars != null && Number.isFinite(dollars) ? dollars * 500000 : null;
    return { date, reward, content };
  }
  return null;
}

function currentMonth(tz = "Asia/Shanghai") {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
    });
    // en-CA => YYYY-MM-DD-ish parts
    const parts = fmt.formatToParts(new Date());
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    return `${y}-${m}`;
  } catch {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  }
}

function currentDate(tz = "Asia/Shanghai") {
  try {
    // en-CA formats as YYYY-MM-DD, matching the API's checkin_date
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function quotaUsd(quota, perUnit = 500000) {
  return sharedFormatUsd(quota, { perUnit });
}

/**
 * sota 变体（sotamodel.net）的奖励说明。
 * 该端点回 reward_credits（积分）+ reward_quota（额度），原来两个都被丢掉，
 * 日志只剩一句「今日已签到」，看不出到底发了多少。
 */
function sotaReward(d = {}) {
  const parts = [];
  if (d.reward_credits != null) parts.push(`${d.reward_credits} 积分`);
  const money = d.reward_quota != null ? quotaUsd(d.reward_quota) : null;
  if (money) parts.push(money);
  return parts.length ? `，奖励 ${parts.join(" / ")}` : "";
}

function todayReward(st, tz) {
  const today = currentDate(tz);
  const rec = (st?.records || []).find((r) => (r.checkin_date || r.check_in_date) === today);
  if (!rec) return null;
  return rec.quota_awarded ?? rec.quota ?? null;
}

/**
 * 把签到状态查询拼成有信息量的一句话。
 *
 * 「今日已签到」单独一句看不出到底拿到多少，而状态接口的 records 里就有当天的
 * quota_awarded（HAR 实测：justwoker 返回整月每天的奖励额度）。这里把当天奖励、
 * 本月次数、本月累计一并带出，日志才能自证「确实签到并拿到奖励」。
 */
function statusSummary(st, tz) {
  const parts = [];
  const todayQuota = todayReward(st, tz);
  if (st.checkedInToday) {
    const money = quotaUsd(todayQuota);
    parts.push(money ? `今日已签到，奖励 ${money}` : "今日已签到");
  } else {
    parts.push("今日未签到");
  }
  if (st.checkinCount != null) parts.push(`本月 ${st.checkinCount} 次`);
  const monthMoney = st.totalQuota != null ? quotaUsd(st.totalQuota) : null;
  if (monthMoney) parts.push(`本月累计 ${monthMoney}`);
  return parts.join(" · ");
}

function pickAuth(channel) {
  const auth = channel.auth || {};
  const token = String(auth.token || auth.accessToken || "").trim().replace(/^Bearer\s+/i, "");
  // JWT claims are only a scheduling hint, never proof of authentication.
  let claims = {};
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    claims = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "=")));
  } catch { /* Personal access tokens need not be JWTs. */ }
  const cookie = normalizeCookie(auth.cookie || auth.session || "");
  const modern = !!(auth.authSession || auth.auth_session || auth.accessExpiresAt || auth.access_expires_at ||
    (claims.token_use === "access" && [].concat(claims.aud || []).includes("new-api-dashboard")) ||
    /(^|;\s*)(?:__Host-|__Secure-)?new_api_[^=]*=/i.test(cookie));
  return {
    username: auth.username || auth.email || "",
    password: auth.password || "",
    cookie,
    userId: String(auth.userId || auth.newApiUser || "").trim(),
    token,
    accessToken: token,
    accessExpiresAt: Number(claims.exp || auth.accessExpiresAt || auth.access_expires_at || 0) || 0,
    authSession: auth.authSession || auth.auth_session || "",
    turnstileToken: auth.turnstileToken || "",
    modern,
  };
}

// Pass refreshed credentials to every request in this action, without a global cache.
function sessionChannel(channel, ensured) {
  return applyChannelTokens(channel, { ...ensured.tokens,
    ...(ensured.cookie ? { cookie: ensured.cookie } : {}),
  });
}

const MODERN_CREDENTIAL_GUIDE =
  "新版 New API 的会话 ID（session.sid）不是登录凭证。自动续期需要完整登录 Cookie，" +
  "请在已登录的目标站 F12 → Application → Cookies 复制整站 Cookie（含 HttpOnly 项）填入 Cookie 栏；" +
  "new_api_has_session 只是标记，不能单独用于登录。访问令牌须使用 /api/user/auth/refresh 的最新 access_token，" +
  "不能用模型调用的 sk- API Key 替代。";

function authHeaders(channel, cookie, { method = "GET", token } = {}) {
  const auth = pickAuth(channel);
  // Align with real browser traffic (pie-xian HAR used Chrome 150)
  const headers = {
    Accept: "application/json, text/plain, */*",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-store",
    "sec-ch-ua": '"Chromium";v="150", "Not A(Brand";v="24", "Google Chrome";v="150"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
  }
  if (cookie || auth.cookie) headers.Cookie = cookie || auth.cookie;
  // HTTP 头名不区分大小写：写两次会被 fetch 合并成 "1750, 1750"，
  // 服务端 strconv.Atoi 解析失败并返回「New-Api-User 格式错误」。只能写一次。
  if (auth.userId) headers["New-Api-User"] = String(auth.userId);
  // Refresh uses cookies, not an expired Bearer. Explicit null omits Authorization.
  const bearer = token === null ? "" : token || auth.token;
  if (bearer) headers.Authorization = `Bearer ${String(bearer).replace(/^Bearer\s+/i, "")}`;
  const origin = String(channel.baseUrl || "").replace(/\/+$/, "");
  if (origin) {
    headers.Origin = origin;
    headers.Referer = `${origin}${auth.modern ? "/profile" : "/console/personal"}`;
  }
  return headers;
}

function responseTextHint(data) {
  if (data == null) return "";
  if (typeof data === "string") return data;
  if (typeof data.raw === "string") return data.raw;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function looksLikeHtmlChallenge(data, status) {
  const raw = responseTextHint(data);
  // Only treat as CF challenge when body looks like interstitials / HTML, not bare 403 JSON APIs
  if (/just a moment|cf-browser-verification|attention required|cdn-cgi\/challenge|enable javascript and cookies/i.test(raw)) {
    return true;
  }
  if (/<!doctype html|<html[\s>]|cloudflare/i.test(raw) && (status === 403 || status === 503 || status === 429)) {
    return true;
  }
  return false;
}

/**
 * 全局 turnstile_check 可能只保护登录/注册，不能据此判断签到需要验证。
 * 只有不带 token 的签到 POST 被业务层明确拒绝（例如 HTTP 200 +
 * success:false + message:"Turnstile token 为空"）后才进入验证码流程。
 *
 * 注意这不是凭证问题，也不代表站点「打开网页就自动签到」：站点前端本身就是
 * 先不带 token POST 一次，拿到含 "Turnstile" 的报错后才弹出人机校验框、带
 * token 重发。所以页面上平时看不到 Turnstile 组件 —— 它是惰性挂载的。
 * 纯 HTTP 通道（worker / gha_api）无法产出 token，只能走浏览器通道。
 */
function turnstileRejected(data) {
  const raw = responseTextHint(data);
  if (/<!doctype html|<html[\s>]/i.test(raw)) return false;
  const message = typeof data === "string" ? data :
    [data?.message, data?.msg, data?.error, data?.code, data?.data?.message]
      .filter(value => typeof value === "string").join(" ");
  return /turnstile/i.test(message);
}

/**
 * 站点用 Google reCAPTCHA（而非 Cloudflare Turnstile）时的拒绝判定。
 *
 * 与 turnstileRejected 分开写而不是并成一个正则：两者解法完全不同。Turnstile 能
 * 自挂组件拿 token 再自己带 token POST；reCAPTCHA v2 的 token 与「哪个页面渲染的」
 * 强绑定（服务端校验 origin），自挂 widget 拿到的 token 会被判低分，所以只能驱动
 * 站点自己的 UI（scripts/browser-checkin.py 的 recaptcha_site_ui_checkin）。
 * 文案若混成一句「人机校验」，会误导人去配 Turnstile sitekey。
 *
 * 实测形态（new.xinjianya.top，2026-09-27）：POST /api/user/checkin 不带 token →
 * success:false 且 message 点名 recaptcha；带上 token 则 200 签到成功。
 */
function recaptchaRejected(data) {
  const raw = responseTextHint(data);
  if (!/recaptcha|g-recaptcha/i.test(raw)) return false;
  return !/<!doctype html|<html[\s>]/i.test(raw);
}
/**
 * 站点要求「人机验证 token 不齐 / 校验失败」时的判定（星见雅 2026-10-15 起）。
 *
 * 站点把签到的人机验证扩成了**多家同时**（/api/status 里 checkin_turnstile_check 与
 * checkin_hcaptcha_check 同时为真），服务端要求两个 token 都非空：
 *     不带 token / 只带一家            → 「人机验证 token 为空」
 *     turnstile + hcaptcha 都带假的    → 「Turnstile 校验失败，请刷新重试！」
 * 前者不含 "turnstile" 字样，turnstileRejected 匹配不到，会被当成普通业务失败丢给
 * gha_api 再失败一次 —— 而纯 HTTP 通道根本产不出 token，那一趟是白跑的。
 * 所以这里单独认一句，让 src/index.js 直接分发到 gha_browser。
 */
function humanVerificationRejected(data) {
  const raw = responseTextHint(data);
  if (/<!doctype html|<html[\s>]/i.test(raw)) return false;
  if (/人机验证[^"]*为空/.test(raw)) return true;
  return /(turnstile|hcaptcha|recaptcha)[^"]*(校验失败|无效)/i.test(raw);
}

const HUMAN_VERIFICATION_GUIDE =
  "该站的签到挂了多家同时生效的人机验证（星见雅 2026-10-15 起：Turnstile + hCaptcha，" +
  "服务端要求两个 token 都非空，且先校验 Turnstile）。纯 HTTP 通道产不出 token，" +
  "已转 GitHub Actions · 浏览器通道：脚本按 /api/status 的 checkin_*_check 把每一家都" +
  "自挂组件、拿到全部 token 后一起提交（POST /api/user/checkin?turnstile=…&hcaptcha=…）。" +
  "注意 Cloudflare 对机房出口常静默不签发 Turnstile 挑战，该渠道建议保留住宅代理。";

/**
 * 站点自己加了一层图片验证码时的拒绝判定（jianzhile.vip 这类 NewAPI 定制版）。
 *
 * 与 Turnstile / reCAPTCHA 都不同：这层是站点后端自己实现的图形验证码，既不挂
 * Cloudflare 组件、也不挂 Google 组件，所以「自挂组件拿 token」「点站点勾选框」
 * 两条路都走不通 —— 唯一的解法是取图 → OCR → 带 captcha_id 提交，见
 * scripts/browser-checkin.py 的 captcha_checkin()。
 *
 * 2026-10-15 在 jianzhile.vip 实测（NewAPI local-0.0.29）：
 *   · /api/status 的 turnstile_check 是 false，站点前端也看不到任何验证码组件；
 *   · 但 /api/user/checkin 的状态回话里有 captcha_enabled: true；
 *   · 签到接口**只认浏览器会话**：带访问令牌（Bearer + New-Api-User）一律回
 *     「请打开网站后再签到」，换成 session cookie 立刻返回验证码图片；
 *   · 状态查询两种凭证都认 —— 所以「状态查得到、签到报请打开网站」正是这道闸门的
 *     特征，不是令牌过期，别去引导用户重新生成访问令牌。
 */
function captchaRejected(data) {
  const raw = responseTextHint(data);
  if (/<!doctype html|<html[\s>]/i.test(raw)) return false;
  // 「请从网站页面发起签到」是站点 2026-10-15 新增的来源闸（实测认 Origin / Referer，
  // 换成别的站点即被拒）。它同样只能靠浏览器通道解决，所以并入这一组；
  // 但文案要分开说 —— 它是来源问题，不是会话问题，别引导用户去换 cookie。
  return /请打开网站后再签到|请从网站页面发起签到|请输入验证码|验证码错误|验证码不正确|验证码已失效|请刷新后重试/.test(
    raw
  );
}

const CAPTCHA_GUIDE =
  "该站在签到接口上自己加了一层图片验证码（/api/user/checkin 的状态回话里 " +
  "captcha_enabled=true），纯 HTTP 通道产不出答案，且该接口只认浏览器会话、" +
  "不认访问令牌。已转 GitHub Actions · 浏览器通道：脚本会在页面上下文里取验证码图片、" +
  "OCR 识别后带 captcha_id 提交，答错自动换一张重试。注意该站的 Cookie 栏必须填" +
  "浏览器里已登录的 session（访问令牌对签到接口无效，状态查询仍可用）；" +
  "若渠道里还填了账密，脚本会在会话失效时自动换新 session 并写回配置。" +
  "该站 2026-10-15 起还要求请求从站点页面发起（认 Origin / Referer），" +
  "浏览器通道的页内 fetch 天然满足。";

const RECAPTCHA_GUIDE =
  "该站用 Google reCAPTCHA v2 保护签到，纯 HTTP 通道产不出 token：必须真实浏览器点一次" +
  "勾选框，且 token 与渲染它的页面 origin 绑定，不能自挂组件代劳。已转 GitHub Actions · " +
  "浏览器通道，由脚本点站点自己的签到按钮与勾选框完成。";

/**
 * 「未登录且未提供 access token」不代表服务端不读 Cookie。
 * 服务端先解 session，解不出才回退看 Authorization，两者都拿不到时报这一句。
 * 站点自身前端就是靠 Cookie(withCredentials) + New-Api-User 完成签到的，
 * 所以这句话只说明「当前带的凭证无效」，Cookie 和访问令牌都可能是解法。
 */
function needsAccessTokenHint(data) {
  const raw = responseTextHint(data);
  if (!/access\s*token/i.test(raw)) return false;
  // HTML 挑战页里也可能出现该词，仅在 JSON 业务响应里判定
  return !/<!doctype html|<html[\s>]/i.test(raw);
}

const CREDENTIAL_GUIDE =
  "凭证无效或已过期。两种方式任选其一：" +
  "①（与浏览器一致）在已登录的站点按 F12 → Application → Cookies 复制含 session=... 的 Cookie，" +
  "并从任意请求头复制 new-api-user 的数字 ID 填入「New-Api-User」；" +
  "②在站点「个人设置 → 生成访问令牌」生成令牌，填入「访问令牌」字段。";

function httpErrorMessage(action, res) {
  const data = res?.data || {};
  const status = res?.status;
  const serverMsg = data.message || data.msg || data.error || "";
  if (status === 404) {
    if (action === "login") {
      return (
        "登录接口 404：该站可能只支持 GitHub/LinuxDo OAuth，不提供账密登录。" +
        `请改用 Cookie 或访问令牌：${CREDENTIAL_GUIDE}`
      );
    }
    return `${action} 接口不存在 (HTTP 404)${serverMsg ? `：${serverMsg}` : ""}。请确认 Base URL 是否为 API 根地址（如 https://api.pie-xian.com）。`;
  }
  // 多家同时的人机验证（星见雅）也要排在鉴权/CF 分支前面：它的回话是
  // 「人机验证 token 为空」，不含 turnstile 字样，会被下面各分支误判成凭证问题。
  if (humanVerificationRejected(data)) {
    return `${serverMsg || "人机验证未通过"} · ${HUMAN_VERIFICATION_GUIDE}`;
  }
  // Turnstile 拦截要先判：它是 HTTP 200 + success:false，凭证其实是好的，
  // 不能被下面的凭证/CF 分支误报成「Cookie 失效」或「出口 IP 不匹配」。
  if (turnstileRejected(data)) {
    return (
      `${serverMsg || "Turnstile 校验未通过"} · 该站已开启签到人机校验` +
      `（签到接口实际要求 Turnstile；全局 turnstile_check 不能作为签到判据），纯 HTTP 通道产不出 token。` +
      `站点前端是「先试签到→被拒→才弹验证框」的惰性挂载，所以页面上平时看不到组件，` +
      `看不到 ≠ 服务端不校验。注意 gha_browser 通道也未必能解：Cloudflare 对 GitHub ` +
      `Actions 的机房 IP 常静默不签发挑战（组件能渲染但永远等不到 token），` +
      `gorouter / SeekAi / JustDoWork 均已实测失败。只能用住宅 IP（本机或家宽 VPS）跑浏览器流程。`
    );
  }
  // reCAPTCHA 与 Turnstile 同样是「HTTP 200 + success:false」，也必须排在鉴权/CF
  // 分支前面，否则会被误报成「Cookie 失效」，把一条换浏览器通道就能过的失败
  // 引导去重配凭证。
  if (recaptchaRejected(data)) {
    return `${serverMsg || "reCAPTCHA 校验未通过"} · ${RECAPTCHA_GUIDE}`;
  }
  // 图片验证码同样要排在鉴权/CF 分支前面：它的回话是「请打开网站后再签到」，
  // 而那句话看着像凭证问题，实际是站点在要求浏览器会话 + 图形验证码。
  // 排后面会被 needsAccessTokenHint 或 CF 分支抢走，把用户引向重配令牌。
  if (captchaRejected(data)) {
    return `${serverMsg || "需要图片验证码"} · ${CAPTCHA_GUIDE}`;
  }
  // 再判鉴权：应用层返回的 JSON 401 是凭证问题，跟 Cloudflare 无关，
  // 否则会被下面的 CF 分支误报成「出口 IP 不匹配」。
  if (needsAccessTokenHint(data)) {
    // 「invalid access token」= 只有 Authorization 被识别且校验失败；
    // 「not logged in and no access token」= session 与令牌都没拿到。
    if (/无效|invalid/i.test(serverMsg)) {
      return `${serverMsg} · 访问令牌无效或已失效；也可改用浏览器 Cookie + New-Api-User。`;
    }
    return `${serverMsg ? `${serverMsg} · ` : ""}${CREDENTIAL_GUIDE}`;
  }
  if (looksLikeHtmlChallenge(data, status) || status === 403) {
    return (
      (serverMsg ? `${serverMsg} · ` : "") +
      `原因：当前纯 HTTP 出口被目标站拦截，可能与出口 IP 或人机验证限制有关；` +
      `粘贴 session/cf_clearance 通常也无效。` +
      `请改用面板渠道上的「浏览器直连」：在已登录的目标站点控制台运行脚本查询状态/签到。`
    );
  }
  return serverMsg || `${action} 失败 HTTP ${status}`;
}

/**
 * 部分 NewAPI 变体（如哈基米 api.gemai.cc）会把 wallet 额度放在 gift_quota / total_quota，
 * 而 data.quota 恒为 0。展示时优先用可用额度字段，避免面板显示 0。
 */
function pickDisplayQuota(u = {}) {
  const candidates = [
    u.quota,
    u.gift_quota,
    u.total_quota,
    u.aff_quota,
    u.aff_history_quota,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n !== 0) return n;
  }
  // 全是 0 / 空时仍回传 0，便于区分「真的没额度」
  if (u.quota != null) return Number(u.quota) || 0;
  if (u.gift_quota != null) return Number(u.gift_quota) || 0;
  if (u.total_quota != null) return Number(u.total_quota) || 0;
  return null;
}

function normalizeUser(payload) {
  const u = payload?.data || payload || {};
  const displayQuota = pickDisplayQuota(u);
  return {
    id: u.id,
    username: u.username || u.display_name || "",
    displayName: u.display_name || u.username || "",
    group: u.group,
    // 面板展示用（可能来自 gift_quota / total_quota）
    quota: displayQuota,
    // 原始 wallet 字段，避免被 0 覆盖后丢失
    walletQuota: u.quota,
    giftQuota: u.gift_quota ?? null,
    totalQuota: u.total_quota ?? null,
    usedQuota: u.used_quota,
    requestCount: u.request_count,
    role: u.role,
    status: u.status,
    // 保留原始字段，前端可按 quota_per_unit 换算美元展示
    raw: u,
  };
}

function normalizeStatus(payload) {
  const d = payload?.data || payload || {};
  const stats = d.stats || d;
  return {
    enabled: d.enabled !== false,
    checkedInToday: !!(stats.checked_in_today ?? d.checked_in_today),
    records: stats.records || d.records || d.checkins || [],
    checkinCount:
      stats.checkin_count ??
      stats.total_checkins ??
      d.checkin_count ??
      (stats.records ? stats.records.length : null),
    totalQuota: stats.total_quota ?? d.total_quota ?? null,
    minQuota: d.min_quota ?? null,
    maxQuota: d.max_quota ?? null,
    month: d.month || null,
    // 站点自己加的图片验证码开关（jianzhile.vip 实测有）。带上它，日志/面板才能
    // 一眼看出「签到要过图形验证码」，而不是把它当成凭证或 CF 问题。
    captchaEnabled: d.captcha_enabled === true,
    raw: d,
  };
}

function normalizeCheckin(payload) {
  const d = payload?.data || payload || {};
  const msg = payload?.message || "";
  const reward = d.quota_awarded ?? d.quota ?? null;
  // 词表故意收窄：裸「重复」会命中「请勿重复提交」这类限流措辞，把**没签到**误报成
  // 已签到，用户就不会去补签。必须与 scripts/browser-checkin.py 的 ALREADY_RE 保持一致。
  const alreadyCheckedIn = /already|已签到|重复签到|重复领取|重复打卡/i.test(msg);
  let message = msg || "ok";
  if (alreadyCheckedIn) message = msg || "今日已签到";
  else if (reward != null && (!msg || /^(ok|success|签到成功)$/i.test(msg))) {
    const perUnit = 500000;
    const usd = Number(reward) / perUnit;
    const money = Number.isFinite(usd)
      ? `$${usd.toFixed(Math.abs(usd) > 0 && Math.abs(usd) < 0.01 ? 4 : 2)}`
      : null;
    message = money ? `签到成功，奖励 ${money}` : "签到成功";
  }
  return {
    success: payload?.success === true || !!d.quota_awarded || !!d.checkin_date || alreadyCheckedIn,
    message,
    reward,
    checkInDate: d.checkin_date || d.check_in_date || null,
    alreadyCheckedIn,
    raw: payload,
  };
}

// 12ZX 的仪表盘以美元展示 amount_awarded，状态接口不接受标准月历结构。
async function checkin12zx(adapter, channel, statusOnly = false) {
  const ensured = await adapter.ensureSession(channel);
  if (!ensured.ok) return ensured;
  const active = sessionChannel(channel, ensured);
  const path = "/api/user/checkin";
  let tokens = ensured.tokens;
  let cookie = ensured.cookie;
  const request = async method => {
    const res = await adapter.request(active, path, { method, cookie });
    if (res.setCookies?.length) {
      cookie = mergeCookie(cookie, res.setCookies);
      tokens = { ...tokens, cookie };
    }
    return res;
  };
  const pre = await request("GET");
  const d = pre.data?.data;
  if (!pre.ok || pre.data?.success !== true || typeof d?.enabled !== "boolean" ||
      (d.enabled && typeof d.today_checked_in !== "boolean")) {
    return { ok: false, httpStatus: pre.status, tokens, raw: pre.data,
      message: pre.data?.message || `12ZX 无法确认签到状态（HTTP ${pre.status}），未提交签到` };
  }
  const status = { enabled: d.enabled, checkedInToday: d.today_checked_in === true };
  const message = !status.enabled ? "站点未开启签到" : status.checkedInToday ? "今日已签到" : "今日未签到";
  const state = { ok: true, httpStatus: pre.status, status, message, raw: pre.data, tokens };
  if (statusOnly) return state;
  if (!status.enabled) return { ...state, ok: false, retryable: false };
  if (status.checkedInToday) {
    return { ...state, result: { success: true, alreadyCheckedIn: true, message } };
  }

  const post = await request("POST");
  if (!post.ok || post.data?.success !== true) {
    return { ok: false, httpStatus: post.status, status, tokens, raw: post.data,
      message: post.data?.message || `12ZX 签到未确认（HTTP ${post.status}）` };
  }
  const amount = numberOrNull(post.data.data?.amount_awarded);
  const reward = amount != null && amount >= 0 ? amount * 500000 : null;
  const summary = reward == null ? "签到成功" : `签到成功，奖励 $${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2, maximumFractionDigits: 6,
  })}`;
  return { ok: true, httpStatus: post.status, status: { ...status, checkedInToday: true },
    result: { success: true, alreadyCheckedIn: false, reward, message: summary },
    message: summary, tokens, raw: post.data };
}

export const newapiAdapter = {
  id: "newapi",
  name: "New API",
  description: "Cookie / 账密 / OAuth 站（pie-xian、哈基米等同系）",
  actions: [{ action: "usage", label: "查调用", title: "单独查询最近模型调用；不受自动统计开关影响" }],
  async usage(channel) { return queryRecentUsage(this, channel); },
  fields: [
    {
      key: "baseUrl",
      label: "站点地址",
      placeholder: "https://api.pie-xian.com",
      required: true,
    },
    {
      key: "auth.cookie",
      label: "Cookie（完整登录 Cookie，含 HttpOnly 项；新版自动续期必需）",
      type: "textarea",
      placeholder: "从已登录站点复制完整 Cookie；不能只填 new_api_has_session=1",
    },
    {
      key: "auth.userId",
      label: "New-Api-User（用户数字 ID；Cookie 模式建议填，旧版为必填）",
      placeholder: "1750",
    },
    {
      key: "auth.token",
      label: "访问令牌（旧版可手动生成；新版短效，由 Cookie 自动续期）",
      type: "password",
      placeholder: "新版可留空并填写刷新 Cookie；不要填模型 API Key",
    },
    { key: "auth.username", label: "用户名（账密站）", placeholder: "username" },
    { key: "auth.password", label: "密码（账密站）", type: "password" },
    {
      key: "auth.authSession",
      label: "会话 ID（新版 session.sid，仅用于校验，不能替代登录 Cookie）",
      placeholder: "可选；自动续期仍需完整登录 Cookie",
    },
    {
      key: "auth.accessExpiresAt",
      label: "访问令牌过期时间（Unix 秒，可选；JWT 自动读取 exp）",
      placeholder: "如 1794403556",
    },
    {
      key: "auth.turnstileToken",
      label: "Turnstile Token（仅当签到接口明确要求验证时使用）",
      type: "password",
    },
    { key: "options.timezone", label: "时区（用于月份）", placeholder: "Asia/Shanghai" },
  ],

  async request(channel, path, { method = "GET", body, cookie, token } = {}) {
    const headers = authHeaders(channel, cookie, { method, token });
    // SID is an optional consistency check, not authentication. Refresh still needs Cookie.
    if (path === "/api/user/auth/refresh" && pickAuth(channel).authSession) {
      headers["X-Auth-Session"] = pickAuth(channel).authSession;
    }
    const res = await channelFetch(channel, joinUrl(channel.baseUrl, path), {
      method, headers,
      body: body == null ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    return readJson(res);
  },

  async login(channel) {
    const auth = pickAuth(channel);
    // Cookie / token first — OAuth-only sites (pie-xian) never have password login
    if ((auth.cookie || auth.token) && !auth.password) {
      const me = await this.me({
        ...channel,
        auth: {
          ...channel.auth,
          // ensure ensureSession does not recurse into password login
          cookie: auth.cookie,
          token: auth.token,
        },
      });
      return {
        ok: me.ok,
        message: me.ok
          ? `会话有效${me.user?.username ? ` · ${me.user.username}` : ""}${
              me.user?.quota != null ? ` · 余额已同步` : ""
            }`
          : me.message || "Cookie/Token 无效",
        tokens: {
          ...(me.tokens || {}),
          cookie: me.tokens?.cookie || auth.cookie,
          userId: me.user?.id || auth.userId || "",
        },
        user: me.user,
        raw: me.raw,
      };
    }
    if (!auth.username || !auth.password) {
      return {
        ok: false,
        message:
          "需要用户名+密码，或直接粘贴 Cookie。" +
          "若站点仅支持 GitHub/LinuxDo 登录（如 pie-xian），请用浏览器登录后复制 Cookie + 用户 ID。",
      };
    }

    // NewAPI variants
    const attempts = [
      { path: "/api/user/login", body: { username: auth.username, password: auth.password } },
      {
        path: "/api/user/login",
        body: { username: auth.username, password: auth.password, turnstile: "" },
      },
      { path: "/api/user/login", body: { email: auth.username, password: auth.password } },
    ];

    let last = null;
    let cookie = auth.cookie || "";
    for (const attempt of attempts) {
      const res = await this.request(channel, attempt.path, {
        method: "POST",
        body: attempt.body,
        cookie,
      });
      last = res;
      if (res.setCookies?.length) cookie = mergeCookie(cookie, res.setCookies);
      const data = res.data || {};
      if (res.status < 400 && (data.success === true || data.data)) {
        // follow with self to capture more cookies / user id
        const meRes = await this.request(channel, "/api/user/self", { cookie });
        if (meRes.setCookies?.length) cookie = mergeCookie(cookie, meRes.setCookies);
        const user = meRes.data?.success !== false ? normalizeUser(meRes.data) : null;
        return {
          ok: true,
          message: data.message || "登录成功",
          tokens: {
            cookie,
            userId: user?.id || auth.userId || "",
          },
          user,
          raw: data,
        };
      }
    }
    return {
      ok: false,
      httpStatus: last?.status,
      message: httpErrorMessage("login", last),
      raw: last?.data || null,
    };
  },

  async ensureSession(channel) {
    const auth = pickAuth(channel);
    if (auth.modern) {
      const now = Math.floor(Date.now() / 1000);
      const tokens = {
        ...(auth.token ? { accessToken: auth.token } : {}),
        ...(auth.accessExpiresAt ? { accessExpiresAt: auth.accessExpiresAt } : {}),
        ...(auth.authSession ? { authSession: auth.authSession } : {}),
        ...(auth.userId ? { userId: auth.userId } : {}),
        ...(auth.cookie ? { cookie: auth.cookie } : {}),
      };
      const usable = auth.token && (!auth.accessExpiresAt || auth.accessExpiresAt > now + 60);
      if (usable) return { ok: true, cookie: auth.cookie, tokens };
      const refreshed = await this.refreshModern(channel);
      if (refreshed.ok) return refreshed;
      // A near-expiry token may still work if refresh failed. Never discard it prematurely.
      if (auth.token && auth.accessExpiresAt > now) return { ok: true, cookie: auth.cookie, tokens };
      return refreshed;
    }
    // 「有 cookie」不等于「cookie 能鉴权」。多租户/白标托管面板会额外下发
    // server_name_session 之类的**租户路由** cookie（名字里的 server_name 往往
    // 还是没被替换的模板占位符），它连匿名请求都发、每次值都一样、**不携带用户
    // 身份**。2026-09-27 星见雅线上就是这么失败的：cookie 栏看着有值，实则
    // /api/user/self 直接 401，而 access token 一直有效。
    //
    // 所以判断标准收紧为「真的含 NewAPI 的 session cookie」，据此决定要不要用账密
    // 去换一个。NewAPI 登录接口**不需要**人机验证（实测星见雅连登三次稳定拿到
    // 360 字符的 session，Max-Age 30 天；错密码会明确拒绝），所以这是一条可靠的
    // 自动续期路径 —— 浏览器通道要的是 session，光有 token 顶不上去。
    const hasSessionCookie = /(^|;\s*)session=/i.test(auth.cookie || "");
    if (auth.username && auth.password && !hasSessionCookie) {
      const login = await this.login(channel);
      if (login.ok) {
        return {
          ok: true,
          cookie: login.tokens.cookie,
          tokens: login.tokens,
          user: login.user,
        };
      }
      // 登录失败不直接判死：OAuth-only 站、密码已改、或登录接口被人机验证拦了 ——
      // 这时原有的 cookie / token 仍可能可用，往下走让请求自己说话。
    }
    // Cookie 与访问令牌都是有效凭证：站点前端本身就靠 Cookie 签到，
    // 服务端解不出 session 时才回退看 Authorization。任一存在即视为有会话。
    if (auth.token || auth.cookie || auth.authSession) {
      const tokens = {};
      if (auth.userId) tokens.userId = auth.userId;
      if (auth.cookie) tokens.cookie = auth.cookie;
      if (auth.accessToken) tokens.accessToken = auth.accessToken;
      if (auth.accessExpiresAt) tokens.accessExpiresAt = auth.accessExpiresAt;
      if (auth.authSession) tokens.authSession = auth.authSession;
      return {
        ok: true,
        cookie: auth.cookie || "",
        tokens: Object.keys(tokens).length ? tokens : null,
      };
    }
    if (!auth.username || !auth.password) {
      return {
        ok: false,
        message: `缺少凭证。${CREDENTIAL_GUIDE}`,
      };
    }
    const login = await this.login(channel);
    if (!login.ok) return { ok: false, message: login.message, raw: login.raw };
    return {
      ok: true,
      cookie: login.tokens.cookie,
      tokens: login.tokens,
      user: login.user,
    };
  },

  /** Cookie-authenticated refresh. X-Auth-Session is only an optional SID check. */
  async refreshModern(channel) {
    const auth = pickAuth(channel);
    if (!auth.cookie) {
      return { ok: false, message: `无法刷新会话：缺少完整登录 Cookie。${MODERN_CREDENTIAL_GUIDE}` };
    }
    let res = await this.request(channel, "/api/user/auth/refresh", {
      method: "POST",
      body: undefined,
      token: null,
    });
    // A manually replaced Cookie can belong to a different login session.
    // Only this explicit conflict permits one bootstrap without the stale SID.
    const resetSession = res.status === 409 && res.data?.code === "AUTH_SESSION_MISMATCH" && !!auth.authSession;
    if (resetSession) {
      res = await this.request({ ...channel, auth: { ...channel.auth, authSession: "", auth_session: "" } },
        "/api/user/auth/refresh", { method: "POST", token: null });
    }
    const data = res.data || {};
    const d = data.data || {};
    if (!res.ok || data.success !== true || !d.access_token) {
      // Cloudflare's plain-text 1003 is a direct-IP transport block, before auth.
      // Keep it out of credential advice and allow Worker -> gha_api fallback.
      if (res.status === 403 && /\berror\s+code:\s*1003\b/i.test(responseTextHint(data))) {
        return {
          ...classifyCheckinFailure(res, channel, { stage: "refresh" }),
          deferToGha: true,
          message: "刷新会话被 Cloudflare 拦截（HTTP 403 / error code: 1003）：当前出站通道不允许直接访问目标 IP。" +
            "请改用站点提供的域名，或将执行通道设为 GitHub Actions · 纯 HTTP（gha_api）；" +
            "补填 Cookie、会话 ID 或访问令牌不能解除该访问限制。",
        };
      }
      return {
        ok: false,
        httpStatus: res.status,
        message: `刷新会话失败：${data.code || data.message || `HTTP ${res.status}`}。` +
          (res.status === 401
            ? "已发送渠道保存的 Cookie，但目标站不接受该登录会话；可能已失效或被撤销。" +
              "请从当前已登录的同一站点更新刷新 Cookie；无需寻找访问令牌生成入口。"
            : MODERN_CREDENTIAL_GUIDE),
        raw: data,
      };
    }
    const user = d.user ? normalizeUser({ data: d.user }) : null;
    const sid = d.session?.sid || (resetSession ? "" : auth.authSession) || "";
    const cookie = mergeCookie(auth.cookie, res.setCookies || []);
    const tokens = {
      accessToken: d.access_token,
      token: d.access_token,
      ...(d.access_expires_at ? { accessExpiresAt: d.access_expires_at } : {}),
      authSession: sid,
      ...(user?.id || auth.userId ? { userId: user?.id || auth.userId } : {}),
      cookie,
    };
    return {
      ok: true,
      cookie,
      tokens,
      user,
      message: "会话已续期",
      raw: data,
    };
  },

  async me(channel) {
    const ensured = await this.ensureSession(channel);
    if (!ensured.ok) return ensured;
    channel = sessionChannel(channel, ensured);
    if (!ensured.cookie && !pickAuth(channel).token) {
      return {
        ok: false,
        message:
          "未带上任何凭证。请确认已点「保存渠道」，且填写了含 session=... 的 Cookie（与浏览器一致）或访问令牌。",
      };
    }
    const res = await this.request(channel, "/api/user/self", { cookie: ensured.cookie });
    const data = res.data || {};
    if (res.status >= 400 || data.success === false) {
      let message = httpErrorMessage("获取用户", res);
      if (pickAuth(channel).modern) {
        return { ok: false, httpStatus: res.status,
          message: `用户查询失败：${data.message || data.code || `HTTP ${res.status}`}。${MODERN_CREDENTIAL_GUIDE}`,
          raw: data, tokens: ensured.tokens };
      }
      const serverMsg = String(data.message || "");
      if (res.status === 401 || /未登录|login|unauthorized|token/i.test(serverMsg)) {
        // 服务端已明确指出缺少/无效 access token 时，httpErrorMessage 的提示更准确，不要覆盖
        if (!/access\s*token/i.test(serverMsg)) {
          message = pickAuth(channel).token
            ? "访问令牌无效或已失效。请到站点「个人设置 → 生成访问令牌」重新生成后更新本渠道。"
            : `会话无效或已过期。${CREDENTIAL_GUIDE}`;
        }
      }
      return {
        ok: false,
        httpStatus: res.status,
        message,
        raw: data,
        tokens: ensured.tokens,
      };
    }
    const user = normalizeUser(data);
    const tokens = { ...(ensured.tokens || {}) };
    if (user.id) tokens.userId = user.id;
    if (ensured.cookie) tokens.cookie = ensured.cookie;
    if (res.setCookies?.length) {
      tokens.cookie = mergeCookie(ensured.cookie, res.setCookies);
    }
    return {
      ok: true,
      httpStatus: res.status,
      user,
      message: data.message || "ok",
      raw: data,
      tokens: Object.keys(tokens).length ? tokens : null,
    };
  },

  /** FreeGG: self triggers the grant; today's allowance log is the success evidence. */
  async dailyAllowance(channel, { statusOnly = false } = {}) {
    const me = await this.me(channel);
    if (!me.ok) return me;
    const active = sessionChannel(channel, me);
    const tz = channel.options?.timezone || "Asia/Shanghai";
    const now = Math.floor(Date.now() / 1000);
    const query = new URLSearchParams({
      p: "1", page_size: "100", type: "1",
      start_timestamp: String(now - 36 * 3600), end_timestamp: String(now + 60),
    });
    let proof = null, logData = null, logFailure = "";
    let tokens = me.tokens;
    try {
      const log = await this.request(active, `/api/log/self?${query}`);
      logData = log.data;
      if (log.ok && logData?.success === true) {
        proof = dailyAllowanceProof(logData, tz);
        if (log.setCookies?.length) {
          tokens = { ...(tokens || {}), cookie: mergeCookie(active.auth?.cookie, log.setCookies) };
        }
      } else logFailure = `奖励日志查询失败（HTTP ${log.status}）`;
    } catch { logFailure = "奖励日志查询失败"; }
    const money = proof?.reward != null ? quotaUsd(proof.reward) : null;
    const message = proof
      ? `今日每日补贴已到账${money ? `，奖励 ${money}` : ""}（Daily allowance 日志确认；用户信息查询触发，未重复 POST 签到）`
      : `已查询用户信息，但${logFailure || "未找到今日 Daily allowance 奖励记录"}，无法确认补贴到账`;
    return {
      ok: statusOnly || !!proof,
      httpStatus: me.httpStatus,
      user: me.user,
      status: { enabled: true, manualCheckinEnabled: false, mode: "dailyAllowance",
        checkedInToday: proof ? true : null, todayReward: proof?.reward ?? null },
      ...(!statusOnly ? { result: { success: !!proof, reward: proof?.reward ?? null,
        checkInDate: proof?.date || null, via: "/api/user/self", message } } : {}),
      message,
      tokens,
      raw: { user: me.raw, allowanceLog: logData },
    };
  },

  async status(channel) {
    const host = siteHost(channel);
    // FreeGG 的 /api/user/self 触发每日补贴，仅该域名适用。
    if (host === "freegg.app") return this.dailyAllowance(channel, { statusOnly: true });
    if (host === "api.12zx.net") return checkin12zx(this, channel, true);
    const ensured = await this.ensureSession(channel);
    if (!ensured.ok) return ensured;
    const month = currentMonth(channel.options?.timezone || "Asia/Shanghai");
    channel = sessionChannel(channel, ensured);
    // sota 变体（sotamodel.net 等）：无标准 checkin 端点，走 sota-agent-checkin
    const sota = channel.options?.sotaCheckin === true;
    if (sota) {
      const res = await this.request(channel, "/api/user/sota-agent-checkin", {
        cookie: ensured.cookie,
      });
      const data = res.data || {};
      if (res.status < 400 && data.success !== false) {
        const d = data.data || {};
        return {
          ok: true,
          httpStatus: res.status,
          status: {
            enabled: true,
            checkedInToday: !!d.checked_in_today,
            rewardCredits: d.reward_credits ?? null,
            rewardQuota: d.reward_quota ?? null,
          },
          message: d.checked_in_today
            ? `今日已签到${sotaReward(d)}`
            : "今日未签到",
          raw: data,
          tokens: ensured.tokens,
        };
      }
      return {
        ok: false,
        httpStatus: res.status,
        message: httpErrorMessage("获取签到状态", res),
        raw: data,
        tokens: ensured.tokens,
      };
    }
    const res = await this.request(channel, `/api/user/checkin?month=${encodeURIComponent(month)}`, {
      cookie: ensured.cookie,
    });
    const data = res.data || {};
    if (res.status >= 400 || data.success === false) {
      // 404: some forks disable status endpoint; fall back to user info
      if (res.status === 404) {
        const me = await this.me(channel);
        if (me.ok) {
          return {
            ok: true,
            httpStatus: 200,
            user: me.user,
            status: {
              enabled: true,
              note: "该站无签到状态接口，已回退为用户信息",
            },
            message: "签到状态接口 404，已显示用户额度",
            raw: { checkinStatus: data, user: me.raw },
            tokens: me.tokens || ensured.tokens,
          };
        }
      }
      return {
        ok: false,
        httpStatus: res.status,
        message: httpErrorMessage("获取签到状态", res),
        raw: data,
        tokens: ensured.tokens,
      };
    }
    const st = normalizeStatus(data);
    return {
      ok: true,
      httpStatus: res.status,
      status: st,
      message: statusSummary(st, channel.options?.timezone || "Asia/Shanghai") || data.message || "ok",
      raw: data,
      tokens: ensured.tokens,
    };
  },

  async checkin(channel) {
    const host = siteHost(channel);
    if (host === "freegg.app") return this.dailyAllowance(channel);
    if (host === "api.12zx.net") return checkin12zx(this, channel);
    const ensured = await this.ensureSession(channel);
    if (!ensured.ok) return ensured;
    const auth = pickAuth(channel);
    channel = sessionChannel(channel, ensured);
    const tz = channel.options?.timezone || "Asia/Shanghai";
    let cookie = ensured.cookie;
    let tokens = ensured.tokens;

    // sota 变体（sotamodel.net 等）：专用端点，先 GET 查今日状态再 POST 签到
    if (channel.options?.sotaCheckin === true) {
      const ep = "/api/user/sota-agent-checkin";
      const stRes = await this.request(channel, ep, { cookie });
      if (stRes.setCookies?.length) {
        cookie = mergeCookie(cookie, stRes.setCookies);
        tokens = { ...(tokens || {}), cookie };
      }
      const stData = stRes.data || {};
      const st = stData.data || {};
      if (stRes.status < 400 && st.checked_in_today) {
        return {
          ok: true,
          httpStatus: stRes.status,
          result: {
            success: true,
            alreadyCheckedIn: true,
            message: `今日已签到${sotaReward(st)}`,
            reward: st.reward_quota ?? null,
          },
          message: `今日已签到${sotaReward(st)}（状态查询确认，未再发起 POST）`,
          raw: stRes.data,
          tokens,
        };
      }
      const res = await this.request(channel, ep, { method: "POST", body: {}, cookie });
      const data = res.data || {};
      const d = data.data || {};
      const ok = res.status < 400 && data.success === true;
      const reward = d.quota_awarded ?? null;
      return {
        ok,
        httpStatus: res.status,
        result: {
          success: ok,
          message: data.message || (ok ? "签到成功" : "签到失败"),
          reward,
          checkInDate: d.checkin_date || null,
          alreadyCheckedIn: false,
        },
        message: ok
          ? `签到成功${sotaReward(d) || "（接口未返回奖励字段）"}`
          : data.message || `签到失败 HTTP ${res.status}`,
        raw: data,
        tokens,
      };
    }

    // 1) Prefer GET status first — many CF sites allow GET but block POST from non-browser IPs
    let preStatus = null;
    try {
      const month = currentMonth(channel.options?.timezone || "Asia/Shanghai");
      const stRes = await this.request(
        channel,
        `/api/user/checkin?month=${encodeURIComponent(month)}`,
        { cookie }
      );
      if (stRes.setCookies?.length) {
        cookie = mergeCookie(cookie, stRes.setCookies);
        tokens = { ...(tokens || {}), cookie };
      }
      if (stRes.status < 400 && stRes.data?.success !== false) {
        preStatus = normalizeStatus(stRes.data);
        if (preStatus.checkedInToday) {
          const summary = statusSummary(preStatus, tz);
          return {
            ok: true,
            httpStatus: stRes.status,
            result: {
              success: true,
              alreadyCheckedIn: true,
              message: summary,
              reward: todayReward(preStatus, tz),
            },
            status: preStatus,
            message: `${summary}（状态查询确认，未再发起 POST 以免触发 Cloudflare）`,
            raw: stRes.data,
            tokens,
          };
        }
      }
    } catch {
      /* continue to POST */
    }

    // 2) Try the real check-in without captcha first, even if global status says true.
    // A configured token may be stale; only send it after the endpoint requests it.
    const turnstile =
      auth.turnstileToken || channel.options?.turnstileToken || channel.auth?.turnstileToken || "";
    let res = await this.request(channel, "/api/user/checkin", {
      method: "POST", body: {}, cookie,
    });
    if (res.setCookies?.length) {
      cookie = mergeCookie(cookie, res.setCookies);
      tokens = { ...(tokens || {}), cookie };
    }
    let data = res.data || {};
    let normalized = normalizeCheckin(data);
    if (turnstile && !normalized.alreadyCheckedIn &&
        (res.status >= 400 || data.success === false) && turnstileRejected(data)) {
      res = await this.request(channel, `/api/user/checkin?turnstile=${encodeURIComponent(turnstile)}`, {
        method: "POST", body: {}, cookie,
      });
      if (res.setCookies?.length) {
        cookie = mergeCookie(cookie, res.setCookies);
        tokens = { ...(tokens || {}), cookie };
      }
      data = res.data || {};
      normalized = normalizeCheckin(data);
    }

    // POST blocked by CF, but we already know not checked in / or status unknown
    if (res.status === 403 || looksLikeHtmlChallenge(data, res.status)) {
      // One more GET status for final truth
      try {
        const month = currentMonth(channel.options?.timezone || "Asia/Shanghai");
        const stRes = await this.request(
          channel,
          `/api/user/checkin?month=${encodeURIComponent(month)}`,
          { cookie }
        );
        if (stRes.status < 400 && stRes.data?.success !== false) {
          preStatus = normalizeStatus(stRes.data);
          if (preStatus.checkedInToday) {
            const summary = statusSummary(preStatus, tz);
            return {
              ok: true,
              httpStatus: stRes.status,
              result: {
                success: true,
                alreadyCheckedIn: true,
                message: summary,
                reward: todayReward(preStatus, tz),
              },
              status: preStatus,
              message: `${summary}（POST 被 Cloudflare 拦截，结论取自状态查询）`,
              raw: { post: data, status: stRes.data },
              tokens,
            };
          }
        }
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        httpStatus: res.status,
        message: httpErrorMessage("签到", res),
        // reCAPTCHA v2 / 图片验证码换出口都无解：纯 HTTP 通道无论从 Worker 还是
        // GHA 发出都产不出答案，标 needsBrowser 让 src/index.js 直接分发到
        // gha_browser，省掉一次注定失败的 gha_api 运行。
        ...(turnstileRejected(data) || recaptchaRejected(data) || captchaRejected(data) || humanVerificationRejected(data)
          ? { needsBrowser: true }
          : {}),
        result: normalized,
        status: preStatus,
        raw: data,
        tokens,
      };
    }

    if (res.status >= 400 || (data.success === false && !normalized.alreadyCheckedIn)) {
      return {
        ok: false,
        httpStatus: res.status,
        message: httpErrorMessage("签到", res),
        ...(turnstileRejected(data) || recaptchaRejected(data) || captchaRejected(data) || humanVerificationRejected(data)
          ? { needsBrowser: true }
          : {}),
        result: normalized,
        status: preStatus,
        raw: data,
        tokens,
      };
    }
    return {
      ok: true,
      httpStatus: res.status,
      result: normalized,
      status: preStatus,
      message: normalized.message || data.message || "签到成功",
      raw: data,
      tokens,
    };
  },
};
