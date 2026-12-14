import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'vitest'
import {DockStore} from '../src/store.js'
import {DockService} from '../src/service.js'
import {DoubaoError} from '../src/doubao/client.js'
import {createAccountPool} from '../src/account-pool.js'
import {createDoubaoAdapter,type HostChunk} from '../src/adapter.js'
import {MemoryConversationStore} from '../src/conversations.js'
import type {DoubaoClient} from '../src/doubao/client.js'
import type {ModelConfig} from '../src/types.js'
import {ROUTES} from '../src/http.js'
const session={cookie:'sessionid=auto-switch-test',userAgent:'Test Browser',query:{aid:'test',device_id:'test-device'},capturedAt:'2026-12-01T00:00:00Z'}
function setup(t:TestContext,count=3){
 const directory=mkdtempSync(join(tmpdir(),'doubao-auto-switch-')),store=new DockStore(directory)
 const accounts=Array.from({length:count},(_,index)=>{const{id}=store.saveSession({...session,cookie:`sessionid=auto-switch-${index}`},{userId:`switch-${index}`},`账号 ${index}`,'browser');return store.account(id)!})
 if(accounts.length)store.mutate(d=>{d.activeAccountId=accounts[0].id})
 const service=new DockService({store,accountSwitchSupported:true,createClient:()=>({}) as DoubaoClient});t.onTestFinished(async()=>{await service.dispose();rmSync(directory,{recursive:true,force:true})})
 return{directory,store,service,accounts}
}
const quota=()=>new DoubaoError('当前账号额度不足','QUOTA_EXHAUSTED',429)
const limited=()=>new DoubaoError('当前账号请求频率过高','ACCOUNT_RATE_LIMITED',429)

test('routing defaults off with no members; first enable selects only the current account and survives reload',async t=>{
 const{store,service,directory,accounts}=setup(t)
 assert.equal(service.state().autoSwitch,false);assert.deepEqual(service.state().accountPoolIds,[]);assert.ok(ROUTES.includes('/accounts/auto-switch'))
 const result=await service.dispatch('POST','/accounts/auto-switch',{enabled:true})
 assert.equal(result.autoSwitch,true);assert.deepEqual(result.accountPoolIds,[accounts[0].id]);assert.deepEqual(new DockStore(directory).snapshot().accountPoolIds,[accounts[0].id])
 await service.dispatch('POST','/accounts/auto-switch',{enabled:false});assert.equal(new DockStore(directory).snapshot().autoSwitch,false)
 assert.deepEqual(store.snapshot().accountPoolIds,[accounts[0].id])
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true});assert.deepEqual(store.snapshot().accountPoolIds,[accounts[0].id])
 const old=JSON.parse(readFileSync(store.file,'utf8'));delete old.autoSwitch;delete old.accountPoolIds;writeFileSync(store.file,JSON.stringify(old));const legacy=new DockStore(directory).snapshot();assert.equal(legacy.autoSwitch,false);assert.deepEqual(legacy.accountPoolIds,[])
})

test('pool settings reject invalid flags, non-existent ids and clearing the last enabled member atomically',async t=>{
 const{store,service,accounts}=setup(t)
 for(const enabled of [null,1,'true',{},[]])await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{enabled}),/布尔值/)
 for(const accountIds of ['bad',null,[1],['missing'],Array(51).fill(accounts[0].id)])await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{accountIds}),/账号池/)
 await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{}),/请提供/)
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true});const before=store.snapshot()
 await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{accountIds:[]}),/至少保留/);assert.deepEqual(store.snapshot(),before)
 await service.dispatch('POST','/accounts/auto-switch',{accountIds:[accounts[0].id,accounts[1].id,accounts[1].id]});assert.deepEqual(store.snapshot().accountPoolIds,[accounts[0].id,accounts[1].id])
 await service.dispatch('POST','/accounts/auto-switch',{enabled:false,accountIds:[]});assert.deepEqual(store.snapshot().accountPoolIds,[])
})

test('no-account and disposed settings fail without enabling automatic routing',async t=>{
 const{store,service}=setup(t,0);await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{enabled:true}),/先添加账号/)
 assert.equal(store.snapshot().autoSwitch,false);await service.dispose();await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{enabled:true}),/停用/)
})

test('new accounts stay out, matching identities preserve current selection and membership, removal prunes or disables the pool',async t=>{
 const{service,store,accounts}=setup(t),[a,b]=accounts
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true})
 await service.dispatch('POST','/accounts/activate',{id:b.id})
 store.saveSession({...a.session,cookie:'sessionid=renewed-same-user'},a.identity??{},a.label,'browser')
 assert.equal(store.snapshot().activeAccountId,b.id);assert.deepEqual(store.snapshot().accountPoolIds,[a.id])
 const added=store.saveSession({...session,cookie:'sessionid=new-user'},{userId:'new-user'},'新账号','browser')
 assert.ok(!store.snapshot().accountPoolIds.includes(added.id));assert.equal(store.snapshot().autoSwitch,true)
 await service.dispatch('POST','/accounts/remove',{id:a.id});assert.deepEqual(store.snapshot().accountPoolIds,[]);assert.equal(store.snapshot().autoSwitch,false)
})

test('request binding prefers the current member, retries only selected accounts in saved order, and never writes current selection',async t=>{
 const{service,store,accounts}=setup(t),[a,b,c]=accounts
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true,accountIds:[c.id,a.id]})
 const binding=service.bindAccountPool();assert.equal(binding.resolve()?.id,a.id);assert.equal(binding.next(quota())?.id,c.id);assert.equal(binding.next(limited()),undefined)
 assert.equal(store.snapshot().activeAccountId,a.id);assert.ok(!store.snapshot().accountPoolIds.includes(b.id))
 assert.deepEqual(service.state().lastAccountSwitch&&((service.state().lastAccountSwitch)as{fromId:string;toId:string;reason:string}).reason,'insufficient')
 assert.ok(store.snapshot().activities.some(a=>a.action==='account.autoswitch'));assert.ok(!JSON.stringify(service.state()).includes('sessionid='))
 await service.dispatch('POST','/accounts/auto-switch',{enabled:false})
 assert.equal(service.bindAccountPool().resolve()?.id,a.id)
})

test('a manual current account outside the pool is not silently added or changed',async t=>{
 const{service,store,accounts}=setup(t),[a,b,c]=accounts
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true,accountIds:[c.id,b.id]})
 assert.equal(service.bindAccountPool().resolve()?.id,b.id,'store order wins over submitted member order')
 assert.equal(store.snapshot().activeAccountId,a.id);assert.deepEqual((service.state().lastAccountSwitch as{reason:string}).reason,'selection')
})

test('already-bound requests keep account and membership snapshots across manual A-B-A switches and settings edits',async t=>{
 const{service,store,accounts}=setup(t),[a,b,c]=accounts
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true,accountIds:[a.id,b.id]})
 const old=service.bindAccountPool();assert.equal(old.resolve()?.id,a.id)
 await service.dispatch('POST','/accounts/activate',{id:c.id});await service.dispatch('POST','/accounts/activate',{id:a.id})
 await service.dispatch('POST','/accounts/auto-switch',{accountIds:[c.id]})
 assert.equal(old.next(quota())?.id,b.id);assert.equal(old.resolve()?.id,b.id);assert.equal(store.snapshot().activeAccountId,a.id)
 assert.equal(service.bindAccountPool().resolve()?.id,c.id)
})

test('global error cooldown lasts sixty seconds, skips blocked preferred accounts and never retries an account twice',t=>{
 const{accounts}=setup(t,2),[a,b]=accounts;let now=1_000
 const snapshot={accounts,activeAccountId:a.id,autoSwitch:true,accountPoolIds:accounts.map(a=>a.id)}
 const pool=createAccountPool({snapshot:()=>snapshot,now:()=>now}),first=pool.bind()
 assert.equal(first.resolve()?.id,a.id);assert.equal(first.next(quota())?.id,b.id);assert.equal(first.next(limited()),undefined)
 assert.throws(()=>pool.bind().resolve(),(e:unknown)=>e instanceof DoubaoError&&e.code==='ACCOUNT_POOL_UNAVAILABLE')
 now+=60_001;const fresh=pool.bind();assert.equal(fresh.resolve()?.id,a.id);fresh.recordFailure(quota());assert.equal(pool.bind().resolve()?.id,b.id)
 pool.clear();assert.equal(pool.bind().resolve()?.id,a.id)
})

test('abort, risk, generic 429, transport, context and permission errors never trigger routing or cooldown',t=>{
 const{accounts}=setup(t,2),[a]=accounts,snapshot={accounts,activeAccountId:a.id,autoSwitch:true,accountPoolIds:accounts.map(a=>a.id)},pool=createAccountPool({snapshot:()=>snapshot})
 for(const error of [new Error('quota exceeded'),...['RATE_LIMITED','QUOTA','AUTH','RISK_CHALLENGE','REQUEST_RESTRICTED','REQUEST_RATE_LIMITED','CONTENT_REFUSED','SERVER','TRANSPORT','TIMEOUT','CONTEXT_WINDOW_EXCEEDED','UNKNOWN_MODEL'].map(code=>new DoubaoError('测试',code,429))]){const binding=pool.bind();assert.equal(binding.resolve()?.id,a.id);assert.equal(binding.next(error),undefined);assert.equal(pool.bind().resolve()?.id,a.id)}
 const controller=new AbortController(),binding=pool.bind(controller.signal);assert.equal(binding.resolve()?.id,a.id);controller.abort();assert.equal(binding.next(quota()),undefined);binding.recordFailure(quota());assert.equal(pool.bind().resolve()?.id,a.id)
})

test('the native adapter uses pool fallback end to end while saved current and each account session remain isolated',async t=>{
 const{service,store,accounts}=setup(t,2),[a,b]=accounts
 await service.dispatch('POST','/accounts/auto-switch',{enabled:true,accountIds:[a.id,b.id]})
 const model:ModelConfig={id:'pool-test',name:'测试',modelItemKey:'5',mode:'work',source:'manual',enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:false,tools:false,thinking:'disabled'}
 const used:string[]=[]
 const conversations=new MemoryConversationStore(),sessionId='automatic-pool-conversation'
 conversations.set(sessionId,b,{conversationId:'previous-pool-thread',requestMode:'chat'})
 const adapter=createDoubaoAdapter({getAccount:service.getAccount,getModels:()=>[model],getModelProfileId:service.getModelProfileId,bindAccountPool:service.bindAccountPool,
  historyTransfers:service.historyTransfers,conversations,
  createClient:account=>({async *streamWorkChat(){used.push(account.session.cookie);if(account.id===a.id)throw quota();yield{text:'OK'};yield{done:true}}})as unknown as DoubaoClient})
 const chunks:HostChunk[]=[];for await(const chunk of adapter.stream({model:model.id,sessionId}))chunks.push(chunk)
 assert.deepEqual(service.historyTransfers.list(),[],'a preferred pool member is still routed automatically even when it matches the selected account')
 assert.deepEqual(used,[a.session.cookie,b.session.cookie]);assert.equal(store.snapshot().activeAccountId,a.id);assert.equal(chunks.at(-1)?.type,'finish');assert.equal(chunks.at(-1)&&((chunks.at(-1))as Extract<HostChunk,{type:'finish'}>).reason.kind,'stop')
 const next=service.bindAccountPool().resolve();assert.equal(next?.id,b.id,'new calls avoid the recently exhausted current member')
})

for (const capability of ['production', 'injection-only', 'flag-only'] as const) test(`a ${capability} transport exposes unsupported failover and rejects enabling without changing state`, async t=>{
 const directory=mkdtempSync(join(tmpdir(),'doubao-unsupported-pool-')),store=new DockStore(directory)
 const a=store.saveSession(session,{userId:'production-a'},'A','browser')
 const b=store.saveSession({...session,cookie:'sessionid=production-b'},{userId:'production-b'},'B','browser')
 store.mutate(d=>{d.activeAccountId=a.id;d.autoSwitch=true;d.accountPoolIds=[b.id]})
 const service=new DockService({store,...(capability==='injection-only'?{createClient:()=>({}) as DoubaoClient}:{}),...(capability==='flag-only'?{accountSwitchSupported:true}:{})})
 t.onTestFinished(async()=>{await service.dispose();rmSync(directory,{recursive:true,force:true})})
 const state=service.state(),report=service.diagnostics().report,before=store.snapshot()
 assert.equal(state.accountSwitchSupported,false);assert.equal(state.autoSwitch,false)
 assert.ok(state.accountSwitchUnsupportedReason?.includes('官方客户端'))
 assert.equal(report.accountSwitchSupported,false);assert.equal(report.autoSwitch,false)
 assert.equal(report.accountSwitchUnsupportedReason,state.accountSwitchUnsupportedReason)
 const binding=service.bindAccountPool();assert.equal(binding.resolve()?.id,a.id);assert.equal(binding.next(quota()),undefined)
 await assert.rejects(service.dispatch('POST','/accounts/auto-switch',{enabled:true,accountIds:[b.id]}),(error:{status?:number;code?:string})=>error.status===409&&error.code==='ACCOUNT_SWITCH_UNSUPPORTED')
 assert.deepEqual(store.snapshot(),before,'rejection cannot rewrite saved settings or account selection')
 await service.dispatch('POST','/accounts/auto-switch',{accountIds:[a.id,b.id]})
 assert.equal(store.snapshot().autoSwitch,false,'editing an old pool also persists the effective manual setting')
 assert.equal(service.bindAccountPool().resolve()?.id,a.id)
})
