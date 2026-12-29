import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createDoubaoAdapter, type AdapterDeps } from './adapter.js'
import { reviewer, reviewTool, type SubagentRuntime } from './studio.js'
import { DockService, ROUTE_PREFIX, publicError } from './service.js'
import { handleHttp, ROUTES } from './http.js'
import { FileConversationStore } from './conversations.js'
import { bridgeRestartAllowed } from './doubao/bridge.js'
import { requiresSubscription } from './model-access.js'
export const name='dsh-doubao-dock'
export const inject=['llm']
export const Config=z.object({
  enabled:z.boolean().default(true).description('启用豆包模型服务'),
  autoRestartRunning:z.boolean().default(bridgeRestartAllowed()).description('豆包已运行但未开启调试端口时自动退出并重启（默认关闭，可能影响其他会话）'),
  bridgeConfirmTimeoutSeconds:z.number().min(5).max(600).default(120).description('「退出并重启豆包」确认框等待用户回答的秒数（默认 120 秒）'),
  projectId:z.string().default('').description('新建豆包会话归入的项目 ID（纯数字；留空表示不归档）'),
  projectName:z.string().default('').description('项目名称（项目 ID 为空时按名称查找，不存在则创建）'),
  theme:z.union(['auto','light','dark']).default('auto').description('设置面板配色：auto 跟随宿主/系统，light 强制浅色，dark 强制深色'),
  enableReviewer:z.boolean().default(false).description('允许其他模型通过 Harness 子智能体 doubao-dock 委派独立文本审阅，任务会发给当前豆包账号并消耗工作额度'),
  allowedPluginTools:z.array(z.string()).default([]).description('额外开放给豆包的工具完整名称（默认隔离其他插件；仅放行本轮 Harness 已声明的同名工具，不支持通配符）'),
})
const envBoolean=(key:string,fallback:boolean):boolean=>{const value=process.env[key];return value===undefined?fallback:!/^(0|false|off|no)$/i.test(value.trim())}
const envPort=(key:string,fallback:number):number=>{const value=Number(process.env[key]);return Number.isInteger(value)&&value>0&&value<65536?value:fallback}
interface HostContext {
  fiber?: {entry?: {options?: {id?:string}}}
  llm: {
    registerAdapter(providers:string[],adapter:unknown):()=>void
    registerConfigurableProviders(providers:unknown[]):()=>void
    registerModelDiscovery(namespace:string,discover:()=>Promise<unknown[]>):()=>void
  }
  effect(callback:()=>unknown,label?:string):unknown
  get(name:string):unknown
  emit(event:string,provider:string):unknown
  inject(services:string[],callback:(ctx:WebContext)=>void):unknown
}
interface HostPeer {
  readonly principal:{readonly kind:string}
  readonly signal:AbortSignal
}
interface WebContext {
  subagents?:SubagentRuntime
  tools?:{register(tool:ReturnType<typeof reviewTool>):()=>void}
  effect(callback:()=>unknown,label?:string):unknown
  connection:{admit(req:IncomingMessage):{peer:HostPeer}|{rejection:401|403|503}}
  webServer:{register(route:{kind:'exact';path:string;auth:'required';handler:(req:IncomingMessage,res:ServerResponse,peer?:HostPeer)=>void|Promise<void>}):()=>void}
}
export function apply(ctx:HostContext,config:{enabled?:boolean;enableReviewer?:boolean;autoRestartRunning?:boolean;bridgeConfirmTimeoutSeconds?:number;projectId?:string;projectName?:string;theme?:'auto'|'light'|'dark';allowedPluginTools?:string[]}={}) {
  if(config.enabled===false)return
  const conversations=new FileConversationStore()
  const bridgeConfirmTimeoutMs=Math.round((config.bridgeConfirmTimeoutSeconds??120)*1000)
  const clientOptions={desktopIdentity:envBoolean('DOUBAO_DOCK_DESKTOP_IDENTITY',true),bridge:envBoolean('DOUBAO_DOCK_SIGNED_BRIDGE',true),bridgePolicy:'strict' as const,bridgePort:envPort('DOUBAO_DOCK_BRIDGE_PORT',9222),autoRestartRunning:config.autoRestartRunning??bridgeRestartAllowed(),bridgeConfirmTimeoutMs}
  const service=new DockService({getHostService:name=>ctx.get(name),reviewerEnabled:config.enableReviewer,clientOptions,projectId:config.projectId,projectName:config.projectName,theme:config.theme,
    forgetAccountConversations:id=>conversations.forgetAccount(id),
    onModelsUpdated:()=>{ctx.emit('llm/models-updated','doubao')}})
  const adapter=createDoubaoAdapter({signal:service.signal,clientOptions,createClient:service.createGenerationClient,allowedPluginTools:config.allowedPluginTools,getAccount:service.getAccount,getModels:service.getModels,getModelProfileId:service.getModelProfileId,isAccountCurrent:service.isAccountCurrent,bindAccountPool:service.bindAccountPool,project:service.project,resolveProject:service.resolveProject,conversations,historyTransfers:service.historyTransfers,confirmations:service.confirmations,onGenerated:(account,prompt,images)=>{if(service.isAccountCurrent(account))void service.gallery.save(account.id,prompt,images,service.signal).catch(()=>{})},attachments:()=>ctx.get('attachments') as ReturnType<NonNullable<AdapterDeps['attachments']>>,onError:(error,account)=>{try{if(account)service.reportAccountError(account,error)}catch{/* Status persistence must not replace the original error. */}try{service.recordRequestError(error,account)}catch{/* Never replace a generation error with a logging error. */}}})
  const settingsNs=ctx.fiber?.entry?.options?.id || name
  ctx.effect(()=>ctx.llm.registerAdapter(['doubao'],adapter),'doubao: native adapter')
  ctx.effect(()=>ctx.llm.registerConfigurableProviders([{provider:'doubao',displayName:'豆包工作 · Doubao Work',settingsNs,settingsPath:[],declared:false}]),'doubao: provider directory')
  ctx.effect(()=>ctx.llm.registerModelDiscovery(settingsNs,async()=>service.getModels().map(m=>({id:m.id,name:requiresSubscription(m)?`${m.displayName||m.name}（订阅专享）`:m.displayName||m.name,contextWindow:m.contextWindow,maxTokens:m.maxTokens,inputModalities:m.images?['text','image']:['text']}))),'doubao: model discovery')
  ctx.effect(()=>()=>service.dispose(),'doubao: login lifecycle')
  if(config.enableReviewer)ctx.inject(['subagents','tools'],child=>{
    const {subagents,tools}=child
    if(!subagents?.registerProvider || !subagents.startActivation || !tools?.register)return
    child.effect(()=>subagents.registerProvider(reviewer((task,signal)=>service.review(task,signal),error=>publicError(error).error)),'doubao: independent reviewer')
    child.effect(()=>tools.register(reviewTool(subagents)),'doubao: review tool')
  })
  ctx.inject(['webServer','connection'],webCtx=>{
    for(const path of ROUTES)webCtx.effect(()=>webCtx.webServer.register({kind:'exact',path:ROUTE_PREFIX+path,auth:'required',handler:(req,res,peer)=>{
      // New hosts pass their admitted Peer; older hosts require explicit admission.
      const admission=peer===undefined?webCtx.connection.admit(req):{peer}
      if('rejection' in admission){res.statusCode=admission.rejection;res.end();return}
      if(admission.peer.signal.aborted){res.statusCode=401;res.end();return}
      if(admission.peer.principal.kind!=='owner'){res.statusCode=403;res.end();return}
      return handleHttp(service,req,res,admission.peer.signal)
    }}),`doubao: ${path}`)
  })
}
