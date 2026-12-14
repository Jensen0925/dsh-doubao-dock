/** Offline real-Chrome check of CDP credential pinning, including HttpOnly cookies.
 * Run: node --import tsx scripts/smoke-bridge-credentials.mjs
 * Every page request is fulfilled or aborted locally; no real account is used.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { chromium } from '@playwright/test'
import { smokeAccountMenu } from './smoke-account-menu.mjs'
import { bridgeJson, bridgeStream } from '../src/doubao/bridge.ts'

const reservation = createServer()
await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve))
const port = reservation.address().port
await new Promise(resolve => reservation.close(resolve))
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [`--remote-debugging-port=${port}`] })
const results = []
try {
  for (const transport of ['json', 'stream']) for (const switchAccount of [false, true]) {
    const context = await browser.newContext()
    let businesses = 0
    const cookies = []
    try {
      await context.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== 'https://www.doubao.com') return route.abort()
        if (url.pathname === '/chat/') return route.fulfill({ contentType: 'text/html', body: '<html>Offline CDP fixture</html>' })
        if (url.pathname.startsWith('/passport/')) {
          if (switchAccount) await context.addCookies([{ name: 'sessionid', value: 'offline-B', url: 'https://www.doubao.com', httpOnly: true }])
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { user_id_str: 'offline-A', name: 'Offline' } }) })
        }
        assert.equal(url.pathname, '/alice/offline-credential-proof')
        assert.equal(route.request().headers()['x-dsh-doubao-credential-lease'], undefined)
        businesses++
        cookies.push(route.request().headers().cookie)
        return route.fulfill({ contentType: transport === 'json' ? 'application/json' : 'text/event-stream', body: transport === 'json' ? '{"code":0}' : 'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n' })
      })
      const page = await context.newPage()
      await page.goto('https://www.doubao.com/chat/')
      await context.addCookies([{ name: 'sessionid', value: 'offline-A', url: 'https://www.doubao.com', httpOnly: true }])
      const options = { url: 'https://www.doubao.com/alice/offline-credential-proof', body: '{}', port, expectedUserId: 'offline-A', signal: AbortSignal.timeout(5000) }
      const run = async () => {
        if (transport === 'json') return bridgeJson(options)
        for await (const _chunk of bridgeStream(options)) { /* Drain real CDP output. */ }
      }
      if (switchAccount) {
        await assert.rejects(run(), { code: 'BRIDGE_ACCOUNT_MISMATCH' })
        assert.equal(businesses, 0)
      } else {
        await run()
        assert.equal(businesses, 1)
        assert.deepEqual(cookies, ['sessionid=offline-A'])
      }
      results.push({ transport, switchAccount, businesses, passed: true })
    } finally { await context.close() }
  }
  await smokeAccountMenu(browser)
  console.log(JSON.stringify({ accountMenu: 'passed', offlineOnly: true, realChrome: true, results }, null, 2))
} finally { await browser.close() }
