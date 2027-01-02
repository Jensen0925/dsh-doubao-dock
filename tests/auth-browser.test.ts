import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AuthError, BrowserLoginManager, DOUBAO_LOGIN_URL, launchLoginBrowser, parseCookieHeader } from '../src/auth.js'

const native = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), existsSync: vi.fn(), mkdirSync: vi.fn(),
  mkdtempSync: vi.fn(), readFileSync: vi.fn(), rmSync: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawn: native.spawn, execFile: native.execFile }))
vi.mock('node:fs', () => ({
  existsSync: native.existsSync, mkdirSync: native.mkdirSync, mkdtempSync: native.mkdtempSync,
  readFileSync: native.readFileSync, rmSync: native.rmSync,
}))

type Frame = { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown }
type Cookie = { name: string; value: string; domain: string; expires?: number }
const directory = join('/isolated-test', 'doubao')
const profile = join(directory, 'login-browser-fixture')
const ownSession = 'fixture-owned-page-session'
const requestIdentity = (sessionId = ownSession, url = 'https://www.doubao.com/chat/completion?aid=497858&device_id=own-device&device_platform=web&msToken=do-not-store&a_bogus=do-not-store'): Frame => ({
  method: 'Network.requestWillBeSent', sessionId,
  params: { request: { url, headers: { 'User-Agent': 'Observed Browser/1.0', Referer: `${DOUBAO_LOGIN_URL}#discard`, 'sec-ch-ua': '"Fixture Browser";v="1"' } } },
})
const coreCookies = (): Cookie[] => ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'].map(name => ({ name, value: `own-${name}`, domain: '.doubao.com', expires: -1 }))

class FakeChild extends EventEmitter {
  pid = 199999
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kill = vi.fn((signal: NodeJS.Signals) => {
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null, signal))
    return true
  })
}

let child: FakeChild
let cookies: Cookie[]
let navigationFrames: Frame[]
let ownPageUrl: string
let sockets: FakeWebSocket[]
let calls: Frame[]
let failOpen: boolean
let navigationError: string | undefined
let navigationFailure: 'timeout' | 'protocol' | undefined
let holdBrowserClose: boolean
let pageIdentityResult: Record<string, unknown>
let pageIdentityDelayMs: number | undefined

function profileKillScripts(): string[] {
  return native.execFile.mock.calls
    .filter(call => call[0] === 'powershell.exe')
    .map(call => Buffer.from(String((call[1] as string[])[3]), 'base64').toString('utf16le'))
}

function expectTerminatedOnce() {
  if (process.platform === 'win32') {
    expect(native.execFile).toHaveBeenCalledTimes(2)
    expect(native.execFile).toHaveBeenNthCalledWith(1, 'taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, expect.any(Function))
    // Windows Edge can hand off to a new browser process, so the launcher pid is not enough:
    // the unique --user-data-dir profile identifies the browser actually started for this call.
    expect(native.execFile).toHaveBeenNthCalledWith(2, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)], { windowsHide: true, timeout: 8000 }, expect.any(Function))
    assert.ok(profileKillScripts().some(script => script.includes(profile)), 'the cleanup script must name the temporary profile')
  } else expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
}

class FakeWebSocket extends EventTarget {
  closed = false
  readyState = 0
  constructor(readonly url: string) {
    super()
    sockets.push(this)
    queueMicrotask(() => { if (!failOpen) this.readyState = 1; this.dispatchEvent(new Event(failOpen ? 'error' : 'open')) })
  }
  server(frame: Frame) {
    const event = new Event('message')
    Object.defineProperty(event, 'data', { value: JSON.stringify(frame) })
    this.dispatchEvent(event)
  }
  send(text: string) {
    if (this.closed) throw new Error('socket closed')
    const frame = JSON.parse(text) as Frame
    calls.push(frame)
    if (frame.method === 'Browser.close' && holdBrowserClose) return
    queueMicrotask(() => {
      let result: Record<string, unknown> = {}
      if (frame.method === 'Browser.getVersion') result = { userAgent: 'Browser Fallback/1.0' }
      else if (frame.method === 'Target.getTargets') result = { targetInfos: [
        { targetId: 'own-page', type: 'page', url: ownPageUrl },
        { targetId: 'other-official-page', type: 'page', url: DOUBAO_LOGIN_URL },
        { targetId: 'foreign-page', type: 'page', url: 'https://example.com/' },
        { targetId: 'foreign-origin', type: 'page', url: 'https://www.doubao.com.example.com/chat/' },
        { targetId: 'worker', type: 'service_worker', url: DOUBAO_LOGIN_URL },
      ] }
      else if (frame.method === 'Target.attachToTarget') result = { sessionId: frame.params?.targetId === 'own-page' ? ownSession : 'other-page-session' }
      else if (frame.method === 'Storage.getCookies') result = { cookies: structuredClone(cookies) }
      else if (frame.method === 'Runtime.evaluate') {
        if (frame.params?.awaitPromise === true && pageIdentityDelayMs === undefined) return
        result = { result: { value: frame.params?.awaitPromise === true ? structuredClone(pageIdentityResult) : { ready: true, wrongOrigin: false } } }
        if (frame.params?.awaitPromise === true && typeof pageIdentityDelayMs === 'number' && pageIdentityDelayMs > 0) {
          setTimeout(() => this.server({ id: frame.id, result }), pageIdentityDelayMs)
          return
        }
      }
      else if (frame.method === 'Page.navigate') {
        if (navigationFailure === 'timeout') return
        if (navigationFailure === 'protocol') { this.server({ id: frame.id, error: { code: -32601, message: 'fixture protocol error' } }); return }
        if (frame.sessionId === ownSession) ownPageUrl = String(frame.params?.url)
        if (navigationError) result = { errorText: navigationError }
        for (const event of navigationFrames) this.server(event)
      }
      this.server({ id: frame.id, result })
    })
  }
  close() { this.closed = true; this.readyState = 3; this.dispatchEvent(new Event('close')) }
}

beforeEach(() => {
  vi.clearAllMocks()
  child = new FakeChild()
  cookies = coreCookies()
  navigationFrames = [requestIdentity()]
  ownPageUrl = 'about:blank'
  sockets = []; calls = []; failOpen = false
  navigationError = undefined; navigationFailure = undefined
  holdBrowserClose = false
  pageIdentityDelayMs = 0
  pageIdentityResult = { httpStatus: 200, code: 0, accountCode: 0, userId: 'own-stable-user', nickname: '本次页面账号' }
  native.existsSync.mockReturnValue(true)
  native.mkdtempSync.mockReturnValue(profile)
  native.readFileSync.mockReturnValue('49222\n/devtools/browser/fixture-browser\n')
  native.spawn.mockReturnValue(child)
  native.execFile.mockImplementation((_command: unknown, _args: unknown, _options: unknown, callback: () => void) => callback())
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

test('account recovery opens and restores the official page before confirmation without sending a verification', async () => {
  const onSession = vi.fn()
  const manager = new BrowserLoginManager({ directory, pollIntervalMs: 10, onSession })
  const initialSession = { cookie: 'sessionid=owned-recovery-cookie', userAgent: 'Fixture Browser', query: { aid: '497858', device_id: 'old-device' }, capturedAt: '2026-12-08T00:00:00.000Z' }
  try {
    manager.startVerification({ initialSession, expectedUserId: 'own-stable-user' })
    await vi.waitFor(() => expect(manager.status().awaitingConfirmation).toBe(true))
    expect(calls.filter(frame => frame.method === 'Page.navigate')).toHaveLength(1)
    const restored = calls.find(frame => frame.method === 'Storage.setCookies')
    expect(restored?.params?.cookies).toEqual([{ name: 'sessionid', value: 'owned-recovery-cookie', url: DOUBAO_LOGIN_URL, secure: true, httpOnly: true }])
    expect(calls.filter(frame => frame.method === 'Runtime.evaluate' && frame.params?.awaitPromise === true)).toHaveLength(0)
    expect(onSession).not.toHaveBeenCalled()
    manager.confirmVerification()
    await vi.waitFor(() => expect(manager.status().state).toBe('success'))
    expect(onSession).toHaveBeenCalledOnce()
  } finally { await manager.cancel() }
})

test('native login launches only an isolated browser and cleans up its own process and profile once', async () => {
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    expect(native.mkdirSync).toHaveBeenCalledWith(directory, { recursive: true, mode: 0o700 })
    expect(native.mkdtempSync).toHaveBeenCalledWith(join(directory, 'login-browser-'))
    const [, args, options] = native.spawn.mock.calls[0]!
    expect(args).toEqual(expect.arrayContaining(['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--disable-sync', '--new-window', 'about:blank']))
    expect(args).not.toContain(DOUBAO_LOGIN_URL)
    expect(options).toMatchObject({ shell: false, detached: false, stdio: 'ignore', windowsHide: false })
    expect(native.readFileSync).toHaveBeenCalledWith(join(profile, 'DevToolsActivePort'), 'utf8')
    assert.equal(sockets[0]?.url, 'ws://127.0.0.1:49222/devtools/browser/fixture-browser')
  } finally { await browser.close() }
  await browser.close()
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
  expectTerminatedOnce()
  assert.equal(calls.filter(frame => frame.method === 'Browser.close').length, 1)
  assert.equal(sockets[0]?.closed, true)
})

test('owned login verifies account identity inside its exact attached official page after it is ready', async () => {
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    assert.ok(browser.verifySession)
    assert.equal((await browser.verifySession(controller.signal)).userId, 'own-stable-user')
    const evaluations = calls.filter(frame => frame.method === 'Runtime.evaluate')
    assert.equal(evaluations.length, 2)
    assert.ok(evaluations.every(frame => frame.sessionId === ownSession))
    assert.match(String(evaluations[0].params?.expression), /document\.readyState==='complete'/)
    assert.match(String(evaluations[1].params?.expression), /passport\/account\/info/)
    assert.doesNotMatch(String(evaluations[1].params?.expression), /own-session|Cookie|user-agent/)
    assert.equal(calls.some(frame => frame.method === 'Storage.setCookies'), false, 'interactive login keeps its current page session')
  } finally { await browser.close() }
})

test.each([6000, 9999])('page account verification accepts a successful response after %i ms without the default CDP timeout', async responseMs => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  pageIdentityDelayMs = responseMs
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    assert.ok(browser.verifySession)
    let settled = false
    const pending = browser.verifySession(controller.signal)
    void pending.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(settled, false, 'a valid page request can outlive the default CDP command timeout')
    await vi.advanceTimersByTimeAsync(responseMs - 5000)
    assert.equal((await pending).userId, 'own-stable-user')
    assert.equal(sockets[0]?.closed, false)
  } finally { await browser.close() }
})

test.each(['network', 'CDP'] as const)('a %s verification timeout keeps the login window open and retries the same account', async timeout => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  pageIdentityResult = { timedOut: true }
  pageIdentityDelayMs = timeout === 'network' ? 10_000 : undefined
  let saved = 0
  const manager = new BrowserLoginManager({ directory, pollIntervalMs: 10, onSession(_secret, identity) {
    assert.equal(identity.userId, 'own-stable-user')
    saved++
  } })
  try {
    manager.start()
    await vi.waitFor(() => assert.equal(calls.filter(frame => frame.method === 'Runtime.evaluate' && frame.params?.awaitPromise === true).length, 1))
    await vi.advanceTimersByTimeAsync(timeout === 'network' ? 10_000 : 11_000)
    assert.equal(manager.status().state, 'waiting')
    assert.match(manager.status().message, /自动重试/)
    assert.equal(saved, 0)
    assert.equal(sockets[0]?.closed, false)
    assert.equal(calls.some(frame => frame.method === 'Browser.close'), false)
    pageIdentityResult = { httpStatus: 200, code: 0, accountCode: 0, userId: 'own-stable-user', nickname: '本次页面账号' }
    pageIdentityDelayMs = 0
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => assert.equal(manager.status().state, 'success'))
    assert.equal(saved, 1)
    assert.equal(native.spawn.mock.calls.length, 1, 'retry must reuse the window the user already signed into')
    assert.equal(calls.filter(frame => frame.method === 'Runtime.evaluate' && frame.params?.awaitPromise === true).length, 2)
  } finally { await manager.cancel() }
})

test('import verifier restores Cookie only through CDP before navigation in its own headless profile', async () => {
  const controller = new AbortController()
  const initialSession = { cookie: 'sessionid=import-private; msToken=import-sdk-token', userAgent: 'Imported Browser', capturedAt: '2026-12-07' }
  const browser = await launchLoginBrowser({ directory, signal: controller.signal, initialSession, headless: true })
  try {
    assert.ok(browser.verifySession)
    await browser.verifySession(controller.signal)
    const [, args, options] = native.spawn.mock.calls[0]!
    assert.ok(args.includes('--headless=new'))
    expect(options).toMatchObject({ shell: false, windowsHide: true })
    assert.doesNotMatch(args.join(' '), /import-private|import-sdk-token/)
    const restore = calls.findIndex(frame => frame.method === 'Storage.setCookies')
    const navigate = calls.findIndex(frame => frame.method === 'Page.navigate')
    assert.ok(restore >= 0 && restore < navigate)
    const restored = calls[restore].params?.cookies as Array<Record<string, unknown>>
    assert.deepEqual(restored.map(cookie => [cookie.name, cookie.value]), [['sessionid', 'import-private'], ['msToken', 'import-sdk-token']])
    assert.equal(restored[0].httpOnly, true)
    assert.equal(restored[1].httpOnly, false, 'runtime SDK tokens must remain available to the official page')
    assert.ok(restored.every(cookie => cookie.url === DOUBAO_LOGIN_URL))
    assert.ok(calls.filter(frame => frame.method === 'Runtime.evaluate').every(frame => !String(frame.params?.expression).includes('import-private')))
  } finally { await browser.close() }
  expectTerminatedOnce()
})

test.each([
  [{ httpStatus: 200, code: 710022004, accountCode: 0 }, 'RISK_CONTROL'],
  [{ httpStatus: 200, code: 0, accountCode: 0, userId: '', nickname: '页面账号' }, 'IDENTITY_UNCONFIRMED'],
  [{ httpStatus: 429 }, 'RATE_LIMITED'],
  [{ httpStatus: 200, invalid: true }, 'INVALID_RESPONSE'],
  [{ wrongOrigin: true }, 'BROWSER_PAGE_CHANGED'],
] as const)('page identity rejection is sanitized and closes the owned browser (%s)', async (result, code) => {
  const controller = new AbortController()
  pageIdentityResult = result
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    assert.ok(browser.verifySession)
    await assert.rejects(browser.verifySession(controller.signal), (error: unknown) => error instanceof AuthError && error.code === code)
  } finally { await browser.close() }
})

test('a valid sessionid and identity observed in the login window suffice without optional cookies', async () => {
  cookies = [{ name: 'sessionid', value: 'own-session', domain: '.doubao.com', expires: -1 }]
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot, 'optional sessionid_ss, sid_tt and uid_tt cookies must not prevent session verification')
    assert.equal(snapshot.cookie, 'sessionid=own-session')
    assert.equal(snapshot.userAgent, 'Observed Browser/1.0')
    assert.deepEqual(snapshot.query, { aid: '497858', device_id: 'own-device', device_platform: 'web' })
  } finally { await browser.close() }
})

test('empty optional cookies do not invalidate the valid session sent for verification', async () => {
  cookies.push({ name: 'optional_cookie', value: '', domain: '.doubao.com' })
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot)
    assert.doesNotThrow(() => parseCookieHeader(snapshot.cookie))
    assert.match(snapshot.cookie, /(?:^|; )sessionid=own-sessionid(?:;|$)/)
  } finally { await browser.close() }
})

test('session extraction ignores expired, foreign-domain and invalid cookie values', async () => {
  cookies.push(
    { name: 'foreign', value: 'foreign-secret', domain: '.example.com' },
    { name: 'expired', value: 'stale', domain: '.doubao.com', expires: Date.now() / 1000 - 60 },
    { name: 'broken', value: 'bad value', domain: '.doubao.com' },
  )
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot)
    assert.doesNotThrow(() => parseCookieHeader(snapshot.cookie))
    assert.doesNotMatch(snapshot.cookie, /foreign|expired|broken/)
  } finally { await browser.close() }
})

test('only a complete identity from the owned login page is accepted', async () => {
  navigationFrames = []
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    assert.equal(await browser.snapshot(controller.signal), undefined)
    assert.match(browser.progress!(), /工作/)
    sockets[0]!.server(requestIdentity('unattached-session'))
    sockets[0]!.server(requestIdentity(ownSession, 'https://example.com/chat/completion?aid=wrong&device_id=foreign'))
    sockets[0]!.server(requestIdentity(ownSession, 'https://www.doubao.com/chat/completion?aid=497858'))
    assert.equal(await browser.snapshot(controller.signal), undefined)
    sockets[0]!.server(requestIdentity())
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot)
    assert.deepEqual(snapshot.query, { aid: '497858', device_id: 'own-device', device_platform: 'web' })
    assert.equal(snapshot.referer, DOUBAO_LOGIN_URL)
    assert.equal(snapshot.secChUa, '"Fixture Browser";v="1"')
    assert.deepEqual(calls.filter(frame => frame.method === 'Target.attachToTarget').map(frame => frame.params?.targetId), ['own-page'])
    assert.equal(calls.filter(frame => frame.method === 'Page.navigate').length, 1, 'polling must navigate to login only once')
    assert.equal(calls.filter(frame => frame.method === 'Page.reload').length, 0, 'capturing identity must never refresh an active QR login page')
    assert.ok(calls.every(frame => !['Runtime.evaluate', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent'].includes(frame.method ?? '')), 'login capture must not send a user message automatically')
  } finally { await browser.close() }
})

test('network capture is enabled before the first login navigation without refreshing an existing QR page', async () => {
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot, 'the initial navigation request identity must be captured')
    await browser.snapshot(controller.signal)
    const networkIndex = calls.findIndex(frame => frame.method === 'Network.enable')
    const navigationIndex = calls.findIndex(frame => frame.method === 'Page.navigate')
    assert.ok(networkIndex >= 0 && navigationIndex > networkIndex, 'the listener must be ready before loading the official page')
    const navigation = calls[navigationIndex]!
    assert.equal(navigation.sessionId, ownSession)
    assert.equal(navigation.params?.url, DOUBAO_LOGIN_URL)
    assert.equal(calls.filter(frame => frame.method === 'Page.navigate').length, 1)
    assert.equal(calls.filter(frame => frame.method === 'Page.reload').length, 0)
    assert.deepEqual(calls.filter(frame => frame.method === 'Target.attachToTarget').map(frame => frame.params?.targetId), ['own-page'], 'existing official pages must not be attached, navigated or refreshed')
  } finally { await browser.close() }
})

test.each(['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_ABORTED', 'BROWSER_TIMEOUT'])('navigation failure %s keeps the current login window and capture available for manual recovery', async failure => {
  navigationFrames = []
  if (failure === 'BROWSER_TIMEOUT') { navigationFailure = 'timeout'; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) }
  else navigationError = failure
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    const pending = browser.snapshot(controller.signal)
    void pending.catch(() => {})
    if (failure === 'BROWSER_TIMEOUT') await vi.advanceTimersByTimeAsync(5000)
    assert.equal(await pending, undefined)
    assert.match(browser.progress!(), /当前窗口/)
    assert.match(browser.progress!(), /网络|刷新/)
    assert.match(browser.progress!(), /无需重新添加账号/)
    assert.equal(sockets[0]?.closed, false)
    expect(child.kill).not.toHaveBeenCalled()
    expect(native.execFile).not.toHaveBeenCalled()
    expect(native.rmSync).not.toHaveBeenCalled()
    assert.equal(calls.filter(frame => frame.method === 'Browser.close').length, 0)
    await browser.snapshot(controller.signal)
    sockets[0]!.server(requestIdentity()) // A user refreshes this same window after the network recovers.
    const recovered = await browser.snapshot(controller.signal)
    assert.ok(recovered)
    assert.equal(recovered.query?.device_id, 'own-device')
    assert.doesNotMatch(browser.progress!(), /网络|无需重新添加账号/)
    assert.equal(calls.filter(frame => frame.method === 'Page.navigate').length, 1)
    assert.equal(calls.filter(frame => frame.method === 'Page.reload').length, 0)
    assert.equal(calls.filter(frame => frame.method === 'Target.attachToTarget').length, 1)
  } finally { await browser.close() }
})

test('a navigation CDP protocol error still fails instead of being mistaken for a temporary page network error', async () => {
  navigationFailure = 'protocol'
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  try {
    await assert.rejects(browser.snapshot(controller.signal), (error: unknown) => error instanceof AuthError && error.code === 'BROWSER_PROTOCOL')
  } finally { await browser.close() }
})

test('a user-closed login window reports a recoverable error and removes its temporary profile', async () => {
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  // Closing the real window closes its CDP socket; the launcher's exit event alone does not mean
  // the browser is gone on Windows (Edge/Chrome can hand off to a new process and let it exit).
  // Model that hand-off too, so close() does not try to signal a process that is already gone.
  child.exitCode = 0; child.emit('exit', 0, null)
  sockets[0]!.close()
  await assert.rejects(browser.snapshot(controller.signal), (error: unknown) => error instanceof AuthError && error.code === 'BROWSER_CLOSED')
  await browser.close()
  expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
  expect(child.kill).not.toHaveBeenCalled()
})

test('launcher exit keeps the handed-off browser on Windows but fails startup elsewhere', async () => {
  // Edge/Chrome may re-launch itself and let the spawned launcher exit with code 0 while
  // DevToolsActivePort is still being written by the browser that owns the profile.
  native.readFileSync.mockImplementationOnce(() => { throw new Error('DevToolsActivePort not written yet') })
  native.readFileSync.mockReturnValue('49222\n/devtools/browser/fixture-browser\n')
  const controller = new AbortController()
  const pending = launchLoginBrowser({ directory, signal: controller.signal })
  child.exitCode = 0; child.emit('exit', 0, null)
  if (process.platform !== 'win32') {
    // Only Windows hands the browser off; everywhere else an exit means it is gone.
    await assert.rejects(pending, (error: unknown) => error instanceof AuthError && error.code === 'BROWSER_START_FAILED')
    expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
    return
  }
  const browser = await pending
  try {
    const snapshot = await browser.snapshot(controller.signal)
    assert.ok(snapshot, 'the handed-off browser still serves CDP after its launcher exited')
    assert.equal(sockets[0]?.closed, false)
  } finally { await browser.close() }
})

test('a spawn error still fails startup as BROWSER_START_FAILED instead of waiting for the deadline', async () => {
  native.readFileSync.mockImplementation(() => { throw new Error('DevToolsActivePort is not ready') })
  const controller = new AbortController()
  const pending = launchLoginBrowser({ directory, signal: controller.signal })
  child.emit('error', new Error('fixture spawn error'))
  await assert.rejects(pending, (error: unknown) => error instanceof AuthError && error.code === 'BROWSER_START_FAILED')
  expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
})

test('login accepts a valid CDP port written during its final startup wait', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const startedAt = Date.now()
  native.readFileSync.mockImplementation(() => {
    if (Date.now() - startedAt < 20_000) throw new Error('DevToolsActivePort is not ready')
    return '49222\n/devtools/browser/fixture-browser\n'
  })
  const pending = launchLoginBrowser({ directory, signal: new AbortController().signal })
  void pending.catch(() => {})
  await vi.advanceTimersByTimeAsync(20_000)
  const browser = await pending
  try {
    assert.equal(sockets.length, 1)
    assert.equal(sockets[0]?.url, 'ws://127.0.0.1:49222/devtools/browser/fixture-browser')
    expect(child.kill).not.toHaveBeenCalled()
    expect(native.rmSync).not.toHaveBeenCalled()
  } finally { await browser.close() }
})

test('a synchronous process launch failure removes the allocated login profile without terminating another process', async () => {
  const failure = new Error('fixture spawn failed')
  native.spawn.mockImplementationOnce(() => { throw failure })
  await assert.rejects(launchLoginBrowser({ directory, signal: new AbortController().signal }), error => error === failure)
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
  expect(child.kill).not.toHaveBeenCalled()
  expect(native.execFile).not.toHaveBeenCalled()
  assert.equal(sockets.length, 0)
})

test('cancelling a launched login browser closes the browser and removes its temporary profile', async () => {
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  controller.abort()
  await vi.waitFor(() => expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true }))
  await assert.rejects(browser.snapshot(controller.signal), (error: unknown) => error instanceof DOMException && error.name === 'AbortError')
  await browser.close()
  assert.equal(sockets[0]?.closed, true)
  expectTerminatedOnce()
  assert.equal(native.rmSync.mock.calls.length, 1)
})

test('explicit close joins abort cleanup until the browser, process and profile are released', async () => {
  holdBrowserClose = true
  const controller = new AbortController()
  const browser = await launchLoginBrowser({ directory, signal: controller.signal })
  controller.abort()
  let completed = 0
  const first = browser.close().then(() => { completed++ })
  const second = browser.close().then(() => { completed++ })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(completed, 0)
  expect(native.rmSync).not.toHaveBeenCalled()
  const closeFrame = calls.find(frame => frame.method === 'Browser.close')!
  sockets[0]!.server({ id: closeFrame.id, result: {} })
  await Promise.all([first, second])
  assert.equal(completed, 2)
  expectTerminatedOnce()
  assert.equal(calls.filter(frame => frame.method === 'Browser.close').length, 1)
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
})

test('manager cancellation waits for abort-triggered native browser cleanup', async () => {
  cookies = []
  holdBrowserClose = true
  const manager = new BrowserLoginManager({ directory, pollIntervalMs: 10, onSession() { assert.fail('cancelled login must not save a session') } })
  manager.start()
  await vi.waitFor(() => assert.equal(manager.status().state, 'waiting'))
  let completed = false
  const cancelled = manager.cancel().then(value => { completed = true; return value })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(completed, false)
  expect(native.rmSync).not.toHaveBeenCalled()
  const closeFrame = calls.find(frame => frame.method === 'Browser.close')!
  sockets[0]!.server({ id: closeFrame.id, result: {} })
  assert.equal((await cancelled).state, 'cancelled')
  expectTerminatedOnce()
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
})

test('CDP connection failure terminates the launched process and removes its temporary profile', async () => {
  failOpen = true
  const controller = new AbortController()
  await assert.rejects(launchLoginBrowser({ directory, signal: controller.signal }), (error: unknown) => error instanceof AuthError && error.code === 'BROWSER_PROTOCOL')
  expectTerminatedOnce()
  expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
})

test('cancelling browser startup cleans up without connecting to a real browser or account', async () => {
  native.readFileSync.mockImplementation(() => { throw new Error('DevToolsActivePort is not ready') })
  const controller = new AbortController()
  const pending = launchLoginBrowser({ directory, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')
  await vi.waitFor(() => expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true }))
  expectTerminatedOnce()
  assert.equal(sockets.length, 0)
})
