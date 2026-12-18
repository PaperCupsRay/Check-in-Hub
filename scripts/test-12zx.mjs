import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { listAdapters, runAction } from '../src/adapters/index.js';
import { withChannelTransport } from '../src/channel-transport.js';
import { extractQuotaInfo } from '../src/quota.js';

const origin = 'https://www.12zx.net';
const site = { type: '12zx', baseUrl: origin, auth: { cookie: 'forum=fixture' }, options: { retryCount: 0 } };
const unsigned = { checkin: { checked_in_today: false, reward_points: 93, reward_experience: 1 } };
const checkin = { date: '2026-12-15', checked_in_today: true, reward_points: 93, reward_experience: 1,
  consecutive_days: 1, last_checkin_date: '2026-12-15', total_checkin_days: 1 };
const signed = { checkin, points: { available: 124 }, daily_earned: 94, tasks: ['unrelated-task'] };
const claim = { success: true, checkin, awarded_points: 93, awarded_experience: 1, available_points: 124 };
function fixture(replies, channel = site) {
  const calls = [];
  const active = withChannelTransport(channel, async (url, init) => {
    calls.push({ url, ...init, headers: new Headers(init.headers) });
    const reply = replies.shift();
    assert.ok(reply, 'unexpected request');
    if (typeof reply === 'function') return reply(calls.at(-1));
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { calls, run: (action = 'checkin', extra = {}) => runAction(active.type, action, active, extra) };
}

test('12ZX forum reads points and experience without dollar conversion or repeating the claim', async () => {
  const adapter = listAdapters().find(a => a.id === '12zx');
  assert.equal(adapter.capabilities.quotaPerUnit, null);
  assert.equal(adapter.capabilities.browser, false);
  const { calls, run } = fixture([signed]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.result.rewardPoints, 93);
  assert.equal(result.result.rewardExperience, 1);
  assert.equal(result.status.availablePoints, 124);
  assert.equal(result.status.currentStreak, 1);
  assert.equal(result.status.totalCheckInDays, 1);
  assert.equal(result.result.reward, undefined);
  assert.equal(extractQuotaInfo('12zx', result), null);
  assert.match(result.message, /93 算力.*1 经验.*连续 1 天.*124 算力/);
  assert.doesNotMatch(JSON.stringify(result), /\$|unrelated-task|forum=fixture/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});

test('12ZX follows growth center GET and bodyless POST with same-origin cookie rotation', async () => {
  const { calls, run } = fixture([
    Response.json(unsigned, { headers: { 'Set-Cookie': 'forum=rotated; HttpOnly; Path=/' } }),
    Response.json(claim, { headers: { 'Set-Cookie': 'forum=final; HttpOnly; Path=/' } }),
  ], { ...site, baseUrl: origin + '/account/growth/', auth: { ...site.auth, token: 'unrelated', userId: '123' } });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, false);
  assert.equal(result.tokens.cookie, 'forum=final');
  assert.deepEqual(calls.map(c => [c.method, c.url, c.headers.get('Cookie')]), [
    ['GET', origin + '/api/users/me/points-tasks', 'forum=fixture'],
    ['POST', origin + '/api/users/me/checkin', 'forum=rotated'],
  ]);
  for (const c of calls) {
    assert.equal(c.redirect, 'manual');
    assert.equal(c.body, undefined);
    assert.equal(c.headers.get('Referer'), origin + '/account/growth');
    assert.equal(c.headers.has('Authorization'), false);
    assert.equal(c.headers.has('New-Api-User'), false);
  }
  assert.equal(calls[1].headers.get('Origin'), origin);
  assert.equal(calls[1].headers.has('Content-Type'), false);
});

test('12ZX status, account and login checks never claim or count unearned points', async () => {
  for (const action of ['status', 'me', 'login']) {
    const { calls, run } = fixture([unsigned]);
    const result = await run(action);
    assert.equal(result.status.checkedInToday, false);
    assert.equal(result.status.rewardPoints, null);
    assert.deepEqual(calls.map(c => c.method), ['GET']);
  }
  const zero = await fixture([unsigned, { ...claim, awarded_points: 0, awarded_experience: 0 }]).run();
  assert.match(zero.message, /奖励 0 算力.*0 经验/);
});

test('12ZX never submits when logged out or the status is unknown', async () => {
  for (const pre of [new Response(null, { status: 401 }), new Response(null, { status: 307 }),
    new Response('<html>login</html>'), {}, { checkin: { checked_in_today: 'false' } },
    { success: false, message: '今日已签到', ...unsigned }]) {
    const { calls, run } = fixture([pre]);
    const r = await run();
    assert.equal(r.ok, false);
    assert.deepEqual(calls.map(c => c.method), ['GET']);
  }
});

test('12ZX requires confirmation of an ambiguous POST and never repeats a confirmed claim', async () => {
  for (const state of [signed, unsigned]) {
    const { calls, run } = fixture([unsigned, new Response(null, { status: 204 }), state]);
    const result = await run();
    assert.equal(result.ok, state === signed);
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET']);
  }
  for (const post of [{ success: false, message: '已签到', checkin }, { success: true, ...unsigned }, { checkin }]) {
    const { run, calls } = fixture([unsigned, post, unsigned]);
    assert.equal((await run()).ok, false);
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  }
});

test('12ZX credentials stay scoped to the forum, legacy API channels stop instead of posting', async () => {
  for (const channel of [{ ...site, auth: {} }, { ...site, baseUrl: 'https://www.12zx.net.example.org' },
    { ...site, baseUrl: 'https://api.12zx.net' }, { ...site, type: 'newapi', baseUrl: 'https://api.12zx.net' }]) {
    const { calls, run } = fixture([], channel);
    for (const action of ['status', 'checkin']) assert.equal((await run(action)).ok, false);
    assert.equal(calls.length, 0);
  }
  const standard = fixture([{ success: true, data: { checked_in_today: false } },
    { success: true, data: { quota_awarded: 7 } }], { ...site, type: 'newapi', baseUrl: 'https://api.12zx.net.example.org' });
  assert.equal((await standard.run()).result.reward, 7);
  assert.match(standard.calls[0].url, /\/api\/user\/checkin\?month=/);
});

const order = { id: 'public-ai', expectedUserId: 'fixture-user', points: 20, units: 200,
  requestId: '54bd6c04-72b1-4a28-af7b-33238b9e7040' };
const offer = { id: 'public-ai', rate: 10, maxPoints: 100, enabled: true, linked: true,
  online: true, pending: false, minLevel: 1 };
const quote = (patch = {}) => ({ account: { userId: 'fixture-user', available: 100, level: 1 },
  offers: [offer], orders: [], ...patch });

test('12ZX quote is read-only, uses live limits and does not leak unrelated order data', async () => {
  const { calls, run } = fixture([quote({ private: 'unrelated', orders: [{ requestId: 'private-other' }] })]);
  const result = await run('exchangeInfo');
  assert.equal(result.ok, true);
  assert.deepEqual(result.result.exchange, { expectedUserId: 'fixture-user', available: 100, rate: 10,
    maxPoints: 100, canExchange: true, reason: '' });
  assert.equal(calls[0].url, origin + '/api/user/exchange?page=1');
  assert.equal(calls[0].method, 'GET');
  assert.doesNotMatch(JSON.stringify(result), /private-other|unrelated|forum=fixture/);
});

test('12ZX only posts the confirmed public-ai order once, preserving rotated Cookie', async () => {
  for (const status of ['applied', 'pending', 'refunded']) {
    const { run, calls } = fixture([
      Response.json(quote(), { headers: { 'Set-Cookie': 'forum=rotated; Path=/' } }),
      { ...order, status },
    ]);
    const result = await run('exchange', { order });
    assert.equal(result.ok, status === 'applied');
    assert.equal(result.result.exchange.status, status);
    assert.equal(result.tokens.cookie, 'forum=rotated');
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
    const post = calls[1];
    assert.equal(post.url, origin + '/api/user/exchange');
    assert.equal(post.headers.get('Cookie'), 'forum=rotated');
    assert.equal(post.headers.get('Origin'), origin);
    assert.equal(post.headers.get('Referer'), origin + '/products/exchange');
    assert.equal(post.headers.get('Content-Type'), 'application/json');
    assert.equal(post.redirect, 'manual');
    assert.deepEqual(JSON.parse(post.body), order);
    assert.equal(result.result.reward, undefined);
  }
});

test('12ZX rejects invalid, stale, unaffordable, unbound and changed-account exchanges before POST', async () => {
  for (const invalid of [undefined, {}, { ...order, id: 'tabletop' }, { ...order, points: 0 }, { ...order, points: 1.5 },
    { ...order, points: '20' }, { ...order, units: 1000001 }, { ...order, requestId: 'not-uuid' },
    { ...order, expectedUserId: '' }, { ...order, extra: 'not-allowed' }]) {
    const { calls, run } = fixture([]);
    assert.equal((await run('exchange', { order: invalid })).ok, false);
    assert.equal(calls.length, 0);
  }
  for (const before of [quote({ account: { userId: 'different', available: 100, level: 1 } }),
    quote({ account: { userId: 'fixture-user', available: 1, level: 1 } }),
    ...[{ rate: 20 }, { maxPoints: 10 }, { enabled: false }, { online: false }, { linked: false },
      { pending: true }, { minLevel: 2 }, { rate: 0 }, { maxPoints: '100' }].map(p=>quote({offers:[{...offer,...p}]})),
    {}, new Response('login'), new Response(null, { status: 401 })]) {
    const { calls, run } = fixture([before]);
    assert.equal((await run('exchange', { order })).ok, false);
    assert.deepEqual(calls.map(c=>c.method), ['GET']);
  }
  for (const channel of [{...site,baseUrl:'https://www.12zx.net.attacker.test'}, {...site,auth:{}}]) {
    const { calls, run } = fixture([],channel);
    assert.equal((await run('exchange',{order})).ok,false);
    assert.equal(calls.length,0);
  }
});

test('12ZX replays an existing order without spending again, even if limits have since changed', async () => {
  for (const status of ['applied','pending','refunded']) {
    const {run,calls}=fixture([quote({account:{userId:'fixture-user',available:0,level:1},
      offers:[{...offer,pending:true,maxPoints:0}],orders:[{...order,status}]})]);
    const result=await run('exchange',{order});
    assert.equal(result.result.exchange.status,status);
    assert.deepEqual(calls.map(c=>c.method),['GET']);
  }
  const {run,calls}=fixture([quote({orders:[{...order,units:999,status:'applied'}]})]);
  assert.equal((await run('exchange',{order})).ok,false);
  assert.equal(calls.length,1);
});

test('12ZX timeout, server failure or mismatched receipts are unconfirmed, never retried or reported paid', async () => {
  for (const post of [() => { throw Error('network timeout'); }, new Response('oops',{status:503}),
    {}, {...order,requestId:crypto.randomUUID(),status:'applied'}, {...order,status:'unknown'}]) {
    const {run,calls}=fixture([quote(),post],{...site,options:{retryCount:5}});
    const result=await run('exchange',{order});
    assert.equal(result.ok,false);
    assert.equal(result.result.exchange.status,'unconfirmed');
    assert.equal(result.result.exchange.requestId,order.requestId);
    assert.deepEqual(calls.map(c=>c.method),['GET','POST']);
  }
  const {run}=fixture([quote(),Response.json({error:'invalid quote'},{status:409})]);
  assert.equal((await run('exchange',{order})).result.exchange.status,'rejected');
  const normal=fixture([signed],{...site,options:{autoExchange:true}});
  assert.equal((await normal.run()).ok,true);
  assert.equal(normal.calls[0].url,origin+'/api/users/me/points-tasks');
});

function exchangeLocks() {
  const held = new Set();
  return { async request(key, options, callback) {
    assert.equal(options.mode, 'exclusive');
    assert.equal(options.ifAvailable, true);
    if (held.has(key)) return callback(null);
    held.add(key);
    try { return await callback({ name: key }); }
    finally { held.delete(key); }
  } };
}

function exchangeUI({ input = '20', confirmed = true, storage = new Map(), state = 'applied', locks = exchangeLocks() } = {}) {
  const html=fs.readFileSync(new URL('../src/ui.html',import.meta.url),'utf8');
  const start=html.indexOf('    async function exchange12zx(');
  assert.ok(start>=0);
  const source=html.slice(start,html.indexOf('\n    }',start)+6);
  const calls=[],messages=[];let prompts=0,confirmations=0;
  const ui={channels:[{...site,id:'fixture',name:'12ZX'}],exchangeBusy:new Set(),crypto,navigator:{locks},
    localStorage:{getItem:key=>storage.get(key)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    showToast:(...args)=>messages.push(args),saveChannels(){},mergeTokens:(ch,t)=>({...ch,auth:{...ch.auth,...t}}),
    prompt:()=>{prompts++;return input},confirm:()=>{confirmations++;return confirmed},
    api:async(action)=>{assert.equal(action,'exchangeInfo');return {ok:true,result:{exchange:{expectedUserId:order.expectedUserId,available:100,rate:10,maxPoints:100,canExchange:true}}}},
    runChannel:async(id,action,extra)=>{assert.equal(action,'exchange');assert.equal(storage.size,1,'store before sending');calls.push(extra.order);return {ok:state==='applied',result:{exchange:{...extra.order,status:state}}}},
  };
  vm.createContext(ui);vm.runInContext(source+';this.run=exchange12zx;',ui);
  return {ui,calls,messages,storage,counts:()=>({prompts,confirmations})};
}

test('12ZX panel requires valid amount and explicit confirmation; cancellation never exchanges', async () => {
  for (const input of [null,'','0','-1','1.5','1e2','101']) {
    const h=exchangeUI({input});await h.ui.run('fixture');
    assert.equal(h.calls.length,0);assert.equal(h.storage.size,0);
  }
  const cancelled=exchangeUI({confirmed:false});await cancelled.ui.run('fixture');
  assert.equal(cancelled.calls.length,0);assert.equal(cancelled.storage.size,0);
  const done=exchangeUI();await done.ui.run('fixture');
  assert.equal(done.calls[0].points,20);assert.equal(done.calls[0].units,200);
  assert.equal(done.storage.size,0);assert.deepEqual(done.counts(),{prompts:1,confirmations:1});
});

test('12ZX panel retains ambiguous orders and reuses the same UUID, blocks duplicate clicks and changed accounts', async () => {
  const h=exchangeUI({state:'unconfirmed'});await h.ui.run('fixture');
  assert.equal(h.storage.size,1);const first=JSON.parse([...h.storage.values()][0]);
  await h.ui.run('fixture');assert.equal(h.calls[1].requestId,first.requestId);assert.equal(h.counts().prompts,1);
  h.ui.api=async()=>({ok:true,result:{exchange:{expectedUserId:'different'}}});
  await h.ui.run('fixture');assert.equal(h.calls.length,2);assert.equal(h.storage.size,1);
  const busy=exchangeUI();let resolve;
  busy.ui.api=()=>new Promise(r=>{resolve=r});const running=busy.ui.run('fixture');await busy.ui.run('fixture');
  resolve({ok:false,message:'unavailable'});await running;assert.equal(busy.calls.length,0);assert.equal(busy.ui.exchangeBusy.size,0);
  const changed=exchangeUI();changed.ui.api=async()=>{changed.ui.channels=[];return {ok:true,result:{exchange:{}}}};
  await changed.ui.run('fixture');assert.equal(changed.calls.length,0);
  const blocked=exchangeUI();blocked.ui.localStorage.setItem=()=>{throw Error('storage unavailable')};
  await blocked.ui.run('fixture');assert.equal(blocked.calls.length,0);
});

test('12ZX panel never discards pending or rejected orders and only clears matching terminal receipts', async () => {
  for (const state of ['pending', 'rejected', 'unconfirmed']) {
    const h = exchangeUI({state});
    await h.ui.run('fixture');
    const first = h.calls[0].requestId;
    assert.equal(h.storage.size, 1);
    await h.ui.run('fixture');
    assert.equal(h.calls[1].requestId, first);
    assert.equal(h.counts().prompts, 1);
  }
  const refunded = exchangeUI({state:'refunded'});
  await refunded.ui.run('fixture');
  assert.equal(refunded.storage.size, 0);
});

test('12ZX panel locks exchanges across tabs and fails closed when Web Locks are unavailable', async () => {
  const storage = new Map(), locks = exchangeLocks();
  const first = exchangeUI({storage, locks, state:'unconfirmed'});
  const second = exchangeUI({storage, locks, state:'unconfirmed'});
  const quoteApi = first.ui.api;
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  first.ui.api = async () => { await wait; return quoteApi('exchangeInfo'); };
  const running = first.ui.run('fixture');
  await second.ui.run('fixture');
  assert.equal(second.calls.length, 0);
  assert.equal(second.counts().prompts, 0);
  assert.match(second.messages.at(-1)[0], /其他页面/);
  release(); await running;
  assert.equal(first.calls.length, 1);
  await second.ui.run('fixture');
  assert.equal(second.calls[0].requestId, first.calls[0].requestId);
  assert.equal(second.counts().prompts, 0);
  const unsupported = exchangeUI({locks:null});
  await unsupported.ui.run('fixture');
  assert.equal(unsupported.calls.length, 0);
  assert.equal(unsupported.storage.size, 0);
  assert.match(unsupported.messages.at(-1)[0], /不支持安全兑换/);
});
