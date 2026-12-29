import { existsSync,mkdirSync,renameSync,writeFileSync,chmodSync,rmSync,openSync,closeSync,fsyncSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createHash,randomUUID } from 'node:crypto'
import type { DockState, Account, PublicAccount, DoubaoSessionSecret, SessionIdentity, Health, QuotaSummary, CheckinStatus, CheckinCheck, VerifiedAccountImport, Activity, ActivityMetadata, ActivityItem, RequestBarrier, GenerationIntent } from './types.js'
import { text,validateSession,validateModels,object,InputError } from './validation.js'
import { DEFAULT_WORK_TIMEOUTS, isWorkTimeouts } from './doubao/work-timeouts.js'
import { sealSecret,unsealSecret } from './sealed-store.js'
import { AtomicReplaceCommittedError, atomicReplaceUtf8File, readBoundedUtf8File } from './file-io.js'
export function configDirectory(env:NodeJS.ProcessEnv=process.env):string{return env.DOUBAO_DOCK_HOME||join(env.APPDATA||env.XDG_CONFIG_HOME||join(homedir(),'.config'),'dsh-doubao-dock')}
const ACTIVITY_LOG_MAX_BYTES=1024*1024
const STATE_MAX_LOGICAL_BYTES=4_000_000
const STATE_MAX_ENCODED_BYTES=6_000_000
const MAX_REQUEST_RECORDS=1000
const MAX_RECOVERY_ACCOUNTS=1000
function readRequestBarriers(value:unknown):DockState['requestBarriers']{
  const entries=Object.entries(object(value))
  if(entries.length>MAX_REQUEST_RECORDS)throw new InputError('账号验证屏障已达到本机保存上限，请联系维护者整理')
  const result:DockState['requestBarriers']={}
  for(const [key,raw] of entries){
    const row=object(raw)
    const code=activityEnum(row.code,['RISK_CHALLENGE','REQUEST_RESTRICTED','GENERATION_UNCONFIRMED'] as const)
    if(!/^[a-f0-9]{64}$/.test(key)||!code||typeof row.recordedAt!=='string'||!Number.isFinite(Date.parse(row.recordedAt)))throw new InputError('账号验证记录无效')
    result[key]={code,recordedAt:row.recordedAt}
  }
  return result
}
function readRequestIntents(value:unknown):DockState['requestIntents']{
  const entries=Object.entries(object(value))
  if(entries.length>MAX_REQUEST_RECORDS)throw new InputError('生成派发记录已达到本机保存上限，请联系维护者整理')
  const result:DockState['requestIntents']={}
  for(const [key,raw] of entries){
    const row=object(raw)
    if(!/^[a-f0-9]{64}$/.test(key)||typeof row.operationId!=='string'||!/^[a-f0-9-]{36}$/.test(row.operationId)||typeof row.createdAt!=='string'||!Number.isFinite(Date.parse(row.createdAt)))throw new InputError('生成派发记录无效')
    result[key]={operationId:row.operationId,createdAt:row.createdAt}
  }
  return result
}
interface RecoveryAccount extends Omit<Account,'session'>{backupFile?:string}
export interface CredentialRecoverySummary {
  accountCount:number
  accounts:Array<{id:string;label:string}>
  backupFiles:string[]
  pendingBackup:boolean
}
function readModelProfiles(value:unknown,ids:Set<string>,recovery:RecoveryAccount[]):DockState['modelProfiles']{
  const entries=Object.entries(object(value))
  if(!entries.length)return undefined
  const owners=new Set([...ids,...recovery.map(account=>account.id)])
  if(entries.some(([id])=>!owners.has(id)))throw new InputError('账号模型配置无效')
  return Object.fromEntries(entries.map(([id,models])=>[id,validateModels(models)]))
}
function empty():DockState{return{version:2,accounts:[],activeAccountId:null,autoSwitch:false,accountPoolIds:[],models:[],modelRevision:0,workTimeouts:{...DEFAULT_WORK_TIMEOUTS},requestBarriers:{},requestIntents:{},activities:[],health:{},quota:{},autoCheckin:false,creditWarning:null,checkins:{},checkinChecks:{}}}
export function requestBarrierKey(account:Pick<Account,'id'|'identity'>):string{return createHash('sha256').update(JSON.stringify(account.identity?.userId?['user',account.identity.userId]:['account',account.id])).digest('hex')}
export class RequestIntentPendingError extends Error {
  readonly code='GENERATION_UNCONFIRMED'
  readonly status=409
  constructor(){super('上一笔生成的结果尚未确认，请先在官方客户端核对后重新验证登录。')}
}
export class DockStore {
  private data:DockState
  private writing=false
  private recoveryAccounts:RecoveryAccount[]=[]
  private recoverySource?:string
  private readonly sealedSessions=new Map<string,{hash:string;sealed:string}>()
  readonly file:string
  constructor(readonly directory=configDirectory()){
    this.file=join(directory,'state.json');this.data=empty()
    let migrated=false,newRecovery=false
    if(existsSync(this.file)){
      try{
        const source=readBoundedUtf8File(this.file,STATE_MAX_ENCODED_BYTES),raw=object(JSON.parse(source))
        if(raw.version!==2||!Array.isArray(raw.accounts)||raw.accounts.length>50)throw Error()
        this.recoveryAccounts=readRecoveryAccounts(raw.credentialRecovery)
        const ids=new Set<string>(),accounts:Account[]=[]
        for(const row of raw.accounts){
          const a=object(row),metadata=readAccountMetadata(a)
          if(ids.has(metadata.id))throw Error()
          ids.add(metadata.id)
          const sessionRow=object(a.session)
          if(typeof sessionRow.sealed==='string'){
            try{
              const session=validateSession(JSON.parse(unsealSecret(directory,sessionRow.sealed)))
              accounts.push({...metadata,session})
              if(process.platform==='win32'&&sessionRow.sealed.startsWith('dpapi:'))this.sealedSessions.set(metadata.id,{hash:sessionHash(session),sealed:sessionRow.sealed})
            }catch{
              this.recoveryAccounts.push(metadata);this.recoverySource=source;newRecovery=true
            }
          }else{accounts.push({...metadata,session:validateSession(a.session)});migrated=true}
        }
        this.data={...empty(),accounts,models:validateModels(raw.models),activeAccountId:accounts.some(a=>a.id===raw.activeAccountId)?raw.activeAccountId as string:accounts[0]?.id??null}
        if(raw.modelProfiles!==undefined){
          const profiles=readModelProfiles(raw.modelProfiles,ids,this.recoveryAccounts)
          if(profiles)this.data.modelProfiles=profiles
        }
        if(raw.modelRevision!==undefined){if(!Number.isSafeInteger(raw.modelRevision)||Number(raw.modelRevision)<0)throw Error();this.data.modelRevision=Number(raw.modelRevision)}
        if(isWorkTimeouts(raw.workTimeouts))this.data.workTimeouts=raw.workTimeouts
        if(raw.requestBarriers!==undefined)this.data.requestBarriers=readRequestBarriers(raw.requestBarriers)
        if(raw.requestIntents!==undefined)this.data.requestIntents=readRequestIntents(raw.requestIntents)
        this.data.accountPoolIds=Array.isArray(raw.accountPoolIds)?[...new Set(raw.accountPoolIds.filter((id):id is string=>typeof id==='string'&&accounts.some(account=>account.id===id)))]:[]
        this.data.autoSwitch=raw.autoSwitch===true&&this.data.accountPoolIds.length>0
        this.data.autoCheckin=raw.autoCheckin===true
        if(typeof raw.creditWarning==='number'&&Number.isSafeInteger(raw.creditWarning)&&raw.creditWarning>=0&&raw.creditWarning<=1_000_000_000)this.data.creditWarning=raw.creditWarning
        if(raw.health&&typeof raw.health==='object'&&!Array.isArray(raw.health))for(const account of accounts){const health=readHealth((raw.health as Record<string,unknown>)[account.id]);if(health)this.data.health[account.id]=health}
        if(raw.quota&&typeof raw.quota==='object'&&!Array.isArray(raw.quota))for(const account of accounts){const quota=readQuota((raw.quota as Record<string,unknown>)[account.id]);if(quota)this.data.quota[account.id]=quota}
        if(raw.checkins&&typeof raw.checkins==='object'&&!Array.isArray(raw.checkins))for(const account of accounts){const status=readCheckin((raw.checkins as Record<string,unknown>)[account.id]);if(status)this.data.checkins[account.id]=status}
        if(raw.checkinChecks&&typeof raw.checkinChecks==='object'&&!Array.isArray(raw.checkinChecks))for(const account of accounts){const check=readCheckinCheck((raw.checkinChecks as Record<string,unknown>)[account.id]);if(check)this.data.checkinChecks[account.id]=check}
        if(Array.isArray(raw.activities))this.data.activities=boundedActivities(raw.activities.slice(0,200).flatMap(row=>{const activity=readActivity(row);return activity?[activity]:[]}))
        if(logicalStateBytes(this.data,this.recoveryAccounts)>STATE_MAX_LOGICAL_BYTES)throw Error('logical state too large')
      }catch{throw new Error('豆包驿站配置无法读取。为保护原数据，已停止加载；请备份并检查 state.json 后重试。')}
    }
    // A failed migration never replaces the original. Recovery stays usable in
    // memory even on a read-only filesystem; mutations retry the durable backup.
    if(migrated||newRecovery){try{this.commit(()=>undefined,[],!newRecovery&&!this.recoveryAccounts.length)}catch{/* Preserve original disk data and allow the login UI to start. */}}
  }
  credentialRecovery():CredentialRecoverySummary|undefined{
    if(!this.recoveryAccounts.length)return undefined
    return{accountCount:this.recoveryAccounts.length,accounts:this.recoveryAccounts.map(({id,label})=>({id,label})),backupFiles:[...new Set(this.recoveryAccounts.flatMap(account=>account.backupFile?[account.backupFile]:[]))],pendingBackup:this.recoverySource!==undefined}
  }
  private preserveRecoverySource():void{
    if(this.recoverySource===undefined)return
    mkdirSync(this.directory,{recursive:true,mode:0o700});chmodSync(this.directory,0o700)
    const backupFile=`state.credential-recovery-${randomUUID()}.json`,path=join(this.directory,backupFile)
    const fd=openSync(path,'wx',0o600)
    try{writeFileSync(fd,this.recoverySource,'utf8');fsyncSync(fd)}finally{closeSync(fd)}
    chmodSync(path,0o600)
    if(process.platform!=='win32'){
      const directoryFd=openSync(this.directory,'r')
      try{fsyncSync(directoryFd)}finally{closeSync(directoryFd)}
    }
    // Do not discard the source or permit state replacement until its backup
    // has been synchronously flushed to disk.
    for(const account of this.recoveryAccounts)if(!account.backupFile)account.backupFile=backupFile
    this.recoverySource=undefined
  }
  private serialize(draft:DockState,recovery:RecoveryAccount[],createKey:boolean):string{
    const accounts=draft.accounts.map(account=>{
      const hash=sessionHash(account.session),cached=process.platform==='win32'?this.sealedSessions.get(account.id):undefined
      const sealed=cached?.hash===hash?cached.sealed:sealSecret(this.directory,JSON.stringify(account.session),{createKey})
      if(process.platform==='win32')this.sealedSessions.set(account.id,{hash,sealed})
      return{...account,session:{sealed}}
    })
    return JSON.stringify({...draft,accounts,...(recovery.length?{credentialRecovery:{version:1,accounts:recovery}}:{})},null,2)+'\n'
  }
  snapshot():DockState
  snapshot<K extends keyof DockState>(...keys:K[]):Pick<DockState,K>
  snapshot(...keys:(keyof DockState)[]):Partial<DockState>{
    return structuredClone(keys.length?Object.fromEntries(keys.map(key=>[key,this.data[key]])):this.data)
  }
  /** Copy just the requested catalog, even when many accounts have saved preferences. */
  modelsFor(profileId:string|null):DockState['models']{
    const profiles=this.data.modelProfiles
    return structuredClone(profileId&&profiles&&Object.hasOwn(profiles,profileId)?profiles[profileId]:this.data.models)
  }
  mutate<T>(update:(draft:DockState)=>T):T{
    // Background activity, quota updates and renames cannot create/rotate a
    // missing recovery key. Only a verified login/import authorizes that step.
    return this.commit(update,[],!this.recoveryAccounts.length)
  }
  private commit<T>(update:(draft:DockState)=>T,recoveredAccountIds:readonly string[],createKey:boolean):T{
    if(this.writing)throw new InputError('配置更新不能嵌套执行')
    this.writing=true
    try{return this.commitDraft(update,recoveredAccountIds,createKey)}
    finally{this.writing=false}
  }
  private commitDraft<T>(update:(draft:DockState)=>T,recoveredAccountIds:readonly string[],createKey:boolean):T{
    const draft=this.snapshot(),result=update(draft)
    if(typeof (result as {then?:unknown}|undefined)?.then==='function'){
      // The caller gets a synchronous error. Observe later rejections as well.
      void Promise.resolve(result).catch(()=>{})
      throw new InputError('配置更新必须同步完成')
    }
    // Callers may retain the draft, a return value or an object assigned into it.
    // Publish an isolated snapshot so later changes cannot bypass persistence.
    const committed=structuredClone(draft)
    if(committed.version!==2)throw new InputError('配置版本无效')
    if(!isWorkTimeouts(committed.workTimeouts))throw new InputError('生成超时设置无效')
    if(!Array.isArray(committed.accounts)||committed.accounts.length>50)throw new InputError('最多保存 50 个账号')
    const ids=new Set<string>()
    committed.accounts=Array.from(committed.accounts,account=>{
      const metadata=readAccountMetadata(object(account))
      if(ids.has(metadata.id))throw new InputError('账号 ID 不能重复')
      ids.add(metadata.id)
      return{...metadata,session:validateSession(account.session)}
    })
    const edited=!isDeepStrictEqual(committed.models,this.data.models)
    if(edited)committed.models=validateModels(committed.models)
    const recovery=this.recoveryAccounts.filter(account=>!recoveredAccountIds.includes(account.id))
    if(committed.modelProfiles!==undefined){
      const profiles=readModelProfiles(committed.modelProfiles,ids,recovery)
      if(profiles)committed.modelProfiles=profiles
      else delete committed.modelProfiles
    }
    const modelProfilesChanged=!isDeepStrictEqual(committed.modelProfiles,this.data.modelProfiles)
    // A view belongs to one account even when two profiles happen to match.
    // Advancing on every selection change protects clients that predate the
    // explicit expectedAccountId binding on /models/save.
    const activeViewChanged=committed.activeAccountId!==this.data.activeAccountId||committed.autoSwitch!==this.data.autoSwitch
    if((edited&&!isDeepStrictEqual(committed.models,this.data.models))||modelProfilesChanged||activeViewChanged){
      if(this.data.modelRevision>=Number.MAX_SAFE_INTEGER)throw new InputError('模型配置版本已达到上限，请备份配置并联系维护者')
      committed.modelRevision=this.data.modelRevision+1
    }else committed.modelRevision=this.data.modelRevision
    // Enforce the reader's limits on every write, including automatic recovery.
    // Check before creating a backup so an over-capacity source stays pending.
    committed.requestBarriers=readRequestBarriers(committed.requestBarriers)
    committed.requestIntents=readRequestIntents(committed.requestIntents)
    if(recovery.length>MAX_RECOVERY_ACCOUNTS)throw new InputError('待恢复账号超过本机保存上限，请先恢复已有账号')
    this.preserveRecoverySource()
    if(logicalStateBytes(committed,recovery)>STATE_MAX_LOGICAL_BYTES)throw new InputError('本机账号配置超过 4 MB 上限，请减少账号或请求身份参数后重试')
    const serialized=this.serialize(committed,recovery,createKey)
    if(Buffer.byteLength(serialized,'utf8')>STATE_MAX_ENCODED_BYTES)throw new InputError('本机密封账号配置超过存储上限，请减少账号后重试')
    mkdirSync(this.directory,{recursive:true,mode:0o700});chmodSync(this.directory,0o700)
    try{atomicReplaceUtf8File(this.file,serialized)}catch(error){if(error instanceof AtomicReplaceCommittedError){this.data=committed;this.recoveryAccounts=recovery}throw error}
    this.data=committed;this.recoveryAccounts=recovery;return result
  }
  publicAccounts():PublicAccount[]{return structuredClone(this.data.accounts.map(({session:_session,...account})=>({...account,sessionHint:'已保存',health:this.data.health[account.id],quota:this.data.quota[account.id],checkin:this.data.checkins[account.id],checkinCheck:this.data.checkinChecks[account.id]})))}
  account(id?:string):Account|undefined{const account=this.data.accounts.find(a=>a.id===(id??this.data.activeAccountId));return account?structuredClone(account):undefined}
  requestBarrier(account:Pick<Account,'id'|'identity'>):RequestBarrier|undefined{const barrier=this.data.requestBarriers[requestBarrierKey(account)];return barrier?{...barrier}:undefined}
  saveRequestBarrier(account:Pick<Account,'id'|'identity'>,barrier:RequestBarrier|undefined):void{
    const key=requestBarrierKey(account),previous=this.data.requestBarriers[key]
    if(barrier&&barrier.code===previous?.code)return
    if(!barrier&&!previous&&!this.data.requestIntents[key])return
    // Startup also restores an unfinished intent as GENERATION_UNCONFIRMED.
    // At capacity the intent alone keeps that owner paused across restarts.
    if(!previous&&barrier?.code==='GENERATION_UNCONFIRMED'&&this.data.requestIntents[key]&&Object.keys(this.data.requestBarriers).length>=MAX_REQUEST_RECORDS)return
    this.mutate(d=>{if(barrier)d.requestBarriers[key]={...barrier};else{delete d.requestBarriers[key];delete d.requestIntents[key]}})
  }
  requestIntent(account:Pick<Account,'id'|'identity'>):GenerationIntent|undefined{const intent=this.data.requestIntents[requestBarrierKey(account)];return intent?{...intent}:undefined}
  beginRequestIntent(account:Pick<Account,'id'|'identity'>):string{
    const key=requestBarrierKey(account)
    if(this.data.requestIntents[key]||this.data.requestBarriers[key])throw new RequestIntentPendingError()
    const operationId=randomUUID()
    this.mutate(d=>{d.requestIntents[key]={operationId,createdAt:new Date().toISOString()}})
    return operationId
  }
  settleRequestIntent(account:Pick<Account,'id'|'identity'>,operationId:string,outcome:'completed'|'rejected'|'cancelled'|'uncertain'):void{
    const key=requestBarrierKey(account)
    if(this.data.requestIntents[key]?.operationId!==operationId)return
    if(outcome==='uncertain'){
      if(!this.data.requestBarriers[key])this.saveRequestBarrier(account,{code:'GENERATION_UNCONFIRMED',recordedAt:new Date().toISOString()})
      return
    }
    this.mutate(d=>{delete d.requestIntents[key]})
  }
  saveSession(session:DoubaoSessionSecret,identity:SessionIdentity,label:string|undefined,source:Account['source']):{id:string;updated:boolean}{
    const secret=validateSession(session),safeIdentity=readIdentity(identity)
    const existing=safeIdentity?.userId?this.data.accounts.find(a=>a.identity?.userId===safeIdentity.userId):undefined
    const recovered=safeIdentity?.userId?this.recoveryAccounts.find(a=>a.identity?.userId===safeIdentity.userId):undefined
    const id=existing?.id??recovered?.id??randomUUID(),accountLabel=text(label||existing?.label||recovered?.label||safeIdentity?.nickname?.slice(0,80)||'豆包工作账号','账号名称',80)
    this.commit(d=>{if(!existing&&d.accounts.length>=50)throw new InputError('最多保存 50 个账号');const a:Account={id,label:accountLabel,session:secret,identity:safeIdentity,source,createdAt:existing?.createdAt??recovered?.createdAt??new Date().toISOString()};if(existing)d.accounts[d.accounts.findIndex(x=>x.id===id)]=a;else d.accounts.push(a);if(!existing)d.activeAccountId=id;delete d.health[id];delete d.quota[id];delete d.checkinChecks[id];clearUnsubmittedCredentialFailure(d,id)},recovered?[recovered.id]:[],true)
    return{id,updated:Boolean(existing||recovered)}
  }
  importAccounts(entries:readonly VerifiedAccountImport[]):{added:number;updated:number;changedSessionIds:string[]}{
    const unique=new Map<string,VerifiedAccountImport>()
    for(const entry of entries){
      const identity=readIdentity(entry.identity),userId=text(identity?.userId,'已验证用户ID',200)
      unique.set(userId,{label:text(entry.label,'账号名称',80),session:validateSession(entry.session),identity:{...identity,userId}})
    }
    if(!unique.size)return{added:0,updated:0,changedSessionIds:[]}
    const recovered=this.recoveryAccounts.filter(account=>account.identity?.userId&&unique.has(account.identity.userId))
    return this.commit(d=>{
      const incoming=[...unique.keys()].filter(userId=>!d.accounts.some(account=>account.identity?.userId===userId))
      const added=incoming.filter(userId=>!recovered.some(account=>account.identity?.userId===userId)).length
      if(d.accounts.length+incoming.length>50)throw new InputError('导入后将超过最多 50 个账号的上限，请先移除部分账号')
      const active=d.activeAccountId,hadAccounts=d.accounts.length>0,changedSessionIds:string[]=[]
      for(const entry of unique.values()){
        const existing=d.accounts.find(account=>account.identity?.userId===entry.identity.userId)
        const recoveredAccount=recovered.find(account=>account.identity?.userId===entry.identity.userId)
        const id=existing?.id??recoveredAccount?.id??randomUUID()
        if(recoveredAccount||(existing&&JSON.stringify(existing.session)!==JSON.stringify(entry.session)))changedSessionIds.push(id)
        const account:Account={id,label:entry.label,session:entry.session,identity:entry.identity,source:'manual',createdAt:existing?.createdAt??recoveredAccount?.createdAt??new Date().toISOString()}
        if(existing)d.accounts[d.accounts.findIndex(row=>row.id===id)]=account;else d.accounts.push(account)
        delete d.health[id];delete d.quota[id];delete d.checkinChecks[id]
        clearUnsubmittedCredentialFailure(d,id)
      }
      d.activeAccountId=hadAccounts?active:d.accounts[0]?.id??null
      return{added,updated:unique.size-added,changedSessionIds}
    },recovered.map(account=>account.id),true)
  }
  rename(id:string,label:unknown):void{const value=text(label,'账号名称',80);this.mutate(d=>{const a=d.accounts.find(a=>a.id===id);if(!a)throw new InputError('账号不存在');a.label=value})}
  activity(action:string,status:'success'|'error',metadata?:ActivityMetadata):void{
    const activity=readActivity({id:randomUUID(),time:new Date().toISOString(),action,status},metadata)
    if(!activity)return
    this.mutate(d=>{d.activities=boundedActivities([activity,...d.activities])})
  }
}
function clearUnsubmittedCredentialFailure(state:DockState,id:string):void{
  const checkin=state.checkins[id]
  // Renewed credentials clear pre-submit authentication failures. Claim outcomes
  // and retry budgets belong to the stable user, independently of cookie changes.
  if(checkin?.status==='error'&&['SESSION_EXPIRED','IDENTITY_INCOMPLETE','IDENTITY_UNCONFIRMED'].includes(checkin.code??''))delete state.checkins[id]
}
function sessionHash(session:DoubaoSessionSecret):string{return createHash('sha256').update(JSON.stringify(session)).digest('base64url')}
function logicalStateBytes(state:DockState,recovery:RecoveryAccount[]):number{
  // Leave the full legacy budget available. The three bounded timeout numbers
  // are validated separately and still count toward the encoded file limit.
  const {workTimeouts:_timeouts,...legacy}=state
  return Buffer.byteLength(JSON.stringify({...legacy,...(recovery.length?{credentialRecovery:{version:1,accounts:recovery}}:{})},null,2)+'\n','utf8')
}
function readAccountMetadata(a:Record<string,unknown>):Omit<Account,'session'>{
  if(typeof a.source!=='string'||!['browser','manual','local'].includes(a.source))throw new InputError('账号来源无效')
  return{id:text(a.id,'账号ID'),label:text(a.label,'账号名称',80),source:a.source as Account['source'],createdAt:text(a.createdAt,'创建时间'),identity:readIdentity(a.identity)}
}
function readRecoveryAccounts(value:unknown):RecoveryAccount[]{
  if(value===undefined)return[]
  const raw=object(value)
  if(raw.version!==1||!Array.isArray(raw.accounts)||raw.accounts.length>MAX_RECOVERY_ACCOUNTS)throw Error()
  return raw.accounts.map(row=>{
    const account=object(row),backupFile=text(account.backupFile,'凭据恢复备份文件',100)
    if(!/^state\.credential-recovery-[a-f0-9-]+\.json$/.test(backupFile))throw Error()
    return{...readAccountMetadata(account),backupFile}
  })
}
function boundedActivities(activities:readonly Activity[]):Activity[]{
  const result:Activity[]=[]
  let bytes=Buffer.byteLength('{\n  "activities": [\n  ]\n}\n','utf8')
  for(const activity of activities.slice(0,200)){
    const serialized=JSON.stringify(activity,null,2)
    // Each record gains four indentation spaces per line inside state.activities.
    // Reserve a comma and newline for every entry, including the last one.
    const size=Buffer.byteLength(serialized,'utf8')+4*serialized.split('\n').length+2
    if(bytes+size>ACTIVITY_LOG_MAX_BYTES)break
    bytes+=size;result.push(activity)
  }
  return result
}
const ACTIVITY_TEXT_LIMITS={title:160,detail:500,accountId:200,accountLabel:80,modelName:100,errorCode:80,suggestion:500,fromId:200,toId:200,fromLabel:80,toLabel:80,switchReason:300,requestResult:500}as const
const ACTIVITY_ITEM_TEXT_LIMITS={id:200,accountId:200,accountLabel:80,detail:500,errorCode:80,suggestion:500}as const
function activityText(value:unknown,max:number):string|undefined{
  if(typeof value!=='string'||/[\u0000-\u001f\u007f-\u009f]/.test(value))return undefined
  const result=value.trim()
  return result&&result.length<=max?result:undefined
}
function activityEnum<T extends string>(value:unknown,allowed:readonly T[]):T|undefined{return typeof value==='string'&&allowed.includes(value as T)?value as T:undefined}
function activityNumber(value:unknown):number|undefined{return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined}
function activityObject(value:unknown):Record<string,unknown>|undefined{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined}
function readActivityItem(value:unknown):ActivityItem|undefined{
  const row=activityObject(value)
  if(!row)return undefined
  const outcome=activityEnum(row.outcome,['success','already','unavailable','error']as const)
  if(!outcome)return undefined
  const result:ActivityItem={outcome}
  for(const key of Object.keys(ACTIVITY_ITEM_TEXT_LIMITS)as Array<keyof typeof ACTIVITY_ITEM_TEXT_LIMITS>){
    const text=activityText(row[key],ACTIVITY_ITEM_TEXT_LIMITS[key])
    if(text!==undefined&&(key!=='errorCode'||/^[A-Z_0-9]{1,80}$/.test(text)))result[key]=text
  }
  const reward=activityNumber(row.reward)
  if(outcome==='success'&&reward!==undefined)result.reward=reward
  return result
}
function readActivityMetadata(value:unknown):ActivityMetadata{
  const row=activityObject(value),result:ActivityMetadata={}
  if(!row)return result
  for(const key of Object.keys(ACTIVITY_TEXT_LIMITS)as Array<keyof typeof ACTIVITY_TEXT_LIMITS>){
    const text=activityText(row[key],ACTIVITY_TEXT_LIMITS[key])
    if(text!==undefined&&(key!=='errorCode'||/^[A-Z_0-9]{1,80}$/.test(text)))result[key]=text
  }
  const category=activityEnum(row.category,['checkin','account','model','quota','connection']as const)
  const outcome=activityEnum(row.outcome,['success','error','partial','info']as const)
  const source=activityEnum(row.source,['manual','auto']as const)
  if(category)result.category=category
  if(outcome)result.outcome=outcome
  if(source)result.source=source
  if(row.followup==='model')result.followup='model'
  for(const key of ['durationMs','reward']as const){const value=activityNumber(row[key]);if(value!==undefined)result[key]=value}
  if(typeof row.repeatCount==='number'&&Number.isSafeInteger(row.repeatCount)&&row.repeatCount>=1)result.repeatCount=row.repeatCount
  if(Array.isArray(row.items))result.items=row.items.slice(0,50).flatMap(item=>{const parsed=readActivityItem(item);return parsed?[parsed]:[]})
  return result
}
function readActivity(value:unknown,metadata:unknown=value):Activity|undefined{
  try{
    const row=activityObject(value)
    if(!row)return undefined
    const id=activityText(row.id,200),time=activityText(row.time,64),action=activityText(row.action,80),status=activityEnum(row.status,['success','error']as const)
    if(!id||!time||!Number.isFinite(Date.parse(time))||!action||!/^(account|models|connection|login|quota|system|checkin)\.[a-z]+$/.test(action)||!status)return undefined
    return{id,time:new Date(time).toISOString(),action,status,...readActivityMetadata(metadata)}
  }catch{return undefined}
}
function readHealth(value:unknown):Health|undefined{
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined
  const row=value as Record<string,unknown>
  if(typeof row.state!=='string'||!['available','credentials','rate_limited','network','error','unknown'].includes(row.state)||typeof row.checkedAt!=='string'||!Number.isFinite(Date.parse(row.checkedAt)))return undefined
  return{state:row.state as Health['state'],checkedAt:new Date(row.checkedAt).toISOString(),
    ...(typeof row.latencyMs==='number'&&Number.isFinite(row.latencyMs)&&row.latencyMs>=0?{latencyMs:row.latencyMs}:{}),
    ...(typeof row.message==='string'&&row.message.length<=500?{message:row.message}:{})}
}
function readQuota(value:unknown):QuotaSummary|undefined{
  const row=activityObject(value)
  if(!row||!Array.isArray(row.windows)||typeof row.updatedAt!=='string'||!Number.isFinite(Date.parse(row.updatedAt)))return undefined
  const result:QuotaSummary={windows:[],updatedAt:new Date(row.updatedAt).toISOString()}
  const planName=activityText(row.planName,200)
  if(planName!==undefined)result.planName=planName
  for(const key of ['available','expiringSoon']as const){const amount=activityNumber(row[key]);if(amount!==undefined)result[key]=amount}
  for(const rawWindow of row.windows.slice(0,200)){
    const window=activityObject(rawWindow),name=activityText(window?.name,200)
    if(!window||name===undefined)continue
    const parsed:QuotaSummary['windows'][number]={name}
    for(const key of ['remaining','used','total']as const){const amount=activityNumber(window[key]);if(amount!==undefined)parsed[key]=amount}
    const unit=activityText(window.unit,40)
    if(unit!==undefined)parsed.unit=unit
    if(typeof window.resetAt==='string'&&Number.isFinite(Date.parse(window.resetAt)))parsed.resetAt=new Date(window.resetAt).toISOString()
    result.windows.push(parsed)
  }
  return result
}
function readCheckin(value:unknown):CheckinStatus|undefined{
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined
  const row=value as Record<string,unknown>
  if(typeof row.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(row.date)||!Number.isFinite(Date.parse(row.date))||new Date(row.date).toISOString().slice(0,10)!==row.date)return undefined
  if(typeof row.checkedAt!=='string'||!Number.isFinite(Date.parse(row.checkedAt))||typeof row.status!=='string'||!['success','already','unavailable','error'].includes(row.status))return undefined
  return{date:row.date,checkedAt:new Date(row.checkedAt).toISOString(),status:row.status as CheckinStatus['status'],
    ...(typeof row.message==='string'&&row.message.length<=500?{message:row.message}:{}),
    ...(typeof row.reward==='number'&&Number.isFinite(row.reward)&&row.reward>=0?{reward:row.reward}:{}),
    ...(Number.isSafeInteger(row.attempts)&&Number(row.attempts)>=1?{attempts:Number(row.attempts)}:{}),
    ...(typeof row.code==='string'&&/^[A-Z_0-9]{1,80}$/.test(row.code)?{code:row.code}:{})}
}
function readCheckinCheck(value:unknown):CheckinCheck|undefined{
  const row=activityObject(value)
  if(!row||typeof row.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(row.date)||!Number.isFinite(Date.parse(row.date))||new Date(row.date).toISOString().slice(0,10)!==row.date)return undefined
  if(typeof row.checkedAt!=='string'||!Number.isFinite(Date.parse(row.checkedAt)))return undefined
  const status=activityEnum(row.status,['pending','already','unavailable','error']as const)
  if(!status)return undefined
  const message=activityText(row.message,500),code=activityText(row.code,80)
  return{date:row.date,checkedAt:new Date(row.checkedAt).toISOString(),status,...(message?{message}:{}),...(code&&/^[A-Z_0-9]{1,80}$/.test(code)?{code}:{})}
}
export function readIdentity(value:unknown,previous?:SessionIdentity):SessionIdentity|undefined{
  if(value===undefined)return undefined
  const raw=object(value),result:SessionIdentity={}
  if(typeof raw.userId==='string')result.userId=text(raw.userId,'用户ID',200)
  // A malformed optional display field must not make the whole store unreadable.
  const prior=result.userId&&result.userId===previous?.userId?previous:undefined
  const nickname=activityText(raw.nickname,100)??prior?.nickname
  const avatarUrl=activityText(raw.avatarUrl,2048)
  if(nickname)result.nickname=nickname
  if(avatarUrl?.startsWith('https://'))result.avatarUrl=avatarUrl
  else if(prior?.avatarUrl)result.avatarUrl=prior.avatarUrl
  return result
}
