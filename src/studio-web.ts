import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Browser, Page } from 'playwright-core'
import { browserCandidates, DOUBAO_LOGIN_URL } from './auth.js'
import { InputError } from './validation.js'
import { instruction, uploads } from './studio.js'

const site = 'https://www.doubao.com'
const userSelector='[data-testid="send_message"],[data-testid="user_message"],[data-message-role="user"]'
const assistantSelector='[data-testid="receive_message"],[data-testid="assistant_message"],[data-message-role="assistant"]'
function checkPage(page:Page,blank=false) {
  if (page.isClosed()) throw new InputError('网页已关闭，请重新打开。')
  const url=new URL(page.url())
  if (url.origin!==site || !(blank?/^\/chat\/?$/:/^\/chat(?:\/[\w-]*)?$/).test(url.pathname))
    throw new InputError('请在这个豆包窗口中打开新对话。不会向其他页面填写内容。')
}
async function launch() {
  const path=browserCandidates().find(candidate=>existsSync(candidate))
  if (!path) throw new InputError('请先安装 Chrome、Edge 或 Chromium。')
  const {chromium}=await import('playwright-core')
  return chromium.launch({executablePath:path,headless:false,chromiumSandbox:true})
}

/** One visible temporary profile, opened on demand. No access to existing profiles or Dock credentials. */
export class StudioWeb {
  private browser?:Browser
  private current?:{id:string;page:Page;mode:'video'|'document';prepared:boolean;prompt?:string;conversation?:string}
  private busy=false
  private disposed=false
  constructor(private readonly start:()=>Promise<Browser>=launch){}
  async dispose() {
    this.disposed=true
    this.current=undefined
    await this.browser?.close().catch(()=>{})
  }
  async act(input:Record<string,unknown>,signal:AbortSignal) {
    if (this.busy||this.disposed) throw new InputError('请等待当前网页操作完成。')
    this.busy=true
    try {
      signal.throwIfAborted()
      if (input.action==='open') {
        const {mode}=input
        if (mode!=='document' && mode!=='video') throw new InputError('请选择视频或文档。')
        if (!this.browser?.isConnected()) {
          this.browser=await this.start()
          if (this.disposed||signal.aborted) {await this.browser.close();throw new InputError('已取消打开网页。')}
        }
        const context=this.browser.contexts()[0]??await this.browser.newContext({viewport:null})
        const page=await context.newPage()
        page.setDefaultTimeout(5000)
        try {
          await page.goto(DOUBAO_LOGIN_URL,{waitUntil:'domcontentloaded',timeout:30000})
          signal.throwIfAborted()
          await page.bringToFront()
          const id=randomUUID()
          this.current={id,page,mode,prepared:false}
          return {ok:true,id}
        } catch (error) {await page.close().catch(()=>{});throw error}
      }
      const job=this.current
      if (!job || job.id!==input.id || job.mode!==input.mode) throw new InputError('此窗口已失效，请重新打开。')
      const page=job.page
      checkPage(page,!job.prepared)
      await page.bringToFront()
      if (input.action==='result' && job.prepared) {
        const {conversation,prompt}=job
        if (!conversation || !prompt || new URL(page.url()).pathname!==conversation)
          throw new InputError('请在原豆包对话发送已填入的内容，并在该对话中读取结果。')
        const result=await page.evaluate(({conversation,prompt,userSelector,assistantSelector})=>{
          if (location.origin!=='https://www.doubao.com' || location.pathname!==conversation) return
          // This job starts from an empty conversation. Only accept its first
          // user/assistant pair, even when a later turn or a sidebar has a video.
          const [sent,reply]=document.querySelectorAll<HTMLElement>(userSelector+','+assistantSelector)
          if (!sent?.matches(userSelector) || sent.innerText.trim().replace(/\s+/g,' ')!==prompt.trim().replace(/\s+/g,' ') || !reply?.matches(assistantSelector)) return
          const video=reply.querySelector('video')
          return {answer:reply.innerText.slice(0,128000),url:video?.currentSrc||video?.src}
        },{conversation,prompt,userSelector,assistantSelector})
        signal.throwIfAborted()
        checkPage(page)
        if (new URL(page.url()).pathname!==conversation) throw new InputError('豆包对话已切换，请回到原对话查看结果。')
        if (job.mode==='document' && result?.answer) return {ok:true,answer:result.answer}
        if (job.mode==='video' && result?.url?.startsWith('https://')) {
          const url=new URL(result.url)
          if (!url.port && !url.username && !url.password && /(?:^|\.)(doubao\.com|bytecdn\.cn|byteimg\.com|doubaocdn\.com|doubaovod\.com|bytedancevod\.com|bytevcloud\.com|ibytedtos\.com|volcvideo\.com)$/.test(url.hostname)) return {ok:true,video:url.href}
        }
        throw new InputError('尚未读到可展示的结果。请在豆包网页查看进度，网页专用播放器可直接在原页播放和下载。')
      }
      if (job.prepared || input.action!=='prepare') throw new InputError('此窗口已经填入过内容，请在网页检查或重新打开新对话。')
      const doc=job.mode==='document'
      const files=uploads(input.files,doc)
      if (doc?files.length!==1:files.length>1) throw new InputError(doc?'请选择一个文档。':'最多使用一张首帧图片。')
      const prompt=instruction(input.prompt)
      if (!doc) {
        const selected=page.locator('[aria-pressed="true"]:visible, [aria-selected="true"]:visible, [data-state="active"]:visible').filter({hasText:/视频生成|生成视频|视频创作|Seedance/i})
        const choice=page.getByText(/^(视频生成|生成视频|视频创作|Seedance)$/i).filter({visible:true})
        if (!await selected.count() && await choice.count()===1) await choice.click()
      }
      const box=page.locator('textarea:visible:not([disabled]),[contenteditable="true"]:visible').last()
      await box.waitFor({state:'visible'})
      if (await box.evaluate(el=>(el instanceof HTMLTextAreaElement?el.value:el.textContent)?.trim())) throw new InputError('网页输入框已有内容，请清空草稿后重试。')
      const inputs=page.locator('input[type="file"]')
      const file=files[0]
      let slot
      if (file) {
        for (const input of await inputs.all()) {
          const accept=(await input.getAttribute('accept'))?.toLowerCase().split(',').map(t=>t.trim())
          if (!accept?.length||accept.includes('')||accept.includes('*/*')||accept.includes(file.mimeType)||accept.includes('.'+file.name.split('.').at(-1)!.toLowerCase())||(!doc&&accept.includes('image/*'))) {
            slot=await input.elementHandle()
            break
          }
        }
        if (!slot) throw new InputError('当前页面没有匹配的上传入口，请在豆包网页中选择对应模式或展开上传菜单后再试。')
      }
      if (await page.locator(userSelector+','+assistantSelector).count()) throw new InputError('请先打开空白的豆包新对话。')
      checkPage(page,true)
      signal.throwIfAborted()
      job.prepared=true
      job.prompt=doc?prompt:'使用 Seedance '+(file?'根据首帧图片':'')+'生成视频。'+prompt
      // Bind the first chat navigation immediately, before any result poll.
      page.on('framenavigated',frame=>{
        if (frame!==page.mainFrame() || job.conversation) return
        const url=new URL(frame.url())
        if (url.origin===site && /^\/chat\/[\w-]+$/.test(url.pathname)) job.conversation=url.pathname
      })
      await box.fill(job.prompt)
      if (file && slot) {
        checkPage(page,true)
        signal.throwIfAborted()
        await slot.setInputFiles(file)
      }
      return {ok:true,prepared:true}
    } catch (error) {
      if (error instanceof InputError) throw error
      throw new InputError('网页未准备就绪。请检查浏览器、登录状态和输入框。若已填入部分内容，请在网页核对，不要重复上传。')
    } finally {this.busy=false}
  }
}
