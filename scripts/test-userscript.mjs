import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { loadWorker, memoryKV } from './test-helpers.mjs';
import { runAction } from '../src/adapters/index.js';
import { withChannelTransport } from '../src/channel-transport.js';

const source = readFileSync(new URL('../userscripts/checkin-hub.user.js', import.meta.url), 'utf8');
const { default: worker } = await loadWorker();
const plain = value => JSON.parse(JSON.stringify(value));
const config = { hubUrl: 'https://hub.example', password: '  中文 password  ', showButton: true };
const site = { name: '测试站', baseUrl: 'https://site.example', type: 'sub2api', auth: { accessToken: 'login-token', email: 'alice@example.com' } };

// Exercise the installed IIFE and menu callbacks, with a tiny DOM for form interactions.
class Node {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.attrs = {}; this.events = {}; this.value = ''; this.textContent = ''; this.isConnected = true; }
  setAttribute(key, value) { this.attrs[key] = String(value); if (key === 'type') this.type = value; if (key === 'hidden') this.hidden = true; }
  append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  attachShadow() { this.root = new Node('shadow'); return this.root; }
  addEventListener(name, callback) { (this.events[name] ||= []).push(callback); }
  removeEventListener(name, callback) { this.events[name] = (this.events[name] || []).filter(item => item !== callback); }
  async dispatch(name) { for (const callback of this.events[name] || []) await callback({ preventDefault() {} }); }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
  focus() { this.focused = true; }
  remove() { this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); }
}
function descendants(node) { return [node, ...node.children.flatMap(descendants), ...(node.root ? descendants(node.root) : [])]; }
function harness({ storage = new Map(), local = {}, session = {}, url = 'https://site.example/console', title = 'Sub2API', cookie = '', gmCookies, env, respond, httpCrypto = false, siteFetch, pageFetch, xhrRespond, locks, valueListeners } = {}) {
  const menus = new Map(), requests = [], xhrRequests = [], document = new Node('document');
  document.title = title; document.cookie = cookie; document.querySelector = () => null; document.querySelectorAll = () => [];
  document.documentElement = new Node('html'); document.createElement = tag => new Node(tag);
  class PageXHR {
    constructor() { this.headers = {}; this.events = {}; this.status = 200; this.responseType = ''; }
    open(method, target) { this.method = method; this.url = target; }
    setRequestHeader(name, value) { this.headers[name.toLowerCase()] = String(value); }
    addEventListener(name, callback) { (this.events[name] ||= []).push(callback); }
    getResponseHeader(name) { return name.toLowerCase() === 'content-type' ? 'application/json' : null; }
    send(body) {
      this.body = body;
      xhrRequests.push(this);
      const reply = xhrRespond ? xhrRespond(this) : { data: {} };
      this.status = reply.status ?? 200;
      this.response = reply.data;
      this.responseText = JSON.stringify(reply.data ?? {});
      for (const callback of this.events.load || []) callback.call(this);
    }
  }
  const pageWindow = {
    localStorage: { getItem: key => local[key] ?? null }, sessionStorage: { getItem: key => session[key] ?? null },
    Headers, fetch: pageFetch || (() => assert.fail('不应隐式调用 page-world fetch')), XMLHttpRequest: PageXHR,
  };
  const context = vm.createContext({
    URL, URLSearchParams, Headers, TextDecoder, Uint32Array, crypto: httpCrypto ? { getRandomValues: array => crypto.getRandomValues(array) } : crypto,
    AbortController, navigator: { locks }, fetch: siteFetch || (() => assert.fail('不应隐式请求当前站点')),
    window: pageWindow, unsafeWindow: pageWindow,
    location: new URL(url), document,
    getComputedStyle: input => ({ visibility: 'visible', display: 'block', opacity: '1', ...input.style }),
    setTimeout: (callback, delay) => { const timer = setTimeout(callback, delay); timer.unref(); return timer; }, clearTimeout,
    GM_getValue: (key, fallback) => structuredClone(storage.get(key) ?? fallback),
    GM_setValue: (key, value) => {
      const old = storage.get(key); storage.set(key, plain(value));
      for (const callback of valueListeners?.get(key) || []) callback(key, old, plain(value), true);
    },
    ...(valueListeners ? { GM_addValueChangeListener: (key, callback) => {
      if (!valueListeners.has(key)) valueListeners.set(key, []);
      valueListeners.get(key).push(callback);
    } } : {}),
    GM_registerMenuCommand: (name, callback) => menus.set(name, callback),
    ...(gmCookies ? { GM_cookie: { list: gmCookies } } : {}),
    GM_xmlhttpRequest: options => {
      requests.push(options);
      (async () => {
        if (respond) return respond(options);
        if (!env) throw new Error('Unexpected request');
        const response = await worker.fetch(new Request(options.url, { method: options.method, headers: options.headers, ...(options.data !== undefined ? { body: options.data } : {}) }), env);
        options.onload({ status: response.status, responseText: await response.text(), finalUrl: options.url });
      })().catch(options.onerror);
    },
  });
  const exported = 'globalThis.api = { loadConfig, saveConfig, normalizeUrl, detectType, collectSite, credentialProblem, makeChannel, requestJson, addChannel, configure, startAdd, compareAccounts, chooseAccountAction, reviewSite, readLoginForm, formCredentials, readCurrentAccount, readModernSession, isSiteEnabled, setSiteEnabled, inferredRecordedApi, observedRequests, observedAuth };';
  vm.runInContext(source.replace("  GM_registerMenuCommand('一键添加当前站点'", exported + "\n  GM_registerMenuCommand('一键添加当前站点'"), context);
  return { ...context.api, context, document, storage, menus, requests, xhrRequests, nodes: () => descendants(document.documentElement) };
}
const makeEnv = (channels = [], password = config.password) => ({ ACCESS_PASSWORD: password, CHECKIN_KV: memoryKV({ channels }) });

async function tick() { await new Promise(resolve => setImmediate(resolve)); }

test('配置跨脚本实例、跨站点持久保留，密码首尾空格与中文不变', async () => {
  const storage = new Map();
  const first = harness({ storage });
  await first.saveConfig({ ...config, hubUrl: ' https://hub.example/// ', showButton: false });
  const reopened = harness({ storage, url: 'https://another.example/' });
  assert.deepEqual(plain(await reopened.loadConfig()), { ...config, showButton: false });
  assert.equal(first.requests.length + reopened.requests.length, 0, 'page load must not send requests');
  await assert.rejects(first.saveConfig({ ...config, hubUrl: 'javascript:alert(1)' }));
  assert.equal((await reopened.loadConfig()).password, config.password);
});

test('配置窗口保存并重新打开，取消不覆盖，密码默认隐藏', async () => {
  const h = harness();
  const saving = h.configure();
  await tick();
  const inputs = h.nodes().filter(node => node.tag === 'input');
  assert.equal(inputs[1].type, 'password');
  inputs[0].value = config.hubUrl; inputs[1].value = config.password; inputs[2].checked = false;
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  assert.equal((await saving).password, config.password);
  const cancel = h.configure();
  await tick();
  const next = h.nodes().filter(node => node.tag === 'input');
  assert.equal(next[0].value, config.hubUrl); assert.equal(next[1].value, config.password); assert.equal(next[2].checked, false);
  next[1].value = 'unsaved';
  h.nodes().find(node => node.tag === 'dialog').close();
  assert.equal(await cancel, null);
  assert.equal((await h.loadConfig()).password, config.password);
});

test('识别平台与登录存储，保守处理未知站点及伪造域名后缀', async () => {
  const h = harness({ title: '自建面板', local: { user: JSON.stringify({ id: 42, quota: 0, username: 'alice' }), token: 'session-token' } });
  const collected = await h.collectSite();
  assert.equal(collected.type, 'newapi'); assert.equal(collected.auth.userId, '42'); assert.equal(collected.auth.token, '', '不能将未核实的顶层 token 与 user 账号混用');
  assert.equal(collected.auth.password, ''); assert.equal(collected.baseUrl, 'https://site.example');
  assert.equal(harness({ url: 'https://www.nodeseek.com/post/1', title: '论坛' }).detectType(), 'nodeseek');
  assert.equal(harness({ url: 'https://nodeseek.com.attacker.example', title: '其他' }).detectType(), '');
  assert.equal(harness({ title: '其他', local: { user: '{broken', token: 'random' } }).detectType(), '');
  const sub = await harness({ title: '面板', session: { user: '{"email":"test@example.com"}', access_token: 'access', refresh_token: 'refresh' } }).collectSite();
  assert.equal(sub.type, 'sub2api'); assert.equal(sub.auth.refreshToken, 'refresh');
  const openminds = await harness({ url: 'https://openminds.one/custom/claim', title: 'OpenMinds 登录',
    local: { auth_token: 'openminds-access', auth_user: '{"id":7,"email":"openminds@example.test"}', refresh_token: 'openminds-refresh' } }).collectSite();
  assert.equal(openminds.type, 'sub2api'); assert.equal(openminds.auth.accessToken, 'openminds-access');
  assert.equal(openminds.auth.refreshToken, 'openminds-refresh');
  assert.equal(harness({ url: 'https://openminds.one.attacker.example/', title: 'OpenMinds' }).detectType(), '');
});

test('12ZX 只在论坛识别并更新现有渠道，不混用 API 站凭据', async () => {
  const baseUrl = 'https://www.12zx.net';
  const existing = { id: 'forum', type: '12zx', baseUrl, name: '12ZX', enabled: false, auth: {}, options: {} };
  const env = makeEnv([existing]);
  const paths = [];
  const h = harness({ env, url: baseUrl + '/account/growth', title: '十二在线', gmCookies: ({ url }, done) => {
    paths.push(url);
    done([{ name: 'forum', value: 'fixture', httpOnly: true }], null);
  } });
  const incoming = h.makeChannel(await h.collectSite());
  assert.equal(incoming.type, '12zx');
  assert.deepEqual(paths, [baseUrl + '/api/users/me/points-tasks']);
  assert.deepEqual(plain(incoming.auth), { cookie: 'forum=fixture' });
  assert.equal(incoming.options.runner, 'worker');
  assert.throws(() => h.makeChannel({ ...incoming, baseUrl: 'https://api.12zx.net' }), /论坛页面/);
  assert.notEqual(harness({ url: 'https://api.12zx.net', title: '十二在线' }).detectType(), '12zx');
  assert.notEqual(harness({ url: 'https://www.12zx.net.example.org', title: '十二在线' }).detectType(), '12zx');
  const result = await h.addChannel(config, incoming, async () => ({ action: 'update', index: 0 }));
  assert.equal(result.action, 'updated');
  const [stored] = env.CHECKIN_KV.read('channels');
  assert.equal(stored.id, existing.id);
  assert.equal(stored.enabled, false);
  assert.equal(stored.auth.cookie, 'forum=fixture');
});

test('Cookie API 读取 HttpOnly 和 refresh 路径，失败降级并标记需补填', async () => {
  const urls = [];
  const h = harness({ cookie: 'new_api_has_session=1', gmCookies: ({ url }, done) => {
    urls.push(url);
    done([{ name: 'session', value: 'signed', httpOnly: true }, ...(url.endsWith('/refresh') ? [{ name: 'new_api_refresh', value: 'refresh-only', httpOnly: true }] : [])], null);
  } });
  const collected = await h.collectSite();
  assert.equal(collected.cookieComplete, true);
  assert.equal(collected.auth.cookie, 'session=signed; new_api_refresh=refresh-only');
  assert.ok(urls.every(url => new URL(url).origin === 'https://site.example'));
  const fallback = await harness({ cookie: 'new_api_has_session=1', gmCookies: (_, done) => done(null, 'denied') }).collectSite();
  assert.equal(fallback.cookieComplete, false);
  assert.notEqual(h.credentialProblem('newapi', fallback.auth), '');
});

test('渠道只发送对应类型字段，论坛默认浏览器通道，HTTP 页面也能生成 ID', () => {
  const h = harness({ httpCrypto: true });
  const channel = h.makeChannel({ ...site, auth: { ...site.auth, cookie: 'unrelated=secret', email: 'a@example.com', password: '  secret  ' } });
  assert.equal(channel.auth.cookie, undefined); assert.equal(channel.auth.password, '  secret  ');
  assert.match(channel.id, /^userscript-[a-f0-9]{32}$/);
  assert.equal(h.makeChannel({ ...site, type: 'nodeseek', auth: { username: 'alice', password: 'p' } }).options.runner, 'gha_browser');
  assert.throws(() => h.makeChannel({ ...site, type: 'agentrouter' }), /用户名和密码/);
  assert.throws(() => h.makeChannel({ ...site, type: 'newapi', auth: { userId: '1', token: 'sk-api-key' } }), /sk-/);
  assert.throws(() => h.makeChannel({ ...site, type: 'nodeloc', auth: { cookie: 'cf_clearance=cf' } }), /_t/);
});

test('真实 Worker 登录、追加、重复检测，保留原渠道凭据/选项/签到结果', async () => {
  const existing = { id: 'old', name: '旧站', baseUrl: 'https://old.example', type: 'newapi', enabled: false, auth: { cookie: 'session=keep', userId: '7' }, options: { runner: 'gha_api', retryCount: 3 }, lastResult: { ok: true }, quotaInfo: { balance: 2 } };
  const env = makeEnv([existing]);
  const h = harness({ env });
  const channel = h.makeChannel(site);
  assert.equal((await h.addChannel(config, channel)).action, 'added');
  const saved = env.CHECKIN_KV.read('channels');
  assert.deepEqual(saved[0], existing);
  const { updatedAt, ...added } = saved[1];
  assert.deepEqual(added, plain(channel));
  assert.ok(Number.isSafeInteger(updatedAt) && updatedAt <= Date.now() && updatedAt > Date.now() - 60000);
  assert.deepEqual(h.requests.map(r => r.method), ['POST', 'GET', 'PUT']);
  assert.ok(h.requests.every(r => r.anonymous && r.redirect === 'error' && new URL(r.url).origin === config.hubUrl));
  assert.equal(JSON.parse(h.requests[0].data).password, config.password);
  assert.match(h.requests[1].headers.Authorization, /^Bearer /);
  assert.equal((await h.addChannel(config, h.makeChannel(site))).action, 'unchanged');
  assert.equal(env.CHECKIN_KV.writes.length, 1);
});

test('油猴一键菜单完整流程与连续点击保护', async () => {
  const env = makeEnv();
  const h = harness({ env, local: { access_token: 'access', refresh_token: 'refresh' } });
  await h.saveConfig(config);
  const add = h.menus.get('一键添加当前站点');
  await Promise.all([add(), add()]);
  assert.equal(env.CHECKIN_KV.read('channels').length, 1);
  assert.equal(h.requests.length, 3);
  assert.ok(h.nodes().some(node => node.textContent.includes('已添加到 CheckinHub')));
});

test('密码错误、KV 未绑定、列表损坏时不写入', async () => {
  const badPassword = makeEnv([], 'different');
  const h = harness({ env: badPassword });
  await assert.rejects(h.addChannel(config, h.makeChannel(site)), /访问密码/);
  assert.equal(h.requests.length, 1); assert.equal(badPassword.CHECKIN_KV.writes.length, 0);
  const noKV = harness({ env: { ACCESS_PASSWORD: config.password } });
  await assert.rejects(noKV.addChannel(config, noKV.makeChannel(site)), /CHECKIN_KV/);
  assert.equal(noKV.requests.some(r => r.method === 'PUT'), false);
  const invalid = makeEnv(); invalid.CHECKIN_KV.data.set('channels', '{bad');
  const malformed = harness({ env: invalid });
  await assert.rejects(malformed.addChannel(config, malformed.makeChannel(site)), /请求失败/);
  assert.equal(invalid.CHECKIN_KV.writes.length, 0);
});

test('开放面板无需密码也可追加', async () => {
  const env = makeEnv([], '');
  const h = harness({ env });
  await h.addChannel({ ...config, password: '' }, h.makeChannel(site));
  assert.equal(env.CHECKIN_KV.read('channels').length, 1);
  assert.equal(h.requests[1].headers.Authorization, undefined);
});

test('返回 HTML、假成功、重定向、超时及网络错误不会误报成功', async () => {
  const cases = [
    [r => r.onload({ status: 200, responseText: '<html>challenge</html>' }), /JSON/],
    [r => r.onload({ status: 200, responseText: '{"ok":false,"error":"secret echo"}' }), /请求失败/],
    [r => r.onload({ status: 200, responseText: '{"ok":true}', finalUrl: 'https://other.example' }), /重定向/],
    [r => r.ontimeout(), /超时/], [r => r.onerror(), /连接失败/], [r => r.onabort(), /取消/],
  ];
  for (const [respond, expected] of cases) {
    const h = harness({ respond });
    await assert.rejects(h.addChannel(config, h.makeChannel(site)), expected);
    assert.equal(h.requests.length, 1);
  }
});

test('畸形成功列表响应禁止 PUT，写入失败必须返回失败', async () => {
  for (const current of [{ ok: true, channels: [] }, { ok: true, kvBound: true, channels: {} }]) {
    const h = harness({ respond: r => r.onload({ status: 200, responseText: JSON.stringify(r.url.endsWith('/login') ? { ok: true, authRequired: false } : current) }) });
    await assert.rejects(h.addChannel(config, h.makeChannel(site)), /远端渠道列表/);
    assert.equal(h.requests.some(r => r.method === 'PUT'), false);
  }
  const env = makeEnv(); env.CHECKIN_KV.put = async () => { throw new Error('unavailable'); };
  const h = harness({ env });
  await assert.rejects(h.addChannel(config, h.makeChannel(site)), /请求失败/);
  assert.equal(env.CHECKIN_KV.read('channels').length, 0);
});

const newApiSite = (userId, cookie = 'session=fresh') => ({
  ...site, type: 'newapi', auth: { userId, cookie, username: 'alice', email: 'alice@example.com' },
});
const noChoice = () => assert.fail('可明确识别账号时不应弹出选择框');

test('账号标识优先 ID，其次邮箱/用户名，Cookie 与令牌不参与判断', () => {
  const h = harness();
  const compare = (a, b) => h.compareAccounts({ auth: a }, { auth: b });
  assert.equal(compare({ userId: 42, email: 'a@x' }, { newApiUser: '42', email: 'b@x' }), 3);
  assert.equal(compare({ userId: '1', email: 'same@x' }, { userId: '2', email: 'same@x' }), -3);
  assert.equal(compare({ api_user: '3' }, { userId: 3 }), 3);
  assert.equal(compare({ email: ' Alice@Example.com ' }, { username: 'alice@example.com' }), 2);
  assert.equal(compare({ email: 'a@x', username: 'same' }, { email: 'b@x', username: 'same' }), -2);
  assert.equal(compare({ identifier: 'alice' }, { username: 'alice' }), 1);
  assert.equal(compare({ username: 'Alice' }, { username: 'alice' }), -1, '用户名保留大小写以避免误合并');
  assert.equal(compare({ cookie: 'session=same', token: 'same' }, { cookie: 'session=same', token: 'same' }), 0);
  assert.equal(compare({ userId: 1 }, { email: 'a@x' }), 0, '没有可比较的标识不能认定是不同账号');
});

test('所有类型保存账号标识，Sub2API 的 user.id 可跨浏览器重载用于去重', async () => {
  const h = harness({ local: { user: '{"id":42,"email":"alice@example.com","username":"alice"}', access_token: 'access' } });
  const collected = await h.collectSite();
  const channel = h.makeChannel(collected);
  assert.equal(channel.auth.userId, '42'); assert.equal(channel.auth.username, 'alice');
  const env = makeEnv(); const first = harness({ env });
  await first.addChannel(config, channel, noChoice);
  const reopened = harness({ env });
  assert.equal((await reopened.addChannel(config, channel, noChoice)).action, 'unchanged');
  assert.equal(env.CHECKIN_KV.read('channels').length, 1);
});

test('同站不同 ID 新增多账号，同 ID 更新 Cookie 并保留原渠道配置与历史', async () => {
  const env = makeEnv(); const h = harness({ env });
  const first = { ...h.makeChannel(newApiSite('1', 'session=old')), name: '测试站', enabled: false,
    options: { runner: 'gha_api', proxyUrl: 'http://proxy.example', retryCount: 3 },
    lastResult: { ok: true, action: 'checkin' }, lastCheckinResult: { ok: true }, quotaInfo: { balance: 4 } };
  first.auth.password = '  keep me  ';
  first.auth.authSession = 'old-sid'; first.auth.auth_session = 'old-alias'; first.auth.accessExpiresAt = 123;
  first.auth.token = 'old-token'; first.auth.accessToken = 'old-token';
  env.CHECKIN_KV.data.set('channels', JSON.stringify([first]));
  const second = h.makeChannel(newApiSite('2'));
  assert.equal((await h.addChannel(config, second, noChoice)).action, 'added', '相同邮箱/用户名也不能覆盖不同 ID');
  const before = env.CHECKIN_KV.read('channels');
  assert.deepEqual(before[0], plain(first));
  assert.notEqual(before[0].name, before[1].name); assert.match(before[1].name, /ID 2/);
  const fresh = h.makeChannel(newApiSite('1', 'session=updated'));
  assert.equal((await h.addChannel(config, fresh, noChoice)).action, 'updated');
  const after = env.CHECKIN_KV.read('channels');
  assert.equal(after.length, 2); assert.deepEqual(after[1], before[1]);
  assert.deepEqual({ ...after[0], auth: undefined }, { ...plain(first), auth: undefined });
  assert.equal(after[0].auth.cookie, 'session=updated'); assert.equal(after[0].auth.password, '  keep me  ');
  for (const key of ['authSession', 'auth_session', 'accessExpiresAt', 'token', 'accessToken']) assert.equal(after[0].auth[key], undefined, key);
  const writes = env.CHECKIN_KV.writes.length;
  assert.equal((await h.addChannel(config, fresh, noChoice)).action, 'unchanged');
  assert.equal(env.CHECKIN_KV.writes.length, writes);
});

test('邮箱/用户名回退匹配可更新旧渠道，同名不同类型/地址仍独立新增', async () => {
  const h = harness();
  const old = h.makeChannel({ ...site, auth: { accessToken: 'old', email: 'Alice@Example.com', password: 'keep' } });
  const env = makeEnv([old]); const client = harness({ env });
  const fresh = client.makeChannel({ ...site, auth: { accessToken: 'fresh', email: 'alice@example.com', userId: '42' } });
  assert.equal((await client.addChannel(config, fresh, noChoice)).action, 'updated');
  assert.equal(env.CHECKIN_KV.read('channels')[0].auth.password, 'keep');
  assert.equal(env.CHECKIN_KV.read('channels')[0].auth.userId, '42');
  const bob = client.makeChannel({ ...site, auth: { accessToken: 'bob-token', email: 'bob@example.com' } });
  assert.equal((await client.addChannel(config, bob, noChoice)).action, 'added');
  await client.addChannel(config, client.makeChannel({ ...site, baseUrl: 'https://another.example' }), noChoice);
  await client.addChannel(config, client.makeChannel(newApiSite('42')), noChoice);
  assert.equal(env.CHECKIN_KV.read('channels').length, 4);
  assert.equal(new Set(env.CHECKIN_KV.read('channels').map(item => item.name)).size, 4);
});

test('Cookie-only 账号相同或变化都需选择，取消不写入，可新增或定向更新', async () => {
  const existing = { id: 'forum', name: '论坛', baseUrl: 'https://forum.example', type: 'linuxsb', enabled: true,
    auth: { cookie: 'session=original' }, options: { runner: 'gha_browser' } };
  const env = makeEnv([existing]); const h = harness({ env });
  const incoming = h.makeChannel({ ...existing, auth: { cookie: 'session=original' } });
  let prompted = 0;
  const cancel = (_, candidates, allowCreate) => {
    prompted++; assert.equal(allowCreate, true); assert.equal(candidates.length, 1); return null;
  };
  assert.equal((await h.addChannel(config, incoming, cancel)).action, 'cancelled');
  incoming.auth.cookie = 'session=changed';
  assert.equal((await h.addChannel(config, incoming, cancel)).action, 'cancelled');
  assert.equal(prompted, 2); assert.equal(env.CHECKIN_KV.writes.length, 0);
  assert.equal((await h.addChannel(config, incoming, () => ({ action: 'create' }))).action, 'added');
  const second = env.CHECKIN_KV.read('channels')[1];
  incoming.auth.cookie = 'session=latest';
  assert.equal((await h.addChannel(config, incoming, (_, candidates) => ({ action: 'update', index: candidates[1].index }))).action, 'updated');
  const saved = env.CHECKIN_KV.read('channels');
  assert.deepEqual(saved[0], existing); assert.equal(saved[1].id, second.id); assert.equal(saved[1].auth.cookie, 'session=latest');
});

test('重复账号记录不默认覆盖第一条；已知不同账号不进入可更新候选', async () => {
  const h = harness();
  const one = h.makeChannel(newApiSite('1', 'session=one'));
  const duplicate = { ...one, id: 'duplicate', name: '同账号副本' };
  const other = h.makeChannel(newApiSite('2', 'session=other'));
  const env = makeEnv([one, duplicate, other]); const client = harness({ env });
  await client.addChannel(config, client.makeChannel(newApiSite('1', 'session=updated')), (_, candidates, allowCreate) => {
    assert.equal(allowCreate, false); assert.deepEqual(plain(candidates.map(item => item.index)), [0, 1]);
    return { action: 'update', index: 1 };
  });
  const saved = env.CHECKIN_KV.read('channels');
  assert.deepEqual(saved[0], plain(one)); assert.deepEqual(saved[2], plain(other)); assert.equal(saved[1].auth.cookie, 'session=updated');
  await assert.rejects(client.addChannel(config, one, () => ({ action: 'update', index: 2 })), /不匹配/);
});

test('手动选择后重读列表，保留其他站点修改并应对索引移动，同站被改则停止', async () => {
  const old = { id: 'old', name: '测试站', type: 'sub2api', baseUrl: site.baseUrl, enabled: true, auth: { accessToken: 'old' }, options: {} };
  const unrelated = { ...old, id: 'other', name: 'other', baseUrl: 'https://other.example', auth: { accessToken: 'other-token' } };
  const env = makeEnv([old]); const h = harness({ env });
  const incoming = h.makeChannel(site);
  await h.addChannel(config, incoming, () => {
    env.CHECKIN_KV.data.set('channels', JSON.stringify([unrelated, old]));
    return { action: 'update', index: 0 };
  });
  assert.deepEqual(env.CHECKIN_KV.read('channels')[0], unrelated);
  assert.equal(env.CHECKIN_KV.read('channels')[1].id, 'old');
  assert.equal(env.CHECKIN_KV.read('channels')[1].auth.accessToken, 'login-token');
  const concurrent = makeEnv([old]); const client = harness({ env: concurrent });
  await assert.rejects(client.addChannel(config, incoming, () => {
    concurrent.CHECKIN_KV.data.set('channels', JSON.stringify([{ ...old, name: 'edited elsewhere' }]));
    return { action: 'create' };
  }), /已发生变化/);
  assert.equal(concurrent.CHECKIN_KV.writes.length, 0);
});

test('新增 NewAPI 账号后再次导入相同凭据不重复写入，token 别名同步', async () => {
  const env = makeEnv(); const h = harness({ env });
  const input = h.makeChannel({ ...newApiSite('42'), auth: { ...newApiSite('42').auth, token: 'new-token' } });
  await h.addChannel(config, input, noChoice);
  assert.equal((await h.addChannel(config, input, noChoice)).action, 'unchanged');
  assert.equal(env.CHECKIN_KV.writes.length, 1);
  assert.equal(env.CHECKIN_KV.read('channels')[0].auth.accessToken, 'new-token');
});

test('选择窗口无默认覆盖、验证必选项、支持取消/新增/更新且不展示 Cookie', async () => {
  const h = harness();
  const incoming = h.makeChannel(site);
  const candidates = [{ index: 0, channel: { ...incoming, name: '<img onerror=bad>', auth: { cookie: 'hidden-cookie' } } }];
  const cancelled = h.chooseAccountAction(incoming, candidates, true);
  const select = h.nodes().find(node => node.tag === 'select');
  assert.equal(select.value, '');
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  assert.equal(h.nodes().find(node => node.tag === 'dialog').open, true);
  assert.equal(h.nodes().some(node => node.textContent.includes('hidden-cookie')), false);
  h.nodes().find(node => node.tag === 'dialog').close(); assert.equal(await cancelled, null);
  for (const value of ['create', '0']) {
    const result = h.chooseAccountAction(incoming, candidates, true);
    h.nodes().find(node => node.tag === 'select').value = value;
    await h.nodes().find(node => node.tag === 'form').dispatch('submit');
    assert.deepEqual(plain(await result), value === 'create' ? { action: 'create' } : { action: 'update', index: 0 });
  }
});

test('OmniAi 实际 auth_token/auth_user/refresh_token 键可自动读取并一键添加', async () => {
  const env = makeEnv();
  const h = harness({ env, title: '使用记录 - OmniAi', url: 'https://sub.omniai.cc/usage', local: {
    auth_token: 'omniai-access', auth_user: '{"id":812,"email":"omni@example.com","username":"omni"}', refresh_token: 'omniai-refresh',
  } });
  h.document.querySelectorAll = () => assert.fail('普通采集不得读取密码框');
  const collected = await h.collectSite();
  assert.equal(collected.type, 'sub2api'); assert.equal(collected.auth.accessToken, 'omniai-access');
  assert.equal(collected.auth.refreshToken, 'omniai-refresh'); assert.equal(collected.auth.email, 'omni@example.com');
  assert.equal(collected.auth.userId, '812'); assert.equal(collected.auth.password, '');
  await h.saveConfig(config); await h.startAdd(false);
  const channel = env.CHECKIN_KV.read('channels')[0];
  assert.equal(channel.type, 'sub2api'); assert.equal(channel.auth.accessToken, 'omniai-access');
  assert.equal(channel.auth.email, 'omni@example.com'); assert.equal(channel.auth.userId, '812');
  assert.equal(channel.auth.password, undefined); assert.equal(channel.auth.cookie, undefined);
});

test('Sub2API 优先完整标准会话，不混用旧通用键或另一个存储区域的账号', async () => {
  const h = harness({ title: 'OmniAi', local: {
    auth_token: 'current', auth_user: '{"id":2,"email":"current@example.com"}', refresh_token: 'current-refresh',
    access_token: 'stale', user: '{"id":1,"email":"stale@example.com","quota":1}', userId: '1',
  } });
  const collected = await h.collectSite();
  assert.equal(collected.type, 'sub2api'); assert.equal(collected.auth.accessToken, 'current');
  assert.equal(collected.auth.email, 'current@example.com'); assert.equal(collected.auth.userId, '2');
  const session = await harness({ title: 'OmniAi', session: { auth_token: 'session-access', auth_user: '{"id":3,"email":"session@example.com"}', refresh_token: 'session-refresh' } }).collectSite();
  assert.equal(session.type, 'sub2api'); assert.equal(session.auth.email, 'session@example.com');
  const partial = await harness({ local: { auth_token: 'local-access', userId: 'stale-id', user: '{"id":1,"email":"stale@example.com"}' },
    session: { auth_user: '{"id":3,"email":"session@example.com"}', refresh_token: 'other-refresh' } }).collectSite();
  assert.equal(partial.auth.accessToken, 'local-access'); assert.equal(partial.auth.email, '');
  assert.equal(partial.auth.userId, ''); assert.equal(partial.auth.refreshToken, '');
});

test('缺少 access token 可从 auth_user 配合 refresh 识别，坏用户 JSON 不猜账号', async () => {
  const refresh = await harness({ title: 'OmniAi', local: { auth_user: '{"id":9,"email":"refresh@example.com"}', refresh_token: 'refresh-only' } }).collectSite();
  assert.equal(refresh.type, 'sub2api'); assert.equal(refresh.auth.email, 'refresh@example.com');
  assert.equal(refresh.auth.accessToken, ''); assert.equal(refresh.auth.refreshToken, 'refresh-only');
  const malformed = await harness({ local: { auth_token: 'access', auth_user: '{broken', user: '{"id":1,"email":"stale@example.com"}' } }).collectSite();
  assert.equal(malformed.auth.email, ''); assert.equal(malformed.auth.userId, '');
  const newapi = await harness({ title: 'NewAPI', local: { user: '{"id":5,"email":"newapi@example.com","token":"newapi-token"}', token: 'unrelated-top-level', auth_user: '{"id":9,"email":"sub@example.com"}', auth_token: 'sub-token' } }).collectSite();
  assert.equal(newapi.type, 'newapi'); assert.equal(newapi.auth.email, 'newapi@example.com'); assert.equal(newapi.auth.token, 'newapi-token');
});

function loginFixture({ login = 'autofill@example.com', password = '  autofilled password  ', extra = [], passwordAttrs = {}, accountAttrs = {} } = {}) {
  const input = attrs => ({ type: 'text', autocomplete: '', name: '', id: '', value: '', getClientRects: () => [{}], ...attrs });
  const account = input({ type: 'email', autocomplete: 'email', value: login, ...accountAttrs });
  const secret = input({ type: 'password', autocomplete: 'current-password', value: password, ...passwordAttrs });
  const fields = [account, secret, ...extra.map(input)];
  const form = { querySelectorAll: () => fields };
  for (const field of fields) field.form = form;
  return { account, secret, fields, passwords: fields.filter(field => field.type === 'password' || field.autocomplete === 'current-password') };
}

test('明确读取标准登录表单，兼容显示密码且保留原始密码空格', () => {
  const h = harness(); const fixture = loginFixture();
  h.document.querySelectorAll = () => fixture.passwords;
  assert.deepEqual(plain(h.readLoginForm()), { login: 'autofill@example.com', password: '  autofilled password  ' });
  fixture.secret.type = 'text';
  assert.equal(h.readLoginForm().password, '  autofilled password  ');
  assert.deepEqual(plain(h.formCredentials('sub2api', 'a@example.com', ' p ')), { email: 'a@example.com', password: ' p ' });
  assert.deepEqual(plain(h.formCredentials('agentrouter', 'alice', ' p ')), { username: 'alice', password: ' p ' });
  assert.deepEqual(plain(h.formCredentials('onyxaxis', 'alice', ' p ')), { identifier: 'alice', password: ' p ' });
  assert.throws(() => h.formCredentials('linuxsb', 'alice', 'p'), /Cookie/);
  assert.throws(() => h.formCredentials('sub2api', 'not-an-email', 'p'), /邮箱/);
});

test('空密码、不可见密码、多个账号与注册/改密表单不自动导入', () => {
  const h = harness();
  for (const fixture of [
    loginFixture({ password: '' }), loginFixture({ passwordAttrs: { hidden: true } }),
    loginFixture({ passwordAttrs: { getClientRects: () => [] } }), loginFixture({ passwordAttrs: { style: { visibility: 'hidden' } } }),
    loginFixture({ passwordAttrs: { disabled: true } }), loginFixture({ extra: [{ type: 'password', value: 'second' }] }),
    loginFixture({ extra: [{ type: 'password', autocomplete: 'new-password', value: '' }] }),
    loginFixture({ extra: [{ type: 'email', value: 'second@example.com' }] }),
  ]) {
    h.document.querySelectorAll = () => fixture.passwords;
    assert.throws(() => h.readLoginForm());
  }
  h.document.querySelectorAll = () => [];
  assert.throws(() => h.readLoginForm(), /Google 密码管理器/);
  const withoutForm = loginFixture(); withoutForm.secret.form = null;
  h.document.querySelectorAll = () => withoutForm.passwords;
  assert.throws(() => h.readLoginForm(), /登录表单/);
});

test('导入按钮才读取密码并替换草稿的旧账号凭据，确认前不发请求/不持久保存', async () => {
  const h = harness(); const fixture = loginFixture(); let reads = 0;
  h.document.querySelectorAll = () => { reads++; return fixture.passwords; };
  const draft = { ...site, auth: { ...site.auth, refreshToken: 'old-refresh', userId: 'old-account', cookie: 'session=old', username: 'old' } };
  const reviewing = h.reviewSite(draft, config);
  assert.equal(reads, 0);
  const button = h.nodes().find(node => node.tag === 'button' && node.textContent.startsWith('读取当前登录表单'));
  await button.dispatch('click');
  assert.equal(reads, 1); assert.equal(h.requests.length, 0); assert.equal(h.storage.size, 0);
  const inputs = h.nodes().filter(node => node.tag === 'input');
  const password = inputs.find(node => node.parentElement.textContent === '当前站点的账号密码');
  assert.equal(password.type, 'password'); assert.equal(password.value, '  autofilled password  ');
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  const saved = await reviewing;
  assert.deepEqual(plain(saved.auth), { email: 'autofill@example.com', password: '  autofilled password  ' });
  assert.equal(h.requests.length, 0); assert.equal(h.storage.size, 0);
});

test('改成其他站点地址时禁止读取本页密码，失败/取消不改变旧草稿', async () => {
  const h = harness();
  h.document.querySelectorAll = () => assert.fail('异源目标不应读取表单');
  const draft = { ...site, baseUrl: 'https://another.example', auth: { ...site.auth } };
  const reviewing = h.reviewSite(draft, config);
  await h.nodes().find(node => node.tag === 'button' && node.textContent.startsWith('读取当前登录表单')).dispatch('click');
  assert.ok(h.nodes().some(node => node.textContent.includes('只能将当前页面')));
  assert.deepEqual(draft.auth, site.auth); assert.equal(h.requests.length, 0);
  h.nodes().find(node => node.tag === 'dialog').close(); assert.equal(await reviewing, null);
});

test('NewAPI / OneAPI 源码登录对象与 uid：无需 quota 即识别，不拼接其他存储区的令牌', async () => {
  for (const title of ['New API', 'One API', '自建面板']) {
    const h = harness({ title, local: { user: JSON.stringify({ id: 42, username: 'alice', role: 1, status: 1, group: 'default' }), uid: '42', token: 'unrelated' },
      session: { user: '{"id":99,"token":"other-account"}' }, cookie: 'session=login' });
    const collected = await h.collectSite();
    assert.equal(collected.type, 'newapi'); assert.equal(collected.auth.userId, '42'); assert.equal(collected.auth.token, '');
    assert.equal(h.makeChannel(collected).auth.cookie, 'session=login');
  }
  const uidOnly = await harness({ title: 'New API', local: { uid: '7', user: '{"email":"stale@example.com"}', access_token: 'stale' } }).collectSite();
  assert.equal(uidOnly.auth.userId, '7'); assert.equal(uidOnly.auth.email, ''); assert.equal(uidOnly.auth.token, '');
  const conflict = await harness({ title: 'New API', local: { uid: '8', user: '{"id":7,"username":"alice"}' } }).collectSite();
  assert.equal(conflict.auth.userId, ''); assert.match(conflict.warning, /不一致/);
  const invalid = await harness({ title: 'New API', local: { uid: '-1', user: '{"id":-1,"token":"invalid"}' } }).collectSite();
  assert.equal(invalid.auth.userId, ''); assert.equal(invalid.auth.token, '');
});

test('AgentRouter / AnyRouter 沿用用户对象；模型 API Key 不作为登录令牌', async () => {
  for (const [url, type] of [['https://agentrouter.org', 'agentrouter'], ['https://anyrouter.top', 'anyrouter']]) {
    const h = harness({ url, title: '控制台', local: { user: '{"id":12,"username":"alice","access_token":""}' }, cookie: 'session=login' });
    const collected = await h.collectSite();
    assert.equal(collected.type, type); assert.equal(collected.auth.userId, '12'); assert.equal(collected.auth.token, '');
  }
  const h = harness({ title: 'One API', local: { user: '{"id":1,"username":"alice","token":"Bearer legacy-pat"}' } });
  assert.equal((await h.collectSite()).auth.token, 'legacy-pat');
  assert.equal((await harness({ title: 'New API', local: { user: '{"id":1,"token":"sk-model"}' } }).collectSite()).auth.token, '');
});

test('新版 NewAPI 登录标记识别平台但不是凭据，忽略所有遗留身份与 token', async () => {
  const h = harness({ title: 'FreeGG', cookie: 'new_api_has_session=1', local: { user: '{"id":1,"username":"old"}', uid: '1', token: 'stale', access_token: 'stale' } });
  const collected = await h.collectSite();
  assert.equal(collected.type, 'newapi'); assert.equal(collected.modern, true);
  assert.equal(collected.auth.userId, ''); assert.equal(collected.auth.username, ''); assert.equal(collected.auth.token, '');
  assert.match(collected.warning, /内存/); assert.notEqual(h.credentialProblem('newapi', collected.auth), '');
  assert.equal(h.requests.length, 0);
});

const selfResponse = (id = 42) => Response.json({ success: true, data: { id, username: `user-${id}`, email: `u${id}@example.com`, password: 'must-not-copy', access_token: 'must-not-copy' } });
test('旧版只读核对以 Cookie 登录且不夹带不相关 bearer；用户与 Cookie 一起返回', async () => {
  const calls = [];
  const h = harness({ title: 'New API', cookie: 'session=login', local: { user: '{"id":42,"token":"potentially-unrelated"}', uid: '42' }, siteFetch: async (url, init) => { calls.push({ url, init }); return selfResponse(); } });
  const result = await h.readCurrentAccount('https://site.example', 'newapi');
  assert.deepEqual(plain(result.auth), { userId: '42', username: 'user-42', email: 'u42@example.com', cookie: 'session=login' });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://site.example/api/user/self');
  assert.equal(calls[0].init.method, 'GET'); assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.headers['New-Api-User'], '42'); assert.equal(calls[0].init.credentials, 'include');
});

test('旧版管理令牌校验不使用环境 Cookie，不提取服务端返回的密码或令牌', async () => {
  const h = harness({ title: 'One API', local: { user: '{"id":42,"token":"pat"}' }, siteFetch: async (_, init) => {
    assert.equal(init.credentials, 'omit'); assert.equal(init.headers.Authorization, 'Bearer pat'); return selfResponse();
  } });
  const result = await h.readCurrentAccount('https://site.example', 'newapi');
  assert.equal(result.auth.token, 'pat'); assert.equal(result.auth.cookie, undefined); assert.equal(result.auth.password, undefined);
});

test('旧版身份冲突、切换 Cookie、假成功及重定向拒绝导入', async () => {
  let h = harness({ title: 'New API', local: { user: '{"id":1}' }, cookie: 'session=old', siteFetch: async () => selfResponse(2) });
  await assert.rejects(h.readCurrentAccount('https://site.example', 'newapi'), /不一致/);
  h = harness({ title: 'New API', cookie: 'session=old', siteFetch: async () => { h.document.cookie = 'session=new'; return selfResponse(); } });
  await assert.rejects(h.readCurrentAccount('https://site.example', 'newapi'), /会话发生变化/);
  h = harness({ title: 'New API', local: { user: '{"id":1}', uid: '2' } });
  await assert.rejects(h.readCurrentAccount('https://site.example', 'newapi'), /冲突/);
  for (const response of [Response.json({ success: false, message: 'credential-echo' }), new Response('<html>challenge</html>'), Response.json({ success: true, data: { id: -1 } }),
    { ok: true, redirected: true, url: 'https://elsewhere.example', json: () => assert.fail('不读取重定向响应') }]) {
    h = harness({ title: 'New API', siteFetch: async () => response });
    await assert.rejects(h.readCurrentAccount('https://site.example', 'newapi'));
  }
});

function modernHarness({ response, rotate = true, afterSid = 'sid', allowCookies = true, env, siteFetch } = {}) {
  const jar = { refresh: 'sid.old', calls: [], locks: [] };
  const bundle = { access_token: 'modern-access', token_type: 'Bearer', access_expires_at: Math.floor(Date.now() / 1000) + 900,
    user: { id: 84, username: 'modern', email: 'modern@example.com' }, session: { sid: 'sid', current: true } };
  const h = harness({ env, title: 'FreeGG', cookie: 'new_api_has_session=1',
    gmCookies: allowCookies ? ({ url }, done) => done([{ name: 'new_api_has_session', value: '1' }, ...(url.endsWith('/api/user/auth/refresh') ? [{ name: 'new_api_refresh', value: jar.refresh, httpOnly: true }] : [])]) : undefined,
    locks: { request: async (name, opts, callback) => { jar.locks.push({ name, opts }); return callback(); } },
    siteFetch: async (url, init) => {
      jar.calls.push({ url, init });
      if (rotate) jar.refresh = `${afterSid}.new`;
      if (siteFetch) return siteFetch(url, init);
      return response ? response(bundle) : Response.json({ success: true, data: bundle });
    },
  });
  return { ...h, jar, bundle };
}

test('新版显式续期复用同源锁，传 SID，按源码响应导入完整最新 Cookie 与用户', async () => {
  const h = modernHarness();
  const site = await h.collectSite();
  assert.equal(h.jar.calls.length, 0, '采集/打开页面不隐式续期');
  assert.equal(site.type, 'newapi');
  const result = await h.readModernSession('https://site.example');
  assert.equal(h.jar.locks[0].name, 'new-api:auth-refresh'); assert.equal(h.jar.locks[0].opts.mode, 'exclusive');
  assert.ok(h.jar.locks[0].opts.signal instanceof AbortSignal);
  const call = h.jar.calls[0];
  assert.equal(call.url, 'https://site.example/api/user/auth/refresh'); assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['X-Auth-Session'], 'sid'); assert.equal(call.init.headers.Authorization, undefined);
  assert.equal(call.init.credentials, 'include'); assert.equal(call.init.redirect, 'error'); assert.equal(call.init.mode, 'same-origin');
  assert.equal(result.auth.cookie, 'new_api_has_session=1; new_api_refresh=sid.new');
  assert.equal(result.auth.userId, '84'); assert.equal(result.auth.authSession, 'sid'); assert.equal(result.auth.accessExpiresAt, h.bundle.access_expires_at);
  assert.equal(result.auth.token, 'modern-access'); assert.equal(result.auth.password, undefined); assert.equal(h.requests.length, 0);
});

test('新版 Cookie 读取失败或无同源锁不续期；标记不能代替刷新 Cookie', async () => {
  const h = modernHarness({ allowCookies: false });
  await assert.rejects(h.readModernSession('https://site.example'), /Cookie/); assert.equal(h.jar.calls.length, 0);
  const noLocks = harness({ title: 'New API', cookie: 'new_api_has_session=1' });
  await assert.rejects(noLocks.readModernSession('https://site.example'), /协调/);
  await assert.rejects(h.readCurrentAccount('https://site.example', 'newapi'), /新版/);
});

test('新版 HTTP/业务失败、会话切换、未更新 Cookie、无效/过期令牌均拒绝导入', async () => {
  for (const options of [
    { response: () => Response.json({ success: false }, { status: 409 }) },
    { response: () => Response.json({ success: false }) },
    { response: () => new Response('<html>challenge</html>') },
    { response: b => Response.json({ success: true, data: { ...b, session: { sid: 'other', current: true } } }) },
    { response: b => Response.json({ success: true, data: { ...b, user: { id: -1, username: 'bad' } } }) },
    { response: b => Response.json({ success: true, data: { ...b, access_expires_at: 1 } }) },
    { response: b => Response.json({ success: true, data: { ...b, access_token: 'sk-model-key' } }) },
    { rotate: false }, { afterSid: 'different' },
  ]) {
    const h = modernHarness(options);
    await assert.rejects(h.readModernSession('https://site.example'));
    assert.equal(h.requests.length, 0);
  }
});

test('所有站点读取限制同源；不能把读取按钮变成任意 URL 请求', async () => {
  const h = modernHarness();
  for (const url of ['https://another.example', 'https://site.example@another.example', 'javascript:alert(1)', 'https://site.example/?redirect=https://elsewhere.example']) {
    await assert.rejects(h.readModernSession(url));
    await assert.rejects(h.readCurrentAccount(url, 'newapi'));
  }
  assert.equal(h.jar.calls.length, 0); assert.equal(h.jar.locks.length, 0);
});

async function importModernThroughUi(h) {
  const pending = h.reviewSite(await h.collectSite(), config);
  const button = h.nodes().find(node => node.tag === 'button' && node.textContent === '读取新版会话（续期）');
  await button.dispatch('click');
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  return pending;
}

test('新版 UI 到真实 Worker 保存完整会话且无内部标记，保留多账号更新规则', async () => {
  const env = makeEnv(); const h = modernHarness({ env });
  const channel = await importModernThroughUi(h);
  assert.equal(channel.auth.authSession, 'sid'); assert.equal(h.requests.length, 0);
  const result = await h.addChannel(config, channel);
  assert.equal(result.action, 'added');
  const saved = env.CHECKIN_KV.read('channels')[0];
  assert.equal(saved.auth.token, 'modern-access'); assert.equal(saved.auth.accessToken, 'modern-access');
  assert.equal(saved.auth.userId, '84'); assert.equal(saved.auth.authSession, 'sid');
  assert.equal(saved.auth.cookie, 'new_api_has_session=1; new_api_refresh=sid.new');
  assert.equal(saved.browserSession, undefined);
});

test('新版导入后会话再次轮换则阻止写入 CheckinHub', async () => {
  const env = makeEnv(); const h = modernHarness({ env });
  const channel = await importModernThroughUi(h);
  h.jar.refresh = 'sid.rotated-again';
  await assert.rejects(h.addChannel(config, channel), /浏览器会话已变化/);
  assert.equal(env.CHECKIN_KV.writes.length, 0);
});

test('读取过程中重复点击不重复续期，取消不提交且不改原草稿', async () => {
  let finish;
  const h = modernHarness({ siteFetch: () => new Promise(resolve => { finish = resolve; }) });
  const draft = await h.collectSite(); const oldAuth = plain(draft.auth);
  const pending = h.reviewSite(draft, config);
  const button = h.nodes().find(node => node.tag === 'button' && node.textContent === '读取新版会话（续期）');
  const importing = button.dispatch('click'); await tick();
  await button.dispatch('click'); assert.equal(h.jar.calls.length, 1);
  assert.equal(h.nodes().find(node => node.tag === 'button' && node.attrs.type === 'submit').disabled, true);
  h.nodes().find(node => node.tag === 'dialog').close(); assert.equal(await pending, null);
  finish(Response.json({ success: true, data: h.bundle })); await importing;
  assert.deepEqual(plain(draft.auth), oldAuth); assert.equal(h.requests.length, 0);
});

test('关闭弹窗取消等待中的同源锁，不在关闭后续期', async () => {
  let lockRequested = false;
  const h = harness({ title: 'New API', cookie: 'new_api_has_session=1', locks: {
    request: (_, { signal }) => new Promise((resolve, reject) => {
      lockRequested = true;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  } });
  const reviewing = h.reviewSite(await h.collectSite(), config);
  const running = h.nodes().find(node => node.tag === 'button' && node.textContent === '读取新版会话（续期）').dispatch('click');
  await tick(); assert.equal(lockRequested, true);
  h.nodes().find(node => node.tag === 'dialog').close();
  assert.equal(await reviewing, null); await running;
  assert.equal(h.requests.length, 0);
});

test('未知站点手动选择 NewAPI 时按源码键重新提取，不沿用通用 token', async () => {
  const h = harness({ title: '未知平台', cookie: 'session=login', local: { uid: '7', token: 'unrelated' } });
  const draft = await h.collectSite(); assert.equal(draft.type, '');
  const pending = h.reviewSite(draft, config);
  const select = h.nodes().find(node => node.tag === 'select'); select.value = 'newapi';
  await select.dispatch('change');
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  const channel = await pending;
  assert.equal(channel.auth.userId, '7'); assert.equal(channel.auth.token, undefined);
});

const launcherOf = h => h.nodes().find(node => node.attrs.class === 'launcher primary');
test('每次加载默认关闭，忽略旧持久开关且不读取任何登录信息', async () => {
  for (const storage of [new Map(), new Map([['checkin-hub.config.v1', config], ['checkin-hub.site-enabled.v1:https://site.example', true]])]) {
    const h = harness({ storage, gmCookies: () => assert.fail('默认关闭时不能读 Cookie') });
    h.context.window.localStorage.getItem = () => assert.fail('默认关闭时不能读网页存储');
    await tick();
    assert.equal(h.isSiteEnabled(), false); assert.equal(h.document.documentElement.children.length, 0);
    assert.equal(h.requests.length, 0);
    assert.equal(h.menus.has('启用本站（持久保存）'), false);
    assert.equal(h.menus.has('停用本站（持久保存）'), false);
  }
});

test('点击一键添加自动开启本页并执行，不保存开关，重载和新标签页仍关闭', async () => {
  const storage = new Map([['checkin-hub.config.v1', config], ['checkin-hub.site-enabled.v1:https://site.example', true]]);
  const before = plain([...storage]);
  const env = makeEnv();
  const h = harness({ storage, env, local: { access_token: 'fixture-access' } });
  assert.equal(h.isSiteEnabled(), false);
  await h.menus.get('一键添加当前站点')();
  assert.equal(h.isSiteEnabled(), true); assert.equal(launcherOf(h).hidden, false);
  assert.equal(env.CHECKIN_KV.read('channels').length, 1);
  assert.deepEqual(plain([...storage]), before, '不能写入临时开启状态或删除原配置');
  for (const url of ['https://site.example/console', 'https://site.example/other/path', 'https://another.example']) {
    const reopened = harness({ storage, url }); await tick();
    assert.equal(reopened.isSiteEnabled(), false); assert.equal(launcherOf(reopened), undefined);
    assert.deepEqual(plain(await reopened.loadConfig()), config);
  }
});

test('点击检查编辑自动打开窗口，关闭本页功能取消未提交的操作，再次点击可重开', async () => {
  const storage = new Map([['checkin-hub.config.v1', config]]);
  const h = harness({ storage });
  const reviewing = h.menus.get('检查 / 编辑后添加')(); await tick();
  assert.equal(h.isSiteEnabled(), true);
  assert.ok(h.nodes().some(node => node.tag === 'dialog' && node.open));
  await h.menus.get('关闭本页功能')(); await reviewing;
  assert.equal(h.isSiteEnabled(), false); assert.equal(launcherOf(h).hidden, true);
  assert.equal(h.nodes().some(node => node.tag === 'dialog'), false); assert.equal(h.requests.length, 0);
  const again = h.menus.get('检查 / 编辑后添加')(); await tick();
  assert.equal(h.isSiteEnabled(), true);
  await h.menus.get('关闭本页功能')(); await again;
  assert.deepEqual(plain([...storage]), [['checkin-hub.config.v1', config]]);
});

test('隐藏悬浮按钮不影响菜单点击开启添加，修改显示偏好不会开启关闭的页面', async () => {
  const env = makeEnv(); const h = harness({ env, local: { access_token: 'fixture-access' }, valueListeners: new Map() });
  await h.saveConfig({ ...config, showButton: false }); await tick();
  assert.equal(h.isSiteEnabled(), false); assert.equal(launcherOf(h), undefined);
  await h.menus.get('一键添加当前站点')();
  assert.equal(h.isSiteEnabled(), true); assert.equal(launcherOf(h).hidden, true);
  assert.equal(env.CHECKIN_KV.read('channels').length, 1);
  await h.menus.get('关闭本页功能')(); await h.saveConfig(config); await tick();
  assert.equal(h.isSiteEnabled(), false); assert.equal(launcherOf(h).hidden, true);
});

test('本页开启/关闭不改变同站其他标签页状态', async () => {
  const storage = new Map([['checkin-hub.config.v1', config]]), valueListeners = new Map();
  const first = harness({ storage, valueListeners }); const second = harness({ storage, valueListeners });
  const firstReview = first.menus.get('检查 / 编辑后添加')(); await tick();
  assert.equal(second.isSiteEnabled(), false); assert.equal(launcherOf(second), undefined);
  const secondReview = second.menus.get('检查 / 编辑后添加')(); await tick();
  await first.menus.get('关闭本页功能')(); await firstReview;
  assert.equal(second.isSiteEnabled(), true); assert.equal(launcherOf(second).hidden, false);
  await second.menus.get('关闭本页功能')(); await secondReview;
});

test('只打开配置窗口并保存，不会开启本页功能', async () => {
  const h = harness({ valueListeners: new Map() });
  h.menus.get('配置签到站点（持久保存）')(); await tick();
  const inputs = h.nodes().filter(node => node.tag === 'input');
  inputs[0].value = config.hubUrl; inputs[1].value = config.password; inputs[2].checked = true;
  await h.nodes().find(node => node.tag === 'form').dispatch('submit'); await tick();
  assert.equal(h.isSiteEnabled(), false); assert.equal(launcherOf(h).hidden, true);
  assert.deepEqual(plain(await h.loadConfig()), config); assert.equal(h.requests.length, 0);
});

test('等待远端列表期间停用，阻止随后的 PUT 且保留原渠道', async () => {
  let deliverList;
  const h = harness({ local: { access_token: 'fixture-access' }, respond: options => {
    if (options.url.endsWith('/login')) options.onload({ status: 200, responseText: '{"ok":true,"authRequired":false}' });
    else if (options.method === 'GET') deliverList = () => options.onload({ status: 200, responseText: '{"ok":true,"kvBound":true,"channels":[]}' });
    else assert.fail('停用后不能提交');
  } });
  await h.saveConfig(config);
  const adding = h.menus.get('一键添加当前站点')(); await tick(); assert.ok(deliverList);
  await h.menus.get('关闭本页功能')(); deliverList(); await adding;
  assert.deepEqual(h.requests.map(request => request.method), ['POST', 'GET']);
  assert.equal(launcherOf(h).hidden, true);
});

function nativeClick(h, text = '每日签到') {
  const target = { textContent: text };
  for (const callback of h.document.events.click || []) callback({ target });
}

test('fetch 录制自动携带 token/Cookie/CSRF 与表单请求体，并经确认保存 recordedhttp', async () => {
  const env = makeEnv();
  const h = harness({ env, title: '我的自建面板', url: 'https://custom.example/dashboard',
    pageFetch: async input => {
      const path = new URL(typeof input === 'string' ? input : input.url, 'https://custom.example').pathname;
      if (path.endsWith('/status')) return Response.json({ data: { claimed_today: false, balance: 12 } });
      if (path.endsWith('/daily-claim')) return Response.json({ success: true, data: { reward: 2 } });
      if (path.endsWith('/balance')) return Response.json({ data: { balance: 12 } });
      return Response.json({ ok: true });
    } });
  await h.menus.get('录制本站签到（自动携带凭据）')();
  const page = h.context.unsafeWindow;
  const authHeaders = { Authorization: 'Bearer fixture-access', Cookie: 'session=fixture-cookie', 'X-CSRF-Token': 'fixture-header-csrf' };
  await page.fetch('/api/claim/status', { headers: authHeaders });
  await tick();
  nativeClick(h);
  await page.fetch('/api/daily-claim', { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'csrf_token=fixture-form-csrf&mode=daily' });
  await tick();
  await page.fetch('/api/user/balance', { headers: authHeaders });
  await tick();

  const collected = await h.collectSite();
  assert.equal(collected.type, 'recordedhttp');
  assert.equal(collected.auth.accessToken, 'fixture-access');
  assert.equal(collected.auth.cookie, 'session=fixture-cookie');
  assert.equal(collected.auth.requestHeaders['x-csrf-token'], 'fixture-header-csrf');
  assert.equal(collected.auth.recordedSecrets.csrf_token, 'fixture-form-csrf');
  assert.equal(collected.recordedApi.status.method, 'GET');
  assert.equal(collected.recordedApi.checkin.method, 'POST');
  assert.equal(collected.recordedApi.checkin.contentType, 'application/x-www-form-urlencoded');
  assert.equal(collected.recordedApi.checkin.body.csrf_token, '{{secret:csrf_token}}');
  assert.equal(collected.recordedApi.checkin.fields.reward, 'data.reward');
  assert.equal(collected.recordedApi.balance.fields.balance, 'data.balance');
  assert.doesNotMatch(JSON.stringify(collected.recordedApi), /fixture-access|fixture-cookie|fixture-header-csrf|fixture-form-csrf/);

  const reviewing = h.reviewSite(collected, config);
  const hint = h.nodes().find(node => node.textContent.includes('已录制：'));
  assert.match(hint.textContent, /GET \/api\/claim\/status/);
  assert.match(hint.textContent, /x-csrf-token/);
  assert.doesNotMatch(hint.textContent, /fixture-access|fixture-cookie|fixture-header-csrf|fixture-form-csrf/);
  await h.nodes().find(node => node.tag === 'form').dispatch('submit');
  const channel = await reviewing;
  assert.equal(channel.type, 'recordedhttp');
  assert.equal(channel.auth.recordedSecrets.csrf_token, 'fixture-form-csrf');
  assert.equal(channel.options.recordedApi.checkin.body.csrf_token, '{{secret:csrf_token}}');
  assert.equal((await h.addChannel(config, channel)).action, 'added');
  const saved = env.CHECKIN_KV.read('channels')[0];
  assert.equal(saved.auth.accessToken, 'fixture-access');
  assert.equal(saved.auth.cookie, 'session=fixture-cookie');
  assert.equal(saved.options.recordedApi.checkin.contentType, 'application/x-www-form-urlencoded');
});

test('XHR 录制同源 GET/签到请求；不录制登录、密码、Turnstile 或未知写路径', async () => {
  const h = harness({ title: '自建站', url: 'https://xhr.example/', pageFetch: async () => Response.json({ ok: true }), xhrRespond: request => {
    if (request.url.endsWith('/status')) return { data: { claimed_today: false } };
    if (request.url.endsWith('/daily/claim')) return { data: { success: true, reward: 1 } };
    return { data: { ok: true } };
  } });
  await h.menus.get('录制本站签到（自动携带凭据）')();
  const XHR = h.context.unsafeWindow.XMLHttpRequest;
  const status = new XHR(); status.open('GET', '/api/checkin/status');
  status.setRequestHeader('Authorization', 'Bearer xhr-fixture-token'); status.setRequestHeader('X-CSRF-Token', 'xhr-fixture-csrf'); status.send();
  nativeClick(h);
  const checkin = new XHR(); checkin.open('POST', '/api/daily/claim');
  checkin.setRequestHeader('Content-Type', 'application/json'); checkin.send('{"session_token":"xhr-body-token"}');
  await tick();
  let collected = await h.collectSite();
  assert.equal(collected.type, 'recordedhttp');
  assert.equal(collected.auth.accessToken, 'xhr-fixture-token');
  assert.equal(collected.auth.requestHeaders['x-csrf-token'], 'xhr-fixture-csrf');
  assert.equal(collected.auth.recordedSecrets.session_token, 'xhr-body-token');
  assert.equal(collected.recordedApi.checkin.body.session_token, '{{secret:session_token}}');
  assert.equal(collected.recordedApi.checkin.contentType, 'application/json');

  const previous = h.observedRequests.length;
  await h.context.unsafeWindow.fetch('/api/auth/login', { method: 'POST', headers: { Authorization: 'Bearer login-must-not-copy' },
    body: JSON.stringify({ password: 'fixture-password', token: 'fixture-login-token' }) });
  await tick();
  assert.equal(h.observedRequests.length, previous, 'login/refresh endpoints are excluded');

  nativeClick(h);
  await h.context.unsafeWindow.fetch('/api/checkin/claim', { method: 'POST', headers: { Authorization: 'Bearer unsafe-body-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'should-not-capture', password: 'fixture-password', turnstileToken: 'fixture-turnstile' }) });
  await tick();
  collected = await h.collectSite();
  assert.equal(collected.auth.recordedSecrets.should_not_capture, undefined);
  assert.doesNotMatch(JSON.stringify(collected.auth) + JSON.stringify(collected.recordedApi), /fixture-password|fixture-turnstile|login-must-not-copy|unsafe-body-token/);

  const unknown = harness({ title: '未知站', url: 'https://unknown.example/', pageFetch: async () => Response.json({ ok: true }) });
  await unknown.menus.get('录制本站签到（自动携带凭据）')();
  nativeClick(unknown);
  await unknown.context.unsafeWindow.fetch('/api/task/submit', { method: 'POST', body: '{}' });
  await tick();
  assert.equal(unknown.inferredRecordedApi(), null, 'an observed but semantically unknown write is never configured as check-in');
  assert.throws(() => unknown.makeChannel({ type: 'recordedhttp', name: '未知站', baseUrl: 'https://unknown.example', auth: {}, recordedApi: null }), /未录制到安全/);
});

test('录制默认关闭，HttpOnly Cookie 按实录路径读取，关闭即清空且不保存网页/跨域凭据', async () => {
  const paths = [];
  const h = harness({ title: '自建站', cookie: 'visible=value', pageFetch: async () => Response.json({ claimed_today: false, balance: 1 }),
    gmCookies: ({ url }, done) => { paths.push(new URL(url).pathname); done([{ name: 'visible', value: 'value' },
      ...(url.includes('/claim/') ? [{ name: 'private', value: 'http-only-fixture', httpOnly: true }] : [])], null); } });
  const page = h.context.unsafeWindow;
  await page.fetch('/api/claim/status', { headers: { Authorization: 'Bearer disabled-fixture' } });
  await tick();
  assert.equal(h.observedRequests.length, 0); assert.equal(h.observedAuth.accessToken, undefined);
  await h.menus.get('录制本站签到（自动携带凭据）')();
  await page.fetch('/api/claim/status'); await tick();
  nativeClick(h);
  await page.fetch('/api/claim/daily', { method: 'POST' }); await tick();
  await page.fetch('https://elsewhere.example/api/status', { headers: { Authorization: 'Bearer cross-origin-fixture' } }); await tick();
  const collected = await h.collectSite();
  assert.equal(collected.type, 'recordedhttp');
  assert.match(collected.auth.cookie, /private=http-only-fixture/);
  assert.ok(paths.includes('/api/claim/status') && paths.includes('/api/claim/daily'));
  assert.equal(collected.auth.accessToken, '');
  assert.equal(h.storage.size, 0); assert.equal(h.requests.length, 0);
  await h.menus.get('关闭本页功能')();
  assert.equal(h.observedRequests.length, 0); assert.equal(Object.keys(h.observedAuth.recordedSecrets).length, 0);
  assert.equal(h.inferredRecordedApi(), null);
});

test('fetch(Request) 读取原始 JSON body，嵌套密码/验证码/协议字段整条排除', async () => {
  const calls = [];
  const h = harness({ title: '自建站', pageFetch: async (input, init) => {
    calls.push({ method: input?.method || init?.method || 'GET' });
    return Response.json({ claimed_today: false, balance: 1, success: true });
  } });
  await h.setSiteEnabled(true);
  const page = h.context.unsafeWindow;
  await page.fetch('/api/claim/status'); await tick();
  nativeClick(h);
  await page.fetch(new Request('https://site.example/api/claim/daily', { method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer request-fixture' }, body: '{"session_token":"body-fixture","mode":"daily"}' }));
  await tick(); await tick();
  const api = h.inferredRecordedApi();
  assert.equal(api.checkin.method, 'PUT'); assert.equal(api.checkin.body.mode, 'daily');
  assert.equal(api.checkin.body.session_token, '{{secret:session_token}}');
  const count = h.observedRequests.length;
  for (const key of ['password', 'captcha', 'otp', 'accept_terms', 'terms', 'tos']) {
    await page.fetch(new Request('https://site.example/api/claim/unsafe', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer must-not-save' },
      body: JSON.stringify({ nested: { [key]: 'must-not-save', token: 'must-not-save' } }) }));
    await tick(); await tick();
  }
  assert.equal(h.observedRequests.length, count);
  assert.equal(h.observedAuth.accessToken, 'request-fixture');
  assert.doesNotMatch(JSON.stringify(h.observedAuth), /must-not-save/);
  assert.equal(calls.length, 8, '录制不另发请求，也不吞掉页面的原请求');
});

test('重新录制同账号更新模板，保留执行配置和历史，相同配置不重复保存', async () => {
  const env = makeEnv(); const h = harness({ env });
  const recordedApi = { status: { method: 'GET', path: '/api/claim/status', fields: { checkedIn: 'claimed_today' } },
    checkin: { method: 'POST', path: '/api/claim/daily' } };
  const original = h.makeChannel({ ...site, type: 'recordedhttp', recordedApi, auth: { accessToken: 'recorded-fixture', userId: '7' } });
  original.options = { ...original.options, runner: 'gha_api', proxyUrl: 'http://fixture.example', retryCount: 1 };
  original.lastResult = { ok: true }; original.enabled = false;
  env.CHECKIN_KV.data.set('channels', JSON.stringify([original]));
  const incoming = h.makeChannel({ ...site, type: 'recordedhttp', recordedApi: { ...recordedApi,
    checkin: { method: 'PUT', path: '/api/claim/daily-v2', body: { mode: 'daily' }, contentType: 'application/json' } }, auth: original.auth });
  assert.equal((await h.addChannel(config, incoming, noChoice)).action, 'updated');
  const updated = env.CHECKIN_KV.read('channels')[0];
  assert.equal(updated.id, original.id); assert.equal(updated.enabled, false);
  assert.equal(updated.options.proxyUrl, original.options.proxyUrl); assert.equal(updated.options.runner, 'gha_api');
  assert.equal(updated.options.recordedApi.checkin.path, '/api/claim/daily-v2');
  assert.deepEqual(updated.lastResult, original.lastResult);
  assert.equal((await h.addChannel(config, incoming, noChoice)).action, 'unchanged');
});

test('同名 query/header 凭据按请求隔离，支持 fetch(URL) 与嵌套认证对象的完整重放', async () => {
  const h = harness({ title: '自建站', pageFetch: async input => Response.json(String(input).includes('/status')
    ? { claimed_today: false, balance: 1 } : { success: true, amount: 2 }) });
  await h.setSiteEnabled(true);
  const page = h.context.unsafeWindow;
  await page.fetch(new URL('https://site.example/api/claim/status?token=fixture-status'), { headers: { Authorization: 'Bearer fixture-status-auth' } });
  await tick(); await tick();
  nativeClick(h);
  await page.fetch(new URL('https://site.example/api/claim/daily?token=fixture-checkin'), { method: 'POST',
    headers: { Authorization: 'Bearer fixture-checkin-auth', 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth: { token: 'fixture-nested-auth' }, session: { token: 'fixture-nested-session' } }) });
  await tick(); await tick();
  const collected = await h.collectSite();
  assert.equal(collected.type, 'recordedhttp');
  assert.doesNotMatch(JSON.stringify(collected.recordedApi), /fixture-status|fixture-checkin|fixture-nested/);
  assert.equal(typeof collected.recordedApi.checkin.body.auth, 'object');
  const channel = h.makeChannel(collected);
  let written = false;
  const running = withChannelTransport(channel, async (url, init) => {
    const path = new URL(url), headers = new Headers(init.headers);
    if (init.method === 'POST') {
      assert.equal(path.searchParams.get('token'), 'fixture-checkin');
      assert.equal(headers.get('authorization'), 'Bearer fixture-checkin-auth');
      assert.deepEqual(JSON.parse(init.body), { auth: { token: 'fixture-nested-auth' }, session: { token: 'fixture-nested-session' } });
      written = true;
      return Response.json({ success: true, amount: 2 });
    }
    assert.equal(path.searchParams.get('token'), 'fixture-status');
    assert.equal(headers.get('authorization'), 'Bearer fixture-status-auth');
    return Response.json({ claimed_today: written, balance: 3 });
  });
  const result = await runAction('recordedhttp', 'checkin', running);
  assert.equal(result.ok, true); assert.equal(written, true);
});

test('关闭及排除请求不克隆响应、不暂存 XHR 请求头；专用 Sub2API 会话不被录制 token 混用', async () => {
  let clones = 0;
  const h = harness({ local: { auth_token: 'canonical-access', auth_user: '{"id":7,"email":"canonical@example.test"}', refresh_token: 'canonical-refresh' },
    pageFetch: async () => ({ status: 200, headers: new Headers({ 'Content-Type': 'application/json' }), clone() {
      clones++; return { text: async () => '{"claimed_today":false}' };
    } }) });
  const page = h.context.unsafeWindow;
  await page.fetch('/api/user/status', { headers: { Authorization: 'Bearer must-not-copy' } }); await tick();
  const disabledLogin = new page.XMLHttpRequest(); disabledLogin.open('POST', '/api/auth/login');
  disabledLogin.setRequestHeader('Authorization', 'Bearer must-not-copy'); disabledLogin.send('{}');
  assert.equal(Object.keys(disabledLogin).some(key => key.startsWith('__checkinHub')), false);
  assert.equal(h.observedAuth.accessToken, undefined); assert.equal(clones, 0);
  await h.setSiteEnabled(true);
  await page.fetch('/api/auth/login');
  await page.fetch('https://other.example/api/status'); await tick();
  assert.equal(clones, 0);
  await page.fetch('/api/user/status', { headers: { Authorization: 'Bearer unrelated-observed' } }); await tick();
  const collected = await h.collectSite();
  assert.equal(collected.type, 'sub2api');
  assert.equal(collected.auth.accessToken, 'canonical-access'); assert.equal(collected.auth.refreshToken, 'canonical-refresh');
  assert.equal(collected.auth.email, 'canonical@example.test'); assert.equal(collected.auth.userId, '7');
});
