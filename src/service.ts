import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { DockStore, readIdentity, requestBarrierKey } from './store.js'
import { createAccountPool } from './account-pool.js'
import { BrowserLoginManager, AuthError, verifySessionInBrowser, type BrowserLoginOptions } from './auth.js'
import { CheckinRequestError, BridgeUnavailableError, DoubaoClient, DoubaoError, WorkCooldownError, WorkRequestError, WorkRiskDiagnosticError, WorkTimeoutError, formatWorkRequestError, formatWorkRiskDiagnostics, formatWorkTimeoutError, modelTestImages, type DoubaoClientOptions, type ModelTestCapability } from './doubao/client.js'
import { checkinWithBrowser, getCheckinStatusWithBrowser } from './doubao/browser-checkin.js'
import { getAccountScheduler, resumeAccountScheduler, retireAccountScheduler } from './doubao/request-scheduler.js'
import { BRIDGE_ACCOUNT_MISMATCH_MESSAGE, lastBridgeDiagnosis, lastCredentialBinding, liveBridge } from './doubao/bridge.js'
import { acquireAccountGeneration, beginDesktopSwitch, onAccountGenerationIdle } from './doubao/generation-queue.js'
import { ACCOUNT_BACKUP_FORMAT, ACCOUNT_IMPORT_MAX_BYTES, InputError, object, text, validateAccountBackup, validateModels } from './validation.js'
import { DEFAULT_CONTEXT_WINDOW } from './model-context.js'
import { requiresSubscription } from './model-access.js'
import { storableModel } from './doubao/protocol.js'
import { isWorkTimeouts, type WorkTimeouts } from './doubao/work-timeouts.js'
import { Gallery } from './gallery.js'
import { ShareImport } from './share-import.js'
import { runStudio } from './studio.js'
import { StudioWeb } from './studio-web.js'
import { WorkConfirmations } from './work-confirmations.js'
import { HistoryTransferGate } from './history-transfer.js'
import type { Account, AccountBackup, AccountRequestStatus, ActivityItem, ActivityMetadata, CheckinCheck, CheckinStatus, Health, ModelConfig, QuotaSummary, SessionIdentity, VerifiedAccountImport } from './types.js'
export const VERSION='0.12.2'
export const ROUTE_PREFIX='/plugins/dsh-doubao-dock'
export const CHECKIN_TIMEZONE='Asia/Shanghai'
export const ACCOUNT_CHECK_INTERVAL_MS=24*60*60*1000
const ACCOUNT_SWITCH_UNSUPPORTED_REASON='当前签名桥共用一个官方客户端，无法为多个账号独立签名。请手动选择账号，并在官方客户端登录同一账号。'
function accountSessionVersion(account:Account):string{
  const session=account.session
  const query=session.query?Object.fromEntries(Object.entries(session.query).sort(([left],[right])=>left<right?-1:left>right?1:0)):undefined
  return createHash('sha256').update(JSON.stringify({cookie:session.cookie,userAgent:session.userAgent,referer:session.referer,secChUa:session.secChUa,query,capturedAt:session.capturedAt})).digest('hex')
}
export function checkinDate(now=Date.now()):string{return new Date(now+8*60*60*1000).toISOString().slice(0,10)}
function modelPresentation(old?: ModelConfig) {
  return { displayName:old?.displayName, pinned:old?.pinned, order:old?.order }
}
function orderCatalog(models:ModelConfig[]):ModelConfig[]{
  return models.sort((a,b)=>Number(Boolean(b.pinned))-Number(Boolean(a.pinned))||(a.order??201)-(b.order??201))
}
function discoveredCatalog(rows:ModelConfig[],previous:ModelConfig[]):ModelConfig[]{
  const hadModels=previous.length>0
  const models=rows.filter(row=>row.id!=='image-gen').map(candidate=>{
    const matches=previous.filter(model=>model.id!=='image-gen'&&model.modelItemKey===candidate.modelItemKey)
    const old=matches.find(model=>model.id===candidate.id)??(matches.length===1?matches[0]:undefined)
    const row=storableModel(candidate,old?.defaultReasoningEffort)
    return{
      ...row,...modelPresentation(old),enabled:old?.enabled??(!hadModels&&row.mode==='work'&&!requiresSubscription(row)),
      contextWindow:old?.contextWindow??row.contextWindow,maxTokens:old?.maxTokens??row.maxTokens,
      images:old?.images??row.images,tools:old?.tools??row.tools,thinking:row.reasoning?old?.thinking??row.thinking:row.thinking,
      ...(old?.defaultReasoningEffort&&row.reasoningLevels?.some(level=>level.id===old.defaultReasoningEffort)?{defaultReasoningEffort:old.defaultReasoningEffort}:{}),
    }
  })
  const validated=validateModels(models)
  if(!validated.length)throw new HttpError(502,'豆包未返回可用的工作模型目录，请稍后刷新，或在豆包官方页面确认账号是否可使用工作模式。','EMPTY_CATALOG')
  const oldImage=previous.find(model=>model.id==='image-gen')
  const nonSubscription=validated.filter(model=>!requiresSubscription(model))
  const carrier=nonSubscription.find(model=>model.enabled&&/^\d+$/.test(model.modelItemKey))??nonSubscription[0]??validated[0]
  const imageModel:ModelConfig={...modelPresentation(oldImage),id:'image-gen',modelItemKey:carrier.modelItemKey,name:'豆包 生图（Seedream）',badge:'生图',mode:'work',source:'fallback',enabled:oldImage?.enabled??!requiresSubscription(carrier),contextWindow:oldImage?.contextWindow??DEFAULT_CONTEXT_WINDOW,maxTokens:oldImage?.maxTokens??8192,images:false,reasoning:false,tools:false,thinking:'disabled',...(requiresSubscription(carrier)?{subscriptionRequired:true}:{})}
  return orderCatalog(validateModels([...validated,imageModel]))
}
function autoCheckinStarted(now=Date.now()):boolean{return new Date(now+8*60*60*1000).getUTCHours()>=9}
const CHECKIN_REVIEW_CODES=new Set(['CHECKIN_UNCONFIRMED','CHECKIN_REWARD_FAILED','CHECKIN_PAGE_CHANGED','CHECKIN_BUTTON_UNCONFIRMED','BROWSER_CLEANUP_FAILED','UPSTREAM_ERROR'])
const CHECKIN_BLOCKED_CODES=new Set(['SESSION_EXPIRED','RISK_CONTROL','REQUEST_RESTRICTED','IDENTITY_INCOMPLETE','IDENTITY_UNCONFIRMED','ACCOUNT_CHANGED','BROWSER_PROTOCOL','BROWSER_CLOSED'])
const CHECKIN_RETRY_CODES=new Set(['BROWSER_NAVIGATION_FAILED','CHECKIN_UPSTREAM_ERROR','TIMEOUT','BRIDGE_TRANSPORT','RATE_LIMITED','REQUEST_RATE_LIMITED'])
const CHECKIN_RETRY_DELAY_MS=60*60*1000
function autoCheckinDue(previous:CheckinStatus|undefined,now=Date.now(),observation?:CheckinCheck):boolean{
  if(!autoCheckinStarted(now))return false
  if(observation?.date===checkinDate(now)&&(observation.status==='already'||observation.status==='unavailable'))return false
  if(!previous||previous.date!==checkinDate(now))return true
  return previous.status==='error'&&CHECKIN_RETRY_CODES.has(previous.code??'')&&(previous.attempts??1)<3&&now-Date.parse(previous.checkedAt)>=CHECKIN_RETRY_DELAY_MS
}
type CheckinResult={accountId:string;ok:true;checkin:CheckinStatus}|{accountId:string;ok:false;error:string;code:string}
class AutoCheckinSkipped extends Error {}
type AccountImportResult={index:number;label:string;ok:true}|{index:number;label:string;ok:false;error:string;code:string}
type ProjectBinding={projectId:string;projectName?:string}
type ProjectPending={accountId:string;session:string;controller:AbortController;waiters:number;promise:Promise<ProjectBinding|undefined>}
export class HttpError extends Error {constructor(readonly status:number,message:string,readonly code='REQUEST_FAILED'){super(message)}}
function mergeWorkTimeouts(current:WorkTimeouts,value:Record<string,unknown>):WorkTimeouts{
  // Explicit full replacements remain available to callers without a settings draft.
  if(isWorkTimeouts(value))return value
  const {expected,changes}=value
  if(Object.keys(value).length!==2||!isWorkTimeouts(expected)||!changes||typeof changes!=='object'||Array.isArray(changes)
    ||!Object.keys(changes).length||!isWorkTimeouts({...expected,...changes})){
    throw new InputError('首段响应和空闲超时须为 1–3600 秒的整数，总时限须为 1–240 分钟的整数，且不短于前两项。')
  }
  const merged={...current,...changes}
  const keys=Object.keys(changes) as (keyof WorkTimeouts)[]
  // Two individually valid edits can also conflict across fields, e.g. a
  // shorter total deadline and a longer wait for the first response.
  if(!isWorkTimeouts(merged)||keys.some(key=>current[key]!==expected[key]&&current[key]!==merged[key])){
    throw new HttpError(409,'其他页面已更新生成超时设置，本次未保存，草稿已保留。请核对最新设置后再保存。','WORK_TIMEOUT_CONFLICT')
  }
  return merged
}
const BRIDGE_PUBLIC_ERRORS:Record<string,{status:number;message:string}>={
  BRIDGE_DISABLED:{status:409,message:'签名桥已关闭，已停止全部豆包账号请求。请启用签名桥后重试，本轮未发送直连请求。'},
  BRIDGE_UNAVAILABLE:{status:503,message:'豆包签名桥不可用，请打开启用调试端口的官方客户端后重试。本轮未发送直连请求。'},
  BRIDGE_ACCOUNT_MISMATCH:{status:409,message:BRIDGE_ACCOUNT_MISMATCH_MESSAGE},
  DESKTOP_ACCOUNT_NOT_FOUND:{status:409,message:'豆包菜单里没找到这个账号。请点豆包左下角头像，在「添加账号」中登录，或手动选中该账号后重试。插件选择未变。'},
  DESKTOP_ACCOUNT_AMBIGUOUS:{status:409,message:'无法唯一识别目标账号。请在豆包头像菜单中手动选中该账号，再回到插件重试。插件选择未变。'},
  DESKTOP_MENU_UNAVAILABLE:{status:409,message:'无法操作豆包账号菜单。请展开豆包侧栏，点左下角头像手动切换，再回到插件重试。插件选择未变。'},
  DESKTOP_SWITCH_UNCONFIRMED:{status:409,message:'尚未核实切换结果，插件选择未变。豆包可能已切换，请核对头像菜单并完成可能出现的验证后重试。'},
  DESKTOP_SWITCH_BUSY:{status:409,message:'有生成或账号切换正在进行，请等它结束后重试。'},
  BRIDGE_IDENTITY_UNCONFIRMED:{status:409,message:'无法核验官方客户端与所选账号的身份，请检查登录状态；缺少用户身份时请重新浏览器登录。本轮未发送业务请求或直连请求。'},
  BRIDGE_TRANSPORT:{status:502,message:'豆包签名请求连接失败，请检查官方客户端后重试。本轮未回退直连。'},
}
export function publicError(error:unknown):{status:number;error:string;code:string}{
  if(error instanceof InputError||error instanceof HttpError||error instanceof AuthError)return{status:error.status,error:error.message,code:error.code}
  if(error instanceof DoubaoError){
    if(error.code==='TEXT_OUTPUT_UNCONFIRMED')return{status:502,error:'测试未收到可用的文本回复。',code:error.code}
    if(error.code==='IMAGE_INPUT_UNCONFIRMED')return{status:502,error:'模型未正确识别样例图片的主体颜色，图片输入能力尚未确认。',code:error.code}
    if(error.code==='IMAGE_READ_TIMEOUT')return{status:504,error:'读取本地图片附件超时（60 秒），请减少图片数量或重新上传后重试。',code:error.code}
    if(error.code==='IMAGE_OUTPUT_UNCONFIRMED')return{status:502,error:'豆包未返回可用的生成图片，生图测试未通过。',code:error.code}
    if(error.code==='USER_CONFIRMATION_REQUIRED')return{status:409,error:'请在豆包客户端处理确认，然后重新发起。',code:error.code}
    if(error.code==='USER_CONFIRMATION_STOPPED')return{status:409,error:'已停止等待，请在豆包客户端核对操作状态。',code:error.code}
    if(error.code==='USER_CONFIRMATION_EXPIRED')return{status:409,error:'等待确认已过期，请在豆包客户端核对操作状态。',code:error.code}
    if(error.code==='HISTORY_TRANSFER_REQUIRED')return{status:409,error:'跨账号发送历史需要在设置中确认，请确认后手动重试。',code:error.code}
  }
  if(error instanceof WorkRequestError)return{status:error.status??400,error:formatWorkRequestError(error),code:error.code}
  if(error instanceof WorkRiskDiagnosticError)return{status:error.status??429,error:`${error.message} ${formatWorkRiskDiagnostics(error)}`,code:error.code}
  if(error instanceof WorkTimeoutError)return{status:504,error:formatWorkTimeoutError(error),code:'TIMEOUT'}
  if(error instanceof WorkCooldownError)return{status:429,error:new WorkCooldownError(error.retryAfterMs??120000).message,code:'REQUEST_COOLDOWN'}
  // A diagnosed unavailability already says which machine state produced it, and
  // the public table below would throw that away. Only this subclass is allowed
  // through, so an undiagnosed throw still gets the fixed sentence.
  if(error instanceof BridgeUnavailableError)return{status:503,error:error.message,code:'BRIDGE_UNAVAILABLE'}
  if(error instanceof DoubaoError&&Object.hasOwn(BRIDGE_PUBLIC_ERRORS,error.code)){const safe=BRIDGE_PUBLIC_ERRORS[error.code];return{status:safe.status,error:safe.message,code:error.code}}
  if(error instanceof DoubaoError&&['BRIDGE_RESTART_REQUIRED','BRIDGE_QUIT_FAILED'].includes(error.code))return{status:409,error:error.message,code:error.code}
  const e=error as {status?:number;code?:string|number;name?:string}
  if(e?.code==='GENERATION_UNCONFIRMED')return{status:409,error:'上一笔豆包生成的停止结果尚未确认，已暂停后续请求。请先在官方客户端核对生成状态，确认结束后重新登录以恢复。',code:'GENERATION_UNCONFIRMED'}
  if(e?.code==='REQUEST_COOLDOWN')return{status:429,error:'该账号请求正在冷却，请稍后手动再试；本轮未发送或重放模型请求。',code:'REQUEST_COOLDOWN'}
  if(e?.code==='REQUEST_QUEUE_UNAVAILABLE')return{status:503,error:'该账号请求队列暂不可用，请稍后再试。',code:'REQUEST_QUEUE_UNAVAILABLE'}
  if(e?.code==='ACCOUNT_CHANGED')return{status:409,error:'账号已移除或会话已更新，请重新发起请求。',code:'ACCOUNT_CHANGED'}
  if(e?.status===401||(e?.status===403&&e?.code==='AUTH')||['SESSION_EXPIRED','NOT_LOGGED_IN','UNAUTHORIZED','AUTH_EXPIRED'].includes(String(e?.code)))return{status:401,error:'豆包未接受当前登录会话，请重新登录并完成页面验证。',code:'SESSION_EXPIRED'}
  if(['RISK_CONTROL','RISK_CHALLENGE'].includes(String(e?.code)))return{status:429,error:'豆包未接受本次请求的安全校验。官方客户端正常时应核对插件请求环境；仅在官方页面实际出现验证时手动处理。',code:'RISK_CONTROL'}
  if(['REQUEST_RESTRICTED','710022004'].includes(String(e?.code)))return{status:429,error:'豆包暂时限制了本次请求，具体原因尚未确认。请核对原登录会话与官方页面状态；若页面出现人机验证，请手动完成。',code:'REQUEST_RESTRICTED'}
  if(e?.code==='REQUEST_RATE_LIMITED')return{status:429,error:'豆包暂时限制了本次请求频率，请降低并发并稍后重试。',code:'REQUEST_RATE_LIMITED'}
  if(e?.status===429||['RATE_LIMITED','ACCOUNT_RATE_LIMITED','QUOTA_EXHAUSTED','QUOTA_EXCEEDED'].includes(String(e?.code)))return{status:429,error:'豆包工作额度不足或请求受限，请在豆包官方页面查看额度，或稍后重试。',code:'RATE_LIMITED'}
  if(e?.code==='IDENTITY_INCOMPLETE')return{status:400,error:'会话缺少同次登录的工作请求参数。请重新登录，在打开的豆包窗口切到「工作」并手动发送一条消息。',code:'IDENTITY_INCOMPLETE'}
  if(e?.code==='CHECKIN_REWARD_FAILED')return{status:502,error:'豆包已记录今日签到，但奖励发放失败，请在豆包官方页面查看。',code:'CHECKIN_REWARD_FAILED'}
  if(e?.code==='CHECKIN_UNCONFIRMED')return{status:502,error:'豆包尚未确认签到及奖励结果，请在豆包官方页面检查后重试。',code:'CHECKIN_UNCONFIRMED'}
  if(e?.name==='AbortError'||e?.name==='TimeoutError'||e?.code==='TIMEOUT')return{status:504,error:'请求已取消或超时，请检查网络后重试。',code:'TIMEOUT'}
  if(error instanceof CheckinRequestError){
    const phase={activity:'读取签到活动',claim:'提交签到',verification:'确认签到结果'}[error.phase]
    const details:string[]=[],httpStatus=error.httpStatus
    if(typeof httpStatus==='number'&&Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599)details.push(`HTTP ${httpStatus}`)
    if([710010202,710010702].includes(error.upstreamCode??-1))details.push(`上游错误码 ${error.upstreamCode}`)
    if(error.code==='INVALID_RESPONSE')details.push('响应格式不兼容')
    if(error.code==='TRANSPORT')details.push('网络连接失败')
    const advice=error.code==='TRANSPORT'?'请检查网络或代理后重试。':httpStatus===404?'签到接口不存在或尚未开放，可能需要更新插件。':httpStatus!==undefined&&httpStatus>=500?'豆包签到服务暂时不可用，请稍后重试。':'请在豆包官方页面确认签到入口，并重新登录以采集完整工作请求身份。'
    return{status:502,error:`${phase}失败${details.length?`（${details.join('，')}）`:''}。${advice}`,code:'CHECKIN_UPSTREAM_ERROR'}
  }
  return{status:502,error:'豆包工作服务请求失败。请检查登录状态、网络和账号权限；私有接口发生变化时可能需要更新插件。',code:'UPSTREAM_ERROR'}
}
export interface ServiceOptions {
  store?:DockStore
  onModelsUpdated?:()=>void
  /** Drop only this local account's cursors after explicit removal and final generation cleanup. */
  forgetAccountConversations?:(accountId:string)=>void
  createClient?:(account:Account)=>DoubaoClient
  /** @internal Only isolated account transports in offline simulations may enable failover. */
  accountSwitchSupported?:boolean
  /** Shared strict transport options for every account API. Offline tests inject createClient. */
  clientOptions?:Partial<DoubaoClientOptions>
  createLogin?:(options:BrowserLoginOptions)=>BrowserLoginManager
  getHostService?:(name:string)=>unknown
  reviewerEnabled?:boolean
  preview?:boolean
  /** @internal Browser transport injection for deterministic offline tests. */
  checkinBrowser?:typeof checkinWithBrowser
  /** @internal Read-only browser transport injection for deterministic offline tests. */
  checkinStatusBrowser?:typeof getCheckinStatusWithBrowser
  /** @internal Use an injected client for offline check-in tests; never read from host config. */
  checkinForTests?:boolean
  projectId?:string
  /** Used when projectId is empty: lookup by exact name, creating it on first use. */
  projectName?:string
  /** Settings panel palette: auto follows host/system, light/dark explicitly override host aliases. */
  theme?:'auto'|'light'|'dark'
}
export class DockService {
  readonly store:DockStore
  readonly login:BrowserLoginManager
  readonly historyTransfers=new HistoryTransferGate()
  readonly confirmations=new WorkConfirmations()
  readonly gallery:Gallery
  readonly shares:ShareImport
  readonly studioWeb=new StudioWeb()
  private readonly studioBusy=new Set<string>()
  private disposed=false
  private readonly lifecycleController=new AbortController()
  private readonly schedulerBindings=new Map<string,{owner:string;unsubscribe:()=>void}>()
  get signal():AbortSignal{return this.lifecycleController.signal}
  private readonly accountSwitchingSupported:boolean
  private readonly desktopAccountSwitchSupported:boolean
  private switchingDesktop=false
  private readonly accountPool=createAccountPool({snapshot:()=>{
    const snapshot=this.store.snapshot('accounts','activeAccountId','autoSwitch','accountPoolIds')
    return{...snapshot,autoSwitch:snapshot.autoSwitch&&this.accountSwitchingSupported}
  },onSwitch:(change)=>{
    const from=change.fromId?this.store.account(change.fromId):undefined,to=this.store.account(change.toId)
    this.record('account.autoswitch','success',{category:'account',source:'auto',title:'本次请求自动选择备用账号',...this.accountActivity(to),fromId:change.fromId??undefined,toId:change.toId,fromLabel:from?.label,toLabel:to?.label,switchReason:{selection:'手动选择的账号未入池',insufficient:'账号额度不足',rate_limited:'账号级限流'}[change.reason]})
    this.notify()
  }})
  private pendingLabel:string|undefined
  private pendingVerification:Account|undefined
  private readonly projectCache=new Map<string,{accountId:string;session:string;projectId:string;at:number}>()
  private readonly projectPending=new Map<string,ProjectPending>()
  private sessionSource:Account['source']='browser'
  private accountImportPending=false
  private accountImportController:AbortController|undefined
  private readonly accountCheckPending=new Map<string,{session:string;operation:Promise<Health>;controller:AbortController}>()
  private readonly accountAuthFailures=new Map<string,number>()
  // Order successful writes by request start, independently of the wall clock.
  private refreshSequence=0
  private lastCatalogWrite=0
  private readonly lastQuotaWrite=new Map<string,number>()
  private readonly checkinPending=new Map<string,{session:string;operation:Promise<CheckinStatus>;controller:AbortController;source:'manual'|'auto'}>()
  private readonly recordedCheckinClaims=new WeakSet<CheckinStatus>()
  private readonly checkinEnabled:boolean
  private readonly checkinClientForTests:boolean
  private checkinTimer:ReturnType<typeof setInterval>|undefined
  private checkinBrowserRun:Promise<void>=Promise.resolve()
  private checkinGeneration=0
  private autoCheckinRun:Promise<void>|undefined
  constructor(private readonly options:ServiceOptions={}){
    this.store=options.store??new DockStore()
    this.gallery=new Gallery(this.store.directory)
    this.shares=new ShareImport(options.getHostService??(()=>undefined))
    let createdLogin:BrowserLoginManager|undefined
    try{
    for(const account of this.store.snapshot('accounts').accounts)this.bindScheduler(account)
    // The production bridge signs only for the official client's current user.
    // An injected account-scoped client is reserved for isolated/offline transports.
    this.accountSwitchingSupported=options.accountSwitchSupported===true&&typeof options.createClient==='function'
    const client=options.clientOptions
    this.desktopAccountSwitchSupported=!options.preview&&!options.createClient&&!client?.requestForTests&&client?.bridge!==false
      &&typeof (client?.bridgeTransport??liveBridge).switchAccount==='function'
    this.checkinClientForTests=options.checkinForTests===true&&typeof options.createClient==='function'
    this.checkinEnabled=true
    const authOptions:BrowserLoginOptions={directory:this.store.directory,onSession:(secret,identity)=>{
      if(this.disposed)throw new HttpError(409,'插件已停用，请重新启用后登录。','DISPOSED')
      if(this.accountImportPending)throw new HttpError(409,'账号导入进行中，请稍后再登录。','IMPORT_BUSY')
      const recovery=this.pendingVerification
      if(recovery){
        const current=this.store.account(recovery.id)
        if(!current||current.identity?.userId!==recovery.identity?.userId||identity.userId!==recovery.identity?.userId||(!this.sameSession(recovery)&&accountSessionVersion(current)!==accountSessionVersion({...current,session:secret})))throw new AuthError('所选账号已移除或会话已更新，已停止恢复。请重新打开该账号的验证页面。','ACCOUNT_CHANGED',409)
      }
      const saved=this.store.saveSession(secret,identity,this.pendingLabel,this.sessionSource),account=this.store.account(saved.id)
      if(account)this.bindScheduler(account)
      resumeAccountScheduler(saved.id)
      this.accountPool.clear()
      this.record('account.login','success',{category:'account',source:'manual',...(recovery?{title:'账号重新验证完成',detail:'已保存同账号会话并解除本地暂停；原请求需手动重试。'}:{}),...this.accountActivity(account)});this.notify()
      if(recovery){this.clearProjectResolution(saved.id);return}
      if(account)this.checkAddedAccount(account)
      this.clearProjectResolution(saved.id)
      if(account)void this.resolveProject(account).catch(()=>{})
      void this.refreshModels().catch(error=>{this.recordError('models.discover',error,{category:'model',source:'auto',...this.accountActivity(account)})})
      void this.runAutoCheckin().catch(error=>{this.recordError('checkin.auto',error,{category:'checkin',source:'auto'})})
    }}
    this.login=createdLogin=options.createLogin?.(authOptions)??new BrowserLoginManager(authOptions)
    this.startAutoCheckin()
    const account=this.getAccount()
    if(account)void this.resolveProject(account).catch(()=>{})
    }catch(error){
      this.disposed=true;this.lifecycleController.abort();this.confirmations.cancel();clearInterval(this.checkinTimer)
      for(const binding of this.schedulerBindings.values())binding.unsubscribe()
      this.schedulerBindings.clear()
      try{void Promise.resolve(createdLogin?.cancel()).catch(()=>{})}catch{/* Keep the initialization failure. */}
      throw error
    }
  }
  async review(prompt:string,signal:AbortSignal) {
    if (!this.options.reviewerEnabled || this.disposed) throw new InputError('未开启豆包独立子智能体。')
    const account=this.requireAccount()
    return (await runStudio(this,account,{mode:'review',prompt},AbortSignal.any([this.signal,signal]))).answer
  }
  private startAutoCheckin():void{
    if(this.disposed||!this.store.snapshot('autoCheckin').autoCheckin)return
    if(!this.checkinTimer){
      this.checkinTimer=setInterval(()=>{void this.runAutoCheckin().catch(error=>{this.recordError('checkin.auto',error,{category:'checkin',source:'auto'})})},60_000)
      this.checkinTimer.unref?.()
    }
    void this.runAutoCheckin().catch(error=>{this.recordError('checkin.auto',error,{category:'checkin',source:'auto'})})
  }
  getAccount=():Account|undefined=>{const account=this.store.account();if(account&&!this.disposed)this.bindScheduler(account);return account}
  getModelProfileId=():string|null=>{
    const state=this.store.snapshot('activeAccountId','autoSwitch')
    return state.activeAccountId&&!(state.autoSwitch&&this.accountSwitchingSupported)?state.activeAccountId:null
  }
  getModelRevision=()=>this.store.snapshot('modelRevision').modelRevision
  getModels=():ModelConfig[]=>this.store.modelsFor(this.getModelProfileId())
  project=():{projectId:string;projectName?:string}|undefined=>{
    const projectId=this.options.projectId?.trim()
    if(!projectId||!/^\d{1,32}$/.test(projectId))return undefined
    const projectName=this.options.projectName?.trim().slice(0,200)
    return{projectId,...(projectName?{projectName}:{})}
  }
  /** Resolve a name-only project before a new conversation is created. */
  resolveProject=async(account:Account,signal?:AbortSignal):Promise<ProjectBinding|undefined>=>{
    signal?.throwIfAborted()
    const fixed=this.project()
    if(fixed)return fixed
    const name=this.options.projectName?.trim().slice(0,200)
    if(!name||!this.isAccountCurrent(account))return undefined
    const key=JSON.stringify([account.id,name]),session=JSON.stringify(account.session)
    const cached=this.projectCache.get(key)
    const age=cached?Date.now()-cached.at:NaN
    if(cached&&cached.session===session&&age>=0&&age<10*60_000)return{projectId:cached.projectId,projectName:name}
    let pending=this.projectPending.get(key)
    if(pending&&pending.session!==session){pending.controller.abort();this.projectPending.delete(key);pending=undefined}
    if(!pending){
      const entry:ProjectPending={accountId:account.id,session,controller:new AbortController(),waiters:0,promise:Promise.resolve(undefined)}
      entry.promise=(async()=>{
        try{
          const project=await this.client(account).resolveProjectByName(name,entry.controller.signal)
          entry.controller.signal.throwIfAborted()
          if(!this.isAccountCurrent(account))return undefined
          this.projectCache.set(key,{accountId:account.id,session,projectId:project.projectId,at:Date.now()})
          return{projectId:project.projectId,projectName:name}
        }catch(error){
          entry.controller.signal.throwIfAborted()
          if(error instanceof DoubaoError&&(error.code.startsWith('BRIDGE_')||['RISK_CHALLENGE','REQUEST_RESTRICTED','REQUEST_RATE_LIMITED','REQUEST_COOLDOWN','ACCOUNT_CHANGED','AUTH'].includes(error.code)))throw error
          return undefined
        }
      })().finally(()=>{if(this.projectPending.get(key)===entry)this.projectPending.delete(key)})
      this.projectPending.set(key,entry)
      pending=entry
    }
    // Each caller can leave a shared lookup independently. Stop upstream work
    // once nobody needs it, including the gap between listing and creation.
    pending.waiters++
    let left=false
    const leave=()=>{
      if(left)return
      left=true
      if(--pending.waiters===0&&this.projectPending.get(key)===pending){this.projectPending.delete(key);pending.controller.abort()}
    }
    let abort:(()=>void)|undefined
    try{
      if(!signal)return await pending.promise
      return await new Promise<ProjectBinding|undefined>((resolve,reject)=>{
        abort=()=>{leave();reject(signal.reason)}
        signal.addEventListener('abort',abort,{once:true})
        pending.promise.then(resolve,reject)
        if(signal.aborted)abort()
      })
    }finally{
      if(abort)signal?.removeEventListener('abort',abort)
      leave()
    }
  }
  private clearProjectResolution(accountId?:string):void{
    for(const[key,pending]of this.projectPending)if(accountId===undefined||pending.accountId===accountId){this.projectPending.delete(key);pending.controller.abort()}
    for(const[key,cached]of this.projectCache)if(accountId===undefined||cached.accountId===accountId)this.projectCache.delete(key)
  }
  isAccountCurrent=(account:Account):boolean=>!this.disposed&&this.sameSession(account)
  bindAccountPool=(signal?:AbortSignal)=>this.accountPool.bind(signal)
  private bindScheduler(account:Account):void{
    const owner=requestBarrierKey(account),existing=this.schedulerBindings.get(account.id)
    if(existing?.owner===owner)return
    existing?.unsubscribe()
    const scheduler=getAccountScheduler(account.id)
    const save=(error:Error|undefined)=>{
      const code=(error as{code?:string}|undefined)?.code
      this.store.saveRequestBarrier(account,error?{code:code==='GENERATION_UNCONFIRMED'?'GENERATION_UNCONFIRMED':code==='REQUEST_RESTRICTED'?'REQUEST_RESTRICTED':'RISK_CHALLENGE',recordedAt:new Date().toISOString()}:undefined)
    }
    const restored=this.store.requestBarrier(account)??(this.store.requestIntent(account)?{code:'GENERATION_UNCONFIRMED' as const,recordedAt:new Date().toISOString()}:undefined)
    if(restored&&!scheduler.pauseReason)scheduler.pause(new DoubaoError(restored.code==='GENERATION_UNCONFIRMED'?'上一笔生成结果尚未确认，请在官方客户端核对后重新登录。':'账号需要重新验证登录，请完成官方验证后重新登录。',restored.code,409,undefined,true))
    if(scheduler.pauseReason)save(scheduler.pauseReason)
    this.schedulerBindings.set(account.id,{owner,unsubscribe:scheduler.onPause(save)})
  }
  /** The Host and management API share the same durable dispatch boundary. */
  createGenerationClient=(account:Account):DoubaoClient=>this.client(account)
  private client(account:Account):DoubaoClient{
    this.bindScheduler(account)
    return this.options.createClient?.(account)??new DoubaoClient({...this.options.clientOptions,
      workTimeouts:this.options.clientOptions?.workTimeouts??(()=>this.store.snapshot('workTimeouts').workTimeouts),
      session:account.session,accountId:account.id,identity:account.identity,generationLifecycle:{
      beforeDispatch:()=>{
        if(this.disposed||!this.sameSession(account))throw new HttpError(409,'账号或插件状态已变化，本轮未派发。','ACCOUNT_CHANGED')
        return this.store.beginRequestIntent(account)
      },
      settled:(operationId,outcome)=>this.store.settleRequestIntent(account,operationId,outcome),
    }})
  }
  private async activateAccount(value:Record<string,unknown>,signal:AbortSignal){
    const id=text(value.id,'账号 ID'),account=this.store.account(id)
    if(!account)throw new InputError('账号不存在')
    if(value.syncDesktop!==undefined&&typeof value.syncDesktop!=='boolean')throw new InputError('同步到豆包必须为布尔值')
    const sync=value.syncDesktop===true
    const commit=()=>{
      this.store.mutate(d=>{
        d.activeAccountId=id
        if(sync){
          // A failed desktop check can also leave a synthetic check-in error.
          // Never clear a real claim, a pause, or a cooldown while switching.
          if(d.checkinChecks[id]?.code==='BRIDGE_ACCOUNT_MISMATCH')delete d.checkinChecks[id]
          if(d.health[id]?.state==='error'&&d.health[id]?.message?.startsWith('官方客户端与插件所选账号不一致'))delete d.health[id]
        }
      })
      this.accountPool.clear(id)
      this.record('account.activate','success',{category:'account',source:'manual',...this.accountActivity(account),...(sync?{detail:'已核对豆包客户端和插件账号。'}:{})})
      this.notify()
      return sync?{ok:true,desktopSynced:true}:{ok:true}
    }
    if(!sync)return commit()
    this.assertLoginIdle()
    if(!this.desktopAccountSwitchSupported)throw new HttpError(409,'当前连接不支持同步到豆包，请检查签名桥配置。','DESKTOP_SWITCH_UNSUPPORTED')
    const previous=this.store.snapshot('activeAccountId').activeAccountId
    const checkSelection=()=>{
      signal.throwIfAborted()
      if(this.disposed||previous!==this.store.snapshot('activeAccountId').activeAccountId||!this.sameSession(account)||this.store.account(id)?.identity?.userId!==account.identity?.userId)
        throw new DoubaoError('账号选择或登录会话已变化，请核对豆包账号后重试。','ACCOUNT_CHANGED',409,undefined,true)
    }
    const release=beginDesktopSwitch()
    this.switchingDesktop=true
    try{
      await this.client(account).syncDesktopAccount(signal,checkSelection)
      checkSelection()
      return commit()
    }finally{
      this.switchingDesktop=false
      release()
    }
  }
  private requireAccount():Account{const account=this.getAccount();if(!account)throw new HttpError(400,'请先登录豆包工作账号。','NO_ACCOUNT');return account}
  private queryAccounts():Account[]{
    const {accounts,activeAccountId}=this.store.snapshot('accounts','activeAccountId')
    // A shared official-client signer can only query the selected account.
    return this.accountSwitchingSupported?accounts:accounts.filter(account=>account.id===activeAccountId)
  }
  private record(action:string,status:'success'|'error',metadata:ActivityMetadata={}){if(this.disposed)return;try{this.store.activity(action,status,{outcome:status,...metadata})}catch{/* Never replace a completed operation with a logging failure. */}}
  private accountActivity(account:Pick<Account,'id'|'label'>|undefined):ActivityMetadata{return account?{accountId:account.id,accountLabel:account.label}:{}}
  private recordError(action:string,error:unknown,metadata:ActivityMetadata={}){const safe=publicError(error);this.record(action,'error',{...metadata,detail:safe.error,errorCode:safe.code})}
  /** Record only the public error and the account actually used by the failed request. */
  recordRequestError(error:unknown,account?:Account):void{this.recordError('models.request',error,{category:'model',source:'auto',...this.accountActivity(account)})}
  private recordBatch(action:string,category:NonNullable<ActivityMetadata['category']>,source:'manual'|'auto',items:ActivityItem[]):void{
    if(!items.length||this.disposed)return
    const failed=items.filter(item=>item.outcome==='error').length,claimed=items.filter(item=>item.outcome==='success'),already=items.filter(item=>item.outcome==='already').length,unavailable=items.filter(item=>item.outcome==='unavailable').length
    const outcome:NonNullable<ActivityMetadata['outcome']>=failed?(failed===items.length?'error':'partial'):claimed.length?'success':'info'
    const summary=category==='checkin'?['新增领取 '+claimed.length,already?'当日已签 '+already:'',unavailable?'无活动 '+unavailable:'',failed?'失败 '+failed:''].filter(Boolean).join(' · '):'成功 '+claimed.length+' · 失败 '+failed
    const single=items.length===1?items[0]:undefined
    this.record(action,failed?'error':'success',{category,source,outcome,title:category==='checkin'?(source==='auto'?'自动签到':'一键签到'):category==='quota'?'刷新工作额度':undefined,detail:'共 '+items.length+' 个账号 · '+summary,items,...(single?{accountId:single.accountId,accountLabel:single.accountLabel,errorCode:single.errorCode}:{}),...(category==='checkin'&&claimed.length&&claimed.every(item=>Number.isFinite(item.reward))?{reward:claimed.reduce((sum,item)=>sum+(item.reward??0),0)}:{})})
  }
  private recordCheckinResults(accounts:Account[],results:CheckinResult[],source:'manual'|'auto'):void{
    const byId=new Map(accounts.map(account=>[account.id,account]))
    const items:ActivityItem[]=results.flatMap<ActivityItem>(result=>{
      const account=byId.get(result.accountId)
      if(!account||!this.sameSession(account))return[]
      if(!result.ok)return[{accountId:account.id,accountLabel:account.label,outcome:'error' as const,detail:result.error,errorCode:result.code}]
      const checkin=result.checkin
      // Concurrent callers share one result object, and only one activity owns its reward.
      const outcome=checkin.status==='success'&&this.recordedCheckinClaims.has(checkin)?'already':checkin.status
      if(outcome==='success')this.recordedCheckinClaims.add(checkin)
      const detail=outcome==='already'?'当日已签到，未重复领取。':outcome==='unavailable'?'当前账号暂无可领取的签到活动。':checkin.message==='今日签到已完成，积分刷新失败，请稍后刷新额度。'?checkin.message:checkin.reward!==undefined?'签到已确认，新增 '+checkin.reward+' 积分。':'签到已确认，奖励数量未返回。'
      return[{accountId:account.id,accountLabel:account.label,outcome,detail,...(outcome==='success'&&checkin.reward!==undefined?{reward:checkin.reward}:{})}]
    })
    this.recordBatch('checkin.'+source,'checkin',source,items)
  }
  private assertLoginIdle(){if(this.disposed)throw new HttpError(409,'插件已停用，请重新启用后登录。','DISPOSED');if(this.accountImportPending)throw new HttpError(409,'账号导入进行中，请稍后再试。','IMPORT_BUSY');if(['starting','waiting'].includes(this.login.status().state))throw new HttpError(409,'请先完成或取消当前登录。','LOGIN_BUSY')}
  private notify(){if(this.disposed)return;try{this.options.onModelsUpdated?.()}catch{/* The persisted catalog remains authoritative. */}}
  /** Safe, body-free confirmation requests for the settings client. */
  historyTransferState(){return this.historyTransfers.list()}
  private accountRequests(accounts:Account[]):Record<string,AccountRequestStatus>{
    const entries:Array<[string,AccountRequestStatus]>=[]
    for(const account of accounts){
      const scheduler=getAccountScheduler(account.id),pause=scheduler.pauseReason
      const barrier=this.store.requestBarrier(account)
      // An intent can belong to a healthy generation still running. Startup
      // reconciliation converts abandoned intents to a barrier in bindScheduler.
      const rawCode=pause?(pause as{code?:string}).code:barrier?.code
      const retryAt=scheduler.retryAt
      if(pause||rawCode){
        const code:AccountRequestStatus['code']=rawCode==='GENERATION_UNCONFIRMED'||rawCode==='RISK_CHALLENGE'||rawCode==='REQUEST_RESTRICTED'?rawCode:'REQUEST_PAUSED'
        const message=code==='GENERATION_UNCONFIRMED'?'上一笔生成结果尚未确认，本地已暂停新请求。请先在官方客户端核对生成已结束，再打开验证页面重新核验。'
          :code==='RISK_CHALLENGE'?'此前请求未通过安全校验，本地已暂停后续请求。请核对官方页面状态，完成实际出现的验证后重新核验账号。'
          :code==='REQUEST_RESTRICTED'?'此前请求被豆包限制，具体原因尚未确认，本地已暂停后续请求。请核对官方页面状态后重新核验账号。'
          :'账号请求已在本地暂停，请核对官方页面状态后重新核验账号。'
        entries.push([account.id,{state:'paused',code,message,...(retryAt?{retryAt:new Date(retryAt).toISOString()}:{})}])
      }else if(retryAt)entries.push([account.id,{state:'cooldown',code:'REQUEST_COOLDOWN',message:'账号请求正在本地冷却，到期后可手动重试；插件不会自动重放原请求。',retryAt:new Date(retryAt).toISOString()}])
    }
    return Object.fromEntries(entries)
  }
  state(){
    const s=this.store.snapshot('accounts','activeAccountId','autoSwitch','accountPoolIds','modelRevision','workTimeouts','activities','quota','autoCheckin','creditWarning')
    const recovery=this.store.credentialRecovery(),profileId=this.getModelProfileId()
    return{
      ok:true,version:VERSION,provider:'doubao',reviewerEnabled:this.options.reviewerEnabled===true,theme:this.options.theme??'auto',
      accounts:this.store.publicAccounts(),accountRequests:this.accountRequests(s.accounts),
      accountVersions:Object.fromEntries(s.accounts.map(account=>[account.id,accountSessionVersion(account)])),
      accountCheckingIds:[...this.accountCheckPending.keys()],activeAccountId:s.activeAccountId,
      autoSwitch:s.autoSwitch&&this.accountSwitchingSupported,accountSwitchSupported:this.accountSwitchingSupported,
      desktopAccountSwitchSupported:this.desktopAccountSwitchSupported,
      ...(!this.accountSwitchingSupported?{accountSwitchUnsupportedReason:ACCOUNT_SWITCH_UNSUPPORTED_REASON}:{}),
      accountPoolIds:s.accountPoolIds,lastAccountSwitch:this.accountPool.lastSwitch,
      models:this.store.modelsFor(profileId),modelProfilesSupported:profileId!==null,modelRevision:s.modelRevision,workTimeouts:s.workTimeouts,
      activities:s.activities,quotas:s.quota,creditWarning:s.creditWarning,checkinEnabled:this.checkinEnabled,autoCheckin:s.autoCheckin,
      checkinPlans:this.checkinPlans(s.accounts,s.autoCheckin),historyTransfers:this.historyTransferState(),checkinTimezone:CHECKIN_TIMEZONE,
      configDir:this.store.directory,login:this.login.status(),...(recovery?{credentialRecovery:recovery}:{}),...(this.options.preview?{preview:true}:{}),
    }
  }
  diagnostics(){const s=this.store.snapshot('accounts','autoSwitch','accountPoolIds'),models=this.getModels(),recovery=this.store.credentialRecovery(),requests=Object.values(this.accountRequests(s.accounts)),bridge=lastBridgeDiagnosis(),binding=lastCredentialBinding();return{ok:true,report:{plugin:'dsh-doubao-dock',version:VERSION,provider:'doubao',connection:'doubao-work-session',runtime:process.version,platform:process.platform,accountCount:s.accounts.length,pausedAccountCount:requests.filter(status=>status.state==='paused').length,coolingAccountCount:requests.filter(status=>Boolean(status.retryAt)).length,autoSwitch:s.autoSwitch&&this.accountSwitchingSupported,accountSwitchSupported:this.accountSwitchingSupported,...(!this.accountSwitchingSupported?{accountSwitchUnsupportedReason:ACCOUNT_SWITCH_UNSUPPORTED_REASON}:{}),accountPoolCount:s.accountPoolIds.length,credentialSource:this.getAccount()?'local-session':'none',...(!binding?{}:{credentialBinding:binding}),modelCount:models.length,enabledModelCount:models.filter(m=>m.enabled).length,catalogSource:[...new Set(models.map(m=>m.source))],loginState:this.login.status().state,storage:process.platform==='win32'?'local-owner-only-file-dpapi':'local-owner-only-file-aes-gcm',...(recovery?{credentialRecovery:recovery}:{}),...(bridge?{bridge:{...bridge.state,checkedAt:new Date(bridge.at).toISOString()}}:{}),toolExecution:'harness-declared-tools-only',preview:Boolean(this.options.preview)}}}
  private exportAccounts(id:unknown):{ok:true;backup:AccountBackup}{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    const snapshot=this.store.snapshot(),accountId=id===undefined?undefined:text(id,'账号 ID')
    const accounts=accountId===undefined?snapshot.accounts:snapshot.accounts.filter(account=>account.id===accountId)
    if(!accounts.length)throw new InputError(accountId===undefined?'没有可导出的账号':'账号不存在')
    const backup:AccountBackup={format:ACCOUNT_BACKUP_FORMAT,version:1,exportedAt:new Date().toISOString(),accounts:accounts.map(account=>({label:account.label,session:account.session}))}
    if(Buffer.byteLength(JSON.stringify(backup,null,2)+'\n','utf8')>ACCOUNT_IMPORT_MAX_BYTES||Buffer.byteLength(JSON.stringify({backup}),'utf8')>ACCOUNT_IMPORT_MAX_BYTES)throw new HttpError(413,'账号备份超过 2 MiB 上限，请逐个导出账号。','BACKUP_TOO_LARGE')
    return{ok:true,backup}
  }
  private async importAccounts(value:unknown):Promise<Record<string,unknown>>{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    this.assertLoginIdle()
    const backup=validateAccountBackup(value)
    this.accountImportPending=true
    const controller=new AbortController()
    this.accountImportController=controller
    const browserVerification=!this.options.createClient
    try{
      const results:AccountImportResult[]=new Array(backup.accounts.length),verified:Array<VerifiedAccountImport|undefined>=new Array(backup.accounts.length)
      let cursor=0
      const workers=Array.from({length:Math.min(browserVerification?1:4,backup.accounts.length)},async()=>{
        while(!this.disposed){
          const index=cursor++;if(index>=backup.accounts.length)return
          const entry=backup.accounts[index]
          try{
            const account:Account={id:randomUUID(),label:entry.label,session:entry.session,source:'manual',createdAt:new Date().toISOString()}
            // Backup files deliberately contain no trusted identity. Verify their
            // own cookies in an owned browser; never label them as the desktop user.
            const identity=browserVerification
              ?await verifySessionInBrowser(entry.session,{directory:this.store.directory,signal:controller.signal})
              :await this.client(account).getIdentity()
            if(this.disposed)return
            const userId=typeof identity?.userId==='string'?identity.userId.trim():''
            if(!userId||userId.length>200||/[\u0000-\u001f]/.test(userId))throw new HttpError(400,'无法验证该会话的稳定用户身份，请重新登录后再导出。','IDENTITY_UNCONFIRMED')
            const safeIdentity:VerifiedAccountImport['identity']={userId}
            if(typeof identity.nickname==='string'&&identity.nickname.trim()&&identity.nickname.trim().length<=100&&!/[\u0000-\u001f]/.test(identity.nickname))safeIdentity.nickname=identity.nickname.trim()
            if(typeof identity.avatarUrl==='string'&&identity.avatarUrl.startsWith('https://')&&identity.avatarUrl.length<=2048&&!/[\u0000-\u001f]/.test(identity.avatarUrl))safeIdentity.avatarUrl=identity.avatarUrl
            verified[index]={...entry,identity:safeIdentity};results[index]={index,label:entry.label,ok:true}
          }catch(error){const safe=publicError(error);results[index]={index,label:entry.label,ok:false,error:safe.error,code:safe.code}}
        }
      })
      await Promise.all(workers)
      if(this.disposed)throw new HttpError(409,'插件已停用，未导入账号。','DISPOSED')
      if(['starting','waiting'].includes(this.login.status().state))throw new HttpError(409,'登录状态已变化，未导入账号，请完成或取消登录后重试。','LOGIN_BUSY')
      const committed=this.store.importAccounts(verified.filter((entry):entry is VerifiedAccountImport=>Boolean(entry)))
      for(const id of committed.changedSessionIds){this.clearProjectResolution(id);this.checkinPending.get(id)?.controller.abort();this.accountCheckPending.get(id)?.controller.abort()}
      for(const entry of verified){if(!entry)continue;const account=this.store.snapshot('accounts').accounts.find(account=>account.identity?.userId===entry.identity.userId);if(account){this.bindScheduler(account);resumeAccountScheduler(account.id)}}
      if(committed.added||committed.updated){this.accountPool.clear();this.notify()}
      const importedIds=new Set(verified.flatMap(entry=>entry?[entry.identity.userId]:[]))
      for(const account of this.store.snapshot('accounts').accounts)if(importedIds.has(account.identity?.userId??''))this.checkAddedAccount(account)
      return{...this.state(),added:committed.added,updated:committed.updated,failed:results.filter(result=>!result.ok).length,results}
    }finally{this.accountImportPending=false;if(this.accountImportController===controller)this.accountImportController=undefined}
  }
  async dispose(){this.disposed=true;this.lifecycleController.abort();this.confirmations.cancel();for(const[id,binding]of this.schedulerBindings)onAccountGenerationIdle(id,binding.unsubscribe);this.schedulerBindings.clear();this.accountImportController?.abort();this.clearProjectResolution();clearInterval(this.checkinTimer);for(const pending of this.checkinPending.values())pending.controller.abort();for(const pending of this.accountCheckPending.values())pending.controller.abort();await Promise.all([this.login.cancel(),this.studioWeb.dispose()])}
  private async refreshModels(interactive=false,signal=this.signal){
    const account=this.requireAccount(),sequence=++this.refreshSequence
    const rows=await this.client(account).listModels({prepareBridge:interactive,signal})
    signal.throwIfAborted()
    const current=this.getAccount();if(this.disposed||current?.id!==account.id||!this.sameSession(account))throw new HttpError(409,'账号已切换或会话已更新，请重新刷新当前账号的模型。','ACCOUNT_CHANGED')
    if(sequence<this.lastCatalogWrite)throw new HttpError(409,'模型配置已更新，已忽略较早的同步结果。请刷新后重试。','MODEL_CONFIG_CONFLICT')
    const previous=this.getModels()
    // Apply the same upstream rows to each independent set of saved preferences.
    this.store.mutate(d=>{
      d.models=discoveredCatalog(rows,d.models)
      for(const [id,profile] of Object.entries(d.modelProfiles??{}))d.modelProfiles![id]=discoveredCatalog(rows,profile)
    })
    this.lastCatalogWrite=sequence
    const currentModels=this.getModels()
    this.record('models.discover','success',{category:'model',source:interactive?'manual':'auto',...this.accountActivity(account),detail:'已同步 '+currentModels.length+' 个工作模型。'});this.notify()
    return{ok:true,count:currentModels.length,added:currentModels.filter(model=>!previous.some(old=>old.id===model.id)).length}
  }
  private sameSession(account:Account):boolean{const current=this.store.account(account.id);return Boolean(current&&JSON.stringify(current.session)===JSON.stringify(account.session))}
  reportAccountError(account:Account,error:unknown):void{
    if(this.disposed||!this.sameSession(account))return
    const safe=publicError(error)
    if(safe.code!=='SESSION_EXPIRED')return
    this.store.mutate(d=>{d.health[account.id]={state:'credentials',checkedAt:new Date().toISOString(),message:safe.error}})
    this.accountAuthFailures.set(account.id,(this.accountAuthFailures.get(account.id)??0)+1)
  }
  private async quota(account:Account,options:{prepareBridge?:boolean;signal?:AbortSignal}={}):Promise<QuotaSummary>{
    const signal=options.signal??this.signal
    const assertCurrent=()=>{
      if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
      signal.throwIfAborted()
      if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
    }
    assertCurrent()
    const sequence=++this.refreshSequence
    let quota:QuotaSummary
    try{quota=await this.client(account).getQuota({...options,signal})}
    catch(error){
      if(!signal.aborted&&sequence>(this.lastQuotaWrite.get(account.id)??0)){
        try{this.reportAccountError(account,error)}catch{/* Preserve the request failure. */}
      }
      throw error
    }
    assertCurrent()
    if(sequence<(this.lastQuotaWrite.get(account.id)??0)){
      const newer=this.store.snapshot('quota').quota[account.id]
      if(newer)return newer
    }
    this.store.mutate(d=>{d.quota[account.id]=quota})
    this.lastQuotaWrite.set(account.id,sequence)
    return quota
  }
  private async currentQuota(force=false,options:{prepareBridge?:boolean;signal?:AbortSignal}={}){const account=this.requireAccount(),cached=this.store.snapshot('quota').quota[account.id];const age=cached?Date.now()-Date.parse(cached.updatedAt):NaN,fresh=age>=0&&age<30000;const quota=!force&&fresh?cached:await this.quota(account,options);if(this.getAccount()?.id!==account.id||!this.sameSession(account))throw new HttpError(409,'账号已切换或会话已更新，请刷新当前账号额度。','ACCOUNT_CHANGED');return{ok:true,accountId:account.id,quota}}
  private async refreshQuotas(options:{prepareBridge?:boolean;signal?:AbortSignal}={}){
    options.signal?.throwIfAborted()
    const accounts=this.queryAccounts()
    if(!accounts.length)throw new InputError('请先登录豆包账号')
    const results:Array<{accountId:string;ok:true;quota:QuotaSummary}|{accountId:string;ok:false;error:string;code:string}>=new Array(accounts.length)
    let cursor=0
    const workers=Array.from({length:Math.min(4,accounts.length)},async()=>{
      while(!this.disposed&&!options.signal?.aborted){
        const index=cursor++;if(index>=accounts.length)return
        const account=accounts[index]
        try{
          const quota=await this.quota(account,options)
          if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
          results[index]={accountId:account.id,ok:true,quota}
        }catch(error){const safe=publicError(error);results[index]={accountId:account.id,ok:false,error:safe.error,code:safe.code}}
      }
    })
    await Promise.all(workers)
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    options.signal?.throwIfAborted()
    const succeeded=results.filter(result=>result.ok).length,failed=results.length-succeeded
    const errors=Object.fromEntries(results.flatMap(result=>result.ok?[]:[[result.accountId,result.error]]))
    const byId=new Map(accounts.map(account=>[account.id,account]))
    this.recordBatch('quota.refresh','quota','manual',results.flatMap(result=>{
      const account=byId.get(result.accountId)
      if(!account||!this.sameSession(account))return[]
      return[{accountId:account.id,accountLabel:account.label,outcome:result.ok?'success' as const:'error' as const,detail:result.ok?'工作额度已刷新。':result.error,...(!result.ok?{errorCode:result.code}:{})}]
    }))
    return{...this.state(),succeeded,failed,results,errors}
  }
  private assertCheckinSession(account:Account):void{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
  }
  private assertAutoCheckinReady(account:Account):void{
    const pending=this.checkinPending.get(account.id)
    if(pending?.source!=='auto')return
    const state=this.store.snapshot('autoCheckin','checkins','checkinChecks')
    if(!state.autoCheckin||!autoCheckinDue(state.checkins[account.id],Date.now(),state.checkinChecks[account.id])||this.accountImportPending||['starting','waiting'].includes(this.login.status().state)){
      pending.controller.abort(new AutoCheckinSkipped())
      pending.controller.signal.throwIfAborted()
    }
  }
  private completedCheckin(id:string,date:string):CheckinStatus|undefined{
    const state=this.store.snapshot('checkins','checkinChecks'),previous=state.checkins[id],observation=state.checkinChecks[id]
    if(previous?.date===date&&(previous.status==='success'||previous.status==='already'))return{...previous,status:'already',message:'今日已签到（本机记录）。'}
    if(observation?.date===date&&observation.status==='already')return{date,checkedAt:observation.checkedAt,status:'already',message:'官方活动已确认今日签到。'}
  }
  private checkinPlans(accounts:Account[],autoEnabled:boolean):Record<string,{state:'review'|'retry'|'blocked'|'done'|'pending';retryAt?:string;message?:string}>{
    const today=checkinDate(),now=Date.now(),snapshot=this.store.snapshot('checkins','checkinChecks')
    return Object.fromEntries(accounts.map(account=>{
      const claim=snapshot.checkins[account.id],observation=snapshot.checkinChecks[account.id]
      let state:'review'|'retry'|'blocked'|'done'|'pending'='pending',retryAt:string|undefined
      if((claim?.date===today&&claim.status!=='error')||(observation?.date===today&&(observation.status==='already'||observation.status==='unavailable')))state='done'
      else if(claim?.date===today&&claim.status==='error'&&CHECKIN_REVIEW_CODES.has(claim.code??'')){
        const checked=observation?.date===today&&observation.status==='pending'&&Date.parse(observation.checkedAt)>Date.parse(claim.checkedAt)
        state=checked?'retry':'review'
      }
      else if(claim?.date===today&&claim.status==='error'&&CHECKIN_BLOCKED_CODES.has(claim.code??''))state='blocked'
      else if(claim?.date===today&&claim.status==='error'&&CHECKIN_RETRY_CODES.has(claim.code??'')){
        state='retry'
        const due=Date.parse(claim.checkedAt)+CHECKIN_RETRY_DELAY_MS
        if(autoEnabled&&(claim.attempts??1)<3&&due>now)retryAt=new Date(due).toISOString()
      }else if(claim?.date===today&&claim.status==='error')state='blocked'
      else if(observation?.date===today&&observation.status==='error')state=CHECKIN_BLOCKED_CODES.has(observation.code??'')?'blocked':'pending'
      const message=state==='retry'&&CHECKIN_REVIEW_CODES.has(claim?.code??'')?'官方页面已确认今日尚未签到，可以安全重试。':claim?.date===today&&claim.status==='error'?claim.message:observation?.date===today&&observation.status==='error'?observation.message:undefined
      return[account.id,{state,...(retryAt?{retryAt}:{}),...(message?{message}:{})}]
    }))
  }
  private assertCheckinEnabled():void{if(!this.checkinEnabled)throw new HttpError(403,'签到功能尚未完成真实账号验证，暂时停用。','CHECKIN_DISABLED')}
  private async checkinAccount(account:Account,source:'manual'|'auto'):Promise<CheckinStatus>{
    this.assertCheckinEnabled()
    this.assertCheckinSession(account)
    const pending=this.checkinPending.get(account.id),session=JSON.stringify(account.session),requestedDate=checkinDate()
    if(pending){
      if(pending.session!==session||pending.controller.signal.aborted){
        // Wait for old browser cleanup before starting a renewed or explicit retry.
        pending.controller.abort()
        try{await pending.operation}catch{/* Its caller owns the previous session's failure. */}
        this.assertCheckinSession(account)
        if(this.checkinPending.get(account.id)===pending)this.checkinPending.delete(account.id)
        return this.checkinAccount(account,source)
      }
      if(source==='manual')pending.source='manual'
      const result=await pending.operation
      this.assertCheckinSession(account)
      // A completed claim belongs to its submission day, even if its response
      // arrived after the next day's request. Never replay a rejected operation.
      if(result.date<requestedDate&&checkinDate()===requestedDate)return this.checkinAccount(account,source)
      return result
    }
    const completed=this.completedCheckin(account.id,requestedDate)
    if(completed)return completed
    const controller=new AbortController(),operation=this.performCheckin(account,controller.signal)
    const entry={session,operation,controller,source}
    this.checkinPending.set(account.id,entry)
    try{return await operation}finally{if(this.checkinPending.get(account.id)===entry)this.checkinPending.delete(account.id)}
  }
  private queueCheckinBrowser(){
    const previous=this.checkinBrowserRun
    let release!:()=>void
    this.checkinBrowserRun=new Promise<void>(resolve=>{release=resolve})
    return{previous,release}
  }
  private async performCheckin(account:Account,signal:AbortSignal):Promise<CheckinStatus>{
    const simulated=this.checkinClientForTests||(this.options.preview===true&&typeof this.options.createClient==='function')
    const slot=simulated?undefined:this.queueCheckinBrowser()
    let checkin:CheckinStatus
    try{
      if(slot)await slot.previous
      signal.throwIfAborted()
      this.assertCheckinSession(account)
      this.assertAutoCheckinReady(account)
      // The preceding browser may have just confirmed today's status, or the
      // queue may have crossed midnight without any claim being submitted.
      const date=checkinDate(),completed=this.completedCheckin(account.id,date)
      if(completed)return completed
      const previous=this.store.snapshot('checkins').checkins[account.id]
      if(previous?.date===date&&previous.status==='error'){
        const plan=this.checkinPlans([account],false)[account.id]
        if(plan.state==='review')throw new HttpError(409,'签到结果仍待核对。请先在豆包官方页面确认今日签到和奖励状态，本次不会再次提交。','CHECKIN_REVIEW_REQUIRED')
        if(plan.state!=='retry')throw new HttpError(409,'此签到错误尚不能安全重试。请先检查登录状态和签到状态，确认后再操作。','CHECKIN_RETRY_BLOCKED')
      }
      checkin=await this.runCheckinAttempt(account,date,signal,simulated)
    }finally{slot?.release()}
    // A balance refresh must not keep the next browser waiting.
    if(checkin.status!=='unavailable'){
      try{await this.quota(account)}catch{
        this.assertCheckinSession(account)
        checkin.message='今日签到已完成，积分刷新失败，请稍后刷新额度。'
        this.store.mutate(d=>{d.checkins[account.id]=checkin})
      }
    }
    this.assertCheckinSession(account)
    return checkin
  }
  private async runCheckinAttempt(account:Account,date:string,signal:AbortSignal,simulated:boolean):Promise<CheckinStatus>{
    const previous=this.store.snapshot('checkins').checkins[account.id]
    let attempts=previous?.date===date?(previous.attempts??1)+1:1
    let submitted=false
    try{
      const onClaimSubmitted=()=>{
        signal.throwIfAborted()
        this.assertCheckinSession(account)
        // Loading can cross midnight; recheck the current source just before release.
        this.assertAutoCheckinReady(account)
        const claimDate=checkinDate()
        if(claimDate!==date){
          date=claimDate
          const current=this.store.snapshot('checkins').checkins[account.id]
          attempts=current?.date===date?(current.attempts??1)+1:1
        }
        // Persist before forwarding the claim so shutdown cannot erase an uncertain result.
        this.store.mutate(d=>{d.checkins[account.id]={date,checkedAt:new Date().toISOString(),status:'error',code:'CHECKIN_UNCONFIRMED',message:'签到请求即将提交，尚未确认领取及奖励结果。请先在豆包官方页面核对，勿重复提交。',attempts}})
        submitted=true
      }
      const result=simulated?await this.client(account).checkin(signal):await(this.options.checkinBrowser??checkinWithBrowser)({session:account.session,expectedUserId:account.identity?.userId,directory:this.store.directory,signal,onClaimSubmitted})
      // A returned result is confirmed, even if cancellation arrived during cleanup.
      this.assertCheckinSession(account)
      const checkin:CheckinStatus={date,checkedAt:new Date().toISOString(),status:result.status,attempts,
        message:result.message??(result.status==='unavailable'?'当前账号暂无可领取的签到活动。':result.status==='already'?'今日已签到。':'签到成功。'),
        ...(result.reward!==undefined?{reward:result.reward}:{})}
      // Claim confirmation and the optional balance refresh have independent outcomes.
      this.store.mutate(d=>{d.checkins[account.id]=checkin})
      return checkin
    }catch(error){
      this.assertCheckinSession(account)
      if(!submitted&&signal.reason instanceof AutoCheckinSkipped)throw signal.reason
      const previousReview=previous?.date===date&&['CHECKIN_UNCONFIRMED','CHECKIN_REWARD_FAILED'].includes(previous.code??'')?previous.code:undefined
      const needsReview=submitted||previousReview!==undefined
      // A later transport/upstream error cannot prove a forwarded claim had no effect.
      const reviewCode=!submitted&&previousReview==='CHECKIN_REWARD_FAILED'?'CHECKIN_REWARD_FAILED':'CHECKIN_UNCONFIRMED'
      const failure=needsReview&&publicError(error).code!=='CHECKIN_REWARD_FAILED'
        ?new HttpError(502,reviewCode==='CHECKIN_REWARD_FAILED'?'豆包已记录今日签到，但奖励发放失败，请先在豆包官方页面核对，勿重复提交。':'签到请求可能已提交，但尚未确认领取及奖励结果。请先在豆包官方页面核对，勿重复提交。',reviewCode):error
      const safe=publicError(failure)
      // A submitted claim must retain its review barrier when cancellation hides confirmation.
      if(signal.aborted&&!needsReview&&safe.code!=='CHECKIN_UNCONFIRMED')throw failure
      this.store.mutate(d=>{d.checkins[account.id]={date,checkedAt:new Date().toISOString(),status:'error',message:safe.error,code:safe.code,attempts}})
      throw failure
    }
  }
  private async checkinBatch(accounts:Account[],source:'manual'|'auto'):Promise<CheckinResult[]>{
    const results:CheckinResult[]=new Array(accounts.length)
    let cursor=0
    const generation=this.checkinGeneration
    // Real claims share a service-wide browser queue, including manual requests
    // arriving during an automatic batch. Offline simulations keep bounded workers.
    const simulated=this.checkinClientForTests||(this.options.preview===true&&typeof this.options.createClient==='function')
    const concurrency=simulated?4:1
    const workers=Array.from({length:Math.min(concurrency,accounts.length)},async()=>{
      while(true){
        const index=cursor++;if(index>=accounts.length)return
        const account=accounts[index]
        if(source==='auto'){
          if(this.disposed||generation!==this.checkinGeneration||!this.store.snapshot('autoCheckin').autoCheckin||this.accountImportPending||['starting','waiting'].includes(this.login.status().state))return
          const current=this.store.snapshot()
          if(!autoCheckinDue(current.checkins[account.id],Date.now(),current.checkinChecks[account.id]))continue
        }
        if(source==='manual'){
          const {checkins,checkinChecks}=this.store.snapshot('checkins','checkinChecks')
          const today=checkinDate(),claim=checkins[account.id],observation=checkinChecks[account.id]
          const unavailable=[observation,claim].find(row=>row?.date===today&&row.status==='unavailable')
          if(unavailable&&!this.completedCheckin(account.id,today)){
            results[index]={accountId:account.id,ok:true,checkin:{date:today,checkedAt:unavailable.checkedAt,status:'unavailable',message:unavailable.message}}
            continue
          }
        }
        try{results[index]={accountId:account.id,ok:true,checkin:await this.checkinAccount(account,source)}}
        catch(error){if(source==='auto'&&error instanceof AutoCheckinSkipped)continue;const safe=publicError(error);results[index]={accountId:account.id,ok:false,error:safe.error,code:safe.code}}
      }
    })
    await Promise.all(workers)
    const completed=results.filter(Boolean)
    const recorded=source==='manual'||(generation===this.checkinGeneration&&this.store.snapshot('autoCheckin').autoCheckin)?completed:completed.filter(result=>result.ok||result.code==='CHECKIN_UNCONFIRMED')
    this.recordCheckinResults(accounts,recorded,source)
    return completed
  }
  /** Check at startup, after login/enabling and each minute; run from 09:00 Beijing time. */
  async runAutoCheckin():Promise<void>{
    if(this.disposed||!this.store.snapshot('autoCheckin').autoCheckin||this.accountImportPending||['starting','waiting'].includes(this.login.status().state))return
    if(this.autoCheckinRun)return this.autoCheckinRun
    const run=async()=>{
      const snapshot=this.store.snapshot(),now=Date.now()
      const accounts=snapshot.accounts.filter(account=>autoCheckinDue(snapshot.checkins[account.id],now,snapshot.checkinChecks[account.id]))
      await this.checkinBatch(accounts,'auto')
    }
    const pending=run();this.autoCheckinRun=pending
    try{await pending}finally{if(this.autoCheckinRun===pending)this.autoCheckinRun=undefined}
  }
  private async checkinAll(){
    const accounts=this.store.snapshot('accounts').accounts
    if(!accounts.length)throw new InputError('请先登录豆包账号')
    const plans=this.checkinPlans(accounts,false)
    // Done rows are retained in the response summary. checkinAccount returns
    // their verified local/read-only state without submitting another claim.
    const safeAccounts=accounts.filter(account=>!['review','blocked'].includes(plans[account.id]?.state))
    const results=await this.checkinBatch(safeAccounts,'manual')
    const failed=results.filter(result=>!result.ok).length,skipped=results.filter(result=>result.ok&&result.checkin.status==='unavailable').length
    const errors=Object.fromEntries(results.flatMap(result=>result.ok?[]:[[result.accountId,result.error]]))
    return{...this.state(),succeeded:results.length-failed-skipped,failed,skipped,reviewCount:Object.values(plans).filter(plan=>plan.state==='review').length,blockedCount:Object.values(plans).filter(plan=>plan.state==='blocked').length,results,errors}
  }
  private async refreshCheckinStatus(account:Account,signal:AbortSignal){
    this.assertCheckinSession(account)
    // A read started before a submission must never clear its review barrier
    // by finishing afterwards. Serialize reads with account checks and claims.
    const slot=this.queueCheckinBrowser()
    let observation:CheckinCheck
    try{
      await slot.previous
      observation=await this.observeCheckin(account,signal)
      signal.throwIfAborted()
      this.assertCheckinSession(account)
      this.store.mutate(d=>{d.checkinChecks[account.id]=observation})
    }finally{slot.release()}
    const confirmed=observation.status==='pending'&&this.checkinPlans([account],false)[account.id]?.state==='retry'
    this.record('checkin.status',observation.status==='error'?'error':'success',{category:'checkin',source:'manual',...this.accountActivity(account),detail:confirmed?'官方活动页面已确认今日尚未签到。':observation.message})
    return{...this.state(),checkinCheck:observation,confirmedPending:confirmed}
  }
  private checkAddedAccount(account:Account):void{
    this.accountCheckPending.get(account.id)?.controller.abort()
    // Login and backup import have just verified this identity; only the new
    // account's remaining read-only checks run in the background.
    void this.checkAccount(account,true,account.identity).catch(()=>{/* Removed or renewed accounts discard their obsolete results. */})
  }
  private async checkAccount(account:Account,automatic=false,verifiedIdentity?:SessionIdentity):Promise<Health>{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
    const session=JSON.stringify(account.session),pending=this.accountCheckPending.get(account.id)
    if(pending?.session===session&&!pending.controller.signal.aborted)return pending.operation
    pending?.controller.abort()
    const snapshot=this.store.snapshot(),health=snapshot.health[account.id],age=Date.now()-Date.parse(health?.checkedAt??'')
    const cached=automatic&&health&&health.state!=='unknown'&&age>=0&&age<ACCOUNT_CHECK_INTERVAL_MS?health:undefined
    const observation=snapshot.checkinChecks[account.id],claim=snapshot.checkins[account.id],today=checkinDate()
    if(cached&&(observation?.date===today||(claim?.date===today&&(claim.status==='success'||claim.status==='already'))))return cached
    const controller=new AbortController(),operation=this.performAccountCheck(account,automatic,controller.signal,cached,verifiedIdentity),entry={session,operation,controller}
    this.accountCheckPending.set(account.id,entry)
    try{return await operation}finally{if(this.accountCheckPending.get(account.id)===entry)this.accountCheckPending.delete(account.id)}
  }
  private async observeCheckin(account:Account,signal:AbortSignal):Promise<CheckinCheck>{
    this.assertCheckinSession(account);signal.throwIfAborted()
    // A query failure never changes a claim's attempts or review barrier.
    const date=checkinDate()
    try{
      const result=await(this.options.checkinStatusBrowser??getCheckinStatusWithBrowser)({session:account.session,expectedUserId:account.identity?.userId,directory:this.store.directory,signal})
      this.assertCheckinSession(account);signal.throwIfAborted()
      return{date,checkedAt:new Date().toISOString(),status:result.status,message:result.message??(result.status==='already'?'官方活动已确认今日签到。':result.status==='pending'?'今日尚未签到。':'当前账号暂无可领取的签到活动。')}
    }catch(error){
      this.assertCheckinSession(account);signal.throwIfAborted()
      const safe=publicError(error)
      this.reportAccountError(account,error)
      return{date,checkedAt:new Date().toISOString(),status:'error',message:safe.error,code:safe.code}
    }
  }
  private async performAccountCheck(account:Account,automatic:boolean,signal:AbortSignal,cached?:Health,verifiedIdentity?:SessionIdentity):Promise<Health>{
    const started=Date.now(),authFailures=this.accountAuthFailures.get(account.id);let health:Health|undefined=cached,errorCode:string|undefined,identity=account.identity
    const assertCurrent=()=>{if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED');if(!this.sameSession(account)||signal.aborted)throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')}
    assertCurrent()
    if(!health){
      try{
        const profile=verifiedIdentity??await this.client(account).getIdentity(signal)
        assertCurrent()
        identity=readIdentity(profile,account.identity)
        health={state:'available',checkedAt:new Date().toISOString(),latencyMs:Math.max(0,Date.now()-started),message:'登录验证成功（只读检查）'}
        this.store.mutate(d=>{const row=d.accounts.find(a=>a.id===account.id);if(row)row.identity=identity})
        if(this.accountAuthFailures.get(account.id)===authFailures)try{await this.quota(account,{signal})}catch{/* Quota is independently optional. */}
      }
      catch(error){const safe=publicError(error);errorCode=safe.code;health={state:safe.code==='SESSION_EXPIRED'?'credentials':safe.status===429?'rate_limited':safe.code==='TIMEOUT'?'network':'error',checkedAt:new Date().toISOString(),message:safe.error}}
    }
    assertCurrent()
    if(this.accountAuthFailures.get(account.id)!==authFailures){const current=this.store.snapshot('health').health[account.id];if(current?.state==='credentials'){health=current;errorCode='SESSION_EXPIRED'}}
    let observation:CheckinCheck
    // Commit the observation before admitting the next queued claim.
    const slot=health.state==='available'&&this.accountAuthFailures.get(account.id)===authFailures?this.queueCheckinBrowser():undefined
    try{
      if(slot){await slot.previous;observation=await this.observeCheckin({...account,identity},signal)}
      else observation={date:checkinDate(),checkedAt:new Date().toISOString(),status:'error',message:health.message??'请先检查账号登录状态。',code:errorCode??({credentials:'SESSION_EXPIRED',rate_limited:'RATE_LIMITED',network:'TIMEOUT'}as Partial<Record<Health['state'],string>>)[health.state]??'ACCOUNT_UNAVAILABLE'}
      assertCurrent()
      // A real request's newer authentication failure takes precedence over this probe.
      if(this.accountAuthFailures.get(account.id)!==authFailures){const current=this.store.snapshot('health').health[account.id];if(current?.state==='credentials'){health=current;errorCode='SESSION_EXPIRED'}}
      const checkedHealth=health
      this.store.mutate(d=>{d.health[account.id]=checkedHealth;d.checkinChecks[account.id]=observation})
    }finally{slot?.release()}
    const failed=health.state!=='available'||observation.status==='error'
    this.record('connection.check',failed?'error':'success',{category:'connection',source:automatic?'auto':'manual',...this.accountActivity(account),detail:[health.message,observation.message].filter(Boolean).join(' · '),errorCode:health.state==='available'?observation.code:errorCode,outcome:health.state==='available'&&failed?'partial':failed?'error':'success',durationMs:health.latencyMs});return health
  }
  async dispatch(method:string,path:string,body:unknown={},context:{signal?:AbortSignal}={}):Promise<Record<string,unknown>>{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    context.signal?.throwIfAborted()
    const signal=context.signal?AbortSignal.any([context.signal,this.lifecycleController.signal]):this.lifecycleController.signal
    if(method==='GET'&&path==='/state')return this.state()
    if(method==='GET'&&path==='/diagnostics')return this.diagnostics()
    if(method==='GET'&&path==='/login/status')return{ok:true,...this.login.status(),login:this.login.status()}
    if(method==='GET'&&path==='/quota')return this.currentQuota(false,{signal})
    if(method!=='POST')throw new HttpError(405,'请求方法不受支持。','METHOD_NOT_ALLOWED')
    if(path==='/checkin')this.assertCheckinEnabled()
    if(path==='/checkin/all')this.assertCheckinEnabled()
    const value=object(body)
    if(this.switchingDesktop&&['/accounts/activate','/accounts/remove','/accounts/verify','/accounts/import','/accounts/import-file','/login/start'].includes(path))
      throw new HttpError(409,'正在同步豆包账号，请等切换完成后再操作。','DESKTOP_SWITCH_BUSY')
    switch(path){
      case'/login/start':{this.assertLoginIdle();this.pendingVerification=undefined;this.pendingLabel=value.label?text(value.label,'账号名称',80):undefined;this.sessionSource='browser';const login=this.login.start();return{ok:true,...login,login}}
      case'/login/cancel':{const login=await this.login.cancel();this.pendingVerification=undefined;return{ok:true,...login,login}}
      case'/studio/share':{
        if(this.options.preview)throw new InputError('独立预览不会读取外部会话。')
        if(value.action==='preview')return this.shares.preview(value.link,signal)
        if(value.action==='commit')return this.shares.commit(value.token,value.workspaceId,signal)
        throw new InputError('未知的分享操作。')
      }
      case'/studio/web':{
        if(this.options.preview)throw new InputError('独立预览不会打开真实豆包网页。')
        return this.studioWeb.act(value,signal)
      }
      case'/studio/gallery':{
        const {id}=this.requireAccount()
        if(value.accountId!==id)throw new InputError('当前账号已变化，请刷新画廊。')
        if(value.action==='list')return {ok:true,...this.gallery.list(id)}
        if(value.action==='read'||value.action==='zip')return {ok:true,...this.gallery.read(id,value.ids,value.action==='zip')}
        return {ok:true,...this.gallery.change(id,value.action,value.id,value.value)}
      }
      case'/studio/run':{
        if(this.options.preview)throw new InputError('独立预览不会发送真实创作请求。')
        const account=this.requireAccount()
        if(value.accountId!==account.id || value.accountVersion!==accountSessionVersion(account) || value.modelRevision!==this.getModelRevision())throw new InputError('账号或模型配置已变化，请刷新后重新选择。')
        if(this.studioBusy.has(account.id))throw new InputError('此账号仍有创作任务进行中，请勿重复提交。')
        this.studioBusy.add(account.id)
        try {
          const result=await runStudio(this,account,value,signal)
          if(!result.images.length)return result
          const saved=await this.gallery.save(account.id,String(value.prompt),result.images,signal).catch(()=>0)
          return {...result,saved}
        } finally { this.studioBusy.delete(account.id) }
      }
      case'/confirmations/list':{
        const sessionId=text(value.sessionId,'当前会话',512)
        const {activeAccountId}=this.store.snapshot('activeAccountId')
        const requests=this.historyTransfers.list(sessionId).filter(item=>item.toAccountId===activeAccountId&&!item.approved)
        const accounts=requests.length?this.store.snapshot('accounts').accounts:[]
        const name=(id:string)=>accounts.find(a=>a.id===id)?.label??'已移除账号'
        const transfers=requests
          .map(item=>({id:item.id,expiresAt:item.expiresAt,from:name(item.fromAccountId),to:name(item.toAccountId)}))
        return{ok:true,theme:this.options.theme??'auto',cards:this.confirmations.list(sessionId,activeAccountId),transfers}
      }
      case'/confirmations/answer':{
        const sessionId=text(value.sessionId,'当前会话',512),id=text(value.id,'确认编号',64)
        if(value.action!=='stop'&&value.action!=='handled')throw new InputError('请在官方客户端处理授权，然后选择继续或停止等待')
        if(!this.confirmations.answer(sessionId,this.store.snapshot('activeAccountId').activeAccountId,id,value.action))
          throw new HttpError(409,'当前确认已失效，请核对会话。','CONFIRMATION_EXPIRED')
        return{ok:true}
      }
      case'/conversations/transfer':{
        const id=text(value.id,'确认编号',64)
        if(typeof value.allow!=='boolean')throw new InputError('请明确选择是否允许发送会话历史')
        if(value.sessionId!==undefined&&!this.historyTransfers.list(text(value.sessionId,'当前会话',512)).some(item=>item.id===id&&!item.approved&&item.toAccountId===this.store.snapshot('activeAccountId').activeAccountId))
          throw new HttpError(409,'会话历史确认已失效。','HISTORY_TRANSFER_EXPIRED')
        try{this.historyTransfers.confirm(id,value.allow)}catch(error){throw new HttpError(409,error instanceof Error?error.message:'会话历史确认已过期，请重新发起请求。','HISTORY_TRANSFER_EXPIRED')}
        return{...this.state(),historyTransfers:this.historyTransferState()}
      }
      case'/accounts/verify':{
        this.assertLoginIdle()
        const account=this.store.account(text(value.id,'账号 ID'))
        if(!account)throw new InputError('账号不存在')
        if(!account.identity?.userId)throw new AuthError('所选账号缺少已验证身份，请重新登录。','IDENTITY_UNCONFIRMED',409)
        this.pendingVerification=account;this.pendingLabel=undefined;this.sessionSource=account.source
        const login=this.login.startVerification({initialSession:account.session,expectedUserId:account.identity.userId})
        return{ok:true,...login,login}
      }
      case'/login/confirm':{
        if(!this.pendingVerification||!this.sameSession(this.pendingVerification))throw new AuthError('所选账号已移除或会话已更新，请重新打开验证页面。','ACCOUNT_CHANGED',409)
        const login=this.login.confirmVerification();return{ok:true,...login,login}
      }
      case'/accounts/import':{
        this.assertLoginIdle();this.pendingVerification=undefined
        this.pendingLabel=value.label?text(value.label,'账号名称',80):undefined;this.sessionSource='manual'
        const query=value.query===undefined?undefined:object(value.query) as Record<string,string>
        const login=await this.login.importCookie(text(value.cookie,'Cookie',32768),{userAgent:text(value.userAgent,'User-Agent',1024),...(value.secChUa?{secChUa:text(value.secChUa,'sec-ch-ua',1024)}:{}),...(query?{query}:{})});return{ok:true,...login,login}
      }
      case'/accounts/export':return this.exportAccounts(value.id)
      case'/accounts/import-file':return this.importAccounts(value.backup)
      case'/accounts/save':{const id=text(value.id,'账号 ID');this.store.rename(id,value.label);this.record('account.rename','success',{category:'account',source:'manual',...this.accountActivity(this.store.account(id))});return{ok:true}}
      case'/accounts/auto-switch':{
        if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
        if(value.enabled===undefined&&value.accountIds===undefined)throw new InputError('请提供自动切换开关或入池账号')
        if(value.enabled!==undefined&&typeof value.enabled!=='boolean')throw new InputError('账号自动切换开关必须为布尔值')
        if(value.enabled===true&&!this.accountSwitchingSupported)throw new HttpError(409,ACCOUNT_SWITCH_UNSUPPORTED_REASON,'ACCOUNT_SWITCH_UNSUPPORTED')
        const snapshot=this.store.snapshot(),enabled=this.accountSwitchingSupported&&(value.enabled===undefined?snapshot.autoSwitch:value.enabled as boolean)
        if(value.accountIds!==undefined&&(!Array.isArray(value.accountIds)||value.accountIds.length>50||value.accountIds.some(id=>typeof id!=='string'||!snapshot.accounts.some(a=>a.id===id))))throw new InputError('账号池包含无效或不存在的账号，请刷新后重试')
        const ids=value.accountIds===undefined?[...snapshot.accountPoolIds]:[...new Set(value.accountIds as string[])]
        if(enabled&&!ids.length){
          if(value.enabled!==true||snapshot.autoSwitch)throw new InputError('自动切换开启时至少保留一个入池账号')
          const initial=snapshot.accounts.find(a=>a.id===snapshot.activeAccountId)??snapshot.accounts[0]
          if(!initial)throw new InputError('请先添加账号，再开启自动切换')
          ids.push(initial.id)
        }
        this.store.mutate(d=>{d.autoSwitch=enabled;d.accountPoolIds=ids});this.accountPool.clear();this.notify()
        this.record('account.switchsettings','success',{category:'account',source:'manual',detail:enabled?'已开启自动选择，参与账号 '+ids.length+' 个。':'已关闭账号自动选择。'});return this.state()
      }
      case'/accounts/activate':return this.activateAccount(value,signal)
      case'/accounts/remove':{
        const id=text(value.id,'账号 ID'),account=this.store.account(id)
        if(!account)throw new InputError('账号不存在')
        if(value.deleteGallery!==true && this.gallery.list(id).items.length)
          throw new HttpError(409,'移除账号会永久删除此账号本机画廊中的全部作品、收藏和提示词。请先备份需要保留的作品。','GALLERY_DELETE_CONFIRMATION_REQUIRED')
        this.store.mutate(d=>{
          d.accounts=d.accounts.filter(a=>a.id!==id)
          delete d.health[id];delete d.quota[id];delete d.checkins[id];delete d.checkinChecks[id]
          d.accountPoolIds=d.accountPoolIds.filter(member=>member!==id)
          if(d.modelProfiles)delete d.modelProfiles[id]
          if(!d.accountPoolIds.length)d.autoSwitch=false
          if(d.activeAccountId===id)d.activeAccountId=d.accounts[0]?.id??null
        })
        this.confirmations.cancel(id)
        retireAccountScheduler(id)
        this.clearProjectResolution(id);this.accountPool.clear(id);this.accountAuthFailures.delete(id);this.lastQuotaWrite.delete(id)
        this.checkinPending.get(id)?.controller.abort();this.accountCheckPending.get(id)?.controller.abort()
        const metadata=this.accountActivity(account)
        try { this.gallery.forget(id) } catch {
          this.record('account.cleanup','error',{category:'account',source:'auto',...metadata,detail:'清理本机画廊失败，请检查数据目录。',errorCode:'GALLERY_REMOVE_FAILED'})
        }
        this.record('account.remove','success',{category:'account',source:'manual',...metadata})
        // A late ACK can still write a cursor. Keep observing critical state until
        // the adapter releases its lease, then retire only this local binding.
        const binding=this.schedulerBindings.get(id)
        onAccountGenerationIdle(id,()=>{
          binding?.unsubscribe()
          if(this.schedulerBindings.get(id)===binding)this.schedulerBindings.delete(id)
          try{this.options.forgetAccountConversations?.(id)}
          catch{
            this.record('account.cleanup','error',{category:'account',source:'auto',...metadata,title:'清理本地会话绑定失败',
              detail:'账号已移除，无法确认本机会话绑定是否已清理。请检查本机存储空间和写入权限。',errorCode:'CONVERSATION_CLEANUP_FAILED'})
          }
        })
        this.notify()
        return{ok:true}
      }
      case'/accounts/check':{if(value.automatic!==undefined&&typeof value.automatic!=='boolean')throw new InputError('自动检查标记必须为布尔值');const automatic=value.automatic===true;if(value.id!==undefined){const id=text(value.id,'账号 ID'),a=this.store.account(id);if(!a)throw new InputError('账号不存在');return{ok:true,id,health:await this.checkAccount(a,automatic),checkinCheck:this.store.snapshot('checkinChecks').checkinChecks[id]}}const accounts=this.queryAccounts();if(!accounts.length)throw new InputError('请先登录豆包账号');const checks=[];for(const a of accounts)checks.push({id:a.id,health:await this.checkAccount(a,automatic),checkinCheck:this.store.snapshot('checkinChecks').checkinChecks[a.id]});return{ok:true,checks}}
      case'/quota/warning':{
        const limit=value.limit
        if(limit!==null&&(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<0||limit>1_000_000_000))throw new InputError('预警值应为 0 至 10 亿之间的整数')
        this.store.mutate(d=>{d.creditWarning=limit})
        return this.state()
      }
      case'/quota/refresh':{const account=this.getAccount();try{const result=await this.currentQuota(true,{prepareBridge:true,signal});this.record('quota.refresh','success',{category:'quota',source:'manual',...this.accountActivity(account)});return result}catch(error){this.recordError('quota.refresh',error,{category:'quota',source:'manual',...this.accountActivity(account)});throw error}}
      case'/quotas/refresh':return this.refreshQuotas({prepareBridge:true,signal})
      case'/checkin':{const account=value.id===undefined?this.requireAccount():this.store.account(text(value.id,'账号 ID'));if(!account)throw new InputError('账号不存在');try{const checkin=await this.checkinAccount(account,'manual');this.recordCheckinResults([account],[{accountId:account.id,ok:true,checkin}],'manual');return{...this.state(),checkin}}catch(error){const safe=publicError(error);this.recordCheckinResults([account],[{accountId:account.id,ok:false,error:safe.error,code:safe.code}],'manual');throw error}}
      case'/checkin/status':{const account=this.store.account(text(value.id,'账号 ID'));if(!account)throw new InputError('账号不存在');return this.refreshCheckinStatus(account,signal)}
      case'/checkin/all':return this.checkinAll()
      case'/checkin/settings':{
        if(typeof value.enabled!=='boolean')throw new InputError('自动签到开关必须为布尔值')
        if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
        if(value.enabled)this.assertLoginIdle()
        this.store.mutate(d=>{d.autoCheckin=value.enabled as boolean})
        if(value.enabled)this.startAutoCheckin()
        else{
          clearInterval(this.checkinTimer);this.checkinTimer=undefined;this.checkinGeneration++
          for(const pending of this.checkinPending.values())if(pending.source==='auto')pending.controller.abort()
        }
        this.record('checkin.settings','success',{category:'checkin',source:'manual',detail:value.enabled?'已开启自动签到。':'已关闭自动签到。'});return this.state()
      }
      case'/work-timeouts':{
        this.store.mutate(d=>{d.workTimeouts=mergeWorkTimeouts(d.workTimeouts,value)})
        return this.state()
      }
      case'/models/save':{
        const models=orderCatalog(validateModels(value.models)),current=this.store.snapshot('modelRevision','activeAccountId')
        if(!Number.isSafeInteger(value.expectedRevision)||value.expectedRevision!==current.modelRevision)throw new HttpError(409,'模型配置已更新，请加载最新配置后重新调整；当前草稿尚未保存。','MODEL_CONFIG_CONFLICT')
        if(value.expectedAccountId!==undefined&&value.expectedAccountId!==current.activeAccountId)throw new HttpError(409,'当前账号已切换，请加载该账号的模型配置后重新调整。','MODEL_CONFIG_CONFLICT')
        const profileId=this.getModelProfileId()
        this.store.mutate(d=>{if(profileId)d.modelProfiles={...d.modelProfiles,[profileId]:models};else d.models=models})
        this.lastCatalogWrite=++this.refreshSequence;this.record('models.save','success',{category:'model',source:'manual',detail:'已保存模型配置，启用 '+models.filter(model=>model.enabled).length+' 个模型。'});this.notify();return{ok:true,modelRevision:this.store.snapshot('modelRevision').modelRevision}
      }
      case'/models/discover':{const account=this.getAccount();try{return await this.refreshModels(true,signal)}catch(error){this.recordError('models.discover',error,{category:'model',source:'manual',...this.accountActivity(account)});throw error}}
      case'/models/test':{
        const id=text(value.id,'模型 ID',256),models=this.getModels(),modelRevision=this.store.snapshot('modelRevision').modelRevision
        // Legacy callers test just one model. Only versioned batches depend
        // on the full catalog, including other models' enabled flags.
        const versioned=value.expectedRevision!==undefined
        const expectedRevision=versioned?value.expectedRevision:modelRevision
        if(typeof expectedRevision!=='number'||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw new InputError('模型配置版本必须为非负整数')
        const assertRevision=(revision:number)=>{
          if(revision!==expectedRevision)throw new HttpError(409,'模型配置已更新，请确认最新配置后重新测试。','MODEL_CONFIG_CONFLICT')
        }
        assertRevision(modelRevision)
        const model=models.find(m=>m.id===id)
        if(!model)throw new InputError('请先保存该模型配置，再测试')
        const capability=value.capability===undefined?'text':value.capability
        if(capability!=='text'&&capability!=='image-input'&&capability!=='reasoning'&&capability!=='image-generation')throw new InputError('模型测试类型无效')
        // Legacy batches have no capability field. Never upgrade a text probe to a billable image request.
        if(id==='image-gen'&&capability!=='image-generation')throw new InputError('请单独选择试生成图片。')
        if(capability==='image-generation'&&id!=='image-gen')throw new InputError('图片生成测试仅支持 Seedream 生图入口')
        if(capability==='image-input'&&(id==='image-gen'||!model.images))throw new InputError('请先为支持图片输入的模型开启并保存图片输入配置')
        if(capability==='reasoning'&&!model.reasoning)throw new InputError('模型目录未标记支持思考能力')
        const bound=value.accountId!==undefined||value.accountSessionVersion!==undefined
        const expectedId=bound?text(value.accountId,'账号 ID'):undefined
        const expectedVersion=bound?text(value.accountSessionVersion,'账号会话版本',64):undefined
        if(bound&&!this.getAccount())throw new HttpError(409,'当前账号或登录会话已变化，请重新开始模型测试。','ACCOUNT_CHANGED')
        const account=this.requireAccount()
        const metadata:ActivityMetadata={category:'model',source:'manual',...this.accountActivity(account),modelName:model.name}
        const assertCurrent=()=>{
          if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
          if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重新发起请求。','ACCOUNT_CHANGED')
          if(this.getAccount()?.id!==account.id||(bound&&(account.id!==expectedId||accountSessionVersion(account)!==expectedVersion)))throw new HttpError(409,'当前账号或登录会话已变化，请重新开始模型测试。','ACCOUNT_CHANGED')
          signal.throwIfAborted()
          const currentRevision=this.store.snapshot('modelRevision').modelRevision
          if(currentRevision===modelRevision)return
          if(!versioned&&isDeepStrictEqual(this.getModels().find(row=>row.id===id),model))return
          assertRevision(currentRevision)
        }
        assertCurrent()
        let release:(()=>void)|undefined
        try{
          const lease=acquireAccountGeneration(account.id,signal)
          release=typeof lease==='function'?lease:await lease
          assertCurrent()
          const result=await this.client(account).testModel(model,signal,capability)
          assertCurrent()
          const images=capability==='image-generation'?modelTestImages(result.images):undefined
          if(images&&!images.length)throw new DoubaoError('生图测试未返回有效图片。','IMAGE_OUTPUT_UNCONFIRMED',502)
          const reasoningVisible=result.reasoningVisible===true
          const capabilityDetails:Record<ModelTestCapability,string>={
            text:'文本对话请求通过', 'image-input':'图片输入识别通过', 'image-generation':'生图测试通过',
            reasoning:reasoningVisible?'思考请求完成，已收到可见思考内容':'思考请求完成，未收到可见思考内容',
          }
          this.record('models.test','success',{...metadata,detail:capabilityDetails[capability],durationMs:result.latencyMs})
          return{ok:true,latencyMs:result.latencyMs,capability,accountId:account.id,accountSessionVersion:accountSessionVersion(account),
            ...(capability==='reasoning'?{reasoningVisible}:{}),...(images?{images}:{})}
        }catch(error){
          assertCurrent()
          try{this.reportAccountError(account,error)}catch{/* Status persistence must preserve the original model error. */}
          this.recordError('models.test',error,{...metadata,followup:'model'});throw error
        }
        finally{release?.()}
      }
      case'/activities/clear':{this.store.mutate(d=>{d.activities=[]});return{ok:true}}
      default:throw new HttpError(404,'接口不存在。','NOT_FOUND')
    }
  }
}
