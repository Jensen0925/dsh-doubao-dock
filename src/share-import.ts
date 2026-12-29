import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { readBoundedResponse } from './response.js'
import { InputError } from './validation.js'
import { record } from './doubao/protocol.js'

type Message = {role:'user'|'assistant';text:string}
type Snapshot = {title:string;messages:Message[]}
interface Workspace {id:string; title?:string; path?:string; defaultEnvironmentId:string; attachSession(id:string):Promise<void>}
interface Registry {list():Workspace[]; environments?:{mainDirectory(id:string):string}}
interface SessionData {create(header:object,opts:{seed:object[];signal:AbortSignal}):Promise<unknown>}
interface Agents {createFromData(data:unknown,opts:{mode:'create';signal:AbortSignal}):Promise<{dispose():Promise<void>}>}

function decode(value:unknown):unknown {
  if (typeof value!=='string' || !/^\s*[[{]/.test(value)) return value
  try { return JSON.parse(value) } catch { return undefined }
}
function parseSnapshot(input:unknown,id:string,depth=0):Snapshot|undefined {
  if (depth>10) return
  const value=decode(input)
  if (Array.isArray(value)) {
    for (const item of value.slice(0,64)) {
      const result=parseSnapshot(item,id,depth+1)
      if (result) return result
    }
    return
  }
  const root=record(value)
  if (!root) return
  const meta=record(root.share_info)
  const list=record(root.message_snapshot)?.message_list
  if (!meta || !Array.isArray(list)) {
    for (const key of ['data','routerDataFnArgs','shareInfo']) {
      const result=parseSnapshot(root[key],id,depth+1)
      if (result) return result
    }
    return
  }
  if (meta.share_id!=null && String(meta.share_id)!==id) throw new InputError('分享编号与链接不符。')
  if (list.length>500) throw new InputError('单次最多导入 500 条消息。')
  const messages:Message[]=[]
  let bytes=0
  const rows=list.map(item=>record(record(item)?.message)??record(item)).filter(row=>!!row)
  if (rows.every(row=>Number.isSafeInteger(Number(row.index)))) rows.sort((a,b)=>Number(a.index)-Number(b.index))
  for (const row of rows) {
    const role=Number(row.user_type)
    if (role!==1 && role!==2) continue
    const payload=Array.isArray(row.content_block)&&row.content_block.length ? row.content_block : decode(row.content)
    const chunks:string[]=[]
    for (const raw of Array.isArray(payload)?payload:[payload]) {
      const block=record(raw)
      if (!block || (block.block_type!=null && Number(block.block_type)!==10000)) continue
      const data=record(decode(block.content))??block
      const text=data.text??record(record(data.content_v2)?.text_block)?.text??record(data.text_block)?.text??data.content
      if (typeof text==='string' && text.trim()) chunks.push(text.trim())
    }
    const text=chunks.join('\n\n') || '（分享中的非文本内容已省略）'
    if ((bytes+=Buffer.byteLength(text))>512*1024) throw new InputError('分享文字超过 512 KiB。')
    messages.push({role:role===1?'user':'assistant',text})
  }
  if (!messages.some(m=>m.role==='user')) return
  const title=typeof meta.title==='string'?meta.title.trim().replace(/[\x00-\x1f]/g,' ').slice(0,80):''
  return {title:'豆包分享 · '+(title||id),messages}
}

export async function fetchShare(link:unknown,signal:AbortSignal,request:typeof fetch=fetch):Promise<Snapshot> {
  if (typeof link!=='string'||link.length>2048) throw new InputError('请填写豆包公开分享链接。')
  const id=/^https:\/\/(?:www\.)?doubao\.com\/thread\/([A-Za-z0-9_-]{6,64})\/?(?:[?#][^\s]*)?$/i.exec(link.trim())?.[1]
  if (!id) throw new InputError('只支持 https://www.doubao.com/thread/ 开头的公开分享链接。')
  const mobile=id.startsWith('x')
  const options:RequestInit={credentials:'omit',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])}
  // Only fixed public endpoints. Never use the signed Work client or forward tracking parameters.
  const origin='https://www.doubao.com'
  for (const html of [false,true]) {
    try {
      const response=html ? await request(origin+'/thread/'+id,options) :
        await request(origin+(mobile?'/im':'/alice')+'/message/share/get',{...options,method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({share_id:id,...(mobile?{need_bot_info:true,need_lazy_load_big_message:true,need_lazy_load_thread_msg:true}:{})})})
      if (!response.ok) { void response.body?.cancel().catch(()=>{}); continue }
      const raw=await readBoundedResponse(response,6*1024*1024,signal)
      if (!html) {
        const snapshot=parseSnapshot(raw,id)
        if (snapshot) return snapshot
      } else {
        for (const attr of raw.matchAll(/data-fn-args=(?:"([^"]*)"|'([^']*)')/g)) {
          const data=(attr[1]??attr[2]).replace(/&(?:quot|#34);/g,'"').replace(/&(?:apos|#39|#x27);/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&')
          const snapshot=parseSnapshot(data,id)
          if (snapshot) return snapshot
        }
      }
    } catch(error) { signal.throwIfAborted(); if (error instanceof InputError) throw error }
  }
  throw new InputError('无法读取公开对话，请检查分享是否失效、需要登录或没有可导入的消息。')
}

// Harness v4 sessionData.create receives a seed without a session/end-seed marker.
// Only text events: shared content can never issue tools or schedule a model turn.
export function seedEvents(snapshot:Snapshot,time:number) {
  const events:object[]=[]
  const push=(type:string,data:object,append=false)=>events.push({seq:events.length,time,type,data,...(append?{surfaceOp:'append'}:{})})
  push('session/title',{title:snapshot.title,messageSeqs:[],source:{kind:'user'}})
  const rounds:{user:string;assistant?:string}[]=[]
  for (const {role,text} of snapshot.messages) {
    if (role==='user') rounds.push({user:text})
    else {
      if (!rounds.length) rounds.push({user:'（分享开始于豆包回复）'})
      const round=rounds.at(-1)!
      round.assistant=round.assistant?round.assistant+'\n\n'+text:text
    }
  }
  rounds.forEach((round,index)=>{
    const turn=index+1, step=1
    push('turn/start',{turn})
    push('step/start',{turn,step})
    if (!index) push('system/message',{turn,step,message:{id:randomUUID(),role:'system',content:[],source:{kind:'system-prompt'}}},true)
    push('user/message',{id:randomUUID(),role:'user',content:[{type:'text',text:round.user}],source:{kind:'user'}},true)
    if (round.assistant) push('assistant/message',{turn,step,stream:[],message:{id:randomUUID(),role:'assistant',
      content:[{type:'text',text:round.assistant}],source:{kind:'model',provider:'doubao',model:'shared-chat'}}},true)
    push('step/end',{turn,step})
    push('turn/end',{turn,reason:{kind:'completed'}})
  })
  return events
}

export class ShareImport {
  private previews=new Map<string,{snapshot:Snapshot;expires:number}>()
  constructor(private readonly get:(name:string)=>unknown,private readonly request?:typeof fetch){}
  private workspaces() {
    const registry=this.get('workspaceRegistry') as Registry|undefined
    if (!registry?.list || !(this.get('sessionData') as SessionData)?.create || !(this.get('agents') as Agents)?.createFromData) return []
    return registry.list().filter(w=>typeof w.attachSession==='function').map(w=>({
      workspace:w, cwd:registry.environments?.mainDirectory(w.defaultEnvironmentId)??w.path
    })).filter(row=>row.cwd && isAbsolute(row.cwd))
  }
  async preview(link:unknown,signal:AbortSignal) {
    const snapshot=await fetchShare(link,signal,this.request)
    const token=randomUUID()
    if (this.previews.size>=8) this.previews.delete(this.previews.keys().next().value!)
    this.previews.set(token,{snapshot,expires:Date.now()+300000})
    setTimeout(()=>this.previews.delete(token),300000).unref()
    return {ok:true,token,...snapshot,workspaces:this.workspaces().map(({workspace:w,cwd})=>({id:w.id,title:w.title||cwd}))}
  }
  async commit(token:unknown,workspaceId:unknown,signal:AbortSignal) {
    const preview=typeof token==='string' && this.previews.get(token)
    if (!preview || Date.now()>=preview.expires) throw new InputError('预览已过期或已导入，请重新读取。')
    const target=this.workspaces().find(row=>row.workspace.id===workspaceId)
    if (!target) throw new InputError('未找到支持会话导入的工作区。')
    const data=this.get('sessionData') as SessionData,agents=this.get('agents') as Agents
    signal.throwIfAborted()
    this.previews.delete(token as string)
    const id=randomUUID(),createdAt=Date.now()
    const log=await data.create({version:4,id,createdAt,cwd:target.cwd,isSeeded:false},{seed:seedEvents(preview.snapshot,createdAt),signal})
    const handle=await agents.createFromData(log,{mode:'create',signal})
    await handle.dispose()
    try { await target.workspace.attachSession(id) }
    catch { throw new InputError('会话已写入但未能加入工作区，请先查找会话 '+id+'，避免重复导入。') }
    return {ok:true,id}
  }
}
