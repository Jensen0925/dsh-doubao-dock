import assert from 'node:assert/strict'
import {test,type TestContext}from'vitest'
import{mkdtempSync,readFileSync,statSync,writeFileSync,rmSync}from'node:fs'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{DockStore}from'../src/store.js'
import{validateModels,validateSession}from'../src/validation.js'
import type{ActivityMetadata,DockState}from'../src/types.js'
function scratch(t:TestContext){const dir=mkdtempSync(join(tmpdir(),'doubao-store-test-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const session={cookie:'sessionid=test-only-not-a-real-session; sid_tt=test',userAgent:'Test Browser/1',query:{aid:'test',device_id:'test-device'},capturedAt:'2026-11-28T10:00:00Z'}
const model={id:'work-5',name:'工作模型',modelItemKey:'5',mode:'work',source:'manual',enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,tools:true,thinking:'auto'}
test('sessions persist atomically with owner-only permissions; public accounts never contain secrets',t=>{
 const dir=scratch(t),store=new DockStore(dir);const{id}=store.saveSession(session,{userId:'user-1',nickname:'测试'},'工作账号','browser')
 assert.equal(store.snapshot().activeAccountId,id);assert.equal(new DockStore(dir).account()?.session.cookie,session.cookie)
 assert.equal(statSync(store.file).mode&0o777,0o600)
 assert.ok(!JSON.stringify(store.publicAccounts()).includes('test-only-not-a-real-session'))
 assert.ok(!JSON.stringify(store.publicAccounts()).includes('Test Browser/1'))
 store.rename(id,'重命名');assert.equal(store.account()?.session.cookie,session.cookie)
})
test('relogging the same verified user updates the session without duplicating the account',t=>{
 const store=new DockStore(scratch(t)),first=store.saveSession(session,{userId:'u1'},'主账号','browser')
 const next=store.saveSession({...session,cookie:'sessionid=renewed-test-session'},{userId:'u1'},undefined,'browser')
 assert.equal(next.id,first.id);assert.equal(next.updated,true);assert.equal(store.snapshot().accounts.length,1);assert.equal(store.account()?.label,'主账号')
})
test('accounts saved by the retired desktop reader remain readable and manageable',t=>{
 const dir=scratch(t),store=new DockStore(dir),legacySession={...session,referer:'chrome://doubao-chat/'}
 const{id}=store.saveSession(legacySession,{userId:'legacy-local-user'},'已有客户端账号','local')
 const before=readFileSync(store.file,'utf8'),restored=new DockStore(dir)
 assert.equal(restored.account()?.id,id);assert.equal(restored.account()?.source,'local')
 assert.deepEqual(restored.account()?.session,legacySession)
 assert.equal(readFileSync(store.file,'utf8'),before)
 restored.rename(id,'保留的账号')
 assert.equal(restored.account()?.label,'保留的账号');assert.equal(restored.account()?.session.cookie,session.cookie)
 assert.ok(!JSON.stringify(restored.publicAccounts()).includes(session.cookie))
})
test('missing or malformed generation limits fall back without rewriting existing account data',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const {id}=store.saveSession(session,{userId:'timeout-legacy'},'已有账号','manual')
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 const defaults={firstResponseSeconds:180,idleSeconds:180,totalMinutes:30}
 for(const workTimeouts of [undefined,null,{...defaults,idleSeconds:'180'},{...defaults,extra:'private'}]){
  const source=JSON.stringify({...raw,workTimeouts})
  writeFileSync(store.file,source)
  const restored=new DockStore(dir)
  assert.deepEqual(restored.snapshot().workTimeouts,defaults)
  assert.equal(restored.account(id)?.session.cookie,session.cookie)
  assert.throws(()=>restored.mutate(d=>{d.workTimeouts.idleSeconds=0}),/超时/)
  assert.equal(readFileSync(store.file,'utf8'),source)
 }
})
test('generation limits preserve the exact 4 MB capacity of legacy account data',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const {workTimeouts,...legacy}=store.snapshot()
 const query=Object.fromEntries(Array.from({length:80},(_,i)=>['q'+i,'图'.repeat(2048)]))
 legacy.accounts=Array.from({length:8},(_,i)=>({
  id:'a'+i,label:'a'+i,source:'manual',createdAt:session.capturedAt,
  session:{...session,query,cookie:'sessionid='+'x'.repeat(5000)},
 }))
 legacy.activeAccountId=legacy.accounts[0].id
 const encode=()=>JSON.stringify(legacy,null,2)+'\n'
 legacy.accounts[0].session.cookie+='x'.repeat(4_000_000-Buffer.byteLength(encode()))
 const source=encode()
 assert.equal(Buffer.byteLength(source),4_000_000)
 writeFileSync(store.file,source)
 const restored=new DockStore(dir)
 assert.deepEqual(restored.snapshot('workTimeouts').workTimeouts,workTimeouts)
 const limits={firstResponseSeconds:3600,idleSeconds:3600,totalMinutes:240}
 restored.mutate(d=>{d.workTimeouts=limits})
 assert.throws(()=>restored.rename('a0','a0x'),/4 MB/)
 const reopened=new DockStore(dir)
 assert.deepEqual(reopened.snapshot('workTimeouts').workTimeouts,limits)
 assert.equal(reopened.account()?.label,'a0')
 assert.equal(reopened.account()?.session.cookie,legacy.accounts[0].session.cookie)
 legacy.accounts[0].label+='x'
 writeFileSync(store.file,encode())
 assert.throws(()=>new DockStore(dir),/配置无法读取/)
},15_000)
test('a rejected mutation leaves disk and memory untouched',t=>{
 const store=new DockStore(scratch(t));store.saveSession(session,{},'账号','manual');const before=readFileSync(store.file,'utf8')
 assert.throws(()=>store.mutate(d=>{d.accounts=[];throw Error('rollback')}))
 assert.equal(readFileSync(store.file,'utf8'),before);assert.equal(store.snapshot().accounts.length,1)
})
test('committed state is isolated from retained mutation drafts, return values and caller-owned objects',t=>{
 const directory=scratch(t),store=new DockStore(directory)
 const{id}=store.saveSession(session,{userId:'mutation-isolation'},'原账号','manual')
 const quota={available:42,windows:[{name:'测试积分',remaining:42}],updatedAt:'2026-12-07T00:00:00.000Z'}
 let retained:DockState|undefined
 const returned=store.mutate(draft=>{retained=draft;draft.quota[id]=quota;return draft.accounts[0]})
 const committed=store.snapshot(),disk=readFileSync(store.file,'utf8')
 retained!.accounts.length=0
 returned.label='绕过持久化的改名'
 quota.available=0;quota.windows[0].remaining=0
 assert.deepEqual(store.snapshot(),committed)
 assert.equal(readFileSync(store.file,'utf8'),disk)
 assert.deepEqual(new DockStore(directory).snapshot(),committed)
})
test('invalid or future-version config is never silently overwritten',t=>{
 const dir=scratch(t),file=join(dir,'state.json');writeFileSync(file,'{"version":999}')
 assert.throws(()=>new DockStore(dir),/保护原数据/);assert.equal(readFileSync(file,'utf8'),'{"version":999}')
})
test('session validation rejects header injection and foreign referers',()=>{
 assert.throws(()=>validateSession({...session,cookie:'sessionid=test\r\nx-evil:true'}))
 assert.throws(()=>validateSession({...session,referer:'https://evil.example/'}))
 assert.throws(()=>validateSession({...session,userAgent:''}))
})
test('work models retain string keys and enforce conservative byte-budget metadata',()=>{
 assert.equal(validateModels([model])[0].modelItemKey,'5')
 assert.equal(validateModels([{...model,modelItemKey:'seed-lite-7b'}])[0].modelItemKey,'seed-lite-7b')
 for(const models of [[model,model],[{...model,maxTokens:65536}],[{...model,contextWindow:32768}],[{...model,id:'image-gen',images:true}],[{...model,mode:'ark'}]])assert.throws(()=>validateModels(models))
})

test('per-model image input configuration survives validation and a store reload',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 store.mutate(d=>{d.models=validateModels([{...model,images:true},{...model,id:'text-only',modelItemKey:'text-only',images:false}])})
 assert.deepEqual(new DockStore(dir).snapshot().models.map(row=>row.images),[true,false])
 assert.throws(()=>validateModels([{...model,images:'true'}]),/布尔值/)
})

test('large context budgets validate and persist across store reloads',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const configured=validateModels([{...model,contextWindow:512000}])
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].contextWindow,512000)
 assert.equal(validateModels([{...model,contextWindow:1_000_000}])[0].contextWindow,1_000_000)
 assert.throws(()=>validateModels([{...model,contextWindow:1_000_001}]))
})

test('upstream campaign labels survive model validation, save and reload',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const configured=validateModels([{...model,badge:'新上线 · 限时优惠 0.01x'}])
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].badge,'新上线 · 限时优惠 0.01x')
})

test('saved reasoning defaults persist and must match a known client effort',t=>{
 const reasoningLevels=[{id:'3',name:'低',level:3},{id:'8',name:'中',level:8},{id:'5',name:'高',level:5}]
 const configured=validateModels([{...model,reasoningLevels,defaultReasoningEffort:'8'}])
 const dir=scratch(t),store=new DockStore(dir)
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].defaultReasoningEffort,'8')
 assert.throws(()=>validateModels([{...model,reasoningLevels,defaultReasoningEffort:'unknown'}]),/模型目录提供的档位/)
 assert.throws(()=>validateModels([{...model,defaultReasoningEffort:'8'}]),/模型目录提供的档位/)
})

test('legacy version-2 states load with automatic check-in disabled and no check-in history',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'legacy-checkin'},'旧配置','browser')
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 delete raw.autoCheckin;delete raw.checkins;delete raw.checkinChecks
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.equal(restored.account()?.id,account.id);assert.equal(restored.snapshot().autoCheckin,false)
 assert.deepEqual(restored.snapshot().checkins,{})
 assert.deepEqual(restored.snapshot().checkinChecks,{})
 assert.equal(readFileSync(store.file,'utf8'),JSON.stringify(raw),'loading a legacy state should not rewrite it')
})

test('automatic check-in preferences and validated account results survive a restart',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const first=store.saveSession(session,{userId:'persist-checkin-a'},'已签到','browser')
 const second=store.saveSession({...session,cookie:'sessionid=persist-checkin-b'},{userId:'persist-checkin-b'},'暂无活动','browser')
 const success={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success' as const,reward:20}
 const unavailable={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'unavailable' as const}
 store.mutate(d=>{d.autoCheckin=true;d.checkins[first.id]=success;d.checkins[second.id]=unavailable})
 store.activity('checkin.manual','success')
 const restored=new DockStore(dir)
 assert.equal(restored.snapshot().autoCheckin,true)
 assert.deepEqual(restored.snapshot().checkins[first.id],success);assert.deepEqual(restored.snapshot().checkins[second.id],unavailable)
 assert.equal(restored.publicAccounts().find(a=>a.id===first.id)?.checkin?.reward,20)
 assert.equal(restored.snapshot().activities[0].action,'checkin.manual')
 const publicData=JSON.stringify(restored.publicAccounts())
 assert.ok(!publicData.includes(session.cookie));assert.ok(!publicData.includes(session.userAgent))
})

test('invalid and orphaned persisted check-in results are ignored without losing saved accounts',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const accounts=Array.from({length:4},(_,i)=>store.saveSession({...session,cookie:`sessionid=validate-checkin-${i}`},{userId:`validate-checkin-${i}`},`账号 ${i}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.autoCheckin='true'
 raw.checkins={
  [accounts[0].id]:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'already'},
  [accounts[1].id]:{date:'not-a-day',checkedAt:'2026-11-29T01:00:00.000Z',status:'success'},
  [accounts[2].id]:{date:'2026-11-29',checkedAt:'not-a-time',status:'success'},
  [accounts[3].id]:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'invented-status'},
  orphan:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success'},
 }
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.equal(restored.snapshot().accounts.length,4);assert.equal(restored.snapshot().autoCheckin,false)
 assert.deepEqual(Object.keys(restored.snapshot().checkins),[accounts[0].id])
 assert.equal(restored.publicAccounts()[0].checkin?.status,'already')
})

test('renewing credentials for the same user preserves an already completed daily check-in',t=>{
 const store=new DockStore(scratch(t)),account=store.saveSession(session,{userId:'renew-checkin'},'主账号','browser')
 const completed={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success' as const,reward:20}
 store.mutate(d=>{d.checkins[account.id]=completed})
 const renewed=store.saveSession({...session,cookie:'sessionid=renewed-with-checkin',capturedAt:'2026-11-29T02:00:00.000Z'},{userId:'renew-checkin'},undefined,'browser')
 assert.equal(renewed.id,account.id);assert.deepEqual(store.snapshot().checkins[account.id],completed)
})

test('persisted automatic failure attempts and stop codes survive a restart',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'retry-state-checkin'},'失败状态','browser')
 const failed={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'error' as const,message:'请重新登录。',attempts:3,code:'SESSION_EXPIRED'}
 store.mutate(d=>{d.autoCheckin=true;d.checkins[account.id]=failed})
 assert.deepEqual(new DockStore(dir).snapshot().checkins[account.id],failed,'a restart must not reset the retry budget or a credential stop')
 store.saveSession({...session,cookie:'sessionid=retry-with-new-session',capturedAt:'2026-11-29T02:00:00.000Z'},{userId:'retry-state-checkin'},undefined,'browser')
 assert.equal(store.snapshot().checkins[account.id],undefined,'renewed credentials allow a fresh attempt')
})

test('daily status observations persist separately from reward attempts and are cleared when credentials renew',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'daily-observation'},'查询账号','browser')
 const observation={date:'2026-12-03',checkedAt:'2026-12-03T09:00:00+08:00',status:'pending' as const,message:'今日未签到。'}
 const claim={date:'2026-12-03',checkedAt:'2026-12-03T00:59:00.000Z',status:'error' as const,code:'CHECKIN_UNCONFIRMED',attempts:2}
 store.mutate(d=>{d.checkinChecks[account.id]=observation;d.checkins[account.id]=claim})
 const restored=new DockStore(dir),expected={...observation,checkedAt:'2026-12-03T01:00:00.000Z'}
 assert.deepEqual(restored.snapshot().checkinChecks[account.id],expected)
 assert.deepEqual(restored.publicAccounts()[0].checkinCheck,expected)
 assert.deepEqual(restored.snapshot().checkins[account.id],claim)
 assert.doesNotMatch(JSON.stringify(restored.publicAccounts()),/test-only-not-a-real-session|Test Browser/)
 restored.saveSession({...session,cookie:'sessionid=renewed-daily-observation'},{userId:'daily-observation'},undefined,'browser')
 assert.equal(restored.snapshot().checkinChecks[account.id],undefined,'a renewed session must get a fresh official observation')
})

test('invalid and orphaned daily status observations are ignored and optional metadata is sanitized',t=>{
 const dir=scratch(t),store=new DockStore(dir),checkedAt='2026-12-03T01:00:00.000Z'
 const accounts=Array.from({length:7},(_,index)=>store.saveSession({...session,cookie:`sessionid=observation-${index}`},{userId:`observation-${index}`},`账号 ${index}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.checkinChecks={
  [accounts[0].id]:{date:'2026-12-03',checkedAt,status:'pending',message:'今日未签到。'},
  [accounts[1].id]:{date:'2026-12-03',checkedAt,status:'error',code:'CHECKIN_UPSTREAM_ERROR',message:'查询失败。',session:{cookie:session.cookie},attempts:3,reward:200},
  [accounts[2].id]:{date:'2026-02-30',checkedAt,status:'pending'},
  [accounts[3].id]:{date:'2026-12-03',checkedAt:'invalid',status:'already'},
  [accounts[4].id]:{date:'2026-12-03',checkedAt,status:'success'},
  [accounts[5].id]:null,
  [accounts[6].id]:{date:'2026-12-03',checkedAt,status:'unavailable',code:'not a safe code',message:'x'.repeat(501)},
  orphan:{date:'2026-12-03',checkedAt,status:'already'},
 }
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.deepEqual(Object.keys(restored.snapshot().checkinChecks),[accounts[0].id,accounts[1].id,accounts[6].id])
 assert.deepEqual(restored.publicAccounts()[1].checkinCheck,{date:'2026-12-03',checkedAt,status:'error',code:'CHECKIN_UPSTREAM_ERROR',message:'查询失败。'})
 assert.deepEqual(restored.publicAccounts()[6].checkinCheck,{date:'2026-12-03',checkedAt,status:'unavailable'})
})

test('validated login health survives a restart without exposing saved session credentials',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const states=['available','credentials','rate_limited','network','error','unknown']as const
 const accounts=states.map((state,index)=>store.saveSession({...session,cookie:`sessionid=health-secret-${index}`},{userId:`health-user-${index}`},state,'browser'))
 store.mutate(d=>{for(const[index,state]of states.entries())d.health[accounts[index].id]={state,checkedAt:'2026-11-29T09:00:00+08:00',latencyMs:index/2,message:`检查结果 ${index}`}})
 const restored=new DockStore(dir)
 for(const[index,state]of states.entries()){
  const expected={state,checkedAt:'2026-11-29T01:00:00.000Z',latencyMs:index/2,message:`检查结果 ${index}`}
  assert.deepEqual(restored.snapshot().health[accounts[index].id],expected)
  assert.deepEqual(restored.publicAccounts()[index].health,expected)
 }
 const publicData=JSON.stringify(restored.publicAccounts())
 assert.ok(!publicData.includes('health-secret-'));assert.ok(!publicData.includes(session.userAgent))
})

test('invalid and orphaned login health is ignored and optional health fields are sanitized',t=>{
 const dir=scratch(t),store=new DockStore(dir),checkedAt='2026-11-29T01:00:00.000Z'
 const accounts=Array.from({length:8},(_,index)=>store.saveSession({...session,cookie:`sessionid=invalid-health-${index}`},{userId:`invalid-health-${index}`},`账号 ${index}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.health={
  [accounts[0].id]:{state:'available',checkedAt,latencyMs:8,message:'登录有效'},
  [accounts[1].id]:{state:'invented-status',checkedAt},
  [accounts[2].id]:{state:'available'},
  [accounts[3].id]:{state:'available',checkedAt:'not-a-time'},
  [accounts[4].id]:[],
  [accounts[5].id]:null,
  [accounts[6].id]:{state:'available',checkedAt:123},
  [accounts[7].id]:{state:'network',checkedAt,latencyMs:-1,message:'x'.repeat(501),session:{cookie:session.cookie}},
  orphan:{state:'available',checkedAt},
 }
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.equal(restored.snapshot().accounts.length,8)
 assert.deepEqual(Object.keys(restored.snapshot().health),[accounts[0].id,accounts[7].id])
 assert.deepEqual(restored.snapshot().health[accounts[0].id],{state:'available',checkedAt,latencyMs:8,message:'登录有效'})
 assert.deepEqual(restored.snapshot().health[accounts[7].id],{state:'network',checkedAt})
 assert.ok(!JSON.stringify(restored.publicAccounts()).includes(session.cookie))
 for(const invalid of [null,[],'invalid']){
  raw.health=invalid;writeFileSync(store.file,JSON.stringify(raw))
  assert.deepEqual(new DockStore(dir).snapshot().health,{})
 }
})

test('quota caches restore real amounts, percentages and unknown balances without exposing extra fields',t=>{
 const dir=scratch(t),store=new DockStore(dir),updatedAt='2026-12-03T09:00:00+08:00'
 const accounts=Array.from({length:3},(_,index)=>store.saveSession({...session,cookie:`sessionid=quota-cache-${index}`},{userId:`quota-cache-${index}`},`账号 ${index}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.quota={
  [accounts[0].id]:{planName:'标准套餐',available:0,expiringSoon:30.22,updatedAt,windows:[{name:'套餐积分',total:100.5,used:100.5,remaining:0,unit:'积分',resetAt:'2026-12-04T09:00:00+08:00',cookie:session.cookie}],session,query:session.query},
  [accounts[1].id]:{updatedAt,windows:[{name:'5 小时额度',total:100,used:25,remaining:75,unit:'%'}]},
  [accounts[2].id]:{updatedAt,windows:[{name:'尚未返回数值'}]},
 }
 const before=JSON.stringify(raw);writeFileSync(store.file,before)
 const restored=new DockStore(dir),quotas=restored.snapshot().quota
 assert.deepEqual(quotas[accounts[0].id],{planName:'标准套餐',available:0,expiringSoon:30.22,updatedAt:'2026-12-03T01:00:00.000Z',windows:[{name:'套餐积分',total:100.5,used:100.5,remaining:0,unit:'积分',resetAt:'2026-12-04T01:00:00.000Z'}]})
 assert.deepEqual(quotas[accounts[1].id],{updatedAt:'2026-12-03T01:00:00.000Z',windows:[{name:'5 小时额度',total:100,used:25,remaining:75,unit:'%'}]})
 assert.deepEqual(quotas[accounts[2].id],{updatedAt:'2026-12-03T01:00:00.000Z',windows:[{name:'尚未返回数值'}]},'unknown balances must not become zero or be derived from percentage windows')
 assert.deepEqual(restored.publicAccounts().map(account=>account.quota),accounts.map(account=>quotas[account.id]))
 assert.equal(readFileSync(store.file,'utf8'),before,'loading a quota cache must not rewrite the existing configuration')
 const publicData=JSON.stringify(restored.publicAccounts())
 assert.ok(!publicData.includes(session.cookie));assert.ok(!publicData.includes(session.userAgent));assert.ok(!publicData.includes('device_id'))
})

test('invalid and orphaned quota caches are isolated and optional fields use a bounded allowlist',t=>{
 const store=new DockStore(scratch(t)),updatedAt='2026-12-03T01:00:00.000Z'
 const accounts=Array.from({length:9},(_,index)=>store.saveSession({...session,cookie:`sessionid=invalid-quota-${index}`},{userId:`invalid-quota-${index}`},`账号 ${index}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.quota={
  [accounts[0].id]:null,
  [accounts[1].id]:[],
  [accounts[2].id]:{windows:[]},
  [accounts[3].id]:{updatedAt:'not-a-date',windows:[]},
  [accounts[4].id]:{updatedAt:123,windows:[]},
  [accounts[5].id]:{updatedAt,windows:{}},
  [accounts[6].id]:{updatedAt,windows:[]},
  [accounts[7].id]:{updatedAt,available:-1,expiringSoon:'20',planName:'x'.repeat(201),session,windows:[null,[],{}, {name:123},{name:'unsafe\nname'},{name:'x'.repeat(201)},{name:'合法窗口',remaining:-1,total:'100',used:null,unit:'x'.repeat(41),resetAt:'not-a-date',cookie:session.cookie},{name:'百分比',remaining:0,total:100,used:100,unit:'%',resetAt:123}]},
  [accounts[8].id]:{updatedAt,available:null,expiringSoon:-1,planName:'unsafe\u007fplan',windows:Array.from({length:205},(_,index)=>({name:'窗口 '+index}))},
  orphan:{updatedAt,available:999,windows:[]},
 }
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(store.directory),quotas=restored.snapshot().quota
 assert.equal(restored.snapshot().accounts.length,accounts.length)
 assert.deepEqual(Object.keys(quotas),accounts.slice(6).map(account=>account.id))
 assert.deepEqual(quotas[accounts[6].id],{updatedAt,windows:[]})
 assert.deepEqual(quotas[accounts[7].id],{updatedAt,windows:[{name:'合法窗口'},{name:'百分比',remaining:0,total:100,used:100,unit:'%'}]})
 assert.deepEqual(quotas[accounts[8].id],{updatedAt,windows:Array.from({length:200},(_,index)=>({name:'窗口 '+index}))})
 for(const invalid of [null,[],'invalid']){
  raw.quota=invalid;writeFileSync(store.file,JSON.stringify(raw))
  assert.deepEqual(new DockStore(store.directory).snapshot().quota,{})
 }
})

test.for(['renew','import']as const)('replacing credentials by %s clears restored login health', (operation,t)=>{
 const dir=scratch(t),store=new DockStore(dir),account=store.saveSession(session,{userId:'health-renewal'},'主账号','browser')
 store.mutate(d=>{d.health[account.id]={state:'available',checkedAt:'2026-11-29T01:00:00.000Z'};d.quota[account.id]={available:42,windows:[],updatedAt:'2026-11-29T01:00:00.000Z'}})
 const restored=new DockStore(dir)
 assert.ok(restored.snapshot().health[account.id])
 assert.ok(restored.snapshot().quota[account.id])
 const renewed={...session,cookie:'sessionid=health-renewed-session',capturedAt:'2026-11-29T02:00:00.000Z'}
 if(operation==='renew')restored.saveSession(renewed,{userId:'health-renewal'},undefined,'browser')
 else restored.importAccounts([{label:'主账号',session:renewed,identity:{userId:'health-renewal'}}])
 assert.equal(restored.snapshot().health[account.id],undefined)
 assert.equal(new DockStore(dir).snapshot().health[account.id],undefined)
 assert.equal(restored.snapshot().quota[account.id],undefined)
 assert.equal(new DockStore(dir).snapshot().quota[account.id],undefined)
 assert.equal(restored.account()?.session.cookie,renewed.cookie)
})

test('structured activity snapshots and confirmed batch rewards survive renames, removal and restart',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const first=store.saveSession(session,{userId:'activity-first'},'开发账号','browser')
 const second=store.saveSession({...session,cookie:'sessionid=activity-second'},{userId:'activity-second'},'备用账号','browser')
 const batch:ActivityMetadata={category:'checkin',title:'自动签到',detail:'新增领取 1 个，失败 1 个。',outcome:'partial',source:'auto',reward:20,items:[
  {id:'claimed',accountId:first.id,accountLabel:'开发账号',outcome:'success',detail:'已确认新增领取。',reward:20},
  {id:'failed',accountId:second.id,accountLabel:'备用账号',outcome:'error',detail:'登录已过期。',errorCode:'SESSION_EXPIRED',suggestion:'重新登录后检查签到状态。'},
 ]}
 store.activity('checkin.auto','error',batch)
 store.activity('models.test','success',{category:'model',title:'测试工作模型',detail:'测试通过。',outcome:'success',source:'manual',accountId:first.id,accountLabel:'开发账号',modelName:'工作模型',durationMs:820.5,followup:'model'})
 store.activity('account.autoswitch','success',{category:'account',outcome:'success',source:'auto',accountId:second.id,accountLabel:'备用账号',fromId:first.id,toId:second.id,fromLabel:'开发账号',toLabel:'备用账号',switchReason:'账号额度不足',requestResult:'未记录后续请求结果。'})
 const expected=store.snapshot().activities
 batch.detail='调用方后来修改了文案';batch.items![0].detail='调用方后来修改了子项';batch.items!.push({outcome:'already',reward:999})
 assert.deepEqual(store.snapshot().activities,expected,'stored metadata must not retain the caller’s mutable objects')
 store.rename(first.id,'新名称')
 store.mutate(d=>{d.accounts=[];d.activeAccountId=null})
 const restored=new DockStore(dir)
 assert.deepEqual(restored.snapshot().activities,expected)
 assert.equal(restored.snapshot().activities[0].fromLabel,'开发账号')
 assert.equal(restored.snapshot().activities[1].accountLabel,'开发账号')
 assert.equal(restored.snapshot().activities[2].items?.[0].reward,20)
})

test('legacy activities load alongside sanitized metadata and damaged entries are isolated',t=>{
 const store=new DockStore(scratch(t));store.saveSession(session,{userId:'activity-legacy'},'保留账号','browser')
 const raw=JSON.parse(readFileSync(store.file,'utf8')),time='2026-12-03T01:00:00.000Z'
 raw.activities=[
  {id:'legacy-success',time,action:'models.save',status:'success'},
  null,[],{time,action:'models.save',status:'success'},
  {id:'invalid-action',time,action:'conversation.content',status:'success'},
  {id:'invalid-status',time,action:'models.save',status:'pending'},
  {id:'invalid-time',time:'not-a-time',action:'models.save',status:'success'},
  {id:'bad-optionals',time:'2026-12-03T09:00:00+08:00',action:'quota.refresh',status:'error',detail:'网络检查失败。',accountLabel:42,durationMs:-1,session:{cookie:session.cookie}},
 ]
 const before=JSON.stringify(raw);writeFileSync(store.file,before)
 const restored=new DockStore(store.directory)
 assert.equal(restored.snapshot().accounts.length,1)
 assert.deepEqual(restored.snapshot().activities,[
  {id:'legacy-success',time,action:'models.save',status:'success'},
  {id:'bad-optionals',time,action:'quota.refresh',status:'error',detail:'网络检查失败。'},
 ])
 assert.equal(readFileSync(store.file,'utf8'),before,'loading must not rewrite the existing configuration')
})

test('activity writes use an allowlist and cannot override identity or serialize secret objects',t=>{
 const store=new DockStore(scratch(t)),secret:Record<string,unknown>={cookie:session.cookie,userAgent:session.userAgent,query:session.query}
 secret.circular=secret
 const metadata={id:'forged-id',time:'forged-time',action:'conversation.prompt',status:'error',category:'model',outcome:'success',accountLabel:'测试账号',session:secret,query:session.query,request:{content:'private conversation'},deviceId:'private-device',items:[{id:'only-safe-fields',outcome:'success',reward:20,session:secret,cookie:session.cookie,query:session.query}]}
 Object.defineProperty(metadata,'cookie',{enumerable:true,get(){throw Error('secret property must not be read')}})
 store.activity('models.save','success',metadata as unknown as ActivityMetadata)
 const activity=store.snapshot().activities[0]
 assert.notEqual(activity.id,'forged-id');assert.notEqual(activity.time,'forged-time')
 assert.equal(activity.action,'models.save');assert.equal(activity.status,'success')
 const expected={...activity,items:[{id:'only-safe-fields',outcome:'success',reward:20}]}
 assert.deepEqual(activity,expected)
 assert.deepEqual(Object.keys(activity).sort(),['id','time','action','status','category','outcome','accountLabel','items'].sort())
 const persisted=JSON.parse(readFileSync(store.file,'utf8')).activities
 assert.deepEqual(persisted,[activity]);assert.deepEqual(new DockStore(store.directory).snapshot().activities,[activity])
 const exposed=JSON.stringify(persisted)
 for(const privateValue of [session.cookie,session.userAgent,'private conversation','private-device','device_id','query','cookie'])assert.ok(!exposed.includes(privateValue))
})

test('invalid optional activity fields and unsafe text are dropped consistently on write and reload',t=>{
 const store=new DockStore(scratch(t))
 store.activity('quota.refresh','error',{
  category:'unknown',outcome:'unknown',source:'background',followup:'account',title:'x'.repeat(161),detail:'unsafe\nline',
  accountId:'bad\u007fid',accountLabel:'  正常名称  ',modelName:'x'.repeat(101),durationMs:Infinity,reward:NaN,repeatCount:1.5,
  errorCode:'bad code',suggestion:'unsafe\u0085suggestion',fromId:[],toId:{cookie:session.cookie},fromLabel:'x'.repeat(81),toLabel:'\t',switchReason:'x'.repeat(301),requestResult:secretResult(),
  items:[null,[],{}, {outcome:'pending'},{outcome:'error',accountId:'bad\ridentity',accountLabel:'失败账号',errorCode:'BAD\nCODE',detail:{cookie:session.cookie},reward:20},{outcome:'already',accountLabel:'已签到',reward:20},{outcome:'unavailable',reward:0},{outcome:'success',accountLabel:'  正常子项  ',detail:'  领取已确认  ',reward:-1}],
 }as unknown as ActivityMetadata)
 const activity=store.snapshot().activities[0]
 assert.deepEqual(activity,{id:activity.id,time:activity.time,action:'quota.refresh',status:'error',accountLabel:'正常名称',items:[{outcome:'error',accountLabel:'失败账号'},{outcome:'already',accountLabel:'已签到'},{outcome:'unavailable'},{outcome:'success',accountLabel:'正常子项',detail:'领取已确认'}]})
 assert.deepEqual(new DockStore(store.directory).snapshot().activities,[activity])
 function secretResult(){return{session:session.cookie}}
})

test('activity numeric bounds preserve explicit zero and reject invalid repeat counts',t=>{
 const store=new DockStore(scratch(t))
 store.activity('models.test','success',{durationMs:0,reward:0,repeatCount:1,items:[{outcome:'success',reward:0}]})
 const zero=store.snapshot().activities[0]
 assert.equal(zero.durationMs,0);assert.equal(zero.reward,0);assert.equal(zero.repeatCount,1);assert.equal(zero.items?.[0].reward,0)
 for(const invalid of [-1,0,1.5,Infinity,NaN,Number.MAX_SAFE_INTEGER+1]){
  store.activity('models.test','error',{durationMs:invalid<0?invalid:Infinity,reward:NaN,repeatCount:invalid})
  assert.equal(store.snapshot().activities[0].repeatCount,undefined)
  assert.equal(store.snapshot().activities[0].durationMs,undefined)
  assert.equal(store.snapshot().activities[0].reward,undefined)
 }
 assert.deepEqual(new DockStore(store.directory).snapshot().activities,store.snapshot().activities)
})

test('activity logs remain newest-first, bounded to 200 records and 50 batch items',t=>{
 const store=new DockStore(scratch(t)),history=Array.from({length:220},(_,index)=>({id:'history-'+index,time:'2026-12-03T01:00:00.000Z',action:'models.save',status:'success' as const}))
 store.mutate(d=>{d.activities=history})
 store.activity('checkin.manual','success',{category:'checkin',items:Array.from({length:55},(_,index)=>({id:'item-'+index,outcome:'success' as const,reward:index}))})
 const activities=store.snapshot().activities
 assert.equal(activities.length,200);assert.equal(activities[0].action,'checkin.manual')
 assert.equal(activities[1].id,'history-0');assert.equal(activities[199].id,'history-198')
 assert.equal(activities[0].items?.length,50);assert.equal(activities[0].items?.[49].id,'item-49')
 const raw=JSON.parse(readFileSync(store.file,'utf8'));raw.activities.push(...history);writeFileSync(store.file,JSON.stringify(raw))
 assert.deepEqual(new DockStore(store.directory).snapshot().activities,activities)
})

test('large 50-account activity batches stay within their byte budget and never block account renames',t=>{
 const store=new DockStore(scratch(t)),budget=1024*1024
 const accounts=Array.from({length:50},(_,index)=>store.saveSession({...session,cookie:'sessionid=activity-budget-'+index},{userId:'activity-budget-'+index},'预算账号 '+index,'browser'))
 const sessions=store.snapshot().accounts.map(account=>account.session)
 const items=accounts.map((account,index)=>({accountId:account.id,accountLabel:'预算账号 '+index,outcome:'error' as const,errorCode:'SESSION_EXPIRED',detail:'错'.repeat(500),suggestion:'查'.repeat(500)}))
 for(let index=0;index<30;index++)assert.doesNotThrow(()=>store.activity('checkin.auto','error',{category:'checkin',source:'auto',outcome:'error',title:'签到批次 '+index,items}))
 const activities=store.snapshot().activities
 const logBytes=(records:unknown)=>Buffer.byteLength(JSON.stringify({activities:records},null,2)+'\n','utf8')
 assert.ok(activities.length>0&&activities.length<30)
 assert.ok(logBytes(activities)<=budget,'the budget must include pretty-printed UTF-8 and indentation')
 assert.ok(logBytes(Array.from({length:30},()=>activities[0]))>4_000_000,'without pruning this fixture would exceed the whole configuration limit')
 assert.deepEqual(activities.map(activity=>activity.title),Array.from({length:activities.length},(_,index)=>'签到批次 '+(29-index)))
 assert.doesNotThrow(()=>store.rename(accounts[0].id,'正常改名'))
 let restored=new DockStore(store.directory)
 assert.equal(restored.account(accounts[0].id)?.label,'正常改名')
 assert.equal(restored.snapshot().accounts.length,50)
 assert.deepEqual(restored.snapshot().accounts.map(account=>account.session),sessions)
 assert.deepEqual(restored.snapshot().activities,activities)
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.activities=Array.from({length:12},(_,index)=>({...activities[0],id:'legacy-large-'+index,title:'旧签到批次 '+index}))
 const legacy=JSON.stringify(raw,null,2)+'\n'
 assert.ok(Buffer.byteLength(legacy,'utf8')>budget&&Buffer.byteLength(legacy,'utf8')<4_000_000)
 writeFileSync(store.file,legacy)
 restored=new DockStore(store.directory)
 const trimmed=restored.snapshot().activities
 assert.ok(trimmed.length>0&&trimmed.length<12)
 assert.ok(logBytes(trimmed)<=budget)
 assert.deepEqual(trimmed.map(activity=>activity.id),Array.from({length:trimmed.length},(_,index)=>'legacy-large-'+index))
 assert.doesNotThrow(()=>restored.rename(accounts[0].id,'再次正常改名'))
 const restarted=new DockStore(store.directory)
 assert.equal(restarted.account(accounts[0].id)?.label,'再次正常改名')
 assert.deepEqual(restarted.snapshot().accounts.map(account=>account.session),sessions)
 assert.deepEqual(restarted.snapshot().activities,trimmed)
},15_000)

test('unsupported activity identities and malformed metadata cannot corrupt stored logs',t=>{
 const store=new DockStore(scratch(t))
 store.activity('models.save','success')
 const before=readFileSync(store.file,'utf8')
 for(const action of ['conversation.prompt','models.save\nprivate','models.'+'x'.repeat(81)])store.activity(action,'success')
 store.activity('models.save','pending' as 'success')
 assert.equal(readFileSync(store.file,'utf8'),before)
 for(const metadata of [null,[],'invalid'])store.activity('models.save','success',metadata as unknown as ActivityMetadata)
 assert.equal(store.snapshot().activities.length,4)
 for(const activity of store.snapshot().activities)assert.deepEqual(Object.keys(activity).sort(),['id','time','action','status'].sort())
 assert.deepEqual(new DockStore(store.directory).snapshot().activities,store.snapshot().activities)
})

test.for((['login','import'] as const).flatMap(entry=>(['CHECKIN_UNCONFIRMED','CHECKIN_REWARD_FAILED','TIMEOUT'] as const).map(code=>({entry,code}))))('same-user $entry keeps $code claim facts and retry budget across credential renewal',({entry,code},t)=>{
 const dir=scratch(t),store=new DockStore(dir),{id}=store.saveSession(session,{userId:'stable-claim-user'},'Existing','browser')
 const claim={date:'2026-12-07',checkedAt:'2026-12-07T01:00:00.000Z',status:'error' as const,code,attempts:3}
 store.mutate(d=>{d.autoCheckin=true;d.checkins[id]=claim;d.checkinChecks[id]={date:claim.date,checkedAt:claim.checkedAt,status:'pending'}})
 const renewed={...session,cookie:'sessionid=renewed-claim-session'}
 if(entry==='login')assert.equal(store.saveSession(renewed,{userId:'stable-claim-user'},undefined,'browser').id,id)
 else assert.equal(store.importAccounts([{label:'Imported',session:renewed,identity:{userId:'stable-claim-user'}}]).updated,1)
 assert.deepEqual(store.snapshot().checkins[id],claim)
 assert.deepEqual(new DockStore(dir).snapshot().checkins[id],claim)
 assert.equal(store.snapshot().checkinChecks[id],undefined,'credential-bound observations still need refreshing')
 assert.equal(store.snapshot().autoCheckin,true)
})

test.for(['login','import'] as const)('same-user %s clears only a pre-submit credential failure so login recovery stays usable',(entry,t)=>{
 const store=new DockStore(scratch(t)),{id}=store.saveSession(session,{userId:'pre-submit-user'},'Existing','browser')
 store.mutate(d=>{d.checkins[id]={date:'2026-12-07',checkedAt:'2026-12-07T01:00:00.000Z',status:'error',code:'SESSION_EXPIRED',attempts:1}})
 const renewed={...session,cookie:'sessionid=recovered-credential-session'}
 if(entry==='login')store.saveSession(renewed,{userId:'pre-submit-user'},undefined,'browser')
 else store.importAccounts([{label:'Imported',session:renewed,identity:{userId:'pre-submit-user'}}])
 assert.equal(store.snapshot().checkins[id],undefined)
})

test('bulk mutations cannot save a model catalog that fails on the next startup', t => {
 const store=new DockStore(scratch(t))
 store.mutate(d=>{d.models=validateModels([model])})
 const before=store.snapshot()
 assert.throws(()=>store.mutate(d=>{d.models.push(d.models[0])}),/重复/)
 assert.throws(()=>store.mutate(d=>{d.models[0].maxTokens=0}),/输出上限/)
 assert.throws(()=>store.mutate(d=>{d.models.length=2}))
 assert.deepEqual(store.snapshot(),before)
 assert.deepEqual(new DockStore(store.directory).snapshot(),before)
})

test('bulk account edits reject duplicate ids and excess rows before publishing the draft', t => {
 const store=new DockStore(scratch(t))
 store.saveSession(session,{userId:'test-user'},'账号','manual')
 const before=store.snapshot()
 assert.throws(()=>store.mutate(d=>{d.accounts.push(d.accounts[0])}),/重复/)
 assert.throws(()=>store.mutate(d=>{d.accounts=Array.from({length:51},(_,i)=>({...d.accounts[0],id:String(i)}))}),/50/)
 assert.deepEqual(store.snapshot(),before)
 assert.deepEqual(new DockStore(store.directory).snapshot(),before)
})

test('bulk edits reject invalid sessions without moving a usable account into recovery', t => {
 const store=new DockStore(scratch(t))
 store.saveSession(session,{userId:'test-user'},'账号','manual')
 const before=store.snapshot(),file=readFileSync(store.file)
 assert.throws(()=>store.mutate(d=>{d.accounts[0].session.cookie='unrelated=value'}),/登录 Cookie/)
 assert.throws(()=>store.mutate(d=>{d.accounts[0].session.userAgent=''}),/User-Agent/)
 assert.throws(()=>store.mutate(d=>{d.accounts[0].session.query={oversized:'a'.repeat(2049)}}),/2048/)
 assert.deepEqual(store.snapshot(),before)
 assert.deepEqual(readFileSync(store.file),file)
 const restored=new DockStore(store.directory)
 assert.equal(restored.credentialRecovery(),undefined)
 assert.deepEqual(restored.snapshot(),before)
})

test('bad optional display fields in old data do not prevent other account fields loading', t => {
 const dir=scratch(t),store=new DockStore(dir)
 const {id}=store.saveSession(session,{userId:'profile'},'账号','manual')
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.accounts[0].identity={userId:'profile',nickname:'bad\nname',avatarUrl:'https://example.org/valid'}
 raw.checkins[id]={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:['success']}
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.deepEqual(restored.account(id)?.identity,{userId:'profile',avatarUrl:'https://example.org/valid'})
 assert.equal(restored.snapshot().checkins[id],undefined)
})

test('invalid metadata cannot be published, even by bulk account edits', t => {
 const store=new DockStore(scratch(t))
 store.saveSession(session,{userId:'profile'},'账号','manual')
 const before=store.snapshot()
 assert.throws(()=>store.mutate(d=>{d.accounts[0].label='invalid\nlabel'}))
 assert.throws(()=>store.mutate(d=>{d.accounts[0].source=['manual'] as never}))
 assert.deepEqual(store.snapshot(),before)
 assert.deepEqual(new DockStore(store.directory).snapshot(),before)
})

test('nested or asynchronous transactions must not publish a partial draft', t => {
 const store=new DockStore(scratch(t))
 const {id}=store.saveSession(session,{userId:'profile'},'账号','manual')
 const before=store.snapshot()
 assert.throws(()=>store.mutate(d=>{d.autoCheckin=true;store.rename(id,'嵌套更新')}),/嵌套/)
 assert.throws(()=>store.mutate(async d=>{d.autoCheckin=true;await Promise.resolve();d.autoCheckin=false}),/同步/)
 assert.deepEqual(store.snapshot(),before)
 assert.deepEqual(new DockStore(store.directory).snapshot(),before)
 store.rename(id,'更新成功')
 assert.equal(new DockStore(store.directory).account(id)?.label,'更新成功')
})
