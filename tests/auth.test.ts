import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { AuthError, BrowserLoginManager, DOUBAO_ACCOUNT_URL, browserCandidates, parseCookieHeader, sanitizeIdentityQuery, verifySession, type LoginBrowser } from '../src/auth.js'
import { DockStore } from '../src/store.js'
import { InputError } from '../src/validation.js'
import type { DoubaoSessionSecret, SessionIdentity } from '../src/types.js'

const secret: DoubaoSessionSecret = {
  cookie: 'sessionid=fixture-session; sessionid_ss=fixture-session; sid_tt=fixture-sid; uid_tt=fixture-uid',
  userAgent: 'Fixture Browser/1.0', referer: 'https://www.doubao.com/chat/',
  query: { aid: '497858', device_platform: 'web', device_id: 'fixture-device' }, capturedAt: '2026-11-28T00:00:00.000Z',
}
const validFetch: typeof fetch = async () => new Response(JSON.stringify({ data: { name: '测试账号', user_id: 'fixture-user', error_code: 0 } }))
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'doubao-auth-'))
  return { directory: join(root, 'unused-at-construction'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
async function until(predicate: () => boolean, timeout = 1000): Promise<void> {
  const deadline = performance.now() + timeout
  while (!predicate()) { if (performance.now() > deadline) throw new Error('condition timed out'); await delay(5) }
}
function fakeBrowser(snapshot: LoginBrowser['snapshot'] = async () => secret) {
  let closed = 0
  return { browser: { snapshot, close: async () => { closed++ } } satisfies LoginBrowser, closed: () => closed }
}

test('Cookie parser accepts full header values and does not invent a session', () => {
  assert.equal(parseCookieHeader(' Cookie: sessionid=fixture; uid_tt=user; '), 'sessionid=fixture; uid_tt=user')
  assert.equal(parseCookieHeader('sessionid=fixture; optional='), 'sessionid=fixture; optional=')
  for (const value of ['', 'uid_tt=user', 'sessionid=fixture\r\nx-header=leak', 'curl https://www.doubao.com', 'sessionid=', 'sessionid=has space', 'sessionid=' + 'x'.repeat(65536)]) assert.throws(() => parseCookieHeader(value), AuthError)
})

test('request identity keeps only stable, bounded query fields', () => {
  const query = sanitizeIdentityQuery(new URLSearchParams('aid=497858&device_id=own-device&msToken=secret&a_bogus=signature&_signature=signature&token=secret&web_tab_id=ephemeral&other=stable'))
  assert.deepEqual(query, { aid: '497858', device_id: 'own-device', other: 'stable' })
  assert.deepEqual(sanitizeIdentityQuery({ aid: 'ok\r\nwrong', device_id: 'x'.repeat(1025) }), {})
})

test('browser candidates use standard app executables and explicit overrides only', () => {
  const mac = browserCandidates('darwin', {}, '/fixture/home')
  assert.ok(mac.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
  assert.ok(mac.includes('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
  assert.ok(mac.every(path => !path.includes('Doubao.app') && !path.includes('Default') && !path.includes('Cookies')))
  const win = browserCandidates('win32', { LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', DOUBAO_BROWSER_PATH: 'D:\\Browser\\chrome.exe' })
  assert.equal(win[0], 'D:\\Browser\\chrome.exe')
  assert.ok(win.some(path => path.endsWith('Microsoft\\Edge\\Application\\msedge.exe')))
  assert.ok(!browserCandidates('darwin', { DOUBAO_BROWSER_PATH: 'chrome --unsafe' }, '/fixture').includes('chrome --unsafe'))
})

test('macOS also offers Chromium, which drives the same CDP surface', () => {
  const mac = browserCandidates('darwin', {}, '/fixture/home')
  assert.ok(mac.includes('/Applications/Chromium.app/Contents/MacOS/Chromium'))
  assert.ok(mac.includes('/fixture/home/Applications/Chromium.app/Contents/MacOS/Chromium'))
  // Chrome and Edge keep their precedence so an explicit install is never demoted.
  assert.ok(mac.indexOf('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') < mac.indexOf('/Applications/Chromium.app/Contents/MacOS/Chromium'))
  assert.ok(mac.indexOf('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge') < mac.indexOf('/Applications/Chromium.app/Contents/MacOS/Chromium'))
  // Chromium stays a fallback: the explicit override still wins.
  assert.equal(browserCandidates('darwin', { DOUBAO_BROWSER_PATH: '/opt/custom/chrome' }, '/fixture/home')[0], '/opt/custom/chrome')
  // Non-macOS candidate lists are unchanged by the macOS-only addition.
  assert.ok(!browserCandidates('linux', {}, '/fixture/home').includes('/Applications/Chromium.app/Contents/MacOS/Chromium'))
})

test('session verification uses the fixed account URL, own UA and Cookie without redirects', async () => {
  let calls = 0
  const identity = await verifySession(secret, { fetch: async (url, init) => {
    calls++
    assert.equal(url, DOUBAO_ACCOUNT_URL)
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('cookie'), secret.cookie)
    assert.equal(headers.get('user-agent'), secret.userAgent)
    return validFetch(url, init)
  } })
  assert.equal(calls, 1)
  assert.deepEqual(identity, { nickname: '测试账号', userId: 'fixture-user' })
  assert.ok(!JSON.stringify(identity).includes('sessionid'))
})

test('session verification preserves string IDs and normalizes nonnegative safe integer IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of ['12345678901234567890', '000123', 'user-'.repeat(30), 0, 123, Number.MAX_SAFE_INTEGER]) {
      const identity = await verifySession(secret, { fetch: async () => Response.json({ data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(identity, { nickname: '测试账号', userId: String(id) })
    }
  }
})

test('session verification excludes negative, fractional and unsafe numeric IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const identity = await verifySession(secret, { fetch: async () => Response.json({ data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(identity, { nickname: '测试账号' })
    }
  }
})

test('distinct unsafe IDs in raw login JSON never overwrite an existing account session', async () => {
  const f = fixture()
  try {
    const store = new DockStore(f.directory)
    const existing = store.saveSession(secret, { userId: '9007199254740992' }, '已有账号', 'browser')
    const saved = []
    for (const id of ['9007199254740992', '9007199254740993']) {
      const incoming = { ...secret, cookie: `sessionid=unsafe-numeric-${id}` }
      const identity = await verifySession(incoming, { fetch: async () => new Response(`{"data":{"name":"测试账号","user_id":${id}}}`) })
      saved.push(store.saveSession(incoming, identity, '新登录账号', 'browser'))
    }
    assert.equal(store.account(existing.id)?.session.cookie, secret.cookie)
    assert.deepEqual(saved.map(account => account.updated), [false, false])
    assert.equal(new Set([existing.id, ...saved.map(account => account.id)]).size, 3)
    assert.equal(store.snapshot().accounts.length, 3)
  } finally { f.cleanup() }
})

test('HTTP-success invalid sessions and upstream credential errors are never accepted', async () => {
  for (const response of [new Response('{}'), new Response(JSON.stringify({ data: { error_code: 1001 } })), new Response(JSON.stringify({ data: { name: 'stale', error_code: 1001 } })), new Response('', { status: 401 }), new Response('', { status: 403 })]) {
    await assert.rejects(verifySession(secret, { fetch: async () => response }), (error: unknown) => error instanceof AuthError && error.code === 'SESSION_EXPIRED' && !error.message.includes('fixture-session'))
  }
})

test('network errors and invalid JSON are sanitized instead of exposing request secrets', async () => {
  await assert.rejects(verifySession(secret, { fetch: async () => { throw new Error(secret.cookie) } }), (error: unknown) => error instanceof AuthError && error.code === 'NETWORK' && !error.message.includes('sessionid'))
  await assert.rejects(verifySession(secret, { fetch: async () => new Response('<html>not-json</html>') }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_RESPONSE')
})

test('session verification cancels an upstream body as soon as it exceeds the byte limit', async () => {
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1_048_577)) },
    cancel() { cancelled++ },
  })
  await assert.rejects(verifySession(secret, { fetch: async () => new Response(body) }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_RESPONSE')
  assert.equal(cancelled, 1)
})

test('session verification aborts a stalled response body and preserves the cancellation code', async () => {
  const controller = new AbortController()
  let reading!: () => void, cancelled = 0
  const started = new Promise<void>(resolve => { reading = resolve })
  const body = new ReadableStream<Uint8Array>({
    pull() { reading(); return new Promise(() => {}) },
    cancel() { cancelled++; return new Promise(() => {}) },
  })
  const operation = verifySession(secret, { signal: controller.signal, fetch: async () => new Response(body) })
  const rejected = assert.rejects(operation, (error: unknown) => error instanceof AuthError && error.code === 'ABORTED')
  await started
  controller.abort()
  await rejected
  assert.equal(cancelled, 1)
  assert.equal(body.locked, false)
})

test.for([401, 403, 429, 500])('verification releases rejected HTTP %i bodies without awaiting a stalled cancellation', async status => {
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled++; return new Promise(() => {}) } })
  await assert.rejects(verifySession(secret, { fetch: async () => new Response(body, { status }) }), AuthError)
  assert.equal(cancelled, 1)
})

test('manager construction neither opens browsers nor creates a profile', () => {
  const f = fixture(); let launches = 0
  try {
    const manager = new BrowserLoginManager({ directory: f.directory, onSession() {}, launch: async () => { launches++; return fakeBrowser().browser } })
    assert.equal(manager.status().state, 'idle')
    assert.equal(launches, 0)
    assert.equal(existsSync(f.directory), false)
  } finally { f.cleanup() }
})

test('explicit start verifies one session, stores it once and publishes no credential', async () => {
  const f = fixture(); let launches = 0, saved = 0
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, launch: async () => { launches++; return browser.browser }, onSession(value, identity) {
    saved++; assert.equal(value.cookie, secret.cookie); assert.equal(identity.nickname, '测试账号')
  } })
  try {
    assert.equal(manager.start().state, 'starting')
    manager.start()
    await until(() => manager.status().state === 'success')
    assert.equal(launches, 1); assert.equal(saved, 1)
    assert.equal(manager.status().accountName, '测试账号')
    assert.ok(!JSON.stringify(manager.status()).includes('fixture-session'))
    assert.ok(!JSON.stringify(manager.status()).includes('device_id'))
    await until(() => browser.closed() > 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test('cancel aborts an unfinished login without accepting its delayed browser session', async () => {
  const f = fixture(); let saved = 0
  let resolveLaunch!: (browser: LoginBrowser) => void
  const pending = new Promise<LoginBrowser>(resolve => { resolveLaunch = resolve })
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, launch: async () => pending, onSession() { saved++ } })
  try {
    manager.start()
    assert.equal((await manager.cancel()).state, 'cancelled')
    resolveLaunch(browser.browser)
    await until(() => browser.closed() > 0)
    assert.equal(saved, 0)
    assert.equal(manager.status().state, 'cancelled')
  } finally { await manager.cancel(); f.cleanup() }
})

test('a rejected Cookie remains waiting for a completed login and is not stored', async () => {
  const f = fixture(); let saved = 0, verifications = 0
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser, fetch: async () => { verifications++; return new Response('{}') }, onSession() { saved++ } })
  try {
    manager.start()
    await until(() => verifications > 0)
    await delay(30)
    assert.equal(manager.status().state, 'waiting')
    assert.equal(saved, 0)
    assert.equal(verifications, 1, 'unchanged rejected Cookie must not hammer account endpoint')
  } finally { await manager.cancel(); f.cleanup() }
})

test('manual Cookie import validates identity and stores only after online verification', async () => {
  const f = fixture(); const sessions: DoubaoSessionSecret[] = []; const identities: SessionIdentity[] = []
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, onSession(value, account) { sessions.push(value); identities.push(account) } })
  try {
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: '' }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_IDENTITY')
    assert.equal(sessions.length, 0)
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { aid: '497858' } }), (error: unknown) => error instanceof AuthError && error.code === 'IDENTITY_REQUIRED')
    assert.equal(sessions.length, 0)
    const status = await manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { aid: '497858', device_id: 'own-device', msToken: 'must-not-persist' } })
    assert.equal(status.state, 'success')
    assert.equal(sessions[0]?.cookie, secret.cookie)
    assert.deepEqual(sessions[0]?.query, { aid: '497858', device_id: 'own-device' })
    assert.equal(identities[0]?.nickname, '测试账号')
    assert.ok(!JSON.stringify(status).includes('fixture-session'))
  } finally { await manager.cancel(); f.cleanup() }
})

test('login timeout reports an error and closes its dedicated browser', async () => {
  const f = fixture()
  const browser = fakeBrowser(async () => undefined)
  const manager = new BrowserLoginManager({ directory: f.directory, timeoutMs: 1000, pollIntervalMs: 10, launch: async () => browser.browser, onSession() { assert.fail('no session should be stored') } })
  try {
    manager.start()
    await until(() => manager.status().state === 'error', 2000)
    assert.match(manager.status().message, /超时/)
    await until(() => browser.closed() > 0)
  } finally { await manager.cancel(); f.cleanup() }
})


test('waiting for browser request identity keeps the window open and reports an actionable hint', async () => {
  const f = fixture(); let saved = 0
  const browser = fakeBrowser(async () => undefined)
  const hint = '请在工作模式发送一条自选消息以完成身份采集。'
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => ({ ...browser.browser, progress: () => hint }), onSession() { saved++ } })
  try {
    manager.start()
    await until(() => manager.status().message === hint)
    assert.equal(manager.status().state, 'waiting')
    assert.equal(saved, 0); assert.equal(browser.closed(), 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test('manual sessions cannot set a foreign referer and must contain a complete observed identity', async () => {
  const f = fixture(); let saved = 0
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, onSession() { saved++ } })
  try {
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, referer: 'https://example.com/', query: secret.query }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_IDENTITY')
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { device_id: 'own' } }), (error: unknown) => error instanceof AuthError && error.code === 'IDENTITY_REQUIRED')
    assert.equal(saved, 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test.each([false, true])('a delayed browser snapshot cannot overwrite cancellation or a new login (restart=%s)', async restart => {
  const f = fixture(); let launches = 0, saved = 0, entered = false
  let releaseSnapshot!: (value: undefined) => void
  const pendingSnapshot = new Promise<undefined>(resolve => { releaseSnapshot = resolve })
  let releaseLaunch!: (value: LoginBrowser) => void
  const pendingLaunch = new Promise<LoginBrowser>(resolve => { releaseLaunch = resolve })
  const old = fakeBrowser(async () => { entered = true; return pendingSnapshot })
  const fresh = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, pollIntervalMs: 10,
    launch: async () => ++launches === 1 ? { ...old.browser, progress: () => '旧窗口的迟到结果' } : pendingLaunch,
    onSession() { saved++ },
  })
  try {
    manager.start(); await until(() => entered)
    await manager.cancel()
    if (restart) manager.start()
    const expected = manager.status()
    releaseSnapshot(undefined); await delay(25)
    assert.deepEqual(manager.status(), expected)
    assert.equal(saved, 0)
    if (!restart) manager.start()
    releaseLaunch(fresh.browser)
    await until(() => manager.status().state === 'success')
    assert.equal(saved, 1); assert.equal(launches, 2)
  } finally { releaseSnapshot(undefined); releaseLaunch(fresh.browser); await manager.cancel(); f.cleanup() }
})

test('a cancelled account verification cannot publish its delayed rejection into a new login', async () => {
  const f = fixture(); let calls = 0, launches = 0
  let releaseFetch!: (value: Response) => void
  const pendingFetch = new Promise<Response>(resolve => { releaseFetch = resolve })
  let releaseLaunch!: (value: LoginBrowser) => void
  const pendingLaunch = new Promise<LoginBrowser>(resolve => { releaseLaunch = resolve })
  const browser = fakeBrowser(), fresh = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10,
    launch: async () => ++launches === 1 ? browser.browser : pendingLaunch,
    fetch: async () => { calls++; return pendingFetch }, onSession() { assert.fail('cancelled login must not save') },
  })
  try {
    manager.start(); await until(() => calls === 1)
    await manager.cancel(); manager.start()
    const expected = manager.status()
    releaseFetch(Response.json({})); await delay(25)
    assert.deepEqual(manager.status(), expected)
  } finally { releaseFetch(Response.json({})); await manager.cancel(); releaseLaunch(fresh.browser); await delay(10); f.cleanup() }
})

test('the same QR session is reverified after a cooldown when upstream login activation is delayed', async () => {
  const f = fixture(); let calls = 0, saved = 0, now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async (url, init) => ++calls === 1 ? Response.json({}) : validFetch(url, init), onSession() { saved++ },
  })
  try {
    manager.start(); await until(() => calls === 1); await delay(30)
    assert.equal(manager.status().state, 'waiting'); assert.equal(calls, 1); assert.equal(saved, 0)
    now += 60_000
    await until(() => manager.status().state === 'success', 300)
    assert.equal(calls, 2); assert.equal(saved, 1)
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test.each(['network', 'rate limit', 'server error', 'invalid response'])('QR login recovers from a temporary %s without closing its browser', async failure => {
  const f = fixture(); let calls = 0, saved = 0, now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async (url, init) => {
      calls++
      if (calls > 1) return validFetch(url, init)
      if (failure === 'network') throw new Error('private-network-credential')
      return failure === 'invalid response' ? new Response('<html>temporary gateway</html>') : new Response(null, { status: failure === 'rate limit' ? 429 : 503 })
    }, onSession() { saved++ },
  })
  try {
    manager.start(); await until(() => calls === 1); await delay(30)
    assert.equal(manager.status().state, 'waiting'); assert.equal(browser.closed(), 0)
    assert.equal(calls, 1, 'temporary errors must not cause high-frequency verification')
    assert.doesNotMatch(JSON.stringify(manager.status()), /private-network-credential|fixture-session/)
    now += 60_000
    await until(() => manager.status().state === 'success', 300)
    assert.equal(calls, 2); assert.equal(saved, 1)
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test('repeated verification failures back off to 30 seconds and cancellation stops further checks', async () => {
  const f = fixture(); let calls = 0, now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async () => { calls++; throw new Error('offline') }, onSession() { assert.fail('offline login must not save') },
  })
  try {
    manager.start(); await until(() => calls === 1)
    for (const [index, cooldown] of [5000, 10_000, 20_000, 30_000, 30_000].entries()) {
      now += cooldown - 1; await delay(25)
      assert.equal(calls, index + 1, 'a pending cooldown must not trigger verification')
      now++; await until(() => calls === index + 2)
    }
    await manager.cancel(); now += 60_000; await delay(25)
    assert.equal(calls, 6); assert.equal(manager.status().state, 'cancelled')
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test('rate limiting waits 30 seconds even if browser cookies change during the cooldown', async () => {
  const f = fixture(); let calls = 0, now = Date.now(), cookie = secret.cookie
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser(async () => ({ ...secret, cookie }))
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async (url, init) => ++calls === 1 ? new Response(null, { status: 429 }) : validFetch(url, init), onSession() {},
  })
  try {
    manager.start(); await until(() => calls === 1)
    cookie = 'sessionid=newly-refreshed-qr-session'; now += 29_999; await delay(30)
    assert.equal(calls, 1); assert.equal(manager.status().state, 'waiting')
    now++; await until(() => manager.status().state === 'success')
    assert.equal(calls, 2)
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test('a refreshed QR session is verified immediately after an earlier session rejection', async () => {
  const f = fixture(); let calls = 0, cookie = secret.cookie
  const browser = fakeBrowser(async () => ({ ...secret, cookie }))
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async (url, init) => ++calls === 1 ? Response.json({}) : validFetch(url, init), onSession(value) { assert.equal(value.cookie, cookie) },
  })
  try {
    manager.start(); await until(() => calls === 1)
    cookie = 'sessionid=new-qr-session'
    await until(() => manager.status().state === 'success', 300)
    assert.equal(calls, 2)
  } finally { await manager.cancel(); f.cleanup() }
})


test('verified QR sessions retry only saving with 5/10/20/30 second backoff and commit once', async () => {
  const f = fixture(); let now = Date.now(), launches = 0, snapshots = 0, verifications = 0, attempts = 0, commits = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser(async () => { snapshots++; return secret })
  let verifiedSecret: DoubaoSessionSecret | undefined, verifiedIdentity: SessionIdentity | undefined
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10,
    launch: async () => { launches++; return browser.browser },
    fetch: async (url, init) => { verifications++; return validFetch(url, init) },
    onSession(value, identity) {
      attempts++; verifiedSecret ??= value; verifiedIdentity ??= identity
      assert.equal(value, verifiedSecret); assert.equal(identity, verifiedIdentity)
      if (attempts <= 5) throw new Error('/private/config/state.json sessionid=private-save-secret')
      commits++
    },
  })
  try {
    manager.start(); await until(() => attempts === 1); await delay(20)
    assert.equal(manager.status().state, 'waiting'); assert.match(manager.status().message, /已验证.*(?:未保存|保存.*失败)/)
    assert.equal(browser.closed(), 0)
    assert.doesNotMatch(JSON.stringify(manager.status()), /private|state\.json|fixture-session/)
    for (const [index, cooldown] of [5000, 10_000, 20_000, 30_000, 30_000].entries()) {
      now += cooldown - 1; await delay(25)
      assert.equal(attempts, index + 1, 'saving must honor its cooldown')
      now++; await until(() => attempts === index + 2)
    }
    await until(() => manager.status().state === 'success')
    now += 60_000; await delay(25)
    assert.equal(commits, 1); assert.equal(attempts, 6)
    assert.equal(verifications, 1); assert.equal(snapshots, 1); assert.equal(launches, 1)
    assert.equal(browser.closed(), 1)
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test.each([
  { error: new InputError('请求身份参数不能为空，且不能包含控制字符或超过 2048 个字符'), hint: /工作请求身份参数.*更新插件/ },
  { error: new InputError('最多保存 50 个账号'), hint: /50.*移除/ },
  { error: new InputError('本机账号配置超过 4 MB 上限，请减少账号或请求身份参数后重试'), hint: /配置.*容量.*减少/ },
  { error: new InputError('/private/config/sessionid=private-save-secret'), hint: /会话数据.*校验/ },
  { error: Object.assign(new Error('/private/config/sessionid=private-save-secret'), { code: 'EACCES' }), hint: /写入权限/ },
  { error: Object.assign(new Error('/private/config/sessionid=private-save-secret'), { code: 'ENOSPC' }), hint: /磁盘空间/ },
])('save errors publish an actionable sanitized reason ($error)', async ({ error, hint }) => {
  const f = fixture(); let attempts = 0
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, fetch: validFetch,
    launch: async () => browser.browser, onSession() { attempts++; throw error },
  })
  try {
    manager.start(); await until(() => attempts === 1); await delay(15)
    assert.equal(manager.status().state, 'waiting')
    assert.match(manager.status().message, /已验证/); assert.match(manager.status().message, hint)
    assert.match(manager.status().message, /自动重试/)
    assert.doesNotMatch(JSON.stringify(manager.status()), /private|fixture-session|state\.json/)
    assert.equal(browser.closed(), 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test('cancelling while save retry is cooling down stops further saves without reverifying', async () => {
  const f = fixture(); let now = Date.now(), attempts = 0, verifications = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser,
    fetch: async (url, init) => { verifications++; return validFetch(url, init) }, onSession() { attempts++; throw new Error('disk temporarily unavailable') },
  })
  try {
    manager.start(); await until(() => attempts === 1)
    assert.equal(manager.status().state, 'waiting')
    await manager.cancel(); now += 60_000; await delay(30)
    assert.equal(manager.status().state, 'cancelled'); assert.equal(attempts, 1); assert.equal(verifications, 1)
  } finally { clock.mockRestore(); await manager.cancel(); f.cleanup() }
})

test.each(['resolve', 'reject'])('a cancelled pending save cannot publish its delayed $0 into a restarted login', async outcome => {
  const f = fixture(); let launches = 0, attempts = 0
  let finishSave!: () => void
  const pending = new Promise<void>((resolve, reject) => { finishSave = () => outcome === 'resolve' ? resolve() : reject(new Error('private-save-error')) })
  const old = fakeBrowser(), fresh = fakeBrowser(async () => undefined)
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, fetch: validFetch,
    launch: async () => ++launches === 1 ? old.browser : fresh.browser,
    onSession() { attempts++; return pending },
  })
  try {
    manager.start(); await until(() => attempts === 1)
    await manager.cancel(); manager.start(); await until(() => launches === 2 && manager.status().state === 'waiting')
    const expected = manager.status()
    finishSave(); await delay(30)
    assert.deepEqual(manager.status(), expected); assert.equal(attempts, 1)
  } finally { finishSave(); await manager.cancel(); f.cleanup() }
})

test('an unfinished verified save obeys the login deadline and reports saving timeout without late success', async () => {
  const f = fixture(); let attempts = 0
  let finishSave!: () => void
  const pending = new Promise<void>(resolve => { finishSave = resolve })
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, timeoutMs: 1000, pollIntervalMs: 10, fetch: validFetch,
    launch: async () => browser.browser, onSession() { attempts++; return pending },
  })
  try {
    manager.start(); await until(() => attempts === 1)
    await until(() => manager.status().state === 'error', 1500)
    assert.match(manager.status().message, /已验证.*保存.*超时/)
    assert.match(manager.status().message, /写入权限|磁盘空间/)
    await until(() => browser.closed() > 0)
    const expected = manager.status(); finishSave(); await delay(25)
    assert.deepEqual(manager.status(), expected); assert.equal(attempts, 1)
  } finally { finishSave(); await manager.cancel(); f.cleanup() }
})
