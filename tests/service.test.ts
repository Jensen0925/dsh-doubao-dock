import assert from'node:assert/strict'
import{test,vi,type TestContext}from'vitest'
import{mkdtempSync,rmSync}from'node:fs'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{createServer}from'node:http'
import{DockStore}from'../src/store.js'
import{AuthError}from'../src/auth.js'
import{DockService,checkinDate,publicError,ROUTE_PREFIX}from'../src/service.js'
import{handleHttp,ROUTES}from'../src/http.js'
import{CheckinRequestError,DoubaoError,WorkRiskDiagnosticError,type DoubaoClient}from'../src/doubao/client.js'
import type{Account}from'../src/types.js'
const session={cookie:'sessionid=private-test-cookie',userAgent:'Test Agent',query:{aid:'a',device_id:'d'},capturedAt:new Date().toISOString()}
const model={id:'doubao-work-5',name:'测试工作模型',modelItemKey:'5',mode:'work' as const,source:'remote' as const,enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,tools:true,thinking:'auto' as const}
function setup(t:TestContext){
 const dir=mkdtempSync(join(tmpdir(),'doubao-service-test-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir);let notifications=0;const calls:string[]=[]
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,onModelsUpdated:()=>{notifications++},createClient:a=>({listModels:async()=>[model],getIdentity:async()=>({userId:a.id,nickname:a.label}),getQuota:async()=>({available:123,windows:[{name:'套餐积分',remaining:123,total:200}],updatedAt:new Date().toISOString()}),testModel:async()=>{calls.push(a.id);return{latencyMs:42}}})as unknown as DoubaoClient})
 return{store,service,calls,notifications:()=>notifications}
}
test('login-account selection, free checks, quota, model discovery and billed test form a working flow',async t=>{
 const{store,service,calls,notifications}=setup(t)
 const first=store.saveSession(session,{userId:'u1'},'主账号','browser'),second=store.saveSession({...session,cookie:'sessionid=second-test-session'},{userId:'u2'},'备用','manual')
 await service.dispatch('POST','/accounts/activate',{id:first.id});await service.dispatch('POST','/models/discover',{})
 await service.dispatch('POST','/accounts/check',{id:first.id});assert.equal(calls.length,0,'account checks must not create model requests')
 assert.equal(store.publicAccounts()[0].health?.state,'available')
 const quota=await service.dispatch('GET','/quota');assert.equal((quota.quota as{available:number}).available,123)
 await service.dispatch('POST','/accounts/activate',{id:second.id});await service.dispatch('POST','/models/test',{id:model.id});assert.deepEqual(calls,[second.id])
 await service.dispatch('POST','/accounts/save',{id:second.id,label:'重命名'});assert.equal(store.account()?.label,'重命名')
 await service.dispatch('POST','/accounts/remove',{id:second.id});assert.equal(service.getAccount()?.id,first.id);assert.ok(notifications()>=4)
 const publicData=JSON.stringify(service.state())+JSON.stringify(service.diagnostics());assert.ok(!publicData.includes('private-test-cookie'));assert.ok(!publicData.includes('Test Agent'));assert.ok(!JSON.stringify(service.diagnostics()).includes('u1'))
 await service.dispatch('POST','/activities/clear',{});assert.equal(store.snapshot().activities.length,0)
})
test('manual model discovery explicitly prepares the bridge',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-manual-discovery-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir);store.saveSession(session,{userId:'manual-discovery-user'},'账号','browser')
 let prepareBridge:boolean|undefined
 const service=new DockService({store,checkinStatusBrowser:async()=>({status:'pending'}),createClient:()=>({listModels:async(options?:{prepareBridge?:boolean})=>{prepareBridge=options?.prepareBridge;return[model]}})as unknown as DoubaoClient})
 await service.dispatch('POST','/models/discover',{})
 assert.equal(prepareBridge,true)
 await service.dispose()
})
test('manual quota refresh prepares the bridge while passive quota reads stay passive',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-manual-quota-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir);store.saveSession(session,{userId:'manual-quota-user'},'账号','browser')
 const options:Array<{prepareBridge?:boolean;signal?:AbortSignal}|undefined>=[]
 const service=new DockService({store,checkinStatusBrowser:async()=>({status:'pending'}),createClient:()=>({getQuota:async(value?:{prepareBridge?:boolean;signal?:AbortSignal})=>{options.push(value);return{available:99,windows:[],updatedAt:new Date().toISOString()}}})as unknown as DoubaoClient})
 await service.dispatch('GET','/quota')
 await service.dispatch('POST','/quota/refresh',{})
 await service.dispatch('POST','/quotas/refresh',{})
 assert.equal(options[0]?.prepareBridge,undefined)
 assert.equal(options[1]?.prepareBridge,true)
 assert.equal(options[2]?.prepareBridge,true)
 await service.dispose()
})
test('settings theme defaults to auto and preserves explicit light or dark', async t => {
 const {store}=setup(t)
 const service=new DockService({store,theme:'dark',checkinStatusBrowser:async()=>({status:'pending'})})
 assert.equal(service.state().theme,'dark')
 const auto=new DockService({store,checkinStatusBrowser:async()=>({status:'pending'})})
 assert.equal(auto.state().theme,'auto')
})

test('credit warning is opt-in, permits zero and rejects invalid values without fetching quota', async t => {
  const { service, store } = setup(t)
  store.saveSession(session, {userId:'offline-user'}, '主账号', 'browser')
  t.onTestFinished(() => service.dispose())
  assert.equal(service.state().creditWarning, null)
  for (const limit of [-1, false, '20', 1.5, 1e15, undefined]) await assert.rejects(service.dispatch('POST', '/quota/warning', { limit }))
  for (const limit of [0, 100, null]) {
    const result = await service.dispatch('POST', '/quota/warning', { limit })
    assert.equal(result.creditWarning, limit)
    assert.equal(new DockStore(store.directory).snapshot().creditWarning, limit)
  }
  assert.deepEqual(store.snapshot().quota, {})
})

test('the confirmation routes reject client-side permission grants and cross-session answers', async t => {
  const { service, store } = setup(t)
  store.saveSession(session, {userId:'offline-user'}, '主账号', 'browser')
  t.onTestFinished(() => service.dispose())
  const id = service.state().activeAccountId!
  const post = (action:string,body:object) => service.dispatch('POST', '/confirmations/'+action,body)
  await post('list',{ sessionId:'s1' })
  const pending = service.confirmations.wait('s1',id,{label:'操作'},service.signal)
  const other = await post('list',{sessionId:'s2'})
  assert.deepEqual(other.cards,[])
  const result = await post('list',{sessionId:'s1'})
  assert.doesNotMatch(JSON.stringify(result), /offline-user|sessionid|userAgent|private-test-cookie/)
  const card = (result.cards as Array<{id:string}>)[0]
  await assert.rejects(post('answer',{id:card.id,sessionId:'s1',action:'allow'}))
  await assert.rejects(post('answer',{id:card.id,sessionId:'s2',action:'handled'}))
  await post('answer',{id:card.id,sessionId:'s1',action:'handled'})
  assert.equal(await pending,'handled')
  await assert.rejects(post('answer',{id:card.id,sessionId:'s1',action:'handled'}))
  const target=store.account(id)!
  const request=service.historyTransfers.authorize('s1','old',target)
  assert.deepEqual((await post('list',{sessionId:'s2'})).transfers,[])
  const choose=(sessionId:string)=>service.dispatch('POST','/conversations/transfer',{id:request.requestId,sessionId,allow:true})
  await assert.rejects(choose('s2'))
  await choose('s1')
  assert.equal(service.historyTransfers.authorize('s1','old',target).allowed,true)
  assert.equal(service.historyTransfers.authorize('s1','old',target).allowed,false)
})

test('history transfer confirmation is exposed without session IDs and requires explicit one-shot approval', async t => {
 const{service,store}=setup(t)
 const first=store.saveSession(session,{userId:'history-owner-a'},'A','browser')
 const secondId=store.saveSession({...session,cookie:'sessionid=history-owner-b'},{userId:'history-owner-b'},'B','manual').id
 const second=store.account(secondId)!
 const sourceHistory='private-host-conversation-id'
 const request=service.historyTransfers.authorize(sourceHistory,first.id,second)
 assert.equal(request.allowed,false)
 const state=service.state() as {historyTransfers:Array<{id:string;fromAccountId:string;toAccountId:string;approved:boolean}>}
 assert.equal(state.historyTransfers.length,1)
 assert.equal(state.historyTransfers[0]?.fromAccountId,first.id)
 assert.equal(state.historyTransfers[0]?.toAccountId,second.id)
 assert.equal(JSON.stringify(state).includes(sourceHistory),false)
 assert.equal(JSON.stringify(state).includes('private-test-cookie'),false)
 const denied=await service.dispatch('POST','/conversations/transfer',{id:request.requestId,allow:false})
 assert.equal((denied.historyTransfers as unknown[]).length,0)
 const retry=service.historyTransfers.authorize(sourceHistory,first.id,second)
 assert.equal(retry.allowed,false)
 const approved=await service.dispatch('POST','/conversations/transfer',{id:retry.requestId,allow:true})
 assert.equal((approved.historyTransfers as Array<{approved:boolean}>)[0]?.approved,true)
 assert.equal(service.historyTransfers.authorize(sourceHistory,first.id,second).allowed,true)
 assert.equal(service.historyTransferState().length,0)
 assert.ok(ROUTES.includes('/conversations/transfer'))
  await assert.rejects(service.dispatch('POST','/conversations/transfer',{id:retry.requestId,allow:true}),error=>{
  assert.equal((error as {status:number}).status,409)
  assert.equal((error as {code:string}).code,'HISTORY_TRANSFER_EXPIRED')
  return true
 })
})
test('invalid operations preserve settings and unknown model tests are blocked before upstream calls',async t=>{
 const{service}=setup(t)
 await assert.rejects(service.dispatch('POST','/models/test',{id:'unknown'}),/先保存/)
 await service.dispatch('POST','/models/save',{expectedRevision:service.state().modelRevision,models:[model]});await assert.rejects(service.dispatch('POST','/models/save',{expectedRevision:service.state().modelRevision,models:[{...model,maxTokens:-1}]}))
 assert.deepEqual(service.getModels(),[model]);await assert.rejects(service.dispatch('POST','/accounts/activate',{id:'missing'}));await assert.rejects(service.dispatch('GET','/accounts/remove',{}))
})

test('public risk diagnostics retain only safe request-shape metadata',()=>{
 const failure=new WorkRiskDiagnosticError(new DoubaoError('豆包要求人机验证（710022004）。请停止重试。','RISK_CHALLENGE',429,710022004),{
  kind:'model-test',promptBytes:42,toolCount:0,effort:'5',continued:false,clearContext:false,riskSource:'upstream',
 })
 const safe=publicError(failure)
 assert.equal(safe.code,'RISK_CHALLENGE')
 assert.equal(safe.status,429)
 assert.match(safe.error,/请求形态：模型测试；提示词 42 字节；声明工具 0 个；推理档位 5；会话 新建/)
 assert.doesNotMatch(safe.error,/cookie|device_id|private/i)
})

test('removed client-reading endpoints are unregistered and return not found while saved accounts remain compatible',async t=>{
 const{service,store}=setup(t)
 const saved=store.saveSession({...session,referer:'chrome://doubao-chat/'},{userId:'existing-local-user'},'已有账号','local')
 const before=store.snapshot()
 const server=createServer((req,res)=>{void handleHttp(service,req,res)})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.onTestFinished(async()=>{await service.dispose();await new Promise<void>(resolve=>server.close(()=>resolve()))})
 const address=server.address();assert.ok(address&&typeof address==='object')
 const url=`http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
 for(const path of ['/login/local/profiles','/login/local/read','/login/local/import']){
  assert.ok(!ROUTES.some(route=>String(route)===path))
  await assert.rejects(service.dispatch('POST',path,{}),error=>{assert.equal((error as{status:number}).status,404);assert.equal((error as{code:string}).code,'NOT_FOUND');return true})
  const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
  assert.equal(response.status,404);assert.equal((await response.json()as{code:string}).code,'NOT_FOUND')
 }
 assert.deepEqual(store.snapshot(),before)
 const restored=new DockStore(store.directory).account(saved.id)
 assert.equal(restored?.source,'local');assert.equal(restored?.session.referer,'chrome://doubao-chat/')
})

test('catalog refresh retains a saved reasoning default only while the client still lists that effort',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-model-effort-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir)
 store.saveSession(session,{userId:'effort-user'},'账号','browser')
 let reasoningLevels=[{id:'3',name:'低',level:3},{id:'8',name:'中',level:8},{id:'5',name:'高',level:5}]
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createClient:()=>({listModels:async()=>[{...model,reasoningLevels}]})as unknown as DoubaoClient})
 await service.dispatch('POST','/models/discover',{})
 await service.dispatch('POST','/models/save',{expectedRevision:service.state().modelRevision,models:[{...model,reasoningLevels,defaultReasoningEffort:'8'}]})
 await service.dispatch('POST','/models/discover',{})
 assert.equal(service.getModels()[0].defaultReasoningEffort,'8')
 reasoningLevels=reasoningLevels.filter(level=>level.id!=='8')
 await service.dispatch('POST','/models/discover',{})
 assert.equal(service.getModels()[0].defaultReasoningEffort,undefined)
 assert.deepEqual(service.getModels()[0].reasoningLevels,reasoningLevels)
})

test('catalog refresh preserves a large saved context budget across reloads',async t=>{
 const{service,store}=setup(t)
 store.saveSession(session,{userId:'large-context-user'},'大上下文账号','browser')
 await service.dispatch('POST','/models/save',{expectedRevision:service.state().modelRevision,models:[{...model,contextWindow:512000}]})
 await service.dispatch('POST','/models/discover',{})
 assert.equal(service.getModels()[0].contextWindow,512000)
 assert.equal(new DockStore(store.directory).snapshot().modelProfiles?.[store.snapshot('activeAccountId').activeAccountId!]?.[0].contextWindow,512000)
})
test('catalog refresh preserves image input by literal model key and leaves new models disabled for images',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-model-images-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir)
 store.saveSession(session,{userId:'image-capability-user'},'账号','browser')
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createClient:()=>({listModels:async()=>[
  {...model,id:'changed-catalog-id'},
  {...model,id:'new-text-model',modelItemKey:'new-key'},
 ]})as unknown as DoubaoClient})
 t.onTestFinished(()=>service.dispose())
 await service.dispatch('POST','/models/save',{expectedRevision:service.state().modelRevision,models:[{...model,images:true}]})
 await service.dispatch('POST','/models/discover',{})
 const models=service.getModels()
 assert.equal(models.find(row=>row.modelItemKey==='5'&&row.id!=='image-gen')?.images,true)
 assert.equal(models.find(row=>row.id==='new-text-model')?.images,false)
 assert.equal(models.find(row=>row.id==='image-gen')?.images,false)
 assert.equal(new DockStore(dir).snapshot().modelProfiles?.[store.snapshot('activeAccountId').activeAccountId!]?.find(row=>row.id==='changed-catalog-id')?.images,true)
})
test('HTTP rejects cross-site writes, malformed JSON and unsupported methods',async t=>{
 const{service}=setup(t),server=createServer((req,res)=>{void handleHttp(service,req,res)})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.onTestFinished(()=>{server.close()});const address=server.address();assert.ok(address&&typeof address==='object')
 const url=`http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
 const cross=await fetch(url+'/accounts/save',{method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},body:'{}'});assert.equal(cross.status,403)
 const bad=await fetch(url+'/accounts/save',{method:'POST',headers:{'content-type':'application/json'},body:'{bad'});assert.equal(bad.status,400)
 assert.equal((await fetch(url+'/accounts/remove')).status,405)
 const state=await fetch(url+'/state');assert.equal(state.headers.get('cache-control'),'no-store');assert.equal((await state.json()).ok,true)
})

test('a rejected concurrent login cannot rename or change the source of the pending browser session',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-login-race-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir)
 let persist:((secret:typeof session,identity:{userId:string})=>void|Promise<void>)|undefined
 let state:'idle'|'waiting'='idle'
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createLogin:options=>{
  persist=options.onSession
  return{status:()=>({state,message:'test'}),start:()=>{state='waiting';return{state,message:'test'}},cancel:async()=>({state:'cancelled',message:'test'})}as unknown as import('../src/auth.js').BrowserLoginManager
 },createClient:()=>({listModels:async()=>[model]})as unknown as DoubaoClient})
 await service.dispatch('POST','/login/start',{label:'浏览器账号'})
 await assert.rejects(service.dispatch('POST','/accounts/import',{label:'不应生效',cookie:session.cookie,userAgent:session.userAgent,query:session.query}),/先完成或取消/)
 assert.ok(persist);await persist(session,{userId:'verified-user'})
 assert.equal(store.account()?.label,'浏览器账号');assert.equal(store.account()?.source,'browser')
})

test('quota arriving after an account switch is never presented as the new account quota',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-quota-race-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir),a=store.saveSession(session,{userId:'A'},'A','browser'),b=store.saveSession(session,{userId:'B'},'B','browser')
 let finish:((quota:{windows:never[];updatedAt:string;available:number})=>void)|undefined
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createClient:()=>({getQuota:()=>new Promise(resolve=>{finish=resolve})})as unknown as DoubaoClient})
 await service.dispatch('POST','/accounts/activate',{id:a.id})
 const pending=service.dispatch('GET','/quota');await Promise.resolve();await service.dispatch('POST','/accounts/activate',{id:b.id})
 assert.ok(finish);finish({windows:[],updatedAt:new Date().toISOString(),available:99})
 await assert.rejects(pending,/账号已切换/)
 assert.equal(store.snapshot().quota[a.id].available,99);assert.equal(store.snapshot().quota[b.id],undefined)
})

test.for((['renew','remove','readd','dispose']as const).flatMap(action=>(['success','failure']as const).map(outcome=>({action,outcome}))))('account checks discard stale identity successes and failures after renewal, removal or disposal: $action $outcome',async({action,outcome},child)=>{
  const dir=mkdtempSync(join(tmpdir(),'doubao-account-check-race-')),store=new DockStore(dir)
  const account=store.saveSession(session,{userId:'check-user',nickname:'原身份'},'原账号','browser')
  let finish:((identity:{userId:string;nickname:string})=>void)|undefined,fail:((error:Error)=>void)|undefined,quotaCalls=0
  const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createClient:()=>({getIdentity:()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject}),getQuota:async()=>{quotaCalls++;return{windows:[],updatedAt:new Date().toISOString()}}})as unknown as DoubaoClient})
  child.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
  const pending=service.dispatch('POST','/accounts/check',{id:account.id})
  const rejected=assert.rejects(pending,error=>{assert.equal((error as {status?:number}).status,409);assert.equal((error as {code?:string}).code,action==='dispose'?'DISPOSED':'ACCOUNT_CHANGED');return true})
  assert.ok(finish);assert.ok(fail)
  if(action==='renew'){
   const renewed=store.saveSession({...session,cookie:'sessionid=renewed-check-session',capturedAt:new Date(Date.now()+1000).toISOString()},{userId:'check-user',nickname:'更新身份'},'更新账号','browser')
   assert.equal(renewed.id,account.id)
  }else if(action==='dispose')await service.dispose()
  else{
   await service.dispatch('POST','/accounts/remove',{id:account.id})
   if(action==='readd')assert.notEqual(store.saveSession(session,{userId:'check-user',nickname:'重新加入身份'},'重新加入账号','browser').id,account.id)
  }
  const before=store.snapshot()
  if(outcome==='success')finish({userId:'check-user',nickname:'过期请求身份'})
  else fail(new DoubaoError('旧会话已过期','AUTH',401))
  await rejected
  assert.deepEqual(store.snapshot(),before,'a stale check must not overwrite identity, health or activities')
  assert.equal(quotaCalls,0,'a stale identity check must not start another upstream request')
})


test.for((['renew','readd','dispose']as const).flatMap(action=>(['success','failure']as const).map(outcome=>({action,outcome}))))('account checks discard stale health while the optional quota request is pending: $action $outcome',async({action,outcome},child)=>{
  const dir=mkdtempSync(join(tmpdir(),'doubao-account-check-quota-race-')),store=new DockStore(dir)
  const account=store.saveSession(session,{userId:'quota-check-user'},'账号','browser')
  let finish:((quota:{windows:never[];updatedAt:string})=>void)|undefined,fail:((error:Error)=>void)|undefined
  const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,createClient:()=>({getIdentity:async()=>({userId:'quota-check-user',nickname:'已验证身份'}),getQuota:()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})})as unknown as DoubaoClient})
  child.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
  const pending=service.dispatch('POST','/accounts/check',{id:account.id})
  const rejected=assert.rejects(pending,error=>{assert.equal((error as {status?:number}).status,409);assert.equal((error as {code?:string}).code,action==='dispose'?'DISPOSED':'ACCOUNT_CHANGED');return true})
  await Promise.resolve();assert.ok(finish);assert.ok(fail)
  if(action==='renew')store.saveSession({...session,cookie:'sessionid=renewed-quota-check-session'},{userId:'quota-check-user',nickname:'更新身份'},'更新账号','browser')
  else if(action==='dispose')await service.dispose()
  else{await service.dispatch('POST','/accounts/remove',{id:account.id});store.saveSession(session,{userId:'quota-check-user',nickname:'重新加入身份'},'重新加入账号','browser')}
  const before=store.snapshot()
  if(outcome==='success')finish({windows:[],updatedAt:new Date().toISOString()})
  else fail(new DoubaoError('额度暂不可用','SERVER',503))
  await rejected
  assert.deepEqual(store.snapshot(),before,'optional quota completion must not restore stale health or activities')
})


test('refreshing all account quotas is bounded, returns safe partial failures, and publishes cached summaries',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-all-quota-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir),accounts=Array.from({length:9},(_,index)=>store.saveSession({...session,cookie:`sessionid=quota-${index}`},{userId:`quota-${index}`},`账号 ${index}`,'browser'))
 let active=0,maxActive=0;const called:string[]=[]
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,accountSwitchSupported:true,createClient:account=>({getQuota:async()=>{
  called.push(account.id);active++;maxActive=Math.max(maxActive,active)
  await new Promise(resolve=>setTimeout(resolve,8));active--
  if(account.id===accounts[3].id)throw new Error('sensitive upstream response containing a session value')
  return{available:100+called.length,expiringSoon:3,windows:[],updatedAt:new Date().toISOString()}
 }})as unknown as DoubaoClient})
 assert.ok(ROUTES.includes('/quotas/refresh'))
 const result=await service.dispatch('POST','/quotas/refresh',{}) as {ok:boolean;succeeded:number;failed:number;errors:Record<string,string>;accounts:Array<{id:string;quota?:{expiringSoon:number}}> ;results:Array<{accountId:string;ok:boolean;error?:string;code?:string}>}
 assert.equal(result.ok,true);assert.equal(result.succeeded,8);assert.equal(result.failed,1)
 assert.equal(called.length,9);assert.equal(new Set(called).size,9);assert.equal(maxActive,4)
 const failure=result.results.find(row=>!row.ok)
 assert.equal(failure?.accountId,accounts[3].id);assert.equal(failure?.code,'UPSTREAM_ERROR')
 assert.equal(result.errors[accounts[3].id],failure?.error)
 assert.equal(result.accounts.find(row=>row.id===accounts[0].id)?.quota?.expiringSoon,3)
 assert.ok(!JSON.stringify(result).includes('sensitive upstream'))
 assert.equal(Object.keys(service.state().quotas).length,8)
 assert.equal(service.state().quotas[accounts[0].id].expiringSoon,3)
})

test('refreshing all quotas without accounts returns a useful client error',async t=>{
 const emptyDir=mkdtempSync(join(tmpdir(),'doubao-no-quota-'));t.onTestFinished(()=>rmSync(emptyDir,{recursive:true,force:true}))
 const emptyService=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store:new DockStore(emptyDir)})
 await assert.rejects(emptyService.dispatch('POST','/quotas/refresh',{}),/请先登录/)
})

test('batch refresh discards results for a replaced session or removed account',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-stale-batch-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir),replaced=store.saveSession(session,{userId:'replace-user'},'原账号','browser'),removed=store.saveSession(session,{userId:'remove-user'},'移除账号','browser')
 const complete=new Map<string,(value:{available:number;windows:never[];updatedAt:string})=>void>()
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,accountSwitchSupported:true,createClient:account=>({getQuota:()=>new Promise(resolve=>{complete.set(account.id,resolve)})})as unknown as DoubaoClient})
 const pending=service.dispatch('POST','/quotas/refresh',{})
 await Promise.resolve()
 assert.equal(complete.size,2)
 const updated=store.saveSession({...session,cookie:'sessionid=replaced-session',capturedAt:new Date(Date.now()+1000).toISOString()},{userId:'replace-user'},'原账号','browser')
 assert.equal(updated.id,replaced.id)
 await service.dispatch('POST','/accounts/remove',{id:removed.id})
 for(const finish of complete.values())finish({available:999,windows:[],updatedAt:new Date().toISOString()})
 const result=await pending as {succeeded:number;failed:number;errors:Record<string,string>;results:Array<{accountId:string;code?:string}>}
 assert.equal(result.succeeded,0);assert.equal(result.failed,2)
 assert.deepEqual(result.results.map(row=>row.code),['ACCOUNT_CHANGED','ACCOUNT_CHANGED'])
 assert.deepEqual(store.snapshot().quota,{})
 assert.equal(store.account(replaced.id)?.session.cookie,'sessionid=replaced-session')
 assert.equal(store.account(removed.id),undefined)
 assert.ok(result.errors[replaced.id]);assert.ok(result.errors[removed.id])
})

test('production check-in stays opt-in at startup and login, then enabling uses only its browser transport',async t=>{
 vi.useFakeTimers({toFake:['Date','setInterval','clearInterval'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-disabled-')),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'disabled-checkin'},'保留账号','browser')
 const history={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success' as const,reward:20}
 store.mutate(d=>{d.models=[model];d.checkins[account.id]=history})
 const savedAccounts=store.snapshot().accounts
 let browserCheckins=0,nodeCheckins=0,discoveries=0,persist:((secret:typeof session,identity:{userId:string})=>void|Promise<void>)|undefined
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinBrowser:async()=>{browserCheckins++;return{status:'success',reward:20}},createClient:()=>({
  checkin:async()=>{nodeCheckins++;throw new Error('production must not use the Node claim transport')},
  getQuota:async()=>({available:50,windows:[],updatedAt:new Date().toISOString()}),
  listModels:async()=>{discoveries++;return[model]},
 })as unknown as DoubaoClient,createLogin:options=>{
  persist=options.onSession
  return{status:()=>({state:'idle',message:'test'}),cancel:async()=>({state:'cancelled',message:'test'})}as unknown as import('../src/auth.js').BrowserLoginManager
 }})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 assert.equal(service.state().checkinEnabled,true);assert.equal(service.state().autoCheckin,false)
 assert.equal(vi.getTimerCount(),0,'manual browser check-in does not create a scheduler')
 assert.equal(store.snapshot().autoCheckin,false);assert.equal(new DockStore(dir).snapshot().autoCheckin,false)
 assert.deepEqual(store.snapshot().accounts,savedAccounts);assert.deepEqual(store.snapshot().checkins[account.id],history)
 assert.deepEqual(service.getModels(),[model])
 await service.runAutoCheckin();vi.advanceTimersByTime(2*24*60*60_000)
 for(let i=0;i<12;i++)await Promise.resolve()
 assert.equal(browserCheckins,0);assert.equal(nodeCheckins,0);assert.equal(discoveries,0)
 assert.ok(persist)
 await persist({...session,cookie:'sessionid=disabled-login'},{userId:'disabled-login'})
 for(let i=0;i<12;i++)await Promise.resolve()
 assert.equal(discoveries,1,'normal model discovery after login remains available')
 assert.equal(browserCheckins,0,'signing in cannot launch a check-in browser')
 assert.equal(nodeCheckins,0,'signing in cannot submit a Node claim')
 const enabled=await service.dispatch('POST','/checkin/settings',{enabled:true})
 assert.equal(enabled.autoCheckin,true);assert.equal(vi.getTimerCount(),1)
 assert.equal(new DockStore(dir).snapshot().autoCheckin,true)
 await service.runAutoCheckin()
 assert.equal(browserCheckins,2,'enabling checks all saved accounts, including the new login')
 assert.equal(nodeCheckins,0,'production automation never uses the Node claim transport')
 const result=await service.dispatch('POST','/checkin',{id:account.id})as{checkin:{status:string;reward:number}}
 assert.equal(result.checkin.status,'already');assert.equal(result.checkin.reward,20)
 assert.equal(browserCheckins,2,'the persisted automatic result also deduplicates manual check-in')
 assert.equal(nodeCheckins,0,'production manual check-in never falls back to the Node claim transport')
 await service.dispatch('POST','/checkin/settings',{enabled:false})
 assert.equal(vi.getTimerCount(),0,'turning scheduling off removes its timer')
})

test('production HTTP check-in validates settings and shares confirmed manual results with opt-in automation',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-disabled-http-')),store=new DockStore(dir)
 let clients=0,browserCheckins=0,nodeCheckins=0,quotaReads=0
 const account=store.saveSession(session,{userId:'disabled-http'},'已保存账号','browser')
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinBrowser:async options=>{
  browserCheckins++
  assert.deepEqual(options.session,session)
  assert.equal(options.expectedUserId,'disabled-http');assert.equal(options.directory,dir)
  assert.ok(options.signal instanceof AbortSignal);assert.equal(options.signal.aborted,false)
  return{status:'success',reward:20}
 },createClient:()=>{clients++;return{checkin:async()=>{nodeCheckins++;throw new Error('unexpected Node claim')},getQuota:async()=>{quotaReads++;return{available:50,windows:[],updatedAt:new Date().toISOString()}}}as unknown as DoubaoClient}})
 const server=createServer((req,res)=>{void handleHttp(service,req,res)})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.onTestFinished(async()=>{await service.dispose();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true})})
 const address=server.address();assert.ok(address&&typeof address==='object')
 const url=`http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
 for(const[path,body]of[['/checkin/settings',{enabled:'true'}]]as const){
  const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  assert.equal(response.status,400);assert.match(response.headers.get('content-type')??'',/application\/json/)
  const result=await response.json()as{ok:boolean;code:string;error:string}
  assert.equal(result.ok,false);assert.match(result.error,/布尔值/)
  assert.doesNotMatch(JSON.stringify(result),/private-test-cookie|Test Agent/)
 }
 assert.equal(clients,0,'invalid automation settings never instantiate an upstream client')
 assert.equal(browserCheckins,0,'invalid automation settings never open a browser')
 const disabled=await fetch(url+'/checkin/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:false})})
 assert.equal(disabled.status,200)
 const state=await disabled.json()as{checkinEnabled:boolean;autoCheckin:boolean}
 assert.equal(state.checkinEnabled,true);assert.equal(state.autoCheckin,false)
 assert.equal(new DockStore(dir).snapshot().autoCheckin,false)
 assert.equal(nodeCheckins,0);assert.equal(quotaReads,0)
 await assert.rejects(service.dispatch('POST','/checkin',{id:'missing'}),/账号不存在/)
 assert.equal(clients,0);assert.equal(browserCheckins,0,'an unknown account never opens a browser')
 const response=await fetch(url+'/checkin',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:account.id})})
 assert.equal(response.status,200)
 const result=await response.json()as{ok:boolean;checkin:{status:string;reward:number};accounts:Array<{id:string;quota?:{available:number}}>}
 assert.equal(result.ok,true);assert.equal(result.checkin.status,'success');assert.equal(result.checkin.reward,20)
 assert.equal(result.accounts.find(row=>row.id===account.id)?.quota?.available,50)
 assert.equal(browserCheckins,1);assert.equal(nodeCheckins,0);assert.equal(quotaReads,1)
 assert.doesNotMatch(JSON.stringify(result),/private-test-cookie|Test Agent/)
 const repeated=await service.dispatch('POST','/checkin',{id:account.id})as{checkin:{status:string}}
 assert.equal(repeated.checkin.status,'already')
 assert.equal(browserCheckins,1,'the same-day persisted result prevents a second browser operation')
 assert.equal(quotaReads,1)
 const enabled=await fetch(url+'/checkin/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:true})})
 assert.equal(enabled.status,200)
 assert.equal((await enabled.json()as{autoCheckin:boolean}).autoCheckin,true)
 await service.runAutoCheckin()
 assert.equal(new DockStore(dir).snapshot().autoCheckin,true)
 assert.equal(browserCheckins,1,'enabling after manual success does not claim again')
 assert.equal(nodeCheckins,0)
})

test('production one-click check-in processes every saved account sequentially and isolates partial failures',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-all-browser-')),store=new DockStore(dir)
 const first=store.saveSession(session,{userId:'batch-browser-a'},'甲账号','browser')
 const second=store.saveSession({...session,cookie:'sessionid=batch-browser-b'},{userId:'batch-browser-b'},'乙账号','manual')
 const already=store.saveSession({...session,cookie:'sessionid=batch-browser-c'},{userId:'batch-browser-c'},'丙账号','browser')
 const last=store.saveSession({...session,cookie:'sessionid=batch-browser-d'},{userId:'batch-browser-d'},'丁账号','browser')
 store.mutate(data=>{data.checkins[already.id]={date:checkinDate(),checkedAt:new Date().toISOString(),status:'success',reward:8}})
 const order:string[]=[],cookies:string[]=[]
 let inFlight=0,maxInFlight=0,nodeClaims=0
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinBrowser:async options=>{
  order.push(options.expectedUserId??'missing');cookies.push(options.session.cookie)
  inFlight++;maxInFlight=Math.max(maxInFlight,inFlight)
  await new Promise(resolve=>setTimeout(resolve,2))
  inFlight--
  if(options.expectedUserId==='batch-browser-b')throw Object.assign(new Error('private-checkin-message'),{status:429,code:'RISK_CONTROL'})
  return{status:'success',reward:20}
 },createClient:()=>({checkin:async()=>{nodeClaims++;throw new Error('production must use the browser transport')},getQuota:async()=>({available:80,windows:[],updatedAt:new Date().toISOString()})})as unknown as DoubaoClient})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 const activeAccountId=store.account()?.id
 const result=await service.dispatch('POST','/checkin/all',{})as{ok:boolean;succeeded:number;failed:number;skipped:number;results:Array<{accountId:string;ok:boolean;error?:string;code?:string;checkin?:{status:string}}>;accounts:Array<{id:string;label:string;checkin?:{status:string;code?:string}}>;autoCheckin:boolean}
 assert.equal(result.ok,true);assert.equal(result.succeeded,3);assert.equal(result.failed,1);assert.equal(result.skipped,0)
 assert.deepEqual(order,['batch-browser-a','batch-browser-b','batch-browser-d'])
 assert.deepEqual(cookies,[session.cookie,'sessionid=batch-browser-b','sessionid=batch-browser-d'])
 assert.equal(maxInFlight,1,'distinct accounts never open overlapping browser profiles')
 assert.equal(result.results.map(row=>row.accountId).join(','),[first.id,second.id,already.id,last.id].join(','))
 assert.equal(result.results[1].ok,false);assert.equal(result.results[1].code,'RISK_CONTROL')
 assert.equal(result.results[2].checkin?.status,'already')
 assert.equal(result.accounts.find(account=>account.id===second.id)?.checkin?.status,'error')
 assert.equal(result.accounts.find(account=>account.id===second.id)?.checkin?.code,'RISK_CONTROL')
 assert.equal(result.autoCheckin,false)
 assert.ok(!JSON.stringify(result).includes('private-checkin-message'))
 assert.equal(store.account()?.id,activeAccountId,'bulk sign-in never switches the active work account')
 assert.equal(nodeClaims,0)
 await service.runAutoCheckin();assert.equal(order.length,3,'a manual batch never enables scheduled check-in')
})

test('enabling automation without accounts cannot bypass account requirements or launch a browser',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-no-test-client-'))
 let browserCheckins=0
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store:new DockStore(dir),preview:true,checkinForTests:true,checkinBrowser:async()=>{browserCheckins++;throw new Error('missing accounts must not open a browser')}})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 assert.equal(service.state().checkinEnabled,true);assert.equal(service.state().autoCheckin,false)
 await assert.rejects(service.dispatch('POST','/checkin/all',{}),/请先登录豆包账号/)
 assert.equal((await service.dispatch('POST','/checkin/settings',{enabled:true})).autoCheckin,true)
 await service.runAutoCheckin()
 await assert.rejects(service.dispatch('POST','/checkin',{}),/请先登录/)
 assert.equal(browserCheckins,0)
})

type BrowserCheckinInput={session:Account['session'];expectedUserId?:string;directory:string;signal?:AbortSignal}
function browserCheckinSetup(t:TestContext,perform:(options:BrowserCheckinInput)=>Promise<{status:'success'|'already'|'unavailable';reward?:number}>){
 const dir=mkdtempSync(join(tmpdir(),'doubao-browser-checkin-service-')),store=new DockStore(dir)
 const calls:BrowserCheckinInput[]=[];let nodeClaims=0
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinBrowser:async options=>{calls.push(options);return perform(options)},createClient:()=>({
  checkin:async()=>{nodeClaims++;throw new Error('production must use the browser transport')},
  getQuota:async()=>({available:220,windows:[],updatedAt:new Date().toISOString()}),
 })as unknown as DoubaoClient})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 return{dir,store,service,calls,nodeClaims:()=>nodeClaims}
}

test('production browser check-in deduplicates concurrent manual requests for the selected account',async t=>{
 let finish:((value:{status:'success';reward:number})=>void)|undefined
 const{store,service,calls,nodeClaims}=browserCheckinSetup(t,()=>new Promise(resolve=>{finish=resolve}))
 const account=store.saveSession(session,{userId:'browser-concurrent'},'浏览器签到','browser')
 const first=service.dispatch('POST','/checkin',{id:account.id}),second=service.dispatch('POST','/checkin',{id:account.id})
 await Promise.resolve();assert.equal(calls.length,1);assert.ok(finish)
 assert.equal(calls[0].expectedUserId,'browser-concurrent')
 finish({status:'success',reward:20})
 const results=await Promise.all([first,second])as Array<{checkin:{status:string;reward:number}}>
 assert.ok(results.every(result=>result.checkin.status==='success'&&result.checkin.reward===20))
 assert.equal(calls.length,1);assert.equal(nodeClaims(),0)
 assert.equal(store.publicAccounts()[0].checkin?.status,'success')
})

test.for(['remove','dispose']as const)('production browser check-in aborts on %s and cannot persist late results',async(action,child)=>{
 let captured:AbortSignal|undefined
 const{store,service,calls,nodeClaims}=browserCheckinSetup(child,options=>new Promise((_resolve,reject)=>{
  captured=options.signal
  options.signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true})
 }))
 const account=store.saveSession(session,{userId:`browser-abort-${action}`},'取消浏览器签到','browser')
 const pending=service.dispatch('POST','/checkin',{id:account.id})
 const rejected=assert.rejects(pending,error=>{assert.equal((error as{code?:string}).code,action==='remove'?'ACCOUNT_CHANGED':'DISPOSED');return true})
 await Promise.resolve();assert.equal(calls.length,1);assert.ok(captured);assert.equal(captured.aborted,false)
 if(action==='remove')await service.dispatch('POST','/accounts/remove',{id:account.id})
 else await service.dispose()
 assert.equal(captured.aborted,true)
 await rejected
 assert.deepEqual(store.snapshot().checkins,{})
 assert.equal(nodeClaims(),0)
})

test('production browser check-in renews a replaced session after aborting its older operation',async t=>{
 let oldSignal:AbortSignal|undefined
 const{store,service,calls,nodeClaims}=browserCheckinSetup(t,options=>{
  if(options.session.cookie===session.cookie)return new Promise((_resolve,reject)=>{
   oldSignal=options.signal
   options.signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true})
  })
  return Promise.resolve({status:'success',reward:42})
 })
 const account=store.saveSession(session,{userId:'browser-renew'},'旧会话','browser')
 const old=service.dispatch('POST','/checkin',{id:account.id})
 const rejected=assert.rejects(old,error=>{assert.equal((error as{code?:string}).code,'ACCOUNT_CHANGED');return true})
 await Promise.resolve();assert.ok(oldSignal)
 store.saveSession({...session,cookie:'sessionid=browser-renewed',capturedAt:new Date(Date.now()+1000).toISOString()},{userId:'browser-renew'},undefined,'browser')
 const current=await service.dispatch('POST','/checkin',{id:account.id})as{checkin:{status:string;reward:number}}
 await rejected
 assert.equal(oldSignal.aborted,true)
 assert.deepEqual(calls.map(call=>call.session.cookie),[session.cookie,'sessionid=browser-renewed'])
 assert.equal(current.checkin.status,'success');assert.equal(current.checkin.reward,42)
 assert.equal(store.publicAccounts()[0].checkin?.reward,42)
 assert.equal(nodeClaims(),0)
})

function checkinSetup(t:TestContext,perform:(account:Account,signal?:AbortSignal)=>Promise<{status:'success'|'already'|'unavailable';reward?:number}>=async()=>({status:'success',reward:20})){
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-test-')),store=new DockStore(dir)
 const calls:string[]=[],quotaCalls:string[]=[]
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinForTests:true,createClient:account=>({
  checkin:async(signal?:AbortSignal)=>{calls.push(account.id);return perform(account,signal)},
  getQuota:async()=>{quotaCalls.push(account.id);return{available:220,windows:[],updatedAt:new Date().toISOString()}},
 })as unknown as DoubaoClient})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 return{dir,store,service,calls,quotaCalls}
}

test('manual check-in updates the selected account, refreshes credits and deduplicates the same Beijing day',async t=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-11-28T16:05:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const{store,service,calls,quotaCalls}=checkinSetup(t)
 const first=store.saveSession(session,{userId:'checkin-a'},'签到账号','browser')
 const second=store.saveSession({...session,cookie:'sessionid=checkin-b'},{userId:'checkin-b'},'当前账号','browser')
 const result=await service.dispatch('POST','/checkin',{id:first.id}) as {checkin:{status:string;date:string;reward:number};accounts:Array<{id:string;checkin?:{status:string};quota?:{available:number}}>}
 assert.equal(result.checkin.status,'success');assert.equal(result.checkin.date,'2026-11-29');assert.equal(result.checkin.reward,20)
 assert.equal(result.accounts.find(a=>a.id===first.id)?.checkin?.status,'success')
 assert.equal(result.accounts.find(a=>a.id===first.id)?.quota?.available,220)
 assert.equal(store.account()?.id,second.id,'checking in another account must not change the active account')
 await service.dispatch('POST','/checkin',{id:first.id})
 assert.deepEqual(calls,[first.id]);assert.deepEqual(quotaCalls,[first.id])
 const current=await service.dispatch('POST','/checkin',{}) as {checkin:{status:string}}
 assert.equal(current.checkin.status,'success');assert.deepEqual(calls,[first.id,second.id])
 assert.ok(!JSON.stringify(result).includes('private-test-cookie'))
 vi.setSystemTime(new Date('2026-11-29T16:05:00Z').getTime())
 await service.dispatch('POST','/checkin',{id:first.id})
 assert.deepEqual(calls,[first.id,second.id,first.id],'a new Beijing day permits the next check-in')
})

test('one-click check-in reports safe partial failures without skipping healthy accounts',async t=>{
 let active=0,maxActive=0
 const{store,service,calls}=checkinSetup(t,async account=>{
  active++;maxActive=Math.max(maxActive,active)
  await new Promise(resolve=>setTimeout(resolve,4));active--
  if(account.label==='失效账号')throw Object.assign(new Error('private-test-cookie must stay secret'),{status:401,code:'SESSION_EXPIRED'})
  return account.label==='已签到账号'?{status:'already'}:{status:'success',reward:15}
 })
 const accounts=Array.from({length:7},(_,i)=>store.saveSession({...session,cookie:`sessionid=checkin-${i}`},{userId:`batch-checkin-${i}`},i===2?'失效账号':i===3?'已签到账号':`账号 ${i}`,'browser'))
 const result=await service.dispatch('POST','/checkin/all',{}) as {ok:boolean;succeeded:number;failed:number;errors:Record<string,string>;results:Array<{accountId:string;ok:boolean;code?:string;checkin?:{status:string}}>;accounts:Array<{id:string;checkin?:{status:string}}>}
 assert.equal(result.ok,true);assert.equal(result.succeeded,6);assert.equal(result.failed,1)
 assert.equal(calls.length,7);assert.equal(new Set(calls).size,7);assert.ok(maxActive<=4,'batch concurrency stays bounded')
 assert.equal(result.results[2].accountId,accounts[2].id);assert.equal(result.results[2].code,'SESSION_EXPIRED')
 assert.equal(result.results[3].checkin?.status,'already')
 assert.ok(result.errors[accounts[2].id]);assert.equal(result.accounts.find(a=>a.id===accounts[2].id)?.checkin?.status,'error')
 assert.ok(!JSON.stringify(result).includes('private-test-cookie'))
 assert.ok(ROUTES.some(route=>String(route)==='/checkin'));assert.ok(ROUTES.some(route=>String(route)==='/checkin/all'));assert.ok(ROUTES.some(route=>String(route)==='/checkin/settings'))
})

test('check-in rejects missing accounts and invalid automatic settings without changing persisted preferences',async t=>{
 const{store,service,calls}=checkinSetup(t)
 assert.equal(service.state().autoCheckin,false);assert.equal(service.state().checkinTimezone,'Asia/Shanghai')
 await assert.rejects(service.dispatch('POST','/checkin',{}),/请先登录/)
 await assert.rejects(service.dispatch('POST','/checkin/all',{}),/请先登录/)
 await assert.rejects(service.dispatch('POST','/checkin',{id:'missing'}),/账号不存在/)
 for(const enabled of ['true',1,null,undefined])await assert.rejects(service.dispatch('POST','/checkin/settings',{enabled}))
 assert.equal(store.snapshot().autoCheckin,false);assert.deepEqual(calls,[])
 const enabled=await service.dispatch('POST','/checkin/settings',{enabled:true})
 assert.equal(enabled.autoCheckin,true);assert.equal(new DockStore(store.directory).snapshot().autoCheckin,true)
 const disabled=await service.dispatch('POST','/checkin/settings',{enabled:false})
 assert.equal(disabled.autoCheckin,false);assert.equal(new DockStore(store.directory).snapshot().autoCheckin,false)
})

test('automatic check-in handles newly added accounts and skips completed accounts until the next Beijing day',async t=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const{store,service,calls}=checkinSetup(t)
 const first=store.saveSession(session,{userId:'auto-checkin-a'},'A','browser')
 await service.runAutoCheckin();assert.deepEqual(calls,[],'automatic check-in is opt-in')
 store.mutate(d=>{d.autoCheckin=true})
 await service.runAutoCheckin();await service.runAutoCheckin()
 assert.deepEqual(calls,[first.id])
 const second=store.saveSession({...session,cookie:'sessionid=auto-b'},{userId:'auto-checkin-b'},'B','browser')
 await service.runAutoCheckin();assert.deepEqual(calls,[first.id,second.id])
 vi.setSystemTime(new Date('2026-11-29T16:01:00Z').getTime())
 await service.runAutoCheckin()
 assert.deepEqual(calls,[first.id,second.id],'the new Beijing day waits until 09:00')
 vi.setSystemTime(new Date('2026-11-30T00:59:59.999Z').getTime())
 await service.runAutoCheckin()
 assert.deepEqual(calls,[first.id,second.id],'automatic check-in remains idle immediately before 09:00')
 vi.setSystemTime(new Date('2026-11-30T01:00:00Z').getTime())
 await service.runAutoCheckin()
 assert.deepEqual(calls,[first.id,second.id,first.id,second.id])
 store.mutate(d=>{d.autoCheckin=false})
 vi.setSystemTime(new Date('2026-12-01T01:00:00Z').getTime())
 await service.runAutoCheckin();assert.equal(calls.length,4)
})

test('automatic check-in backs off known transient failures and caps same-day retries',async t=>{
 const start=new Date('2026-11-29T01:00:00Z').getTime()
 vi.useFakeTimers({toFake:['Date'],now:start})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const{store,service,calls}=checkinSetup(t,async()=>{throw new AuthError('transient upstream failure','CHECKIN_UPSTREAM_ERROR',502)})
 store.saveSession(session,{userId:'retry-checkin'},'暂时失败','browser');store.mutate(d=>{d.autoCheckin=true})
 await service.runAutoCheckin();await service.runAutoCheckin();assert.equal(calls.length,1)
 vi.setSystemTime(start+59*60_000);await service.runAutoCheckin();assert.equal(calls.length,1)
 for(let hour=1;hour<=4;hour++){vi.setSystemTime(start+hour*3_600_000+1);await service.runAutoCheckin()}
 assert.equal(calls.length,3,'only three attempts per account and Beijing day are allowed')
 assert.ok(!JSON.stringify(service.state()).includes('transient sensitive upstream'))
 vi.setSystemTime(new Date('2026-11-29T16:01:00Z').getTime());await service.runAutoCheckin()
 assert.equal(calls.length,3,'a fresh daily attempt budget is not used before 09:00')
 vi.setSystemTime(new Date('2026-11-30T00:59:59.999Z').getTime());await service.runAutoCheckin()
 assert.equal(calls.length,3,'retries also wait until the daily start time')
 vi.setSystemTime(new Date('2026-11-30T01:00:00Z').getTime());await service.runAutoCheckin()
 assert.equal(calls.length,4,'the next day receives a fresh attempt budget from 09:00')
})

test('expired credentials and risk-control errors are not retried automatically on the same day',async t=>{
 const start=new Date('2026-11-29T01:00:00Z').getTime()
 vi.useFakeTimers({toFake:['Date'],now:start})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const{store,service,calls}=checkinSetup(t,async account=>{throw Object.assign(new Error('upstream secret'),account.label==='验证'?{code:'RISK_CHALLENGE',status:429}:{code:'SESSION_EXPIRED',status:401})})
 store.saveSession(session,{userId:'expired-checkin'},'过期','browser')
 store.saveSession({...session,cookie:'sessionid=challenge-checkin'},{userId:'risk-checkin'},'验证','browser')
 store.mutate(d=>{d.autoCheckin=true})
 await service.runAutoCheckin();assert.equal(calls.length,2)
 vi.setSystemTime(start+4*3_600_000);await service.runAutoCheckin();assert.equal(calls.length,2)
})

test('manual and automatic check-in share a pending request for the same account',async t=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 let finish:((value:{status:'success';reward:number})=>void)|undefined
 const{store,service,calls}=checkinSetup(t,()=>new Promise(resolve=>{finish=resolve}))
 const account=store.saveSession(session,{userId:'concurrent-checkin'},'并发签到','browser')
 store.mutate(d=>{d.autoCheckin=true})
 const automatic=service.runAutoCheckin(),manual=service.dispatch('POST','/checkin',{id:account.id})
 await Promise.resolve();assert.equal(calls.length,1);assert.ok(finish)
 finish({status:'success',reward:20});await Promise.all([automatic,manual])
 assert.equal(calls.length,1);assert.equal(store.publicAccounts()[0].checkin?.status,'success')
})

test('accounts without an active check-in campaign are skipped rather than reported as rewarded',async t=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const{store,service,calls}=checkinSetup(t,async()=>({status:'unavailable'}))
 const account=store.saveSession(session,{userId:'no-campaign-checkin'},'暂无活动','browser')
 store.mutate(d=>{d.autoCheckin=true})
 const result=await service.dispatch('POST','/checkin/all',{}) as {succeeded:number;failed:number;skipped:number;results:Array<{ok:boolean;checkin:{status:string;reward?:number}}>}
 assert.equal(result.succeeded,0);assert.equal(result.failed,0);assert.equal(result.skipped,1)
 assert.equal(result.results[0].ok,true);assert.equal(result.results[0].checkin.status,'unavailable');assert.equal(result.results[0].checkin.reward,undefined)
 await service.runAutoCheckin();assert.deepEqual(calls,[account.id],'automatic check-in skips unavailable campaigns for the rest of the day')
 await service.dispatch('POST','/checkin',{id:account.id});assert.deepEqual(calls,[account.id,account.id],'a user may explicitly retry after a campaign becomes available')
})

test('late check-in responses cannot restore a removed account or overwrite a replacement session',async t=>{
 const complete=new Map<string,(value:{status:'success';reward:number})=>void>()
 const{store,service}=checkinSetup(t,account=>new Promise(resolve=>{complete.set(account.id,resolve)}))
 const replaced=store.saveSession(session,{userId:'checkin-replaced'},'旧会话','browser')
 const removed=store.saveSession({...session,cookie:'sessionid=checkin-removed'},{userId:'checkin-removed'},'删除账号','browser')
 const pending=service.dispatch('POST','/checkin/all',{});await Promise.resolve()
 assert.equal(complete.size,2)
 store.saveSession({...session,cookie:'sessionid=checkin-new-session',capturedAt:new Date(Date.now()+1000).toISOString()},{userId:'checkin-replaced'},'新会话','browser')
 await service.dispatch('POST','/accounts/remove',{id:removed.id})
 for(const finish of complete.values())finish({status:'success',reward:999})
 const result=await pending as {succeeded:number;failed:number;results:Array<{code?:string}>}
 assert.equal(result.succeeded,0);assert.equal(result.failed,2)
 assert.deepEqual(result.results.map(row=>row.code),['ACCOUNT_CHANGED','ACCOUNT_CHANGED'])
 assert.deepEqual(store.snapshot().checkins,{})
 assert.equal(store.account(replaced.id)?.session.cookie,'sessionid=checkin-new-session');assert.equal(store.account(removed.id),undefined)
})

test('removing an account deletes its check-in status and disposal prevents late check-in writes',async t=>{
 let finish:((value:{status:'success'})=>void)|undefined
 const{store,service}=checkinSetup(t,()=>new Promise(resolve=>{finish=resolve}))
 const account=store.saveSession(session,{userId:'disposed-checkin'},'关闭签到','browser')
 const removed=store.saveSession({...session,cookie:'sessionid=checkin-cleanup'},{userId:'checkin-cleanup'},'清理签到','browser')
 store.mutate(d=>{d.checkins[removed.id]={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success'}})
 await service.dispatch('POST','/accounts/remove',{id:removed.id})
 assert.deepEqual(store.snapshot().checkins,{})
 const pending=service.dispatch('POST','/checkin',{id:account.id});await Promise.resolve();assert.ok(finish)
 await service.dispose();finish({status:'success'})
 await assert.rejects(pending,/停用/)
 assert.deepEqual(store.snapshot().checkins,{})
})

test('turning automatic check-in off cancels pending results and leaves queued accounts untouched',async t=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const complete:Array<(value:{status:'success'})=>void>=[]
 const{store,service,calls}=checkinSetup(t,(_account,signal)=>new Promise((resolve,reject)=>{complete.push(resolve);signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true})}))
 for(let i=0;i<9;i++)store.saveSession({...session,cookie:`sessionid=stop-checkin-${i}`},{userId:`stop-checkin-${i}`},`账号 ${i}`,'browser')
 store.mutate(d=>{d.autoCheckin=true})
 const automatic=service.runAutoCheckin();await Promise.resolve()
 assert.equal(calls.length,4,'the first bounded worker batch has started')
 await service.dispatch('POST','/checkin/settings',{enabled:false})
 for(const finish of complete)finish({status:'success'})
 await automatic
 assert.equal(calls.length,4,'disabling automatic check-in leaves queued accounts untouched')
 assert.equal(Object.keys(store.snapshot().checkins).length,0,'cancelled pending results must not be persisted as successful check-ins')
 assert.equal(store.snapshot().autoCheckin,false)
})

test('confirmed check-in remains successful when the independent credit refresh fails',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-credit-failure-')),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'credit-failure-checkin'},'签到成功','browser')
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store,checkinForTests:true,createClient:()=>({checkin:async()=>({status:'success',reward:20}),getQuota:async()=>{throw new Error('private upstream quota details')}})as unknown as DoubaoClient})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 const result=await service.dispatch('POST','/checkin',{id:account.id}) as {ok:boolean;checkin:{status:string;reward:number;message:string}}
 assert.equal(result.ok,true);assert.equal(result.checkin.status,'success');assert.equal(result.checkin.reward,20)
 assert.match(result.checkin.message,/积分刷新失败/)
 assert.equal(store.publicAccounts()[0].checkin?.status,'success')
 assert.ok(!JSON.stringify(result).includes('private upstream'))
})

test('persisted automatic check-in starts without opening settings and its daily timer stops on disposal',async t=>{
 vi.useFakeTimers({toFake:['Date','setInterval','clearInterval'],now:new Date('2026-11-29T01:00:00Z')})
 t.onTestFinished(()=>{vi.useRealTimers()})
 const dir=mkdtempSync(join(tmpdir(),'doubao-checkin-startup-')),store=new DockStore(dir)
 store.saveSession(session,{userId:'startup-checkin'},'自动签到','browser');store.mutate(d=>{d.autoCheckin=true})
 let calls=0
 const service=new DockService({checkinStatusBrowser:async()=>({status:'pending'}),store:new DockStore(dir),checkinForTests:true,createClient:()=>({checkin:async()=>{calls++;return{status:'success'}},getQuota:async()=>({windows:[],updatedAt:new Date().toISOString()})})as unknown as DoubaoClient})
 t.onTestFinished(async()=>{await service.dispose();rmSync(dir,{recursive:true,force:true})})
 const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve()}
 await flush();assert.equal(calls,1,'restoring an enabled service after 09:00 immediately performs today’s check-in')
 vi.setSystemTime(new Date('2026-11-29T16:01:00Z').getTime());vi.advanceTimersByTime(60_000)
 await flush();assert.equal(calls,1,'the timer does not check in immediately after Beijing midnight')
 vi.setSystemTime(new Date('2026-11-30T00:58:00Z').getTime());vi.advanceTimersByTime(60_000)
 await flush();assert.equal(calls,1,'the timer still waits at 08:59 Beijing time')
 vi.setSystemTime(new Date('2026-11-30T00:59:00Z').getTime());vi.advanceTimersByTime(60_000)
 await flush();assert.equal(calls,2,'the timer checks in from 09:00 without a client request')
 await service.dispose()
 vi.setSystemTime(new Date('2026-12-01T01:00:00Z').getTime());vi.advanceTimersByTime(60_000)
 await flush();assert.equal(calls,2,'disposing the service removes its repeating timer')
})

test.for(['success','failure']as const)('a renewed session waits for an older pending check-in and then makes its own authenticated request: %s',async(oldOutcome,child)=>{
  let finishOld:((value:{status:'success';reward:number})=>void)|undefined
  let rejectOld:((error:Error)=>void)|undefined
  const cookies:string[]=[]
  const{store,service}=checkinSetup(child,account=>{
   cookies.push(account.session.cookie)
   if(account.session.cookie===session.cookie)return new Promise((resolve,reject)=>{finishOld=resolve;rejectOld=reject})
   return Promise.resolve({status:'success',reward:42})
  })
  const account=store.saveSession(session,{userId:'pending-renew-checkin'},'续期账号','browser')
  const old=service.dispatch('POST','/checkin',{id:account.id})
  const rejectedOld=assert.rejects(old,error=>{assert.equal((error as {code?:string}).code,'ACCOUNT_CHANGED');return true})
  await Promise.resolve();assert.ok(finishOld);assert.ok(rejectOld)
  store.saveSession({...session,cookie:'sessionid=renewed-pending-checkin',capturedAt:new Date(Date.now()+1000).toISOString()},{userId:'pending-renew-checkin'},undefined,'browser')
  const current=service.dispatch('POST','/checkin',{id:account.id})
  const currentOutcome=current.then(value=>({ok:true as const,value}),error=>({ok:false as const,error}))
  await Promise.resolve()
  assert.deepEqual(cookies,[session.cookie],'a replacement request waits for the previous account operation to finish')
  if(oldOutcome==='success')finishOld({status:'success',reward:999})
  else rejectOld(new Error('sensitive error from the replaced session'))
  await rejectedOld
  const result=await currentOutcome
  assert.equal(result.ok,true,'the renewed session must not inherit the old request error')
  assert.equal((result.value.checkin as {status:string;reward:number}).status,'success')
  assert.equal((result.value.checkin as {reward:number}).reward,42)
  assert.deepEqual(cookies,[session.cookie,'sessionid=renewed-pending-checkin'])
  assert.equal(store.publicAccounts()[0].checkin?.reward,42)
  assert.ok(!JSON.stringify(service.state()).includes('sensitive error'))
})


test('check-in reward failures and unconfirmed results expose stable safe public errors',()=>{
 for(const[code,message]of[
  ['CHECKIN_REWARD_FAILED','豆包已记录今日签到，但奖励发放失败，请在豆包官方页面查看。'],
  ['CHECKIN_UNCONFIRMED','豆包尚未确认签到及奖励结果，请在豆包官方页面检查后重试。'],
 ]){
  const result=publicError(Object.assign(new Error('private-test-cookie upstream details'),{code,status:502}))
  assert.deepEqual(result,{status:502,error:message,code})
  assert.ok(!JSON.stringify(result).includes('private-test-cookie'))
 }
 assert.deepEqual(publicError(Object.assign(new Error('private upstream 403 response'),{code:'AUTH',status:403})),{status:401,error:'豆包未接受当前登录会话，请重新登录并完成页面验证。',code:'SESSION_EXPIRED'})
})

test('check-in public diagnostics preserve fixed phases and safe numeric codes without upstream text',async t=>{
 for(const[phase,status,code,upstreamCode,expected]of[
  ['activity',400,'INVALID_REQUEST',undefined,/读取签到活动失败（HTTP 400）/],
  ['claim',200,'UPSTREAM_ERROR',710010202,/提交签到失败（HTTP 200，上游错误码 710010202）/],
  ['verification',503,'SERVER',undefined,/确认签到结果失败（HTTP 503）/],
  ['activity',200,'INVALID_RESPONSE',undefined,/读取签到活动失败（HTTP 200，响应格式不兼容）/],
  ['activity',undefined,'TRANSPORT',undefined,/读取签到活动失败（网络连接失败）/],
 ]as const){
  const error=new CheckinRequestError(new DoubaoError('private-test-cookie raw upstream URL ?sessionid=secret',code,502,upstreamCode),phase,status)
  const result=publicError(error)
  assert.equal(result.code,'CHECKIN_UPSTREAM_ERROR');assert.match(result.error,expected)
  assert.doesNotMatch(JSON.stringify(result),/private-test-cookie|sessionid|secret|raw upstream/)
 }
 const unknownCode=publicError(new CheckinRequestError(new DoubaoError('private upstream details','UPSTREAM_ERROR',502,123456789), 'activity',200))
 assert.doesNotMatch(unknownCode.error,/123456789|private upstream/)
 const{store,service}=checkinSetup(t,async()=>{throw new CheckinRequestError(new DoubaoError('private-test-cookie response text','INVALID_REQUEST',400),'claim',400)})
 const account=store.saveSession(session,{userId:'checkin-diagnostic'},'签到账号','browser')
 const result=await service.dispatch('POST','/checkin/all',{})as{failed:number;results:Array<{code:string;error:string}>}
 assert.equal(result.failed,1);assert.equal(result.results[0].code,'CHECKIN_UPSTREAM_ERROR')
 assert.match(result.results[0].error,/提交签到失败（HTTP 400）/)
 assert.equal(store.snapshot().checkins[account.id].message,result.results[0].error)
 assert.doesNotMatch(JSON.stringify(result),/private-test-cookie|response text/)
})

test.for(['remove','dispose']as const)('removing an account or disposing the service aborts its in-flight client check-in: %s',async(action,child)=>{
  let captured:AbortSignal|undefined
  const{store,service}=checkinSetup(child,(_account,signal)=>new Promise((_resolve,reject)=>{
   captured=signal
   signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true})
  }))
  const account=store.saveSession(session,{userId:`abort-checkin-${action}`},'取消签到','browser')
  const pending=service.dispatch('POST','/checkin',{id:account.id})
  const rejected=assert.rejects(pending,error=>{assert.equal((error as {code?:string}).code,action==='remove'?'ACCOUNT_CHANGED':'DISPOSED');return true})
  await Promise.resolve();assert.ok(captured,'the service passes an abort signal into the Doubao client');assert.equal(captured.aborted,false)
  if(action==='remove')await service.dispatch('POST','/accounts/remove',{id:account.id})
  else await service.dispose()
  assert.equal(captured.aborted,true,'ending the account operation cancels the actual upstream transport')
  await rejected
  assert.deepEqual(store.snapshot().checkins,{})
})

test('resolves a name-only project once and reuses the account-scoped cache', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-project-service-test-')); t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const store = new DockStore(dir)
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const service = new DockService({
    store, projectName: 'Alpha',
    createClient: () => ({ resolveProjectByName: async () => { calls++; await gate; return { projectId: 'p1', name: 'Alpha', conversationCount: 0 } } }) as unknown as DoubaoClient,
  })
  t.onTestFinished(() => service.dispose())
  store.saveSession({ ...session, cookie: 'sessionid=project-cache-test' }, { userId: 'project-user' }, '主账号', 'manual')
  const first = service.resolveProject(service.getAccount()!)
  const second = service.resolveProject(service.getAccount()!)
  release()
  assert.deepEqual(await first, { projectId: 'p1', projectName: 'Alpha' })
  assert.deepEqual(await second, { projectId: 'p1', projectName: 'Alpha' })
  assert.deepEqual(await service.resolveProject(service.getAccount()!), { projectId: 'p1', projectName: 'Alpha' })
  assert.equal(calls, 1)
})

test('a fixed project id wins over a configured project name without a project API call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-project-priority-test-')); t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const store = new DockStore(dir)
  let calls = 0
  const service = new DockService({
    store, projectId: '123', projectName: 'Alpha',
    createClient: () => ({ resolveProjectByName: async () => { calls++; throw new Error('must not run') } }) as unknown as DoubaoClient,
  })
  t.onTestFinished(() => service.dispose())
  store.saveSession(session, { userId: 'project-priority-user' }, '主账号', 'manual')
  assert.deepEqual(await service.resolveProject(service.getAccount()!), { projectId: '123', projectName: 'Alpha' })
  assert.equal(calls, 0)
})

test('a failed project-name lookup leaves the turn unbound instead of rejecting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-project-failure-test-')); t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const store = new DockStore(dir)
  const service = new DockService({
    store, projectName: 'Alpha',
    createClient: () => ({ resolveProjectByName: async () => { throw new Error('project service down') } }) as unknown as DoubaoClient,
  })
  t.onTestFinished(() => service.dispose())
  store.saveSession({ ...session, cookie: 'sessionid=project-failure-test' }, { userId: 'project-failure-user' }, '主账号', 'manual')
  assert.equal(await service.resolveProject(service.getAccount()!), undefined)
})
