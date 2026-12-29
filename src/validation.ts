import type { AccountBackup, ModelConfig, DoubaoSessionSecret } from './types.js'
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from './model-context.js'
import { requiresSubscription } from './model-access.js'
export const ACCOUNT_IMPORT_MAX_BYTES = 2 * 1024 * 1024
export const ACCOUNT_BACKUP_FORMAT = 'dsh-doubao-dock.accounts'
export class InputError extends Error { readonly status = 400; readonly code = 'INVALID_INPUT' }
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('请求必须是 JSON 对象')
  return value as Record<string, unknown>
}
export function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f]/.test(value)) throw new InputError(`${name}不能为空，且不能包含控制字符或超过 ${max} 个字符`)
  return value.trim()
}
export function validateSession(value: unknown): DoubaoSessionSecret {
  const raw=object(value)
  const cookie=text(raw.cookie,'Cookie',32768)
  if (!/(?:^|;\s*)(?:sessionid|sessionid_ss|sid_guard|sid_tt)=/.test(cookie)) throw new InputError('会话中未找到豆包登录 Cookie，请重新登录')
  const userAgent=text(raw.userAgent,'User-Agent',1024)
  const result:DoubaoSessionSecret={cookie,userAgent,capturedAt:text(raw.capturedAt || new Date().toISOString(),'会话时间')}
  if(raw.referer!==undefined){const referer=text(raw.referer,'Referer',2048);if(referer!=='chrome://doubao-chat/'&&!referer.startsWith('https://www.doubao.com/'))throw new InputError('Referer 必须来自 www.doubao.com 或豆包客户端');result.referer=referer}
  if(raw.secChUa!==undefined)result.secChUa=text(raw.secChUa,'sec-ch-ua',1024)
  if(raw.query!==undefined){const query=object(raw.query);if(Object.keys(query).length>80)throw new InputError('请求身份参数过多');result.query={};for(const [key,value] of Object.entries(query)){if(!/^[\w-]{1,80}$/.test(key))throw new InputError('请求参数名称无效');result.query[key]=text(value,'请求身份参数',2048)}}
  return result
}
export function validateAccountBackup(value: unknown): AccountBackup {
  const raw=object(value)
  if(raw.format!==ACCOUNT_BACKUP_FORMAT||raw.version!==1)throw new InputError('账号备份格式或版本不受支持')
  const exportedAt=text(raw.exportedAt,'备份时间',64)
  if(!Number.isFinite(Date.parse(exportedAt))||new Date(exportedAt).toISOString()!==exportedAt)throw new InputError('账号备份时间必须为有效 ISO 时间')
  if(!Array.isArray(raw.accounts)||!raw.accounts.length||raw.accounts.length>50)throw new InputError('账号备份必须包含 1–50 个账号')
  let bytes:number
  try{bytes=Buffer.byteLength(JSON.stringify({backup:raw}),'utf8')}catch{throw new InputError('账号备份必须为有效 JSON')}
  if(bytes>ACCOUNT_IMPORT_MAX_BYTES)throw new InputError('账号备份超过 2 MiB 上限，请分批导出和导入')
  const accounts=Array.from(raw.accounts,value=>{const row=object(value);return{label:text(row.label,'账号名称',80),session:validateSession(row.session)}})
  return{format:ACCOUNT_BACKUP_FORMAT,version:1,exportedAt,accounts}
}
function integer(value: unknown, name: string, min: number, max: number): number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw new InputError(`${name}必须为 ${min}–${max} 之间的整数`)
  return value
}
export function validateModels(value: unknown): ModelConfig[] {
  // Existing installations can already have 200 catalog entries plus the
  // locally generated Seedream alias. Keep that exact shape readable/editable.
  if(!Array.isArray(value)||value.length>201||(value.length===201&&!value.some(row=>row?.id==='image-gen'&&row.source==='fallback')))throw new InputError('模型列表最多包含 200 个模型和一个内置生图入口')
  const ids=new Set<string>()
  // Visit holes as undefined so a sparse draft cannot serialize to null rows.
  return Array.from(value,raw=>{
    const item=object(raw),id=text(item.id,'模型 ID',256),modelItemKey=text(item.modelItemKey,'工作模型 Key',256)
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id)||!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(modelItemKey))throw new InputError('模型 ID 和 Key 只能包含字母、数字及 . _ : / -')
    if(ids.has(id))throw new InputError('模型 ID 不能重复');ids.add(id)
    const contextWindow=integer(item.contextWindow,'上下文长度',MIN_CONTEXT_WINDOW,MAX_CONTEXT_WINDOW),maxTokens=integer(item.maxTokens,'输出上限',1,8192)
    if(maxTokens>=contextWindow)throw new InputError('输出上限必须小于上下文长度')
    for(const key of ['enabled','images','reasoning','tools'])if(typeof item[key]!=='boolean')throw new InputError(`${key} 必须为布尔值`)
    if(!['auto','enabled','disabled'].includes(item.thinking as string))throw new InputError('思考模式无效')
    if(item.mode!=='work'||!['remote','fallback','manual'].includes(item.source as string))throw new InputError('工作模型来源无效')
    if(id==='image-gen'&&item.images)throw new InputError('Seedream 生图入口暂未接入图片输入，请关闭该选项')
    const result:ModelConfig={id,name:text(item.name,'模型名称',100),modelItemKey,mode:'work',source:item.source as ModelConfig['source'],enabled:item.enabled as boolean,contextWindow,maxTokens,images:item.images as boolean,reasoning:item.reasoning as boolean,tools:item.tools as boolean,thinking:item.thinking as ModelConfig['thinking']}
    if(item.displayName!==undefined && item.displayName!=='')result.displayName=text(item.displayName,'模型别名',60)
    if(item.pinned!==undefined && typeof item.pinned!=='boolean')throw new InputError('模型置顶标记必须为布尔值')
    if(item.pinned)result.pinned=true
    if(item.order!==undefined)result.order=integer(item.order,'模型排序',0,200)
    if(item.subscriptionRequired!==undefined&&typeof item.subscriptionRequired!=='boolean')throw new InputError('订阅要求必须为布尔值')
    if(requiresSubscription({...result,subscriptionRequired:item.subscriptionRequired===true}))result.subscriptionRequired=true
    if(typeof item.badge==='string'&&item.badge.trim())result.badge=text(item.badge,'模型角标',100)
    if(Array.isArray(item.reasoningLevels)){if(item.reasoningLevels.length>20)throw new InputError('推理档位过多');result.reasoningLevels=Array.from(item.reasoningLevels,raw=>{const level=object(raw);return{id:text(level.id,'推理档位ID',20),name:text(level.name,'推理档位名称',40),level:integer(level.level,'推理档位',0,100)}})}
    if(item.defaultReasoningEffort!==undefined){const effort=text(item.defaultReasoningEffort,'默认推理强度',20);if(!result.reasoningLevels?.some(level=>level.id===effort))throw new InputError('默认推理强度必须使用该模型目录提供的档位');result.defaultReasoningEffort=effort}
    return result
  })
}
