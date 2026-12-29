import { randomUUID } from 'node:crypto'
import { acquireAccountGeneration } from './doubao/generation-queue.js'
import { modelTestImages, type DoubaoClient, type WorkInputImage } from './doubao/client.js'
import { mergeImage, type DoubaoImage } from './doubao/protocol.js'
import { imageType } from './gallery.js'
import type { Account, ModelConfig } from './types.js'
import { InputError, object } from './validation.js'

const instructions = {
  ocr:'逐行提取图片中的文字，保留分段与原始数字。无法看清的字符标记为〔不清〕，不要猜测。',
  compare:'依次对比图一和图二，按区域列出布局、内容、间距、颜色和交互状态的差异，注明位置和可能影响。',
  error:'阅读截图中的错误信息，摘录关键报错，区分可见事实与推断，给出最小复现步骤和排查建议。',
  table:'把截图中的表格整理为 Markdown 表格，保留列名、单位、空值及精度。合并单元格和不确定的值单独注明。',
  review:'你是独立审阅助手。仅根据所给材料进行审阅或分析。给出依据和结论，指出不确定之处。不要执行操作或调用工具。',
}
export function instruction(value:unknown, required=true):string {
  if (typeof value!=='string'||value.length>8000||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) || (required&&!value.trim())) throw new InputError('请输入有效的任务描述，最多 8000 字。')
  return value.trim()
}
export type Upload={name:string;mimeType:string;buffer:Buffer}
const documents:Record<string,string>={
  pdf:'application/pdf', doc:'application/msword', xls:'application/vnd.ms-excel', ppt:'application/vnd.ms-powerpoint',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
export function uploads(value:unknown, doc=false):Upload[] {
  if (!Array.isArray(value) || value.length>2) throw new InputError('请检查附件数量。')
  let size=0
  return value.map(raw=>{
    const {name,data}=object(raw)
    if (typeof name!=='string'||!/^[^/\\\x00-\x1f:]{1,180}\.[a-zA-Z0-9]{2,5}$/.test(name)||typeof data!=='string'||!data.length||data.length>28000000||data.length%4||/[^A-Za-z0-9+/=]/.test(data)) throw new InputError('无效的附件。')
    const buffer=Buffer.from(data,'base64')
    if ((size+=buffer.length)>20*1024*1024 || buffer.toString('base64')!==data) throw new InputError('附件损坏或超过 20 MiB 上限。')
    const ext=name.split('.').at(-1)!.toLowerCase()
    if (!doc) {
      const mimeType=imageType(buffer)
      if (!mimeType || 'image/'+(ext==='jpg'?'jpeg':ext)!==mimeType) throw new InputError('请使用格式与后缀一致的 PNG、JPEG、WebP 或 GIF 图片。')
      return {name,mimeType,buffer}
    }
    const signature=buffer.subarray(0,8).toString('hex')
    if (!Object.hasOwn(documents,ext) || !(ext==='pdf'?signature.startsWith('255044462d'):ext.endsWith('x')?signature.startsWith('504b0304'):signature==='d0cf11e0a1b11ae1')) throw new InputError('只支持格式正确的 PDF、Word、Excel 和 PowerPoint 文件。')
    return {name,mimeType:documents[ext],buffer}
  })
}

interface Runtime {
  getAccount():Account|undefined
  isAccountCurrent(account:Account):boolean
  getModelRevision():number
  getModels():ModelConfig[]
  createGenerationClient(account:Account):DoubaoClient
}

/** No host history, tools, project files, cross-account fallback or automatic replay. */
export async function runStudio(runtime:Runtime,account:Account,input:Record<string,unknown>,signal:AbortSignal) {
  const {mode,modelId}=input
  const image=mode==='image',review=mode==='review'
  if (typeof mode!=='string'||(!image&&!Object.hasOwn(instructions,mode))) throw new InputError('未知的创作任务。')
  const prompt=instruction(input.prompt,image||review)
  const files=uploads(input.files??[])
  const max=mode==='compare'?2:review?0:1
  if (files.length>max||(!image && files.length!==max)) throw new InputError('请按任务要求选择附件。')
  const images:WorkInputImage[]=files.map(f=>({name:f.name,data:f.buffer,mediaType:f.mimeType}))
  const release=await acquireAccountGeneration(account.id,signal)
  const assertCurrent=()=>{
    signal.throwIfAborted()
    if (runtime.getAccount()?.id!==account.id||!runtime.isAccountCurrent(account)) throw new InputError('当前账号已变化，请核对账号后重试。')
  }
  try {
    assertCurrent()
    if (input.modelRevision!==undefined && runtime.getModelRevision()!==input.modelRevision)
      throw new InputError('模型配置已变化，请刷新后重新选择。')
    const model=runtime.getModels().find(m=>m.enabled&&(image?m.id==='image-gen':m.id!=='image-gen'&&(modelId?m.id===modelId:review||m.images)))
    if (!model||(!image&&files.length&&!model.images)) throw new InputError(image?'请在模型页启用 Seedream。':review?'请先启用一个工作文本模型。':'请先为已启用的工作模型开启图片输入并保存。')
    const question=image?(files.length?'依据本次上传的参考图重新生成图片，保留未要求改变的部分。':'生成图片：')+prompt
      :instructions[mode as keyof typeof instructions]+'\n'+prompt
    const collected:DoubaoImage[]=[]
    let answer='',ended=false
    for await (const event of runtime.createGenerationClient(account).streamWorkChat(question,{
      model:{...model,tools:false,images:image?!!files.length:model.images},requestMode:'chat',requestKind:'harness',declaredTools:[],
      ...(image?{skill:'imageGen' as const}:{}),...(files.length?{images}:{}),signal
    })) {
      assertCurrent()
      if (event.toolCalls?.length||event.handoff) throw new InputError('此任务不支持执行工具。')
      if (event.text) answer+=event.text
      if (answer.length>256000) throw new InputError('回复过长，请缩小任务范围。')
      if (image) for (const row of event.images??[]) mergeImage(collected,row)
      if (event.done) ended=true
    }
    assertCurrent()
    const results=modelTestImages(collected)
    if (!ended) throw new InputError('生成连接已断开，未自动重试。')
    if (image?!results.length:!answer.trim()) throw new InputError(image?'未收到可用图片，请检查账号是否支持本次生成。未自动重试。':'未收到有效正文。')
    return {ok:true,answer,images:results,model:model.displayName||model.name}
  } finally {release()}
}

export function reviewer(run:(prompt:string,signal:AbortSignal)=>Promise<string>,failure:(e:unknown)=>string) {
  return {
    name:'doubao-dock',inheritsParentContext:false,
    capabilities:{agentOptions:false,agentPreset:false,depthLimit:false},
    async start({prompt,signal}:{prompt:Array<{type:string;text?:string}>;signal:AbortSignal}) {
      signal.throwIfAborted()
      if (!Array.isArray(prompt)||prompt.some(p=>p.type!=='text'||typeof p.text!=='string')) throw new InputError('豆包独立审阅仅接受文字任务。')
      const task=instruction(prompt.map(p=>p.text).join('\n'))
      const controller=new AbortController()
      const combined=AbortSignal.any([signal,controller.signal])
      const result=Promise.resolve().then(()=>run(task,combined)).then(text=>({
        stopReason:'completed',output:[{type:'text',text}]
      }),e=>({stopReason:combined.aborted?'aborted':'error',output:[],diagnostic:combined.aborted?'审阅已停止。':failure(e)}))
      return {id:'doubao-dock-'+randomUUID(),result,async dispose(){controller.abort();await result}}
    },
  }
}

export interface SubagentRuntime {
  registerProvider(provider:ReturnType<typeof reviewer>):()=>void
  startActivation(options:{provider:string;parent:unknown;label:string;prompt:Array<{type:string;text:string}>;signal:AbortSignal;delivery:'parent'}):Promise<{name:string}>
}
export function reviewTool(runtime:SubagentRuntime) {
  return {
    name:'doubao_dock_review',host:'independent',
    description:'将独立的文字审阅或分析任务交给当前豆包账号，完成后由宿主通知。仅在用户授权使用豆包时调用。仅发送 prompt，不继承会话，不可操作本地文件，会消耗豆包工作额度。',
    parameters:{type:'object',properties:{prompt:{type:'string',minLength:1,maxLength:8000,description:'独立任务说明和获准发送的材料'}},required:['prompt'],additionalProperties:false},
    isConcurrencySafe:()=>false,
    output:{schema:{type:'object',properties:{name:{type:'string'}},required:['name'],additionalProperties:false},
      render:(_:unknown,output:{name:string})=>[{type:'text',text:'已启动豆包审阅 '+output.name+'，完成后自动通知。'}]},
    async execute(args:{prompt:string},exec:{agent?:unknown;signal:AbortSignal}) {
      if (!exec.agent) throw new InputError('当前宿主缺少父智能体。')
      exec.signal.throwIfAborted()
      const prompt=instruction(args.prompt)
      const child=await runtime.startActivation({parent:exec.agent,signal:exec.signal,label:'豆包独立审阅',
        provider:'doubao-dock',delivery:'parent',prompt:[{type:'text',text:prompt}]})
      return {name:child.name}
    }
  }
}
