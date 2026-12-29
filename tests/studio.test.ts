import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { test, type TestContext } from 'vitest'
import { DockStore } from '../src/store.js'
import { DockService } from '../src/service.js'
import { reviewer, reviewTool, uploads } from '../src/studio.js'
import { Gallery } from '../src/gallery.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import { ShareImport, fetchShare } from '../src/share-import.js'
import type { ModelConfig } from '../src/types.js'
import type { DoubaoClient, WorkChatOptions } from '../src/doubao/client.js'

const png={name:'reference.png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='}
const url='https://example.byteimg.com/test.png'
function temp(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'dock-studio-'))
  t.onTestFinished(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
function setup(t:TestContext) {
  const store=new DockStore(temp(t))
  const account=store.saveSession({cookie:'sessionid=offline',userAgent:'Mock',capturedAt:new Date().toISOString()},{userId:'studio'},'本机','manual')
  const model:ModelConfig={id:'test',name:'视觉',mode:'work',modelItemKey:'5',source:'manual',enabled:true,tools:true,images:true,reasoning:false,thinking:'disabled',contextWindow:128000,maxTokens:8192}
  store.mutate(data=>{data.models=[model,{...model,id:'image-gen',name:'Seedream',tools:false,images:false}]})
  const calls:Array<{prompt:string;opts:WorkChatOptions}>=[]
  const service=new DockService({store,reviewerEnabled:true,createClient:()=>({
    async *streamWorkChat(prompt:string,opts:WorkChatOptions) {
      calls.push({prompt,opts})
      if (opts.skill) yield {images:[{url}]}
      else yield {text:'独立结果'}
      yield {done:true}
    },
  }) as unknown as DoubaoClient})
  t.onTestFinished(()=>service.dispose())
  const state=service.state()
  const run=(body:object)=>service.dispatch('POST','/studio/run',{accountId:account.id,accountVersion:state.accountVersions[account.id],modelRevision:state.modelRevision,...body})
  return {store,calls,service,run,account}
}

test('Seedream gets the actual reference, while recognition stays tool-free and selects its own model',async t=>{
  const {run,calls,service}=setup(t)
  const result=await run({mode:'image',prompt:'改背景',files:[png]})
  assert.deepEqual(result.images,[{url}])
  assert.equal(result.saved,0)
  assert.equal(calls[0].opts.skill,'imageGen')
  assert.equal(calls[0].opts.model.images,true)
  assert.deepEqual(calls[0].opts.images?.[0].data,Buffer.from(png.data,'base64'))
  assert.equal(service.getModels().find(row=>row.id==='image-gen')?.images,false)
  for (const mode of ['ocr','compare','error','table']) {
    const files=mode==='compare'?[png,png]:[png]
    assert.equal((await run({mode,prompt:'',files})).answer,'独立结果')
    assert.equal(calls.at(-1)?.opts.images?.length,files.length)
    assert.equal(calls.at(-1)?.opts.skill,undefined)
    assert.equal(calls.at(-1)?.opts.model.id,'test')
  }
  assert.equal(await service.review('评估方案',service.signal),'独立结果')
  for (const {opts} of calls) {
    assert.equal(opts.model.tools,false)
    assert.equal(opts.requestMode,'chat')
    assert.equal(opts.conversation,undefined)
    assert.deepEqual(opts.declaredTools,[])
  }
})
test('invalid file selections and stale owner/model state do not dispatch',async t=>{
  const {run,calls}=setup(t)
  for (const input of [{accountId:'wrong'},{accountVersion:'stale'},{modelRevision:-1},{files:[png,png]},{mode:'compare',files:[png]},{mode:'review',files:[png]},
    {files:[{...png,name:'../test.png'}]},{files:[{...png,data:'YWJj'}]},{mode:'unknown'}])
    await assert.rejects(run({mode:'image',prompt:'生成图片',...input}))
  assert.equal(calls.length,0)
})
test('only a matching native file type can enter the web composer',()=>{
  for (const ext of ['docx','pptx','xlsx','pdf','doc','xls','ppt']) {
    const data=Buffer.from(ext==='pdf'?'255044462d':ext.endsWith('x')?'504b0304':'d0cf11e0a1b11ae1','hex').toString('base64')
    assert.equal(uploads([{name:'test.'+ext,data}],true)[0].name,'test.'+ext)
  }
  for (const name of ['document.pdf','bad.exe','x.png']) assert.throws(()=>uploads([{...png,name}],true))
})
test('gallery is opt-in, isolates accounts, stores actual bytes, exports ZIP and forgets removed work',async t=>{
  const path=temp(t)
  let calls=0
  const gallery=new Gallery(path,async (input,options)=>{
    calls++
    assert.equal(options?.redirect,'error')
    assert.equal(options?.credentials,'omit')
    assert.equal(input,url)
    return new Response(Buffer.from(png.data,'base64'))
  })
  const save=()=>gallery.save('a','原提示词',[{url},{url:'https://invalid.example/image'},{url:'http://127.0.0.1/file'}],new AbortController().signal)
  assert.equal(await save(),0)
  assert.equal(calls,0)
  gallery.change('a','enable',null,true)
  assert.equal(await save(),1)
  const [item]=gallery.list('a').items
  gallery.change('a','favorite',item.id,true)
  assert.equal(new Gallery(path).list('a').items[0].favorite,true)
  assert.equal(item.prompt,'原提示词')
  assert.equal(gallery.read('a',[item.id],false).data,png.data)
  const zip=unzipSync(Buffer.from(gallery.read('a',[item.id],true).data,'base64'))
  assert.equal(Buffer.from(Object.values(zip)[0]).toString('base64'),png.data)
  assert.throws(()=>gallery.read('b',[item.id],false))
  assert.throws(()=>gallery.read('a',['../test'],false))
  gallery.change('a','delete',item.id,null)
  assert.deepEqual(gallery.list('a').items,[])
  gallery.forget('a')
  assert.equal(gallery.list('a').enabled,false)
})
test('a late download cannot recreate an album after an account is removed',async t=>{
  const gallery=new Gallery(temp(t),async()=>{
    gallery.forget('a')
    return new Response(Buffer.from(png.data,'base64'))
  })
  gallery.change('a','enable',null,true)
  assert.equal(await gallery.save('a','test',[{url}],new AbortController().signal),0)
  assert.equal(gallery.list('a').enabled,false)
})

const share={share_info:{title:'设计讨论',share_id:'x123456'},message_snapshot:{message_list:[
  {index:2,user_type:2,content_block:[{block_type:10000,content:{content_v2:{text_block:{text:'回复'}}}},{block_type:10024,content:{text:'do not import'}}]},
  {index:1,user_type:1,content:JSON.stringify({text:'提问'})},
]}}
const link='https://www.doubao.com/thread/x123456?ignored=1'
test('public share preview is credential free, single use and writes a v4 text-only seed',async()=>{
  let seed:object[]=[],attached='',disposed=false
  const services:Record<string,unknown>={
    workspaceRegistry:{list:()=>[{id:'ws',title:'测试',path:tmpdir(),attachSession:async(id:string)=>{attached=id}}]},
    sessionData:{create:async(h:{version:number},options:{seed:object[]})=>{assert.equal(h.version,4);seed=options.seed;return {}}},
    agents:{createFromData:async(_:unknown,options:unknown)=>{
      assert.deepEqual(options,{mode:'create',signal})
      return {dispose:async()=>{disposed=true}}
    }},
  }
  const api=new ShareImport(name=>services[name],async(input,init)=>{
    assert.equal(input,'https://www.doubao.com/im/message/share/get')
    assert.equal(init?.credentials,'omit');assert.equal(init?.redirect,'error')
    assert.equal(JSON.parse(String(init?.body)).share_id,'x123456')
    return Response.json({data:share})
  })
  const signal=new AbortController().signal
  const data=await api.preview(link,signal)
  assert.equal(attached,'')
  assert.deepEqual(data.messages,[{role:'user',text:'提问'},{role:'assistant',text:'回复'}])
  await assert.rejects(api.commit(data.token,'wrong',signal))
  const saved=await api.commit(data.token,'ws',signal)
  assert.equal(attached,saved.id)
  assert.equal(disposed,true)
  assert.deepEqual(seed.map(item=>(item as {type:string}).type),['session/title','turn/start','step/start','system/message','user/message','assistant/message','step/end','turn/end'])
  assert.doesNotMatch(JSON.stringify(seed),/do not import/)
  await assert.rejects(api.commit(data.token,'ws',signal))
})
test('only public Doubao thread links are fetched, HTML fallback parses data but never evaluates scripts',async()=>{
  const signal=new AbortController().signal
  let calls=0
  const request=async()=>{calls++;return new Response('<div data-fn-args="'+JSON.stringify(['route','shareInfo',{data:share}]).replaceAll('"','&quot;')+'"></div>')}
  for (const url of ['https://doubao.com.example/thread/x123456','http://doubao.com/thread/x123456','https://user@doubao.com/thread/x123456','https://doubao.com/thread/../../path'])
    await assert.rejects(fetchShare(url,signal,request))
  assert.equal(calls,0)
  assert.equal((await fetchShare(link,signal,request)).messages.length,2)
  assert.equal(calls,2)
})
test('review provider does not inherit the parent, delivers through Harness and supports cancellation',async()=>{
  const parent={},controller=new AbortController()
  const tool=reviewTool({registerProvider:()=>()=>{},startActivation:async request=>{
    assert.equal(request.provider,'doubao-dock'); assert.equal(request.delivery,'parent')
    assert.equal(request.parent,parent)
    assert.deepEqual(request.prompt,[{type:'text',text:'评审'}])
    return {name:'review-1'}
  }})
  assert.deepEqual(await tool.execute({prompt:'评审'},{agent:parent,signal:controller.signal}),{name:'review-1'})
  const provider=reviewer(async(_,signal)=>{signal.throwIfAborted();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))},()=> '已停止')
  assert.equal(provider.inheritsParentContext,false)
  const run=await provider.start({prompt:[{type:'text',text:'检查'}],signal:controller.signal})
  await run.dispose()
  assert.equal((await run.result).stopReason,'aborted')
  await assert.rejects(provider.start({prompt:[{type:'image'}],signal:controller.signal}))
})

test('a queued Studio request cannot switch to another model while waiting for the account',async t=>{
  const {service,account,run,calls}=setup(t)
  const release=await acquireAccountGeneration(account.id)
  const queued=run({mode:'ocr',prompt:'',files:[png]})
  try {
    const state=service.state()
    const other={...state.models[0],id:'other',modelItemKey:'7',name:'新模型',pinned:true}
    await service.dispatch('POST','/models/save',{expectedRevision:state.modelRevision,models:[other,...state.models]})
  } finally { release() }
  await assert.rejects(queued,/模型配置已变化/)
  assert.deepEqual(calls,[])
})

test('account removal keeps local art and favorites until deletion is explicitly confirmed',async t=>{
  const {service,account,store}=setup(t)
  const gallery=new Gallery(store.directory,async()=>new Response(Buffer.from(png.data,'base64')))
  gallery.change(account.id,'enable',null,true)
  await gallery.save(account.id,'保留',[{url}],service.signal)
  const [item]=gallery.list(account.id).items
  gallery.change(account.id,'favorite',item.id,true)
  const remove=(deleteGallery?:unknown)=>service.dispatch('POST','/accounts/remove',{id:account.id,deleteGallery})
  for (const value of [undefined,false,'true']) await assert.rejects(remove(value),{code:'GALLERY_DELETE_CONFIRMATION_REQUIRED'})
  assert.equal(service.getAccount()?.id,account.id)
  assert.equal(gallery.list(account.id).items[0].favorite,true)
  assert.equal(gallery.read(account.id,[item.id],false).data,png.data)
  await remove(true)
  assert.equal(service.getAccount(),undefined)
  assert.deepEqual(gallery.list(account.id),{enabled:false,items:[]})
})

test('consecutive generation batches save in order and tolerate a failed download',async t=>{
  let active=0,peak=0
  const gallery=new Gallery(temp(t),async input=>{
    peak=Math.max(peak,++active)
    await new Promise(resolve=>setImmediate(resolve))
    active--
    if (String(input).endsWith('bad.png')) throw new Error('offline')
    return new Response(Buffer.from(png.data,'base64'))
  })
  gallery.change('a','enable',null,true)
  const save=(label:string,images=[{url}])=>gallery.save('a',label,images,new AbortController().signal)
  assert.deepEqual(await Promise.all([save('one',[{url},{url:'https://example.byteimg.com/bad.png'}]),save('two')]),[1,1])
  assert.equal(peak,1)
  assert.deepEqual(gallery.list('a').items.map(item=>item.prompt),['two','one'])
})

test('disabling or forgetting an album invalidates queued saves even if it is immediately re-enabled',async t=>{
  for (const action of ['disable','forget']) {
    let calls=0
    const gallery=new Gallery(temp(t),async()=>{
      calls++
      if (action==='disable') gallery.change('a','enable',null,false)
      else gallery.forget('a')
      gallery.change('a','enable',null,true)
      return new Response(Buffer.from(png.data,'base64'))
    })
    gallery.change('a','enable',null,true)
    const save=()=>gallery.save('a','test',[{url}],new AbortController().signal)
    assert.deepEqual(await Promise.all([save(),save()]),[0,0])
    assert.equal(calls,1)
    assert.deepEqual(gallery.list('a').items,[])
  }
})
