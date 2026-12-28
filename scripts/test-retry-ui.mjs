import { applyChannelTokens } from "../src/channel-credentials.js";
import { channelRunner } from "../src/channel-capabilities.js";
import { createCheckinStateHelpers } from "../src/channel-state.js";
import { usageHelpers } from "../src/usage.js";
import { collectSecrets, redactText, redactValue } from "../src/redaction.js";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../src/ui.html',import.meta.url),'utf8');
function functionSource(name) {
  const start=html.indexOf(`    function ${name}(`)>=0?html.indexOf(`    function ${name}(`):html.indexOf(`    async function ${name}(`);
  assert.ok(start>=0,name);
  return html.slice(start,html.indexOf('\n    }',start)+6);
}
const resultHelpers = ["channelResultText", "channelResultData"].map(functionSource).join("\n");
const box={innerHTML:''};
const field={key:'options.retryCount',type:'number',label:'retry',placeholder:'2',min:0,max:5,step:1};
const render={currentType:()=> 'newapi',adapterOf:()=>({fields:[field]}),$:()=>box,escapeHtml:x=>String(x)};
vm.createContext(render);vm.runInContext(`${functionSource('renderFields')}\nrenderFields();`,render);
assert.match(box.innerHTML,/min="0"/);assert.match(box.innerHTML,/max="5"/);assert.match(box.innerHTML,/step="1"/);
const editCode=html.slice(html.indexOf('    function deleteByPath('),html.indexOf('    function getByPath('));
const edit=vm.runInNewContext(`${editCode}\nmergeChannelEdit`);
const prev={type:'newapi',auth:{},options:{retryCount:4}};
assert.equal(edit(prev,{type:'newapi',auth:{},options:{retryCount:'0'}}).options.retryCount,'0');
assert.equal(edit(prev,{type:'newapi',auth:{},options:{},_clearedKeys:['options.retryCount']}).options.retryCount,undefined);
assert.equal(prev.options.retryCount,4);
console.log('PASS retry number bounds, zero persistence and clear-to-default');

let saved;const toasts=[];
const context={usageHelpers,credentialHelpers:{applyChannelTokens},routingHelpers:{channelRunner},checkinStateHelpers:createCheckinStateHelpers(),channels:[{id:'fixture',name:'fixture',type:'newapi',auth:{},options:{runner:'worker'}}],
  collectSecrets, redactText, redactValue,
  api:async()=>({ok:false,pending:true,message:'正在自动兜底'}),maybeRefreshUser:async(ch,d)=>d,
  actionLabel:x=>x,log(){},showToast:(...args)=>toasts.push(args),buildSummary:(action,d)=>d.message,
  pickQuotaPerUnit:()=>500000,numOrNull:x=>x==null?null:Number(x),moneyLabel:()=>'',
  extractQuotaInfo:()=>null,saveChannels(){saved=structuredClone(context.channels[0]);},console};
vm.createContext(context);
vm.runInContext(`${resultHelpers}\n${functionSource('mergeTokens')}\n${functionSource('runChannel')}\nthis.run=runChannel;`,context);
await context.run('fixture','checkin');
assert.equal(saved.lastResult.pending,true);assert.equal(saved.lastResult.ok,false);assert.equal(saved.lastResult.short,'待确认');
assert.equal(toasts.at(-1)[2],'info');assert.match(toasts.at(-1)[0],/等待结果/);
console.log('PASS accepted pending result is saved as pending and shown as info, not final failure');

for (const runner of ['gha_api','gha_browser']) {
  let dispatches=0;const actions=[];
  context.channels=[{id:'fixture',name:'fixture',type:'newapi',auth:{},options:{runner}}];
  context.runViaGha=async()=>{dispatches++;assert.fail('balance query must never dispatch a check-in');};
  context.api=async(action)=>{actions.push(action);return {ok:true,user:{quota:100},message:'balance available'};};
  await context.run('fixture','me');
  assert.deepEqual(actions,['me']);assert.equal(dispatches,0);
}
const guard={log(){},showToast(){},fetch:async()=>assert.fail('unsupported GHA action must not dispatch')};
vm.createContext(guard);vm.runInContext(`${functionSource('runViaGha')}\nthis.run=runViaGha;`,guard);
assert.equal((await guard.run({name:'fixture'},'gha_api','me')).ok,false);
console.log('PASS balance queries keep read-only semantics for both Actions routes');

for (const mode of ['ok','edited','timeout','failed']) {
  const ch={id:'lizi',name:'lizi',type:'sub2api',options:{runner:'gha_browser'}};
  const updated={...ch,quotaInfo:{balance:0},lastResult:{action:'me',execution:{id:'new'},ok:mode!=='failed',summary:'余额查询'}};
  const writes=[];
  let polls=0;
  const ui={...context,channels:[ch],setTimeout:fn=>fn(),saveChannels:opts=>writes.push(opts),
    api:async()=>({ok:false,pending:true,balanceJob:'new',message:'queued'}),
    apiRequest:async path=>{
      assert.equal(path,'/api/kv/channels');
      if(mode==='edited')ui.channels[0]={...ch,name:'edited'};
      polls++;
      return {channels:[polls===1||mode==='timeout'?{...updated,lastResult:{...updated.lastResult,execution:{id:'old'}}}:updated]};
    }};
  vm.createContext(ui);
  vm.runInContext(`${resultHelpers}\n${functionSource('waitForBalance')}\n${functionSource('runChannel')}\nthis.run=runChannel;`,ui);
  const result=await ui.run(ch.id,'me');
  if(mode==='ok'||mode==='failed') {
    assert.equal(polls,2);assert.equal(result.ok,mode==='ok');assert.equal(ui.channels[0],updated);
    assert.equal(writes.length,1);assert.equal(writes[0].skipKv,true);
  } else {
    assert.equal(writes.length,0);
    assert.equal(mode==='timeout'?result.pending:result.ignored,true);
  }
}
console.log('PASS balance polling only reads the matching result and preserves edits');

const signedAt=Date.now();
context.channels=[{id:'fixture',name:'fixture',type:'newapi',auth:{},options:{},lastResult:{ok:true,action:'checkin',at:signedAt}}];
await context.run('fixture','me');
assert.equal(saved.lastResult.action,'me');
assert.equal(saved.lastCheckinResult.at,signedAt);
assert.equal(context.checkinStateHelpers.checkinSucceededToday(saved),true);
context.api=async()=>{throw new Error('status unavailable');};
await assert.rejects(context.run('fixture','status'),/status unavailable/);
assert.equal(saved.lastCheckinResult.at,signedAt);
const previous={...saved,type:'newapi',baseUrl:'https://fixture.invalid',auth:{token:'old'},options:{},usageInfo:{status:'ready',lastUsedAt:signedAt,checkedAt:signedAt}};
for(const change of [{auth:{token:'edited'}},{auth:{},_clearedKeys:['auth.token']},{type:'sub2api'},{baseUrl:'https://new.invalid'}]) {
  const changed=edit(previous,change);
  assert.equal(changed.lastCheckinResult,undefined);
  assert.equal(changed.lastCheckinAttempt,undefined);
  assert.equal(changed.lastResult,undefined);
  assert.equal(changed.usageInfo,undefined);
}
assert.equal(edit(previous,{name:'renamed',options:{retryCount:3}}).lastCheckinResult.at,signedAt);
assert.equal(edit(previous,{name:'renamed'}).usageInfo.lastUsedAt,signedAt);
assert.equal(previous.lastCheckinResult.at,signedAt);
console.log('PASS successful check-in survives later queries and resets when the account changes');

for (const mode of ['delete','edit','disable','replace','reorder']) {
  for (const fail of [false,true]) {
    const original={id:'target',name:'fixture',type:'newapi',auth:{token:'old'},options:{}};
    const other={id:'other',name:'other',type:'newapi',auth:{token:'unrelated'},options:{}};
    let writes=0,refreshes=0;
    const result={ok:true,message:'finished',tokens:{accessToken:'rotated'}};
    const ui={...context,channels:[original,other],saveChannels(){writes++;},console:{log(){}},
      maybeRefreshUser:async(ch,data)=>{refreshes++;return data;},
      api:async()=>{
        if(mode==='delete')ui.channels.shift();
        if(mode==='edit')ui.channels[0]={...original,auth:{token:'user-edited'}};
        if(mode==='disable')ui.channels[0]={...original,enabled:false};
        if(mode==='replace')ui.channels=[{...original},other];
        if(mode==='reorder')ui.channels.reverse();
        if(fail)throw Object.assign(new Error('offline failure'),{data:{...result,ok:false}});
        return result;
      }};
    vm.createContext(ui);
    vm.runInContext(`${resultHelpers}\n${functionSource('mergeTokens')}\n${functionSource('runChannel')}\nthis.run=runChannel;`,ui);
    if(fail)await assert.rejects(ui.run('target','status'),/offline failure/);
    else await ui.run('target','status');
    assert.equal(original.auth.token,'old',`${mode}: in-flight clone must not mutate the original`);
    assert.equal(other.auth.token,'unrelated');
    assert.equal(other.lastResult,undefined);
    assert.equal(writes,mode==='reorder'?1:0,`${mode}: stale result must not be saved`);
    assert.equal(refreshes,!fail&&mode==='reorder'?1:0,'stale results must not issue a secondary account query');
    if(mode==='reorder') {
      assert.equal(ui.channels[1].id,'target');
      assert.equal(ui.channels[1].auth.token,'rotated');
      assert.equal(ui.channels[1].lastResult.ok,!fail);
    }
    if(mode==='edit')assert.equal(ui.channels[0].auth.token,'user-edited');
  }
}
console.log('PASS late panel responses cannot overwrite edits, deletion or reordered neighbors, including rotated error tokens');

for (const mode of ['pending','edited','failed','sync-failed','changed-during-sync']) {
  const ch={id:'fixture',name:'fixture',type:'newapi',auth:{},options:{runner:'gha_api'}};
  const writes=[];
  const ui={channels:[ch],checkinStateHelpers:createCheckinStateHelpers(),log(){},showToast(){},authHeaders:x=>x,
    saveChannels:opts=>writes.push(opts),
    persistChannelsToKv:async()=>{
      if(mode==='sync-failed')throw new Error('sync failed');
      if(mode==='changed-during-sync')ui.channels[0]={...ch};
      flushed = true;
    },
    fetch:async()=>{assert.equal(flushed,true); assert.ok(!['sync-failed','changed-during-sync'].includes(mode)); if(mode==='edited')ui.channels[0]={...ch,enabled:false};return Response.json(mode==='failed'?{ok:false,error:'dispatch rejected'}:{ok:true});}};
  let flushed = false;
  vm.createContext(ui);
  vm.runInContext(`${functionSource('runViaGha')}\nthis.run=runViaGha;`,ui);
  const result=await ui.run(ch,'gha_api');
  assert.equal(result.ok,['pending','edited'].includes(mode));
  assert.equal(writes.length,mode==='pending'?1:0);
  if(mode==='pending') {
    assert.equal(writes[0].skipKv,true,'local pending must not overwrite a completed server callback');
    assert.equal(ui.channels[0].lastResult.pending,true);
    assert.equal(ch.lastResult,undefined,'dispatch must not mutate its input snapshot');
  }
  if(mode==='edited')assert.equal(ui.channels[0].enabled,false);
}
console.log('PASS Actions pending stays local, respects intervening edits and reports rejected dispatches as failures');

{
  const original={id:'fixture',name:'fixture',type:'sub2api',auth:{accessToken:'old'}};
  let calls=0,writes=0;
  const nodes={lotteryCount:{value:'3'}};
  const ui={channels:[original],lotteryState:{channelId:'fixture',running:false,maxDraws:3},$:id=>nodes[id],
    api:async()=>{calls++;ui.channels[0]={...original,auth:{accessToken:'user-edited'}};
      return {ok:true,tokens:{accessToken:'rotated'},result:{draws:[{prize_type:'none'}]}};},
    setLotteryRunning(value){ui.lotteryState.running=value;},showToast(){},log(){},lotteryLogLine(){},lotteryCostText:()=>'',
    updateLotteryProgress(){},lotteryDrawText:()=>'',loadLotteryStatus:async()=>{},saveChannels(){writes++;},
    credentialHelpers:{applyChannelTokens},checkinStateHelpers:createCheckinStateHelpers()};
  vm.createContext(ui);
  vm.runInContext(`${functionSource('mergeTokens')}\n${functionSource('runLottery')}\nthis.run=runLottery;`,ui);
  await ui.run();
  assert.equal(calls,1);assert.equal(writes,0);
  assert.equal(ui.channels[0].auth.accessToken,'user-edited');
  assert.equal(original.auth.accessToken,'old');
}
console.log('PASS lottery stops after an in-flight account edit and never writes its old tokens back');
