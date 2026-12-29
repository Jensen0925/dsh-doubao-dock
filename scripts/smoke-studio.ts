/** Exercise the official-page handoff against an inert local DOM. No external requests. */
import { strict as assert } from 'node:assert'
import { chromium } from 'playwright-core'
import { StudioWeb } from '../src/studio-web.js'
import { DOUBAO_LOGIN_URL } from '../src/auth.js'

const browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),headless:true})
const context=await browser.newContext({serviceWorkers:'block'})
const web=new StudioWeb(async()=>browser)
const signal=new AbortController().signal
let submissions=0
try {
  await context.route('**/*',route=>{
    if (route.request().url()!==DOUBAO_LOGIN_URL) return route.abort()
    return route.fulfill({contentType:'text/html',body:'<meta charset="UTF-8"><button onclick="this.setAttribute(\'aria-pressed\',\'true\')">视频生成</button><form><textarea></textarea><input type=file accept=".pdf,image/*"><button type=submit>发送</button></form>'})
  })
  for (const mode of ['video','document'] as const) {
    const {id}=await web.act({action:'open',mode},signal)
    const page=context.pages().at(-1)!
    await page.exposeFunction('submitted',()=>{submissions++})
    await page.evaluate(()=>document.querySelector('form')!.addEventListener('submit',event=>{event.preventDefault();(window as unknown as {submitted:()=>void}).submitted()}))
    const file=mode==='video'?{name:'reference.png',data:'iVBORw0KGgo='}:{name:'document.pdf',data:Buffer.from('%PDF-1.7').toString('base64')}
    const request={action:'prepare',mode,id,prompt:'测试',files:[file]}
    await assert.rejects(web.act({...request,id:'stale'},signal))
    await web.act(request,signal)
    await assert.rejects(web.act(request,signal))
    assert.equal(await page.locator('input').evaluate(el=>(el as HTMLInputElement).files![0].name),file.name)
    assert.match(await page.locator('textarea').inputValue(),/测试/)
    if (mode==='video') assert.equal(await page.locator('button').first().getAttribute('aria-pressed'),'true')
    assert.equal(submissions,0)
    await assert.rejects(web.act({action:'result',id,mode},signal))
    await page.evaluate(()=>{
      history.pushState({},'', '/chat/demo-session')
      document.body.insertAdjacentHTML('beforeend','<p data-testid="send_message">其他问题</p><div data-testid="receive_message">文档结果<video preload="none" src="https://media.doubao.com/mock.mp4"></video></div>')
    })
    await assert.rejects(web.act({action:'result',id,mode},signal))
    await page.evaluate(()=>{
      const box=document.querySelector('textarea')!
      document.querySelector('[data-testid="send_message"]')!.textContent=box.value
      box.value=''
      document.body.insertAdjacentHTML('beforeend','<p data-message-role="user">后续提问</p><div data-message-role="assistant">其他回复<video preload="none" src="https://media.doubao.com/later.mp4"></video></div>')
      history.pushState({},'', '/chat/another')
    })
    await assert.rejects(web.act({action:'result',id,mode},signal))
    await page.evaluate(()=>history.pushState({},'', '/chat/demo-session'))
    const result=await web.act({action:'result',id,mode},signal)
    if (mode==='video') assert.equal(result.video,'https://media.doubao.com/mock.mp4')
    else assert.equal(result.answer,'文档结果')
    await page.evaluate(()=>history.pushState({},'', '/chat/another'))
    await assert.rejects(web.act({action:'result',id,mode},signal))
    await page.goto('about:blank')
    await assert.rejects(web.act({action:'result',id,mode},signal))
  }
  console.log('Studio handoff verified offline: isolated file and video drafts, no automatic submission, scoped results.')
} finally { await web.dispose() }
