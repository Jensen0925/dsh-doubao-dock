import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AuthError } from '../src/auth.js'
import { launchCheckinBrowser } from '../src/doubao/browser-checkin.js'

const native = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), existsSync: vi.fn(), mkdirSync: vi.fn(),
  mkdtempSync: vi.fn(), chmodSync: vi.fn(), readFileSync: vi.fn(), rmSync: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawn: native.spawn, execFile: native.execFile }))
vi.mock('node:fs', () => ({
  existsSync: native.existsSync, mkdirSync: native.mkdirSync, mkdtempSync: native.mkdtempSync,
  chmodSync: native.chmodSync, readFileSync: native.readFileSync, rmSync: native.rmSync,
}))

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }
const directory = join('/isolated-test', 'doubao')
const profile = join(directory, 'checkin-browser-fixture')
const sessionId = 'fixture-checkin-session'
class FakeChild extends EventEmitter {
  pid = 199998
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kill = vi.fn((signal: NodeJS.Signals) => {
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null, signal))
    return true
  })
}
let child: FakeChild
let sockets: FakeWebSocket[]
let calls: Frame[]
let failConnection: boolean
let targetInfos: Array<{ targetId: string; type: string; url: string }>
class FakeWebSocket extends EventTarget {
  readyState = 1
  constructor(readonly url: string) {
    super()
    sockets.push(this)
    queueMicrotask(() => this.dispatchEvent(new Event(failConnection ? 'error' : 'open')))
  }
  send(text: string) {
    if (this.readyState === 3) throw new Error('fixture socket closed')
    const frame = JSON.parse(text) as Frame
    calls.push(frame)
    const result = frame.method === 'Target.getTargets' ? { targetInfos }
      : frame.method === 'Target.attachToTarget' ? { sessionId } : {}
    queueMicrotask(() => {
      const event = new Event('message')
      Object.defineProperty(event, 'data', { value: JSON.stringify({ id: frame.id, result }) })
      this.dispatchEvent(event)
    })
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
beforeEach(() => {
  vi.resetAllMocks()
  child = new FakeChild()
  sockets = []; calls = []; failConnection = false
  targetInfos = [
    { targetId: 'owned-blank-page', type: 'page', url: 'about:blank' },
    { targetId: 'other-official-page', type: 'page', url: 'https://www.doubao.com/chat/' },
    { targetId: 'other-page', type: 'page', url: 'https://example.com/' },
  ]
  native.existsSync.mockReturnValue(true)
  native.mkdtempSync.mockReturnValue(profile)
  native.readFileSync.mockReturnValue('49223\n/devtools/browser/fixture-checkin-browser\n')
  native.spawn.mockReturnValue(child)
  native.execFile.mockImplementation((_command: unknown, _args: unknown, _options: unknown, callback: () => void) => callback())
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(() => vi.unstubAllGlobals())
function profileKillScripts(): string[] {
  return native.execFile.mock.calls
    .filter(call => call[0] === 'powershell.exe')
    .map(call => Buffer.from(String((call[1] as string[])[3]), 'base64').toString('utf16le'))
}

function expectOwnedCleanup() {
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
  if (process.platform === 'win32') {
    expect(native.execFile).toHaveBeenCalledTimes(2)
    expect(native.execFile).toHaveBeenNthCalledWith(1, 'taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, expect.any(Function))
    expect(native.execFile).toHaveBeenNthCalledWith(2, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)], { windowsHide: true, timeout: 8000 }, expect.any(Function))
    assert.ok(profileKillScripts().some(script => script.includes(profile)), 'the cleanup script must name the temporary profile')
  } else {
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(native.execFile).not.toHaveBeenCalled()
  }
}
const errorCode = (code: string) => (error: unknown) => error instanceof AuthError && error.code === code

test('check-in uses a hidden headless browser with an owned profile and loopback CDP, then cleans up only its own resources once', async () => {
  const browser = await launchCheckinBrowser({ directory, signal: new AbortController().signal })
  try {
    expect(native.mkdirSync).toHaveBeenCalledExactlyOnceWith(directory, { recursive: true, mode: 0o700 })
    expect(native.mkdtempSync).toHaveBeenCalledExactlyOnceWith(join(directory, 'checkin-browser-'))
    expect(native.chmodSync).toHaveBeenCalledExactlyOnceWith(profile, 0o700)
    expect(native.spawn).toHaveBeenCalledTimes(1)
    const [, args, options] = native.spawn.mock.calls[0]!
    expect(args).toEqual(expect.arrayContaining([
      '--headless=new', '--window-size=1280,900', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--disable-sync', 'about:blank',
    ]))
    expect(args).not.toContain('--new-window')
    expect(options).toMatchObject({ shell: false, detached: false, stdio: 'ignore', windowsHide: true })
    expect(native.readFileSync).toHaveBeenCalledExactlyOnceWith(join(profile, 'DevToolsActivePort'), 'utf8')
    assert.deepEqual(sockets.map(socket => socket.url), ['ws://127.0.0.1:49223/devtools/browser/fixture-checkin-browser'])
    assert.deepEqual(calls.filter(frame => frame.method === 'Target.attachToTarget').map(frame => frame.params), [{ targetId: 'owned-blank-page', flatten: true }])
    assert.equal(browser.sessionId, sessionId)
    assert.equal(browser.targetId, 'owned-blank-page')
    assert.equal(browser.isClosed(), false)
    assert.equal(calls.some(frame => frame.method === 'Runtime.evaluate' || frame.method === 'Page.navigate'), false, 'launching must not load an account or submit a claim')
  } finally { await browser.close() }
  await browser.close()
  expectOwnedCleanup()
  assert.equal(calls.filter(frame => frame.method === 'Browser.close').length, 1)
  assert.equal(sockets[0]?.readyState, 3)
  assert.equal(browser.isClosed(), true)
})

test('missing browsers fail before allocating a profile or spawning a process', async () => {
  native.existsSync.mockReturnValue(false)
  await assert.rejects(launchCheckinBrowser({ directory, signal: new AbortController().signal }), errorCode('BROWSER_NOT_FOUND'))
  expect(native.mkdirSync).not.toHaveBeenCalled()
  expect(native.mkdtempSync).not.toHaveBeenCalled()
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.rmSync).not.toHaveBeenCalled()
  assert.equal(sockets.length, 0)
})

test('a process launch failure removes the allocated profile without terminating any other process', async () => {
  const failure = new Error('fixture spawn failed')
  native.spawn.mockImplementation(() => { throw failure })
  await assert.rejects(launchCheckinBrowser({ directory, signal: new AbortController().signal }), error => error === failure)
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
  expect(child.kill).not.toHaveBeenCalled()
  expect(native.execFile).not.toHaveBeenCalled()
  assert.equal(sockets.length, 0)
})

test('a failed CDP connection closes the owned process and profile', async () => {
  failConnection = true
  await assert.rejects(launchCheckinBrowser({ directory, signal: new AbortController().signal }), errorCode('BROWSER_PROTOCOL'))
  expectOwnedCleanup()
  assert.equal(calls.some(frame => frame.method === 'Target.attachToTarget'), false)
})

test('a missing owned blank page fails instead of attaching to an existing signed-in page', async () => {
  targetInfos = targetInfos.filter(target => target.url !== 'about:blank')
  await assert.rejects(launchCheckinBrowser({ directory, signal: new AbortController().signal }), errorCode('BROWSER_START_FAILED'))
  expectOwnedCleanup()
  assert.equal(calls.some(frame => frame.method === 'Target.attachToTarget'), false)
  assert.equal(sockets[0]?.readyState, 3)
})

test('an already cancelled check-in does not allocate or launch a browser', async () => {
  const controller = new AbortController(); controller.abort()
  await assert.rejects(launchCheckinBrowser({ directory, signal: controller.signal }), error => error instanceof Error && error.name === 'AbortError')
  expect(native.mkdtempSync).not.toHaveBeenCalled()
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.rmSync).not.toHaveBeenCalled()
  assert.equal(sockets.length, 0)
})

test('cancelling startup while waiting for its CDP port cleans the owned resources without connecting elsewhere', async () => {
  native.readFileSync.mockImplementation(() => { throw new Error('fixture port not ready') })
  const controller = new AbortController()
  const pending = launchCheckinBrowser({ directory, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, error => error instanceof Error && error.name === 'AbortError')
  expectOwnedCleanup()
  assert.equal(sockets.length, 0)
})

test('a check-in port file written during the final startup wait is observed', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  native.readFileSync.mockImplementation(() => {
    if (Date.now() < 20_000) throw new Error('fixture port not ready')
    return '49223\n/devtools/browser/fixture-checkin-browser\n'
  })
  const result = launchCheckinBrowser({ directory, signal: new AbortController().signal })
    .then(browser => ({ browser, error: undefined }), error => ({ browser: undefined, error }))
  let browser: Awaited<ReturnType<typeof launchCheckinBrowser>> | undefined
  try {
    await vi.advanceTimersByTimeAsync(20_000)
    const outcome = await result
    browser = outcome.browser
    assert.ifError(outcome.error)
    assert.ok(browser)
    assert.equal(browser.isClosed(), false)
    assert.equal(calls.some(frame => frame.method === 'Target.attachToTarget'), true)
  } finally {
    try { await browser?.close() } finally { vi.useRealTimers() }
  }
  expectOwnedCleanup()
})

test('a launcher exit keeps the handed-off browser on Windows but fails startup elsewhere', async () => {
  native.readFileSync.mockImplementationOnce(() => { throw new Error('DevToolsActivePort not written yet') })
  native.readFileSync.mockReturnValue('49223\n/devtools/browser/fixture-checkin-browser\n')
  const pending = launchCheckinBrowser({ directory, signal: new AbortController().signal })
  child.exitCode = 0; child.emit('exit', 0, null)
  if (process.platform !== 'win32') {
    // Only Windows hands the browser off; everywhere else an exit means it is gone.
    await assert.rejects(pending, errorCode('BROWSER_START_FAILED'))
    expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
    return
  }
  const browser = await pending
  try {
    assert.equal(browser.isClosed(), false, 'the handed-off browser still serves CDP after its launcher exited')
    assert.equal(calls.some(frame => frame.method === 'Target.attachToTarget'), true)
  } finally { await browser.close() }
  expect(native.rmSync).toHaveBeenCalledExactlyOnceWith(profile, { recursive: true, force: true })
  if (process.platform === 'win32') {
    // The launcher pid is already gone, so there is no taskkill; only the profile-based pass runs.
    expect(native.execFile).toHaveBeenCalledExactlyOnceWith('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)], { windowsHide: true, timeout: 8000 }, expect.any(Function))
    assert.ok(profileKillScripts().some(script => script.includes(profile)), 'the cleanup script must name the temporary profile')
  }
  assert.equal(browser.isClosed(), true)
})

test('isClosed follows the CDP socket, not the launcher exit, and a spawn error still fails startup', async () => {
  native.readFileSync.mockImplementation(() => { throw new Error('fixture port not ready') })
  const controller = new AbortController()
  const pending = launchCheckinBrowser({ directory, signal: controller.signal })
  child.emit('error', new Error('fixture spawn error'))
  await assert.rejects(pending, errorCode('BROWSER_START_FAILED'))
  expect(native.rmSync).toHaveBeenCalledWith(profile, { recursive: true, force: true })
})
