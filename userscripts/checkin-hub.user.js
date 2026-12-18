// ==UserScript==
// @name         CheckinHub 一键添加签到站点
// @namespace    checkin-hub
// @version      1.6.0
// @description  将当前已登录站点添加到自己的 CheckinHub；地址与访问密码只需配置一次。
// @match        https://*/*
// @match        http://*/*
// @noframes
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(() => {
  'use strict';

  const CONFIG_KEY = 'checkin-hub.config.v1';
  const TYPES = {
    sub2api: 'Sub2API', newapi: 'NewAPI / OneAPI', agentrouter: 'AgentRouter',
    anyrouter: 'AnyRouter', nodeseek: 'NodeSeek', linuxsb: 'linux.sb',
    nodeloc: 'NodeLoc', onyxaxis: 'Obsidian Arc / Axis AI',
    '12zx': '12ZX 论坛', recordedhttp: '自动录制 HTTP API',
  };
  const AUTH_FIELDS = {
    sub2api: ['accessToken', 'refreshToken', 'email', 'password'],
    newapi: ['cookie', 'userId', 'token', 'authSession', 'accessExpiresAt', 'username', 'password'],
    agentrouter: ['username', 'password', 'cookie', 'userId', 'token'],
    anyrouter: ['cookie', 'userId', 'token', 'username', 'password'],
    nodeseek: ['cookie', 'username', 'password'], linuxsb: ['cookie', 'username'],
    nodeloc: ['cookie', 'csrfToken', 'username'], onyxaxis: ['cookie', 'identifier', 'password'],
    '12zx': ['cookie'], recordedhttp: ['accessToken', 'cookie'],
  };
  const LABELS = {
    accessToken: 'Access Token', refreshToken: 'Refresh Token', email: '邮箱',
    password: '当前站点的账号密码', cookie: '完整登录 Cookie（含 HttpOnly 项）',
    userId: '用户数字 ID（New-Api-User）', token: '登录访问令牌（不是 sk- API Key）',
    username: '用户名 / 邮箱', csrfToken: 'CSRF Token（可选）', identifier: '用户名 / 邮箱',
    authSession: '会话 ID（新版 NewAPI 自动读取）', accessExpiresAt: '令牌过期时间（Unix 秒）',
  };
  const SECRET_FIELDS = new Set(['password', 'cookie', 'token', 'accessToken', 'refreshToken', 'csrfToken', 'authSession']);
  const IDENTITY_FIELDS = ['userId', 'email', 'username'];
  const NEW_API_TYPES = new Set(['newapi', 'anyrouter', 'agentrouter']);
  const browserSessions = new WeakMap(); // Import-only freshness check; never sent to CheckinHub.
  let busy = false;
  let ui;
  let activeDialog;
  let toastTimer;
  let siteEnabled = false;
  let siteRenderVersion = 0;
  const observedRequests = [];
  const observedAuth = { requestHeaders: {}, recordedSecrets: {}, email: '', username: '' };
  let clickIntent = '';
  let clickIntentUntil = 0;
  const recordedSecretNames = new Set();
  let secretSequence = 0;
  let pendingXhrs = new WeakMap();

  function secretKey(name) {
    return String(name || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48) || 'value';
  }

  function isSecretName(name) {
    return /token|auth|cookie|csrf|xsrf|session|api.?key/i.test(String(name || ''));
  }

  function isForbiddenName(name) {
    return /password|passwd|passphrase|turnstile|captcha|recaptcha|otp|verification.?code|agreement|terms|(?:^|_)tos(?:$|_)/i.test(String(name || ''));
  }

  function rememberSecret(secrets, name, value) {
    if (value == null || typeof value === 'object') return '';
    const base = secretKey(name);
    let key = base;
    while (recordedSecretNames.has(key)) key = `${base}_${++secretSequence}`;
    recordedSecretNames.add(key);
    secrets.push([key, String(value)]);
    return key;
  }

  function storeSecrets(secrets) {
    for (const [key, value] of secrets || []) {
      if (/^email(?:_\d+)?$/i.test(key)) observedAuth.email = value;
      else if (/^(?:username|user_name)(?:_\d+)?$/i.test(key)) observedAuth.username = value;
      observedAuth.recordedSecrets[key] = value;
    }
  }

  function hasForbiddenField(value) {
    if (Array.isArray(value)) return value.some(hasForbiddenField);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => isForbiddenName(key) || hasForbiddenField(child));
  }

  function cleanBodyValue(value, secrets) {
    if (Array.isArray(value)) return value.map(item => cleanBodyValue(item, secrets));
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (child != null && typeof child === 'object') result[key] = cleanBodyValue(child, secrets);
      else if (isSecretName(key) || /^(?:email|username|user_name)$/i.test(key)) {
        const secret = rememberSecret(secrets, key, child);
        result[key] = child == null ? child : `{{secret:${secret}}}`;
      } else result[key] = child;
    }
    return result;
  }

  function cleanFormBody(raw, secrets) {
    const params = new URLSearchParams(raw), clean = {};
    for (const key of params.keys()) if (isForbiddenName(key)) return null;
    for (const [key, value] of params) {
      let safe = value;
      if (isSecretName(key) || /^(?:email|username|user_name)$/i.test(key)) {
        const secret = rememberSecret(secrets, key, value);
        safe = `{{secret:${secret}}}`;
      }
      if (Object.hasOwn(clean, key)) clean[key] = Array.isArray(clean[key]) ? [...clean[key], safe] : [clean[key], safe];
      else clean[key] = safe;
    }
    return clean;
  }

  function cleanRequestBody(body, contentType = '') {
    if (body == null || body === '') return { body: undefined, unsafe: false, secrets: [] };
    let raw = body;
    if (typeof raw !== 'string') {
      if (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams) raw = raw.toString();
      else return { body: undefined, unsafe: true, secrets: [] };
    }
    const mime = String(contentType).split(';')[0].trim().toLowerCase();
    const secrets = [];
    if (mime === 'application/x-www-form-urlencoded') {
      const clean = cleanFormBody(raw, secrets);
      return clean === null ? { body: undefined, unsafe: true, secrets: [] }
        : { body: clean, contentType: mime, unsafe: false, secrets };
    }
    if (mime && mime !== 'application/json' && !mime.endsWith('+json')) return { body: undefined, unsafe: true, secrets: [] };
    try {
      const parsed = JSON.parse(raw);
      if (hasForbiddenField(parsed)) return { body: undefined, unsafe: true, secrets: [] };
      return { body: cleanBodyValue(parsed, secrets), contentType: mime || 'application/json', unsafe: false, secrets };
    } catch {
      if (mime) return { body: undefined, unsafe: true, secrets: [] };
      const clean = cleanFormBody(raw, secrets);
      return clean === null ? { body: undefined, unsafe: true, secrets: [] }
        : { body: clean, contentType: 'application/x-www-form-urlencoded', unsafe: false, secrets };
    }
  }

  function cleanRequestUrl(raw) {
    let url;
    try { url = new URL(String(raw), location.href); } catch { return null; }
    if (url.origin !== location.origin || !/(?:\/api\/|check.?in|claim|attendance|balance|quota|user|account|status)/i.test(url.pathname)) return null;
    if (/\/(?:login|log.?in|sign.?in|sign.?up|register|password|reset|refresh|logout|log.?out)(?:\/|$)/i.test(url.pathname)) return null;
    const entries = [...url.searchParams];
    if (entries.some(([key]) => isForbiddenName(key))) return null;
    const secrets = [], query = [];
    for (const [key, value] of entries) {
      if (isSecretName(key) || /^(?:email|username|user_name)$/i.test(key)) {
        const secret = rememberSecret(secrets, `query_${key}`, value);
        query.push(`${encodeURIComponent(key)}={{secret:${secret}}}`);
      } else query.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    return { path: `${url.pathname}${query.length ? `?${query.join('&')}` : ''}`, secrets };
  }

  function readRequestHeaders(input, init, page) {
    const found = {};
    try {
      const HeadersCtor = page.Headers || Headers;
      const fromRequest = input && typeof input === 'object' && input.headers ? new HeadersCtor(input.headers) : new HeadersCtor();
      const fromInit = init?.headers ? new HeadersCtor(init.headers) : null;
      for (const [name, value] of fromRequest.entries()) found[name.toLowerCase()] = value;
      if (fromInit) for (const [name, value] of fromInit.entries()) found[name.toLowerCase()] = value;
    } catch { /* Ignore non-standard header containers. */ }
    return found;
  }

  const BLOCKED_RECORDED_HEADERS = /^(?:host|content-length|connection|origin|referer|user-agent|cookie|authorization|proxy-.*|sec-.*)$/i;

  function buildRequestMeta(input, init, page) {
    if (!siteEnabled) return null;
    const rawUrl = typeof input === 'string' ? input : input?.url || input?.href;
    const cleanedUrl = cleanRequestUrl(rawUrl);
    if (!cleanedUrl) return null;
    const headers = readRequestHeaders(input, init, page);
    if (Object.keys(headers).some(isForbiddenName)) return null;
    return {
      method: String(init?.method || input?.method || 'GET').toUpperCase(), path: cleanedUrl.path,
      urlSecrets: cleanedUrl.secrets, headers, intent: Date.now() < clickIntentUntil ? clickIntent : '', sameOrigin: true,
    };
  }

  function finalizeRequestMeta(meta, rawBody, extraHeaders = {}) {
    if (!meta || !siteEnabled) return null;
    const headers = { ...meta.headers, ...extraHeaders };
    if (Object.keys(headers).some(isForbiddenName)) return null;
    const contentType = headers['content-type'] || '';
    const cleaned = cleanRequestBody(rawBody, contentType);
    if (cleaned.unsafe) return null;
    meta.body = cleaned.body;
    meta.contentType = cleaned.contentType || contentType || '';
    meta.headers = {};
    const secrets = [...meta.urlSecrets, ...cleaned.secrets];
    for (const [name, value] of Object.entries(headers)) {
      if (name === 'authorization' && /^Bearer\s+/i.test(value)) observedAuth.accessToken = value.replace(/^Bearer\s+/i, '').trim();
      else if (name === 'cookie') observedAuth.cookie = value;
      else if (isSecretName(name)) observedAuth.requestHeaders[name] = value;
      if (isSecretName(name) && name !== 'cookie') {
        const secret = rememberSecret(secrets, `header_${name}`, value);
        meta.headers[name] = `{{secret:${secret}}}`;
      } else if (!BLOCKED_RECORDED_HEADERS.test(name)) meta.headers[name] = value;
    }
    delete meta.urlSecrets;
    storeSecrets(secrets);
    return meta;
  }

  function responseFields(value, prefix = '', depth = 0, out = []) {
    if (depth > 5 || out.length >= 80) return out;
    if (Array.isArray(value)) {
      if (value.length) responseFields(value[0], `${prefix}[]`, depth + 1, out);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) responseFields(child, prefix ? `${prefix}.${key}` : key, depth + 1, out);
    } else out.push({ path: prefix, type: value === null ? 'null' : typeof value });
    return out;
  }

  function storeObservedRequest(meta, status, payload) {
    if (!siteEnabled || !meta || !meta.sameOrigin || status < 200 || status >= 500) return;
    if (meta.method !== 'GET' && (!['POST', 'PUT'].includes(meta.method) || meta.intent !== 'checkin')) return;
    const fields = responseFields(payload);
    const record = { method: meta.method, path: meta.path, body: meta.body, contentType: meta.contentType,
      headers: meta.headers, intent: meta.intent, status, fields, sameOrigin: true };
    const key = `${record.method} ${record.path} ${record.intent}`;
    const old = observedRequests.findIndex(item => `${item.method} ${item.path} ${item.intent}` === key);
    if (old >= 0) observedRequests.splice(old, 1);
    observedRequests.push(record);
    if (observedRequests.length > 120) observedRequests.shift();
  }

  async function observeResponse(meta, response) {
    if (!siteEnabled || !meta || !response || typeof response.clone !== 'function') return;
    if (!/json/i.test(response.headers?.get?.('content-type') || '')) return;
    try {
      const copy = response.clone(), reader = copy.body?.getReader?.();
      let text = '';
      if (reader) {
        const decoder = new TextDecoder();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 524288 || !siteEnabled) { reader.cancel().catch(() => {}); return; }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } else text = await copy.text();
      if (text.length <= 524288) storeObservedRequest(meta, response.status, JSON.parse(text));
    } catch { /* Recording must never break the site's request. */ }
  }

  function clickLabel(event) {
    let node = event.target;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      const text = String(node.innerText || node.textContent || node.getAttribute?.('aria-label') || node.title || '').trim().slice(0, 120);
      if (!text) continue;
      if (/登录|注册|log\s*in|sign\s*up|register/i.test(text)) return '';
      if (/签到|打卡|签入|claim|check.?in|sign.?in|daily.?reward/i.test(text)) return 'checkin';
      if (/余额|钱包|账户|balance|wallet|account/i.test(text)) return 'balance';
    }
    return '';
  }

  function installRequestRecorder() {
    let page;
    try { page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window; } catch { page = window; }
    try {
      if (page.fetch && !page.fetch.__checkinHubRecorder) {
        const originalFetch = page.fetch;
        const wrappedFetch = function(input, init) {
          let preparation = Promise.resolve(null);
          try {
            const base = buildRequestMeta(input, init, page);
            if (base && init?.body === undefined && input && typeof input.clone === 'function' && input.body) {
              preparation = input.clone().text().then(body => finalizeRequestMeta(base, body, {})).catch(() => null);
            } else preparation = Promise.resolve(finalizeRequestMeta(base, init?.body, {}));
          } catch { /* Recording must never change the site's request. */ }
          const result = originalFetch.apply(this, arguments);
          if (result && typeof result.then === 'function') result.then(response => preparation.then(meta => observeResponse(meta, response)).catch(() => {}), () => {});
          return result;
        };
        Object.defineProperty(wrappedFetch, '__checkinHubRecorder', { value: true });
        page.fetch = wrappedFetch;
      }
    } catch { /* Page fetch may be non-writable; continue with XHR. */ }
    try {
      const XHR = page.XMLHttpRequest;
      if (XHR?.prototype && !XHR.prototype.__checkinHubRecorder) {
        const proto = XHR.prototype, originalOpen = proto.open, originalHeader = proto.setRequestHeader, originalSend = proto.send;
        proto.open = function(method, url, ...rest) {
          let base;
          try { base = buildRequestMeta(String(url), { method }, page); } catch { base = null; }
          if (base) pendingXhrs.set(this, { base, headers: {} });
          else pendingXhrs.delete(this);
          return originalOpen.call(this, method, url, ...rest);
        };
        proto.setRequestHeader = function(name, value) {
          const pending = siteEnabled ? pendingXhrs.get(this) : null;
          if (pending) pending.headers[String(name).toLowerCase()] = String(value);
          return originalHeader.call(this, name, value);
        };
        proto.send = function(body) {
          const pending = pendingXhrs.get(this);
          pendingXhrs.delete(this);
          let meta;
          try { meta = finalizeRequestMeta(pending?.base, body, pending?.headers || {}); } catch { meta = null; }
          if (meta) this.addEventListener('load', () => {
            try {
              const type = this.getResponseHeader('content-type') || '';
              if (!siteEnabled || !/json/i.test(type)) return;
              if (this.responseType !== 'json' && this.responseText.length > 524288) return;
              const payload = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
              storeObservedRequest(meta, this.status, payload);
            } catch { /* Ignore unreadable responses. */ }
          }, { once: true });
          return originalSend.call(this, body);
        };
        Object.defineProperty(proto, '__checkinHubRecorder', { value: true });
      }
    } catch { /* Some page-world XHR prototypes are protected. */ }
    try {
      document.addEventListener('click', event => {
        const intent = clickLabel(event);
        if (intent) { clickIntent = intent; clickIntentUntil = Date.now() + 8000; }
      }, true);
    } catch { /* Some CSP/sandbox combinations disallow event hooks. */ }
  }

  function routeFromRecord(record, fields = {}) {
    return { method: record.method, path: record.path, ...(record.body !== undefined ? { body: record.body } : {}),
      ...(record.contentType ? { contentType: record.contentType } : {}),
      ...(Object.keys(record.headers || {}).length ? { headers: record.headers } : {}), fields };
  }

  function inferredRecordedApi() {
    const records = observedRequests.filter(item => item.sameOrigin);
    const hasField = (record, names, type) => record.fields.find(field => names.some(name => name.test(field.path)) && (!type || field.type === type));
    const checkedNames = [/checked.?in.?today/i, /claimed.?today/i, /is.?checked.?in/i, /signed.?in.?today/i, /is.?signed.?in/i];
    const statusRecord = [...records].reverse().find(record => record.method === 'GET' && hasField(record, checkedNames, 'boolean'));
    const checkinRecord = [...records].reverse().find(record => ['POST', 'PUT'].includes(record.method) && record.intent === 'checkin' &&
      /check.?in|claim|attendance|daily.?sign/i.test(record.path) && !/login|sign.?in|register|password|refresh/i.test(record.path));
    const balanceRecord = [...records].reverse().find(record => record.method === 'GET' && hasField(record, [/balance|quota/i], 'number'));
    if (!statusRecord || !checkinRecord) return null;
    const checkedIn = hasField(statusRecord, checkedNames, 'boolean');
    const statusBalance = hasField(statusRecord, [/balance|quota/i], 'number');
    const checkinReward = hasField(checkinRecord, [/amount|reward|quota.?awarded/i], 'number');
    const balance = balanceRecord?.fields.find(field => /balance|quota/i.test(field.path) && field.type === 'number');
    return {
      status: routeFromRecord(statusRecord, { checkedIn: checkedIn.path, ...(statusBalance ? { balance: statusBalance.path } : {}) }),
      checkin: routeFromRecord(checkinRecord, checkinReward ? { reward: checkinReward.path } : {}),
      ...(balance ? { balance: routeFromRecord(balanceRecord, { balance: balance.path }) } : statusBalance
        ? { balance: routeFromRecord(statusRecord, { balance: statusBalance.path }) } : {}),
    };
  }

  installRequestRecorder();
  function isSiteEnabled() {
    return siteEnabled;
  }

  async function applySiteState(enabled) {
    const version = ++siteRenderVersion;
    const wasEnabled = siteEnabled;
    siteEnabled = enabled === true;
    if (!siteEnabled) {
      observedRequests.length = 0;
      pendingXhrs = new WeakMap();
      recordedSecretNames.clear(); secretSequence = 0;
      for (const key of Object.keys(observedAuth)) delete observedAuth[key];
      Object.assign(observedAuth, { requestHeaders: {}, recordedSecrets: {}, email: '', username: '' });
      clickIntent = ''; clickIntentUntil = 0;
      if (ui) { ui.launcher.hidden = true; ui.toast.hidden = true; }
      if (wasEnabled && activeDialog) activeDialog.close();
      return;
    }
    const config = await loadConfig();
    if (version !== siteRenderVersion || !siteEnabled) return;
    if (config.showButton) ensureUi().launcher.hidden = false;
    else if (ui) ui.launcher.hidden = true;
  }

  async function setSiteEnabled(enabled) {
    // Activation belongs to this page only. Ignore legacy persisted site switches.
    await applySiteState(enabled);
  }

  function normalizeUrl(value) {
    let url;
    try { url = new URL(String(value).trim()); } catch { throw new Error('请输入完整网址，例如 https://checkin.example.com'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('地址必须使用 http(s)，且不能包含用户名或密码。');
    }
    if (url.search || url.hash) throw new Error('请填写站点根地址，不要带查询参数或 # 路由。');
    return url.href.replace(/\/+$/, '');
  }

  async function loadConfig() {
    const saved = await GM_getValue(CONFIG_KEY, {});
    return {
      hubUrl: typeof saved?.hubUrl === 'string' ? saved.hubUrl : '',
      password: typeof saved?.password === 'string' ? saved.password : '',
      showButton: saved?.showButton !== false,
    };
  }

  async function saveConfig(values) {
    const config = { hubUrl: normalizeUrl(values.hubUrl), password: String(values.password || ''), showButton: values.showButton !== false };
    await GM_setValue(CONFIG_KEY, config);
    return config;
  }

  // Only read known login keys. Password inputs are read exclusively by the explicit import button.
  function storedIn(kind, key) {
    try {
      const value = window[kind].getItem(key);
      if (value !== null && value !== '') {
        try { return JSON.parse(value); } catch { return value; }
      }
    } catch { /* Storage can be unavailable on some pages. */ }
    return null;
  }

  function stored(key) {
    return storedIn('localStorage', key) ?? storedIn('sessionStorage', key);
  }

  function userRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  // Sub2API (including OmniAi) stores one session in auth_token/auth_user/refresh_token.
  // Keep these keys in the same storage area; stale generic user/token keys may belong to another account.
  function sub2apiSession() {
    for (const kind of ['localStorage', 'sessionStorage']) {
      const accessToken = text(storedIn(kind, 'auth_token'));
      const user = userRecord(storedIn(kind, 'auth_user'));
      const refreshToken = text(storedIn(kind, 'refresh_token'));
      if (accessToken || (refreshToken && (user.id != null || user.email))) return { user, accessToken, refreshToken };
    }
    return null;
  }

  function text(...values) {
    const value = values.find(item => (typeof item === 'string' && item.length) || typeof item === 'number');
    return value == null ? '' : String(value);
  }

  function cookieValue(cookie, name) {
    for (const part of String(cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i >= 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  }

  function modernNewApi(cookie) {
    return !!(cookieValue(cookie, 'new_api_refresh') || cookieValue(cookie, 'new_api_has_session'));
  }

  function positiveId(value) {
    const id = text(value).trim();
    return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? String(Number(id)) : '';
  }

  function newApiStoredSession(cookie, type) {
    if (type === 'newapi' && modernNewApi(cookie)) {
      return { auth: { cookie }, modern: true, warning: '检测到新版 NewAPI：用户与令牌保存在网页内存中。请点击“读取新版会话”，或手填管理访问令牌；登录标记不是有效凭据。' };
    }
    for (const kind of ['localStorage', 'sessionStorage']) {
      const user = userRecord(storedIn(kind, 'user'));
      const id = positiveId(user.id), uid = positiveId(storedIn(kind, 'uid'));
      if (!id && !uid) continue;
      if (id && uid && id !== uid) return { auth: { cookie }, warning: '缓存中的 user.id 与 uid 不一致。请重新登录后再次读取，避免选错账号。' };
      // Canonical clients do not persist standalone token/access_token. Never combine unrelated keys.
      const token = text(user.token, user.access_token).trim().replace(/^Bearer\s+/i, '');
      return { auth: { cookie, userId: id || uid, username: id ? text(user.username) : '', email: id ? text(user.email) : '', token: id && !token.startsWith('sk-') ? token : '' } };
    }
    return { auth: { cookie } };
  }

  function detectType(cookie = '') {
    const host = location.hostname.toLowerCase();
    if (host === 'openminds.one') return 'sub2api';
    if (location.origin === 'https://www.12zx.net') return '12zx';
    const domains = { 'agentrouter.org': 'agentrouter', 'anyrouter.top': 'anyrouter', 'nodeseek.com': 'nodeseek', 'linux.sb': 'linuxsb', 'nodeloc.com': 'nodeloc', 'onyxaxis.org': 'onyxaxis' };
    for (const [domain, type] of Object.entries(domains)) {
      if (host === domain || host.endsWith('.' + domain)) return type;
    }
    const title = document.title + ' ' + (document.querySelector('meta[name="generator"]')?.content || '');
    if (/sub2api/i.test(title)) return 'sub2api';
    if (/new\s*api|one\s*api/i.test(title)) return 'newapi';
    if (/agent\s*router/i.test(title)) return 'agentrouter';
    if (/any\s*router/i.test(title)) return 'anyrouter';
    if (modernNewApi(cookie || document.cookie)) return 'newapi';
    const subSession = sub2apiSession();
    if (subSession && (subSession.user.id != null || subSession.user.email)) return 'sub2api';
    const user = stored('user');
    const status = stored('status');
    // Require platform-specific evidence, not just a generic user/token pair.
    if (positiveId(user?.id) && (user.quota != null || status?.quota_per_unit != null || status?.data?.quota_per_unit != null ||
      (typeof user.username === 'string' && [1, 10, 100].includes(user.role) && [1, 2].includes(user.status)))) return 'newapi';
    if (stored('access_token') && stored('refresh_token') && user?.email) return 'sub2api';
    return '';
  }

  function mergeCookies(...values) {
    const cookies = new Map();
    for (const value of values) for (const part of String(value || '').split(';')) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      const name = part.slice(0, separator).trim(), content = part.slice(separator + 1).trim();
      if (name && !/[;\r\n]/.test(name + content)) cookies.set(name, content);
    }
    return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async function readCookies(baseUrl = location.origin, extraPaths = []) {
    let visible = '';
    try { visible = document.cookie || ''; } catch { /* unavailable */ }
    if (typeof GM_cookie === 'undefined' || typeof GM_cookie.list !== 'function') {
      return { value: mergeCookies(visible, observedAuth.cookie), complete: false };
    }
    const list = url => new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 3000);
      try {
        GM_cookie.list({ url }, (cookies, error) => {
          clearTimeout(timer);
          resolve(!error && Array.isArray(cookies) ? cookies : null);
        });
      } catch {
        clearTimeout(timer);
        resolve(null);
      }
    });
    const paths = baseUrl === 'https://www.12zx.net' ? ['/api/users/me/points-tasks'] : ['/', '/api/user/auth/refresh'];
    for (const path of extraPaths.slice(0, 20)) {
      try {
        const url = new URL(String(path).split('?')[0], baseUrl);
        if (url.origin === new URL(baseUrl).origin) paths.push(url.pathname);
      } catch { /* Ignore malformed recorded paths. */ }
    }
    const urls = [...new Set(paths.map(path => new URL(path, baseUrl).href))];
    const results = await Promise.all(urls.map(url => list(url)));
    const complete = results.every(result => result !== null);
    const cookieValues = results.flatMap(result => result || []).filter(cookie => cookie.name && !/[;\r\n]/.test(cookie.name + cookie.value))
      .map(cookie => `${cookie.name}=${cookie.value}`);
    return { value: complete ? mergeCookies(...cookieValues) : mergeCookies(visible, ...cookieValues, observedAuth.cookie), complete };
  }

  async function collectSite() {
    const recordedApi = inferredRecordedApi();
    const cookie = await readCookies(location.origin, Object.values(recordedApi || {}).map(route => route.path));
    const detectedType = detectType(cookie.value);
    const type = detectedType || (recordedApi ? 'recordedhttp' : '');
    const family = NEW_API_TYPES.has(type) ? newApiStoredSession(cookie.value, type) : null;
    const subSession = type === 'sub2api' ? sub2apiSession() : null;
    const user = subSession?.user || userRecord(stored('user'));
    const accessToken = subSession ? subSession.accessToken : text(stored('access_token'), stored('accessToken'), user.access_token, user.accessToken);
    return {
      type, name: (document.title.trim() || location.hostname).slice(0, 100),
      baseUrl: location.origin, cookieComplete: cookie.complete, modern: !!family?.modern, warning: family?.warning || '',
      recordedApi,
      auth: {
        cookie: cookie.value, userId: subSession ? text(user.id) : text(user.id, stored('userId')),
        username: text(user.username), email: text(user.email), identifier: text(user.username, user.email),
        accessToken: type === 'recordedhttp' || !type ? text(observedAuth.accessToken) : accessToken,
        refreshToken: subSession ? subSession.refreshToken : text(stored('refresh_token'), stored('refreshToken')),
        token: text(accessToken, user.token, stored('token')), password: '', csrfToken: '',
        requestHeaders: { ...observedAuth.requestHeaders }, recordedSecrets: { ...observedAuth.recordedSecrets },
        ...(family ? { accessToken: '', refreshToken: '', token: '', userId: '', username: '', email: '', identifier: '', ...family.auth } : {}),
      },
    };
  }

  function currentSiteUrl(value) {
    const baseUrl = normalizeUrl(value);
    if (new URL(baseUrl).origin !== location.origin) throw new Error('只能读取当前页面所属站点的登录信息，请检查根地址。');
    return baseUrl;
  }

  async function withSiteTimeout(operation, externalSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    externalSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 15000);
    try {
      if (externalSignal?.aborted) throw new Error('读取已取消。');
      return await operation(controller.signal);
    } catch (error) {
      if (externalSignal?.aborted) throw new Error('读取已取消。');
      if (controller.signal.aborted) throw new Error('读取站点会话超时，请稍后重试。');
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abort);
    }
  }

  async function siteJson(baseUrl, path, signal, { method = 'GET', headers = {}, credentials = 'include' } = {}) {
    const url = currentSiteUrl(baseUrl) + path;
    let response;
    try {
      response = await fetch(url, { method, credentials, mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        headers: { Accept: 'application/json', ...headers } });
    } catch { throw new Error('无法读取本站接口，请检查网络或站点防护；原草稿未改变。'); }
    if (response.redirected || (response.url && response.url !== url)) throw new Error('本站接口发生重定向，已停止读取。');
    if (!response.ok) throw new Error(`本站会话请求失败（HTTP ${response.status}）。请确认已登录；会话冲突时请刷新页面再试。`);
    let data;
    try { data = await response.json(); } catch { throw new Error('本站返回了非 JSON 内容，可能遇到登录页或防护页。'); }
    if (data?.success !== true || !data.data || typeof data.data !== 'object') throw new Error('本站未返回成功的登录信息，请确认登录状态。');
    return data.data;
  }

  function profileAuth(user) {
    const userId = positiveId(user?.id);
    if (!userId || typeof user.username !== 'string') throw new Error('本站用户资料格式不符合 NewAPI / OneAPI，已停止读取。');
    return { userId, username: user.username, email: text(user.email) };
  }

  async function readCurrentAccount(value, type, signal) {
    const baseUrl = currentSiteUrl(value);
    if (!NEW_API_TYPES.has(type)) throw new Error('请选择 NewAPI / OneAPI、AnyRouter 或 AgentRouter。');
    return withSiteTimeout(async signal => {
      const before = await readCookies(baseUrl);
      if (modernNewApi(before.value)) throw new Error('此站使用新版登录方式，请点击“读取新版会话”。');
      const snapshot = newApiStoredSession(before.value, type);
      if (snapshot.warning) throw new Error('本地用户 ID 冲突，请先在本站重新登录，避免选错账号。');
      const useCookie = !!cookieValue(before.value, 'session');
      const token = useCookie ? '' : snapshot.auth.token;
      const headers = { ...(snapshot.auth.userId ? { 'New-Api-User': snapshot.auth.userId } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
      const user = await siteJson(baseUrl, '/api/user/self', signal, { headers, credentials: token ? 'omit' : 'include' });
      const profile = profileAuth(user);
      if (snapshot.auth.userId && snapshot.auth.userId !== profile.userId) throw new Error('服务器账号与本地缓存不一致，请重新登录后再读取。');
      const after = await readCookies(baseUrl);
      if (signal.aborted || cookieValue(before.value, 'session') !== cookieValue(after.value, 'session') || modernNewApi(after.value)) {
        throw new Error('读取期间登录会话发生变化，请重新读取。');
      }
      // Cookie-authenticated responses do not prove the identity of an unrelated stored token.
      return { auth: { ...profile, ...(token ? { token } : { cookie: after.value }) }, cookieComplete: after.complete };
    }, signal);
  }

  function refreshSid(cookie) {
    const value = cookieValue(cookie, 'new_api_refresh');
    const separator = value.indexOf('.');
    return separator > 0 && separator < value.length - 1 ? value.slice(0, separator) : '';
  }

  async function readModernSession(value, externalSignal) {
    const baseUrl = currentSiteUrl(value);
    if (typeof navigator === 'undefined' || !navigator.locks?.request) throw new Error('此浏览器无法协调新版会话续期。请使用 HTTPS 下的新版 Chrome，或手填访问令牌。');
    return withSiteTimeout(signal => navigator.locks.request('new-api:auth-refresh', { mode: 'exclusive', signal }, async () => {
      const before = await readCookies(baseUrl);
      const sid = refreshSid(before.value);
      if (!before.complete || !sid) throw new Error('未读到完整 new_api_refresh Cookie，不能导出可续期会话。请允许油猴 Cookie 权限，或手填管理访问令牌。');
      if (signal.aborted) throw new Error('读取已取消。');
      const bundle = await siteJson(baseUrl, '/api/user/auth/refresh', signal, { method: 'POST', headers: { 'X-Auth-Session': sid } });
      const profile = profileAuth(bundle.user);
      if (typeof bundle.access_token !== 'string' || !bundle.access_token || bundle.access_token.startsWith('sk-') ||
        bundle.token_type !== 'Bearer' || !Number.isFinite(bundle.access_expires_at) || bundle.access_expires_at <= Date.now() / 1000 ||
        bundle.session?.sid !== sid || bundle.session.current !== true) throw new Error('新版会话响应无效或账号会话已切换，请刷新页面后重新读取。');
      const after = await readCookies(baseUrl);
      if (signal.aborted || !after.complete || refreshSid(after.value) !== sid ||
        cookieValue(after.value, 'new_api_refresh') === cookieValue(before.value, 'new_api_refresh')) {
        throw new Error('未读到本次续期后的 Cookie，或会话已变化。请重新读取，原草稿未改变。');
      }
      return { auth: { ...profile, cookie: after.value, token: bundle.access_token, authSession: sid, accessExpiresAt: bundle.access_expires_at },
        cookieComplete: true, browserSession: { baseUrl, refreshCookie: cookieValue(after.value, 'new_api_refresh') } };
    }), externalSignal);
  }

  async function verifyBrowserSession(channel) {
    const snapshot = browserSessions.get(channel);
    if (!snapshot) return;
    const live = await readCookies(snapshot.baseUrl);
    if (!live.complete || cookieValue(live.value, 'new_api_refresh') !== snapshot.refreshCookie) {
      throw new Error('导入后浏览器会话已变化，未保存；请重新读取新版会话后再添加。');
    }
  }

  function credentialProblem(type, auth) {
    if (!Object.hasOwn(TYPES, type)) return '未识别站点类型，请手动选择。';
    const cookie = String(auth.cookie || '');
    const hasCookie = name => new RegExp(`(?:^|;\\s*)${name}=[^;\\s]+`).test(cookie);
    if (type === 'recordedhttp') return '';
    if (type === 'sub2api') return auth.accessToken || auth.refreshToken || (auth.email && auth.password) ? '' : '请填写 Access Token、Refresh Token 或邮箱和密码。';
    if (type === 'agentrouter') return auth.username && auth.password ? '' : 'AgentRouter 签到需要重新登录，请填写用户名和密码。';
    if (type === 'newapi' || type === 'anyrouter') {
      if (auth.token?.startsWith('sk-')) return '请填写登录访问令牌，不能使用模型调用的 sk- API Key。';
      if (auth.username && auth.password) return '';
      if (auth.token && auth.authSession && Number(auth.accessExpiresAt) <= Date.now() / 1000 && !hasCookie('new_api_refresh')) return '短期访问令牌已过期，请重新读取会话或提供可用 Cookie。';
      if (hasCookie('new_api_refresh') || ((hasCookie('session') || auth.token) && auth.userId)) return '';
      return '请填写完整登录 Cookie 和用户 ID，或用户名和密码。新版 NewAPI 可只填含 new_api_refresh 的 Cookie。';
    }
    if (type === 'onyxaxis') return hasCookie('obsidian_session') || (auth.identifier && auth.password) ? '' : '请填写含 obsidian_session 的 Cookie，或用户名和密码。';
    if (type === 'nodeloc') return hasCookie('_t') ? '' : '请填写包含 _t 的完整登录 Cookie。';
    if (type === 'nodeseek' && auth.username && auth.password) return '';
    // Forum cookie names vary; a manually reviewed cookie is accepted.
    return cookie && cookie.split(';').some(part => !/^\s*(?:cf_clearance|__cf_bm|_ga[^=]*|_gid)=/.test(part) && part.includes('=')) ? '' : '未读取到登录会话，请补充完整 Cookie。';
  }

  function authFieldKeys(type) {
    return Object.hasOwn(AUTH_FIELDS, type) ? [...new Set([...AUTH_FIELDS[type], ...IDENTITY_FIELDS])] : [];
  }

  function makeChannel(site) {
    const type = site.type;
    if (type === '12zx' && (location.origin !== 'https://www.12zx.net' || normalizeUrl(site.baseUrl) !== location.origin)) {
      throw new Error('请从 www.12zx.net 论坛页面添加 12ZX。');
    }
    const recordedApi = type === 'recordedhttp' ? (site.recordedApi || inferredRecordedApi()) : null;
    if (type === 'recordedhttp') currentSiteUrl(site.baseUrl);
    if (type === 'recordedhttp' && (!recordedApi?.status || recordedApi.status.method !== 'GET' ||
      !recordedApi.checkin || !['POST', 'PUT'].includes(recordedApi.checkin.method) ||
      !recordedApi.status.path?.startsWith('/') || !recordedApi.checkin.path?.startsWith('/'))) {
      throw new Error('未录制到安全的签到 API。请在本站点击一次原生签到按钮，确认请求完成后重新添加；不会猜测接口。');
    }
    const auth = {};
    for (const key of authFieldKeys(type)) {
      const value = text(site.auth[key]);
      if (value) auth[key] = key === 'password' ? value : value.trim();
    }
    if (type === 'recordedhttp') {
      const headers = site.auth?.requestHeaders || {};
      auth.requestHeaders = Object.fromEntries(Object.entries(headers).filter(([name, value]) =>
        /^[a-z0-9-]{1,64}$/i.test(name) && !isForbiddenName(name) && name.toLowerCase() !== 'cookie' && typeof value === 'string'));
      const secrets = site.auth?.recordedSecrets || {};
      auth.recordedSecrets = Object.fromEntries(Object.entries(secrets).filter(([name, value]) =>
        /^[a-z0-9_.-]{1,64}$/i.test(name) && !isForbiddenName(name) && typeof value === 'string'));
    }
    const problem = credentialProblem(type, auth);
    if (problem) throw new Error(problem);
    if (!site.name.trim()) throw new Error('请填写站点名称。');
    const id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
      : 'userscript-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
    return {
      id, name: site.name.trim(), type, baseUrl: normalizeUrl(site.baseUrl), enabled: true, auth,
      options: { timezone: 'Asia/Shanghai', runner: ['nodeseek', 'linuxsb'].includes(type) ? 'gha_browser' : 'worker',
        ...(recordedApi ? { recordedApi: JSON.parse(JSON.stringify(recordedApi)) } : {}) },
    };
  }

  function requestJson(config, path, { method = 'GET', body, token = '' } = {}) {
    const url = config.hubUrl + path;
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, anonymous: true, redirect: 'error', timeout: 20000,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body !== undefined ? { data: JSON.stringify(body) } : {}),
        onload(response) {
          try {
            if (response.finalUrl && new URL(response.finalUrl).href !== new URL(url).href) throw new Error('签到站点发生重定向，请在设置中填写最终地址。');
            if (response.status === 401 || response.status === 403) throw new Error('访问密码错误或请求被拒绝，请打开「配置签到站点」检查。');
            let data;
            try { data = JSON.parse(response.responseText); } catch { throw new Error('签到站点没有返回 JSON，请检查地址或 Cloudflare 验证页面。'); }
            if (data?.code === 'KV_NOT_BOUND') throw new Error('CheckinHub 尚未绑定 CHECKIN_KV，无法持久保存渠道。');
            if (response.status < 200 || response.status >= 300 || data?.ok !== true) throw new Error(`签到站点请求失败（HTTP ${response.status}），请检查服务状态。`);
            resolve(data);
          } catch (error) { reject(error); }
        },
        onerror: () => reject(new Error('连接失败，请检查地址、网络及油猴的跨域访问授权。')),
        ontimeout: () => reject(new Error('请求超时；若正在保存，请先到面板确认是否已添加，再重试。')),
        onabort: () => reject(new Error('请求已取消。')),
      });
    });
  }

  async function connect(config) {
    // JSON login preserves Unicode and whitespace in passwords; no password in URL or page storage.
    const data = await requestJson(config, '/api/auth/login', { method: 'POST', body: { password: config.password } });
    if (data.authRequired !== false && !data.token) throw new Error('登录响应缺少会话令牌，请检查 CheckinHub 地址。');
    return data.token || '';
  }

  function accountIdentity(channel) {
    const auth = channel.auth || {};
    const login = text(auth.identifier).trim();
    const username = text(auth.username).trim();
    const email = text(auth.email, login.includes('@') ? login : '', username.includes('@') ? username : '').trim().toLowerCase();
    return {
      userId: text(auth.userId, auth.newApiUser, auth.api_user).trim(),
      email,
      username: text(login && !login.includes('@') ? login : '', username && !username.includes('@') ? username : '').trim(),
    };
  }

  // Positive: same account (higher means stronger evidence); negative: different; zero: unknown.
  // Compare the strongest shared identifier. Never use cookies, tokens or channel names as identity.
  function compareAccounts(left, right) {
    const a = accountIdentity(left), b = accountIdentity(right);
    for (const [key, strength] of [['userId', 3], ['email', 2], ['username', 1]]) {
      if (a[key] && b[key]) return a[key] === b[key] ? strength : -strength;
    }
    return 0;
  }

  function accountLabel(channel) {
    const identity = accountIdentity(channel);
    return [identity.userId ? `ID ${identity.userId}` : '', identity.email, identity.username].filter(Boolean).join(' / ') || '账号未识别';
  }

  function siteAccounts(channels, channel) {
    return channels.map((item, index) => ({ channel: item, index })).filter(entry => {
      try { return entry.channel.type === channel.type && normalizeUrl(entry.channel.baseUrl) === normalizeUrl(channel.baseUrl); } catch { return false; }
    }).map(entry => ({ ...entry, relation: compareAccounts(entry.channel, channel) }));
  }

  function importPlan(entries) {
    const strength = Math.max(0, ...entries.map(entry => entry.relation));
    const matches = entries.filter(entry => entry.relation === strength);
    if (strength > 0 && matches.length === 1) return { action: 'update', index: matches[0].index };
    if (!matches.length) return { action: 'create' };
    return { action: 'choose', candidates: matches, allowCreate: strength === 0 };
  }

  function mergedAccount(existing, incoming) {
    const auth = { ...(existing.auth || {}) };
    const patch = Object.fromEntries(Object.entries(incoming.auth || {}).filter(([, value]) => value != null && value !== ''));
    const newCookie = patch.cookie && patch.cookie !== auth.cookie;
    const newToken = (patch.token && patch.token !== auth.token) || (patch.accessToken && patch.accessToken !== auth.accessToken);
    if (newCookie) {
      for (const key of ['token', 'accessToken', 'authSession', 'auth_session', 'accessExpiresAt', 'expiresIn', 'tokenType', 'csrfToken', 'csrf']) delete auth[key];
    } else if (newToken) {
      for (const key of ['accessExpiresAt', 'expiresIn', 'tokenType']) delete auth[key];
    }
    if (patch.authSession) delete auth.auth_session;
    Object.assign(auth, patch);
    if (incoming.type === 'newapi') {
      if (patch.token || patch.accessToken) auth.token = auth.accessToken = patch.token || patch.accessToken;
      if (patch.userId || patch.newApiUser) auth.userId = auth.newApiUser = patch.userId || patch.newApiUser;
    }
    return { ...existing, auth, ...(incoming.type === 'recordedhttp' && incoming.options?.recordedApi
      ? { options: { ...existing.options, recordedApi: incoming.options.recordedApi } } : {}) };
  }

  function uniqueChannelName(channel, channels) {
    const names = new Set(channels.map(item => item?.name));
    if (!names.has(channel.name)) return channel.name;
    const base = `${channel.name} · ${accountLabel(channel)}`;
    let name = base;
    for (let suffix = 2; names.has(name); suffix++) name = `${base} (${suffix})`;
    return name;
  }

  async function addChannel(config, channel, choose = chooseAccountAction, canSave = () => true) {
    const token = await connect(config);
    const readChannels = async () => {
      const current = await requestJson(config, '/api/kv/channels', { token });
      if (current.kvBound !== true || !Array.isArray(current.channels)) throw new Error('无法读取远端渠道列表，已停止添加。');
      return current.channels;
    };
    let channels = await readChannels();
    if (!await canSave()) return { action: 'cancelled' };
    const entries = siteAccounts(channels, channel);
    const plan = importPlan(entries);
    let decision = plan;
    if (plan.action === 'choose') {
      decision = await choose(channel, plan.candidates, plan.allowCreate);
      if (!decision) return { action: 'cancelled' };
      if (decision.action !== 'create' && decision.action !== 'update') throw new Error('请选择新增账号或更新已有账号。');
      if (decision.action === 'create' && !plan.allowCreate) throw new Error('已识别到同一账号，请选择要更新的渠道。');
      if (decision.action === 'update' && !plan.candidates.some(entry => entry.index === decision.index)) throw new Error('所选账号不匹配，已停止更新。');
      // A dialog can remain open for minutes. Re-read before writing, preserving unrelated edits.
      channels = await readChannels();
      const latest = siteAccounts(channels, channel);
      if (JSON.stringify(entries.map(entry => entry.channel)) !== JSON.stringify(latest.map(entry => entry.channel))) {
        throw new Error('选择期间该站点的渠道已发生变化，未写入；请重新点击添加。');
      }
      if (decision.action === 'update') decision = { ...decision, index: latest[entries.findIndex(entry => entry.index === decision.index)].index };
    }
    let saved;
    if (decision.action === 'update') {
      const previous = channels[decision.index];
      saved = mergedAccount(previous, channel);
      const authValues = auth => JSON.stringify(Object.entries(auth || {}).sort(([a], [b]) => a.localeCompare(b)));
      if (authValues(previous.auth) === authValues(saved.auth) &&
        JSON.stringify(previous.options?.recordedApi) === JSON.stringify(saved.options?.recordedApi)) return { action: 'unchanged', name: previous.name };
      channels = channels.map((item, index) => index === decision.index ? saved : item);
    } else {
      saved = { ...mergedAccount(channel, channel), name: uniqueChannelName(channel, channels) };
      channels = [...channels, saved];
    }
    if (!await canSave()) return { action: 'cancelled' };
    await verifyBrowserSession(channel);
    if (!await canSave()) return { action: 'cancelled' };
    await requestJson(config, '/api/kv/channels', { method: 'PUT', token, body: { channels } });
    return { action: decision.action === 'update' ? 'updated' : 'added', name: saved.name };
  }

  function chooseAccountAction(channel, candidates, allowCreate) {
    ensureUi().toast.hidden = true;
    const view = dialog('选择账号保存方式', allowCreate
      ? '这个站点已有账号，但现有信息不足以判断是否为同一人。请新增账号，或选择同一账号的已有渠道更新凭据。'
      : '找到了多条匹配账号的渠道，请选择要更新的一条。');
    view.content.append(element('p', `当前账号：${accountLabel(channel)}`));
    const label = element('label', '保存方式');
    const select = element('select', '', { required: '' });
    select.append(element('option', '请选择…', { value: '' }));
    if (allowCreate) select.append(element('option', '新增为另一个账号', { value: 'create' }));
    for (const entry of candidates) {
      select.append(element('option', `更新「${entry.channel.name || '未命名渠道'}」— ${accountLabel(entry.channel)}（第 ${entry.index + 1} 条）`, { value: String(entry.index) }));
    }
    select.value = '';
    label.append(select);
    view.content.append(label, element('p', '更新仅替换已读取或填写的凭据，保留原渠道名称、启用状态和执行配置。'));
    const submit = element('button', '确认保存', { type: 'submit', class: 'primary' });
    view.actions.append(submit);
    return new Promise(resolve => {
      let result = null;
      view.modal.addEventListener('close', () => resolve(result), { once: true });
      view.form.addEventListener('submit', event => {
        event.preventDefault();
        if (select.value === 'create' && allowCreate) result = { action: 'create' };
        else {
          const target = candidates.find(entry => String(entry.index) === select.value);
          if (!target) { view.status.textContent = '请先选择保存方式。'; return; }
          result = { action: 'update', index: target.index };
        }
        view.modal.close();
      });
      view.modal.showModal();
      select.focus();
    });
  }

  function element(tag, textContent, attrs = {}) {
    const node = document.createElement(tag);
    if (textContent) node.textContent = textContent;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  function ensureUi() {
    if (ui) return ui;
    const host = element('div');
    // Isolate styles and keep credential inputs out of the site's normal DOM queries.
    const root = host.attachShadow({ mode: 'closed' });
    const style = element('style');
    style.textContent = `
      :host { all: initial; font: 14px/1.6 system-ui, sans-serif; color: #172033; color-scheme: light; }
      * { box-sizing: border-box; } [hidden] { display: none !important; }
      button, input, select { font: inherit; } button { cursor: pointer; min-height: 44px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; color: #172033; padding: 8px 14px; }
      button:hover { background: #f1f5f9; } button:disabled { cursor: wait; opacity: .65; }
      :focus-visible { outline: 3px solid #2563eb; outline-offset: 3px; }
      .primary { color: #fff; background: #1d4ed8; border-color: #1d4ed8; } .primary:hover { background: #1e40af; }
      .launcher { position: fixed; right: 18px; bottom: 24px; z-index: 2147483646; box-shadow: 0 4px 18px #0002; }
      dialog { width: min(480px, calc(100vw - 24px)); max-height: calc(100dvh - 32px); overflow: auto; border: 1px solid #cbd5e1; border-radius: 14px; padding: 24px; color: #172033; background: #fff; box-shadow: 0 18px 60px #0003; }
      dialog::backdrop { background: #0f172a80; } h2 { font-size: 20px; margin: 0 0 8px; } p { margin: 8px 0 16px; color: #475569; }
      label { display: block; margin: 14px 0; font-weight: 600; } input:not([type=checkbox]), select { display: block; width: 100%; min-height: 44px; border: 1px solid #94a3b8; border-radius: 7px; padding: 9px; margin-top: 5px; background: #fff; color: #172033; }
      input[type=checkbox] { width: 18px; height: 18px; margin-right: 8px; vertical-align: middle; } .check { min-height: 44px; display: flex; align-items: center; }
      .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 20px; } .status { color: #b91c1c; white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 12px; }
      .toast { position: fixed; bottom: 82px; right: 18px; z-index: 2147483647; max-width: min(420px, calc(100vw - 36px)); background: #172033; color: #fff; padding: 14px 18px; border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere; box-shadow: 0 4px 18px #0003; }
    `;
    const launcher = element('button', '＋ 签到站点', { type: 'button', class: 'launcher primary', title: '一键添加当前站点到 CheckinHub' });
    launcher.hidden = true;
    launcher.addEventListener('click', () => startAdd(false));
    const toast = element('div', '', { class: 'toast', role: 'status', 'aria-live': 'polite', hidden: '' });
    root.append(style, launcher, toast);
    document.documentElement.append(host);
    ui = { root, launcher, toast };
    return ui;
  }

  function notify(message, persistent = false) {
    const { toast } = ensureUi();
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.hidden = false;
    if (!persistent) toastTimer = setTimeout(() => { toast.hidden = true; }, 7000);
  }

  function field(parent, label, value = '', type = 'text') {
    const wrapper = element('label', label);
    const input = element('input', '', { type, autocomplete: 'off', spellcheck: 'false' });
    input.value = value;
    wrapper.append(input);
    parent.append(wrapper);
    return input;
  }

  function dialog(title, description) {
    if (activeDialog) activeDialog.close();
    const { root } = ensureUi();
    const opener = root.activeElement || document.activeElement;
    const modal = element('dialog', '', { 'aria-labelledby': 'hub-dialog-title' });
    const heading = element('h2', title, { id: 'hub-dialog-title' });
    const form = element('form');
    const content = element('div');
    const status = element('div', '', { class: 'status', role: 'status', 'aria-live': 'polite' });
    const actions = element('div', '', { class: 'actions' });
    const cancel = element('button', '取消', { type: 'button' });
    cancel.addEventListener('click', () => modal.close());
    actions.append(cancel);
    form.append(content, status, actions);
    modal.append(heading, element('p', description), form);
    modal.addEventListener('close', () => {
      modal.remove();
      if (activeDialog === modal) activeDialog = null;
      if (opener?.isConnected) opener.focus();
    });
    root.append(modal);
    activeDialog = modal;
    return { modal, form, content, status, actions, cancel };
  }

  async function configure() {
    const config = await loadConfig();
    const view = dialog('配置签到站点', '填写你的 CheckinHub 面板地址。保存后跨网页、刷新和重启浏览器都可复用。');
    const address = field(view.content, 'CheckinHub 地址', config.hubUrl, 'url');
    address.placeholder = 'https://checkin.example.com';
    address.required = true;
    const password = field(view.content, 'CheckinHub 访问密码（未设置可留空）', config.password, 'password');
    const toggle = element('button', '显示密码', { type: 'button', 'aria-pressed': 'false' });
    const conceal = () => { password.type = 'password'; toggle.textContent = '显示密码'; toggle.setAttribute('aria-pressed', 'false'); };
    toggle.addEventListener('click', () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      toggle.textContent = show ? '隐藏密码' : '显示密码';
      toggle.setAttribute('aria-pressed', String(show));
    });
    view.content.append(toggle);
    const visibility = () => { if (document.hidden) conceal(); };
    document.addEventListener('visibilitychange', visibility);
    const show = field(view.content, '手动开启本页后显示右下角添加按钮', '', 'checkbox');
    show.parentElement.className = 'check';
    show.checked = config.showButton;
    const submit = element('button', '保存配置', { type: 'submit', class: 'primary' });
    view.actions.append(submit);
    return new Promise(resolve => {
      let saved = null;
      view.modal.addEventListener('close', () => {
        conceal();
        document.removeEventListener('visibilitychange', visibility);
        resolve(saved);
      }, { once: true });
      view.form.addEventListener('submit', async event => {
        event.preventDefault();
        submit.disabled = true;
        try {
          saved = await saveConfig({ hubUrl: address.value, password: password.value, showButton: show.checked });
          ensureUi().launcher.hidden = !siteEnabled || !saved.showButton;
          view.modal.close();
          notify('配置已保存，以后无需重复填写。');
        } catch (error) { view.status.textContent = error.message; }
        finally { submit.disabled = false; }
      });
      view.modal.showModal();
      address.focus();
    });
  }

  function visibleLoginInput(input) {
    if (input.disabled || input.readOnly || input.hidden || !input.getClientRects().length) return false;
    const style = getComputedStyle(input);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  function readLoginForm() {
    // No password-manager API, event monitoring, iframe access or background password capture.
    const passwords = [...document.querySelectorAll('input[type="password"], input[autocomplete="current-password"]')]
      .filter(input => visibleLoginInput(input) && input.autocomplete !== 'new-password' && input.value);
    if (passwords.length !== 1) throw new Error(passwords.length
      ? '页面有多个密码框，无法确定登录账号，请手动填写。'
      : '未找到已填入密码的登录表单。请在本站登录页让 Chrome 自动填充后重试，或手动填写。油猴无法直接读取 Google 密码管理器。');
    const password = passwords[0];
    if (!password.form) throw new Error('未找到明确的登录表单，请手动填写账号密码。');
    const fields = [...password.form.querySelectorAll('input')];
    if (fields.some(input => input.autocomplete === 'new-password')) throw new Error('这是注册或修改密码表单，请在登录页导入。');
    const secretFields = fields.filter(input => visibleLoginInput(input) && (input.type === 'password' || input.autocomplete === 'current-password'));
    if (secretFields.length !== 1) throw new Error('无法确认这是单一账号的登录表单，请手动填写。');
    const candidates = fields.filter(input => visibleLoginInput(input) && input.value.trim() && ['text', 'email', 'tel'].includes(input.type)
      && input !== password && input.autocomplete !== 'one-time-code');
    const named = candidates.filter(input => ['username', 'email'].includes(input.autocomplete) || input.type === 'email'
      || /^(?:email|username|user|account|login|identifier)$/i.test(input.name || input.id || ''));
    const accounts = named.length ? named : candidates;
    if (accounts.length !== 1) throw new Error('无法唯一识别登录表单中的账号，请手动填写。');
    return { login: accounts[0].value.trim(), password: password.value };
  }

  function formCredentials(type, login, password) {
    if (!Object.hasOwn(AUTH_FIELDS, type) || !AUTH_FIELDS[type].includes('password')) throw new Error('此类型需要登录 Cookie，不支持账号密码导入。');
    if (type === 'sub2api') {
      if (!/^[^\s@]+@[^\s@]+$/.test(login)) throw new Error('Sub2API 需要邮箱登录，表单中的账号不是邮箱，请手动填写。');
      return { email: login, password };
    }
    return { [type === 'onyxaxis' ? 'identifier' : 'username']: login, password };
  }

  function reviewSite(site, config) {
    const view = dialog('添加当前站点', `将保存到 ${config.hubUrl}。请确认站点类型和登录凭据。`);
    const name = field(view.content, '站点名称', site.name);
    name.required = true;
    const baseUrl = field(view.content, '待添加站点的根地址', site.baseUrl, 'url');
    baseUrl.required = true;
    const typeLabel = element('label', '站点类型');
    const type = element('select', '', { required: '' });
    type.append(element('option', '请选择类型', { value: '' }));
    for (const [id, label] of Object.entries(TYPES)) type.append(element('option', label, { value: id }));
    type.value = site.type;
    typeLabel.append(type);
    const authBox = element('div');
    const credentialHint = element('p');
    const recordingHint = element('p');
    const importForm = element('button', '读取当前登录表单（含 Chrome 自动填充）', { type: 'button' });
    const importHint = element('p', '仅读取本页已填好的登录账号密码，替换本次草稿的 Token / Cookie / 账号标识，避免混用账号。Google 密码库不能直接读取；导入后还需点击添加才会保存。');
    const readAccount = element('button', '核对当前账号（只读）', { type: 'button' });
    const readSession = element('button', '读取新版会话（续期）', { type: 'button' });
    const sessionHint = element('p', '新版 NewAPI 的令牌只在内存中，续期会轮换 Cookie。此按钮会更新本站会话并导入最新 Cookie、账号和短期令牌。浏览器与签到服务共用该会话可能互相使 Cookie 失效，建议使用独立浏览器会话导入，之后不要继续在该会话中浏览或退出登录。');
    view.content.append(typeLabel, credentialHint, recordingHint, readAccount, readSession, sessionHint, importForm, importHint, authBox);
    let inputs = {};
    let reading = false;
    let importedSession = null;
    const remember = () => { for (const [key, input] of Object.entries(inputs)) site.auth[key] = input.value; };
    const renderAuth = () => {
      remember();
      inputs = {};
      authBox.replaceChildren();
      credentialHint.textContent = type.value === 'sub2api'
        ? '自动读取登录 Token、邮箱和用户 ID（含 OmniAi）。已有 Access Token 或 Refresh Token 时可不填密码；账号密码用于后续登录续期。'
        : '未读取到完整 Cookie 时，可从开发者工具 Application → Cookies 补充。账号密码可手填，或点击下方按钮读取当前登录表单。';
      recordingHint.hidden = type.value !== 'recordedhttp';
      if (type.value === 'recordedhttp') {
        const api = site.recordedApi || inferredRecordedApi();
        const routes = api ? [api.status && `状态 ${api.status.method} ${api.status.path}`,
          api.checkin && `签到 ${api.checkin.method} ${api.checkin.path}`, api.balance && `余额 ${api.balance.method} ${api.balance.path}`].filter(Boolean).join('；') : '';
        const credentialNames = [site.auth.accessToken ? 'Bearer token' : '', site.auth.cookie ? 'Cookie' : '',
          ...Object.keys(site.auth.requestHeaders || {}), ...Object.keys(site.auth.recordedSecrets || {}).map(key => `请求字段 ${key}`)].filter(Boolean);
        credentialHint.textContent = '只使用本站同源、实际观测到的 JSON 请求；录制型渠道不会自动密码登录。';
        recordingHint.textContent = routes
          ? `已录制：${routes}。自动携带认证字段：${credentialNames.join('、') || '未发现（站点可能无需认证）'}。本页仅显示字段名，不显示凭据值。`
          : '尚无完整录制。返回站点后点击一次原生签到按钮，等请求完成，再重新添加；不会猜测或试探未知写接口。';
        if (!site.cookieComplete) recordingHint.textContent += ' Cookie 权限受限：HttpOnly 项可能缺失，请允许油猴读取本站 Cookie 后重新添加。';
        importForm.hidden = importHint.hidden = readAccount.hidden = readSession.hidden = sessionHint.hidden = true;
      } else {
        importForm.hidden = importHint.hidden = !(AUTH_FIELDS[type.value] || []).includes('password');
        readAccount.hidden = !NEW_API_TYPES.has(type.value);
        readSession.hidden = sessionHint.hidden = type.value !== 'newapi';
      }
      if (!type.value && !site.recordedApi) credentialHint.textContent = '未识别站点类型。若这是自建站，请先在本站点击一次原生签到按钮，等请求完成后重新打开添加；也可以在此手动选择已有适配器。';
      if (NEW_API_TYPES.has(type.value)) credentialHint.textContent = site.warning || '读取 user.id / uid 和登录 Cookie；令牌为空不代表未登录。可点击“核对当前账号”获取服务器资料；新版请使用“读取新版会话”。';
      for (const key of AUTH_FIELDS[type.value] || []) inputs[key] = field(authBox, LABELS[key], site.auth[key] || '', SECRET_FIELDS.has(key) ? 'password' : 'text');
      const extraKeys = authFieldKeys(type.value).filter(key => !AUTH_FIELDS[type.value].includes(key));
      if (extraKeys.length) {
        const identity = element('details');
        identity.append(element('summary', '账号识别（可选，用于区分同站多账号）'));
        for (const key of extraKeys) inputs[key] = field(identity, key === 'userId' ? '用户 ID' : LABELS[key], site.auth[key] || '');
        authBox.append(identity);
      }
    };
    renderAuth();
    type.addEventListener('change', () => {
      remember();
      if (NEW_API_TYPES.has(type.value)) {
        const snapshot = newApiStoredSession(site.auth.cookie || '', type.value);
        inputs = {};
        importedSession = null;
        site.auth = snapshot.auth;
        site.warning = snapshot.warning || '';
      } else if (type.value === 'recordedhttp') {
        inputs = {};
        importedSession = null;
        site.recordedApi = inferredRecordedApi();
        site.auth = { ...site.auth, accessToken: observedAuth.accessToken || '',
          requestHeaders: { ...observedAuth.requestHeaders }, recordedSecrets: { ...observedAuth.recordedSecrets } };
      }
      renderAuth();
    });
    importForm.addEventListener('click', () => {
      try {
        if (new URL(normalizeUrl(baseUrl.value)).origin !== location.origin) throw new Error('只能将当前页面的登录表单导入到同一站点，请检查根地址。');
        const credentials = readLoginForm();
        const auth = formCredentials(type.value, credentials.login, credentials.password);
        // A browser may autofill a different account from the currently logged-in session.
        // Replace the entire draft auth rather than associating its password with another user's tokens/ID.
        inputs = {};
        site.auth = auth;
        importedSession = null;
        site.warning = '';
        renderAuth();
        view.status.textContent = '已导入本页登录账号密码，并清除本次草稿的旧会话凭据。请确认后点击添加。';
      } catch (error) { view.status.textContent = error.message; }
    });
    const submit = element('button', '添加到签到站点', { type: 'submit', class: 'primary' });
    view.actions.append(submit);
    const importAccount = async modern => {
      if (reading) return;
      reading = true;
      const capturedType = type.value;
      const capturedUrl = baseUrl.value;
      const controller = new AbortController();
      const abort = () => controller.abort();
      view.modal.addEventListener('close', abort, { once: true });
      for (const control of [type, baseUrl, submit, readAccount, readSession, importForm, ...Object.values(inputs)]) control.disabled = true;
      view.status.textContent = modern ? '正在续期并读取最新会话…' : '正在核对当前账号…';
      try {
        const result = modern ? await readModernSession(capturedUrl, controller.signal) : await readCurrentAccount(capturedUrl, capturedType, controller.signal);
        if (!view.modal.open) return;
        inputs = {};
        site.auth = result.auth;
        site.warning = '';
        site.cookieComplete = result.cookieComplete;
        importedSession = result.browserSession || null;
        renderAuth();
        view.status.textContent = modern ? '已读取最新 Cookie、账号和会话令牌。请确认后保存；该会话以后交给签到服务续期。'
          : '已读取服务器账号资料。请确认后添加；需要密码的类型仍须补填密码。';
      } catch (error) { if (view.modal.open) view.status.textContent = error.message; }
      finally {
        view.modal.removeEventListener('close', abort);
        reading = false;
        for (const control of [type, baseUrl, submit, readAccount, readSession, importForm, ...Object.values(inputs)]) control.disabled = false;
      }
    };
    readAccount.addEventListener('click', () => importAccount(false));
    readSession.addEventListener('click', () => importAccount(true));
    return new Promise(resolve => {
      let result = null;
      view.modal.addEventListener('close', () => resolve(result), { once: true });
      view.form.addEventListener('submit', event => {
        event.preventDefault();
        if (reading) return;
        remember();
        try {
          result = makeChannel({ ...site, type: type.value, name: name.value, baseUrl: baseUrl.value });
          if (importedSession && result.baseUrl === importedSession.baseUrl && cookieValue(result.auth.cookie, 'new_api_refresh') === importedSession.refreshCookie) browserSessions.set(result, importedSession);
          view.modal.close();
        } catch (error) { view.status.textContent = error.message; }
      });
      view.modal.showModal();
      name.focus();
    });
  }

  async function startAdd(review) {
    if (busy) return;
    busy = true;
    let launcher;
    try {
      await setSiteEnabled(true);
      if (!isSiteEnabled()) return;
      launcher = ensureUi().launcher;
      launcher.disabled = true;
      let config = await loadConfig();
      if (!config.hubUrl) config = await configure();
      if (!config) return;
      config.hubUrl = normalizeUrl(config.hubUrl);
      if (!await isSiteEnabled()) return;
      if (new URL(config.hubUrl).origin === location.origin) throw new Error('请先打开要签到的目标站点，再点击添加。');
      notify('正在读取当前站点登录信息…', true);
      const site = await collectSite();
      if (!await isSiteEnabled()) return;
      const needsCookie = !['sub2api', 'agentrouter', 'recordedhttp'].includes(site.type);
      // Recorded API routes and credentials are reviewed once before they are saved.
      const needsReview = review || site.warning || site.type === 'recordedhttp' || credentialProblem(site.type, site.auth) || (needsCookie && !site.cookieComplete);
      ensureUi().toast.hidden = true;
      const channel = needsReview ? await reviewSite(site, config) : makeChannel(site);
      if (!channel || !await isSiteEnabled()) return;
      notify(`正在添加到 ${config.hubUrl}…`, true);
      const result = await addChannel(config, channel, chooseAccountAction, isSiteEnabled);
      if (result.action === 'cancelled') { ensureUi().toast.hidden = true; return; }
      const messages = {
        added: `已添加到 CheckinHub：${result.name}。刷新签到面板即可看到。`,
        updated: `已更新账号「${result.name}」的登录凭据，原渠道配置已保留。`,
        unchanged: `账号「${result.name}」已存在且凭据未变化，无需重复添加。`,
      };
      notify(messages[result.action]);
    } catch (error) { notify(error.message || '添加失败，请稍后重试。'); }
    finally { busy = false; if (launcher) launcher.disabled = false; }
  }

  GM_registerMenuCommand('录制本站签到（自动携带凭据）', async () => {
    if (busy) return;
    await setSiteEnabled(true);
    if (activeDialog) activeDialog.close();
    notify('录制已开启：请打开本站签到页并点击原生签到，完成后选择“一键添加当前站点”。Token、Cookie、CSRF 会自动带入；关闭本页功能可清除录制。', true);
  });
  GM_registerMenuCommand('一键添加当前站点', () => startAdd(false));
  GM_registerMenuCommand('检查 / 编辑后添加', () => startAdd(true));
  GM_registerMenuCommand('关闭本页功能', () => setSiteEnabled(false).catch(() => notify('关闭失败，请刷新页面。')));
  GM_registerMenuCommand('配置签到站点（持久保存）', () => {
    if (!busy) configure().catch(() => notify('配置读取失败，请检查油猴扩展。'));
  });
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(CONFIG_KEY, () => {
      if (siteEnabled) applySiteState(true).catch(() => applySiteState(false));
    });
  }
})();
