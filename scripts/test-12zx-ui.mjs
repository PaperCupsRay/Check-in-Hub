import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { loadWorker, memoryKV } from './test-helpers.mjs';

test('rendered panel scripts parse as a whole and expose the accessible exchange dialog', async () => {
  const { default:worker }=await loadWorker();
  const html=await (await worker.fetch(new Request('https://hub.test/'),{CHECKIN_KV:memoryKV()})).text();
  const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length>0);
  for(const script of scripts) assert.doesNotThrow(()=>new vm.Script(script[1]));
  assert.match(html,/<dialog id="exchangeModal"[^>]+aria-labelledby="exchangeTitle"/);
  assert.match(html,/id="exchangeAuto"[^>]+type="checkbox"/);
});

const order = { id:'public-ai', expectedUserId:'fixture-user', points:20, units:200,
  requestId:'54bd6c04-72b1-4a28-af7b-33238b9e7040' };
function exchangeLocks() {
  const held = new Set();
  return { async request(key, options, callback) {
    assert.equal(options.mode, 'exclusive'); assert.equal(options.ifAvailable, true);
    if (held.has(key)) return callback(null);
    held.add(key);
    try { return await callback({ name:key }); } finally { held.delete(key); }
  } };
}
function exchangeUI({ storage = new Map(), state = 'applied', locks = exchangeLocks(), receipts = [] } = {}) {
  const html = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
  const start = html.indexOf('    const exchangeState =');
  const source = html.slice(start, html.indexOf('    async function runChannel(', start));
  assert.ok(start >= 0); assert.doesNotMatch(source, /\b(?:prompt|confirm|alert)\s*\(/);
  const nodes = new Map(), calls = [], reads = [], saves = [];
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { value:'', textContent:'', innerHTML:'', dataset:{}, checked:false,
      disabled:false, hidden:false, open:false, isConnected:true, setAttribute(k,v){this[k]=v},
      focus(){this.focused=true}, showModal(){this.open=true}, close(){this.open=false} });
    return nodes.get(id);
  }
  const live = { expectedUserId:order.expectedUserId, available:100, rate:10, maxPoints:100,
    canExchange:true, pending:receipts.some(r=>r.status==='pending'), orders:receipts };
  const ui = { channels:[{type:'12zx',id:'fixture',name:'12ZX',auth:{cookie:'fixture-only'},options:{}}],
    crypto, navigator:{locks}, $:node, document:{activeElement:node('opener')}, kvState:{bound:true},
    isFlagOn:value=>value===true||value==='true', escapeHtml:value=>String(value).replaceAll('<','&lt;'),
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    saveChannels:opts=>saves.push(opts), mergeTokens:(ch,t)=>({...ch,auth:{...ch.auth,...t}}),
    api:async(action)=>{assert.equal(action,'exchangeInfo');reads.push(action);return {ok:true,result:{exchange:live}}},
    runChannel:async(id,action,extra)=>{
      assert.equal(action,'exchange');
      const stored=JSON.parse(storage.get('checkin-hub:12zx-exchange-orders:fixture'));
      assert.ok(stored.some(r=>r.requestId===extra.order.requestId),'store order before POST');
      calls.push(extra.order);
      if(['applied','pending','refunded'].includes(state)) live.orders=[{...extra.order,status:state},...live.orders];
      return {ok:state==='applied',message:'fixture '+state,result:{exchange:{...extra.order,status:state}}};
    },
  };
  vm.createContext(ui);
  vm.runInContext(source+';this.state=exchangeState;',ui);
  return {ui,node,calls,reads,saves,storage,live,orders:()=>JSON.parse(storage.get('checkin-hub:12zx-exchange-orders:fixture')||'[]')};
}

test('12ZX embedded dialog validates input, previews all and requires in-panel confirmation', async () => {
  const h=exchangeUI(); await h.ui.exchange12zx('fixture');
  assert.equal(h.node('exchangeModal').open,true);
  for(const value of ['','0','-1','1.5','1e2','101']) {
    h.node('exchangePoints').value=value; await h.ui.submitExchange();
    assert.equal(h.calls.length,0); assert.equal(h.ui.state.draft,null);
  }
  h.ui.fillExchangeAll(); assert.equal(h.node('exchangePoints').value,'100');
  assert.match(h.node('exchangeUnits').textContent,/1,000 个代币/);
  await h.ui.submitExchange(); assert.equal(h.calls.length,0);
  assert.match(h.node('exchangeReview').textContent,/使用 100 算力，兑换 1000/);
  h.ui.resetExchangeReview(); assert.equal(h.ui.state.draft,null);
  await h.ui.submitExchange(); await h.ui.submitExchange();
  assert.equal(h.calls.length,1); assert.equal(h.calls[0].points,100); assert.equal(h.calls[0].units,1000);
  h.ui.closeExchangeModal(); assert.equal(h.node('exchangeModal').open,false);
});

test('12ZX pending and ambiguous orders do not lock new exchanges; refresh never replays old POST', async () => {
  const storage=new Map([['checkin-hub:12zx-exchange:fixture',JSON.stringify(order)]]);
  const h=exchangeUI({storage,state:'pending',receipts:[{...order,status:'pending'}]});
  await h.ui.exchange12zx('fixture');
  assert.equal(storage.has('checkin-hub:12zx-exchange:fixture'),false,'migrate old single order');
  assert.equal(h.orders()[0].status,'pending');
  for(let i=0;i<2;i++) {
    h.node('exchangePoints').value='10'; await h.ui.submitExchange();
    assert.match(h.node('exchangeReview').textContent,/本次为新的兑换订单/);
    await h.ui.submitExchange();
  }
  assert.equal(h.calls.length,2);
  assert.notEqual(h.calls[0].requestId,order.requestId);
  assert.notEqual(h.calls[1].requestId,h.calls[0].requestId);
  assert.equal(h.orders().length,3);
  await h.ui.loadExchangeQuote(); assert.equal(h.calls.length,2);
  const unknown=exchangeUI({state:'unconfirmed'}); await unknown.ui.exchange12zx('fixture');
  unknown.node('exchangePoints').value='20'; await unknown.ui.submitExchange(); await unknown.ui.submitExchange();
  assert.equal(unknown.orders()[0].status,'unconfirmed');
  unknown.node('exchangePoints').value='10'; await unknown.ui.submitExchange(); await unknown.ui.submitExchange();
  assert.notEqual(unknown.calls[0].requestId,unknown.calls[1].requestId);
});

test('12ZX cancel and settings-only changes never exchange; changed configuration stops submission', async () => {
  const h=exchangeUI(); await h.ui.exchange12zx('fixture');
  h.ui.setExchangeAuto(true); assert.equal(h.ui.channels[0].options.autoExchange,'true');
  h.ui.setExchangeAuto(false); assert.equal(h.ui.channels[0].options.autoExchange,undefined);
  assert.equal(h.calls.length,0); assert.equal(h.saves.length,2);
  h.ui.fillExchangeAll(); await h.ui.submitExchange(); h.ui.closeExchangeModal();
  assert.equal(h.calls.length,0); assert.equal(h.orders().length,0);
  await h.ui.exchange12zx('fixture'); h.ui.fillExchangeAll(); await h.ui.submitExchange();
  h.ui.channels[0]={...h.ui.channels[0],auth:{cookie:'changed'}};
  await h.ui.submitExchange(); assert.equal(h.calls.length,0);
  assert.match(h.node('exchangeMessage').textContent,/配置已变化/);
});

test('12ZX dialog blocks simultaneous tabs, duplicate clicks, unavailable locks and storage failures', async () => {
  const locks=exchangeLocks(), storage=new Map();
  const first=exchangeUI({locks,storage}), second=exchangeUI({locks,storage});
  for(const h of [first,second]) {await h.ui.exchange12zx('fixture');h.ui.fillExchangeAll();await h.ui.submitExchange()}
  const send=first.ui.runChannel; let release;
  const wait=new Promise(r=>{release=r});
  first.ui.runChannel=async(...args)=>{await wait;return send(...args)};
  const sending=first.ui.submitExchange(); await first.ui.submitExchange();
  first.ui.closeExchangeModal(); assert.equal(first.node('exchangeModal').open,true,'cannot dismiss active POST');
  await second.ui.submitExchange(); assert.equal(second.calls.length,0);
  assert.match(second.node('exchangeMessage').textContent,/其他页面/);
  release(); await sending; assert.equal(first.calls.length,1);
  for(const mode of ['locks','storage']) {
    const h=exchangeUI({locks:mode==='locks'?null:exchangeLocks()});
    await h.ui.exchange12zx('fixture');h.ui.fillExchangeAll();await h.ui.submitExchange();
    if(mode==='storage') h.ui.localStorage.setItem=()=>{throw Error('storage unavailable')};
    await h.ui.submitExchange(); assert.equal(h.calls.length,0);
  }
});

test('12ZX quote load errors and account changes cannot silently replay a previous-account order', async () => {
  const h=exchangeUI({storage:new Map([['checkin-hub:12zx-exchange:fixture',JSON.stringify(order)]])});
  h.live.expectedUserId='another-user'; await h.ui.exchange12zx('fixture');
  h.node('exchangePoints').value='10'; await h.ui.submitExchange(); await h.ui.submitExchange();
  assert.equal(h.calls[0].expectedUserId,'another-user'); assert.notEqual(h.calls[0].requestId,order.requestId);
  const failed=exchangeUI();failed.ui.api=async()=>{throw Error('offline')};
  await failed.ui.exchange12zx('fixture');assert.equal(failed.node('btnExchangeSubmit').disabled,true);
  assert.match(failed.node('exchangeMessage').textContent,/offline/);
});
