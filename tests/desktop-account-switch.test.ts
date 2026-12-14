import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { BRIDGE_ACCOUNT_MISMATCH_MESSAGE, BridgeIdentityError, liveBridge, type BridgeTransport } from '../src/doubao/bridge.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { DockService, publicError } from '../src/service.js'
import { DockStore } from '../src/store.js'

// Keep the desktop reload waits and the scheduler's refill on the same virtual clock.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const cancel = () => { clearTimeout(timer); reject(signal?.reason) }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve(value) }, ms)
      signal?.addEventListener('abort', cancel, { once: true })
    }),
}))

const port = 9301
const target = { userId: 'offline-B', nickname: '官方昵称', avatarUrl: 'https://example.invalid/portrait' }
const session = (id: string) => ({ cookie: `sessionid=fixture-${id}`, userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' })
const identity = (userId: string) => ({ status: 200, text: JSON.stringify({ code: 0, data: { user_id_str: userId } }) })

function setup(t: TestContext, mode: 'enabled' | 'disabled' | 'unsupported' = 'enabled') {
  vi.useFakeTimers()
  const directory = mkdtempSync(join(tmpdir(), 'doubao-desktop-switch-'))
  const store = new DockStore(directory)
  const b = store.saveSession(session('B'), target, '本地别名', 'manual')
  const a = store.saveSession(session('A'), { userId: 'offline-A' }, '原账号', 'manual')
  const direct = vi.fn(async () => { throw new Error('unexpected direct request') })
  const stream = vi.fn(async function* () { throw new Error('unexpected generation') })
  const ensure = vi.fn<BridgeTransport['ensure']>().mockResolvedValue(true)
  const json = vi.fn<BridgeTransport['json']>().mockRejectedValue(new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH'))
  const select = vi.fn<NonNullable<BridgeTransport['switchAccount']>>().mockResolvedValue('selected')
  const transport: BridgeTransport = {
    available: async () => true, ensure, json, stream,
    ...(mode === 'unsupported' ? {} : { switchAccount: select }),
  }
  const service = new DockService({ store, clientOptions: {
    bridge: mode !== 'disabled', bridgePort: port, bridgeTransport: transport, desktopIdentity: false, fetch: direct,
  } })
  t.onTestFinished(async () => {
    await service.dispose()
    for (const id of [a.id, b.id]) resetAccountScheduler(id)
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
    assert.equal(direct.mock.calls.length, 0)
    assert.equal(stream.mock.calls.length, 0)
    for (const [url, body, bridgePort, , , expected] of json.mock.calls) {
      assert.equal(new URL(url).pathname, PATHS.identity)
      assert.equal(body, undefined)
      assert.equal(bridgePort, port)
      assert.equal(expected, target.userId)
    }
  })
  const sync = (signal?: AbortSignal) => service.dispatch('POST', '/accounts/activate', { id: b.id, syncDesktop: true }, { signal })
  return { store, service, a, b, ensure, json, select, sync }
}

test('desktop sync is separate from failover and local activation makes no bridge calls', async t => {
  const { service, b, ensure, json, select } = setup(t)
  const state = await service.dispatch('GET', '/state')
  assert.equal(state.desktopAccountSwitchSupported, true)
  assert.equal(state.accountSwitchSupported, false)
  const activated = await service.dispatch('POST', '/accounts/activate', { id: b.id })
  assert.notEqual(activated.desktopSynced, true)
  assert.equal(service.getAccount()?.id, b.id)
  assert.equal(ensure.mock.calls.length + json.mock.calls.length + select.mock.calls.length, 0)
})

test.for(['disabled', 'unsupported'] as const)('an explicit sync never silently degrades to local activation when %s', async (mode, t) => {
  const { service, sync, a, ensure, json, select } = setup(t, mode)
  assert.equal((await service.dispatch('GET', '/state')).desktopAccountSwitchSupported, false)
  await assert.rejects(sync())
  assert.equal(service.getAccount()?.id, a.id)
  assert.equal(ensure.mock.calls.length + json.mock.calls.length + select.mock.calls.length, 0)
})

test('an already matching desktop identity requires no action on the official menu', async t => {
  const { service, b, sync, ensure, json, select } = setup(t)
  json.mockResolvedValue(identity(target.userId))
  assert.equal((await sync()).desktopSynced, true)
  assert.equal(service.getAccount()?.id, b.id)
  assert.ok(ensure.mock.invocationCallOrder[0] < json.mock.invocationCallOrder[0])
  assert.equal(select.mock.calls.length, 0)
})

test('the currently active plugin account can repair a desktop mismatch', async t => {
  const { store, service, b, sync, json, select } = setup(t)
  await service.dispatch('POST', '/accounts/activate', { id: b.id })
  const checkedAt = new Date().toISOString(), date = checkedAt.slice(0, 10)
  store.mutate(state => {
    state.health[b.id] = { checkedAt, state: 'error', message: BRIDGE_ACCOUNT_MISMATCH_MESSAGE }
    state.checkinChecks[b.id] = { checkedAt, date, status: 'error', code: 'BRIDGE_ACCOUNT_MISMATCH' }
    state.checkins[b.id] = { checkedAt, date, status: 'success', reward: 20 }
  })
  json.mockRejectedValueOnce(new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')).mockResolvedValue(identity(target.userId))
  const pending = sync()
  await vi.advanceTimersByTimeAsync(10_000)
  assert.equal((await pending).desktopSynced, true)
  assert.equal(select.mock.calls.length, 1)
  assert.ok(json.mock.calls.length > 1)
  assert.equal(service.getAccount()?.id, b.id)
  const { health, checkinChecks, checkins } = store.snapshot('health', 'checkinChecks', 'checkins')
  assert.equal(health[b.id], undefined)
  assert.equal(checkinChecks[b.id], undefined)
  assert.equal(checkins[b.id].reward, 20, 'a real check-in must survive clearing a stale mismatch')
})

test('one menu selection waits for a matching signed identity before committing the local account', async t => {
  const { service, a, b, sync, json, select } = setup(t)
  json.mockRejectedValueOnce(new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH'))
    .mockResolvedValueOnce(identity('offline-A')).mockResolvedValue(identity(target.userId))
  const pending = sync()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(service.getAccount()?.id, a.id)
  assert.equal(select.mock.calls.length, 1)
  const [profile, bridgePort, signal] = select.mock.calls[0]
  assert.deepEqual(profile, target, 'only verified profile fields belong in the menu action')
  assert.equal(bridgePort, port)
  assert.ok(signal instanceof AbortSignal)
  assert.ok(json.mock.invocationCallOrder[0] < select.mock.invocationCallOrder[0])
  assert.equal(json.mock.calls.length, 1, 'identity polling must respect the account scheduler')
  await vi.advanceTimersByTimeAsync(10_000)
  assert.equal((await pending).desktopSynced, true)
  assert.equal(service.getAccount()?.id, b.id)
  assert.equal(select.mock.calls.length, 1)
})

test.for(['not-found', 'ambiguous', 'unavailable'] as const)('menu result %s leaves the current account intact', async (result, t) => {
  const { service, a, sync, select } = setup(t)
  select.mockResolvedValue(result)
  const codes = { 'not-found': 'DESKTOP_ACCOUNT_NOT_FOUND', ambiguous: 'DESKTOP_ACCOUNT_AMBIGUOUS', unavailable: 'DESKTOP_MENU_UNAVAILABLE' }
  await assert.rejects(sync(), error => {
    const safe = publicError(error)
    assert.equal(safe.code, codes[result])
    assert.equal(safe.status, 409)
    assert.doesNotMatch(safe.error, /offline-B|官方昵称|本地别名|sessionid/)
    return true
  })
  assert.equal(select.mock.calls.length, 1)
  assert.equal(service.getAccount()?.id, a.id)
})

test('a renderer reload during selection requires a fresh identity and never repeats the menu action', async t => {
  const { service, a, b, sync, json, select } = setup(t)
  select.mockResolvedValue('uncertain')
  json.mockRejectedValueOnce(new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')).mockResolvedValue(identity(target.userId))
  const pending = sync()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(service.getAccount()?.id, a.id)
  await vi.advanceTimersByTimeAsync(10_000)
  assert.equal((await pending).desktopSynced, true)
  assert.equal(service.getAccount()?.id, b.id)
  assert.equal(select.mock.calls.length, 1)
  assert.equal(json.mock.calls.length, 2)
})

test('a refused identity after a menu action stops polling without clearing the cooldown', async t => {
  const { service, a, b, sync, json, select } = setup(t)
  json.mockRejectedValueOnce(new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')).mockResolvedValue({ status: 429, text: '{}' })
  const failed = assert.rejects(sync(), { code: 'RATE_LIMITED' })
  await vi.advanceTimersByTimeAsync(4000)
  await failed
  assert.ok(getAccountScheduler(b.id).retryAt)
  assert.equal(json.mock.calls.length, 2)
  assert.equal(select.mock.calls.length, 1)
  assert.equal(service.getAccount()?.id, a.id)
})

test('the live menu bridge only connects to an unambiguous local desktop target', async t => {
  t.onTestFinished(() => { vi.unstubAllGlobals() })
  const socket = vi.fn()
  vi.stubGlobal('WebSocket', socket)
  const desktop = { type: 'page', url: 'chrome://doubao-chat/chat/', webSocketDebuggerUrl: 'ws://127.0.0.1:9301/devtools/page/fixture' }
  for (const targets of [
    [desktop, desktop],
    [{ ...desktop, url: 'https://www.doubao.com/chat/' }],
    [{ ...desktop, webSocketDebuggerUrl: 'ws://other.invalid:9301/' }],
    [{ ...desktop, webSocketDebuggerUrl: 'ws://127.0.0.1:9302/' }],
  ]) {
    vi.stubGlobal('fetch', async () => Response.json(targets))
    assert.equal(await liveBridge.switchAccount!(target, port, new AbortController().signal), 'unavailable')
  }
  assert.equal(socket.mock.calls.length, 0)
})

test.for(['selected', 'reload', 'cancel'] as const)('desktop menu bridge releases its connection on %s', async (outcome, t) => {
  vi.useFakeTimers()
  t.onTestFinished(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
  const caller = new AbortController()
  let evaluations = 0, closed = false
  class MenuSocket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))) }
    close() { closed = true; this.dispatchEvent(new Event('close')) }
    send(raw: string) {
      const { method, id, params } = JSON.parse(raw)
      assert.equal(method, 'Runtime.evaluate')
      assert.doesNotMatch(params.expression, /sessionid|fetch\(/)
      evaluations++
      if (evaluations === 2 && outcome === 'reload') { this.close(); return }
      const value = evaluations === 1 ? 'waiting' : 'selected'
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value } } }) }))
    }
  }
  vi.stubGlobal('WebSocket', MenuSocket)
  vi.stubGlobal('fetch', async () => Response.json([{ type: 'page', url: 'chrome://doubao-chat/chat/', webSocketDebuggerUrl: 'ws://127.0.0.1:9301/devtools/page/fixture' }]))
  const result = liveBridge.switchAccount!(target, port, caller.signal)
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(evaluations, 1)
  if (outcome === 'cancel') {
    caller.abort()
    await assert.rejects(result, { name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(500)
    assert.equal(evaluations, 1, 'no delayed click after cancellation')
  } else {
    await vi.advanceTimersByTimeAsync(500)
    assert.equal(await result, outcome === 'reload' ? 'uncertain' : 'selected')
    assert.equal(evaluations, 2)
  }
  assert.equal(closed, true)
})

test('unconfirmed desktop identity never triggers a menu action', async t => {
  const { service, a, sync, json, select } = setup(t)
  json.mockRejectedValue(new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED'))
  await assert.rejects(sync())
  assert.equal(select.mock.calls.length, 0)
  assert.equal(service.getAccount()?.id, a.id)
})

test('a nickname without a verified plugin user ID cannot trigger desktop switching', async t => {
  const { store, service, a, b, sync, json, select } = setup(t)
  store.mutate(state => { state.accounts.find(row => row.id === b.id)!.identity = { nickname: target.nickname } })
  await assert.rejects(sync())
  assert.equal(json.mock.calls.length + select.mock.calls.length, 0)
  assert.equal(service.getAccount()?.id, a.id)
})

test('a menu click alone cannot confirm activation and polling is bounded', async t => {
  const { service, a, b, sync, json, select } = setup(t)
  const failed = assert.rejects(sync())
  await vi.advanceTimersByTimeAsync(30_000)
  await failed
  assert.ok(json.mock.calls.length > 1)
  assert.equal(select.mock.calls.length, 1)
  assert.equal(service.getAccount()?.id, a.id)
  json.mockResolvedValue(identity(target.userId))
  assert.equal((await sync()).desktopSynced, true, 'a failed attempt must release the activation lock')
  assert.equal(service.getAccount()?.id, b.id)
  assert.equal(select.mock.calls.length, 1)
})

test.for(['cancel', 'dispose', 'renew'] as const)('a late selection after %s cannot commit a stale account', async (interruption, t) => {
  const { store, service, a, sync, json, select } = setup(t)
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  select.mockImplementation(async () => { await wait; return 'selected' })
  const caller = new AbortController()
  const failed = assert.rejects(sync(caller.signal))
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(select.mock.calls.length, 1)
  if (interruption === 'cancel') caller.abort()
  else if (interruption === 'dispose') await service.dispose()
  else store.saveSession(session('renewed'), target, '本地别名', 'manual')
  if (interruption !== 'renew') assert.ok(select.mock.calls[0][2].aborted)
  json.mockResolvedValue(identity(target.userId))
  release()
  await vi.advanceTimersByTimeAsync(10_000)
  await failed
  assert.equal(store.account()?.id, a.id)
})

test('overlapping activation requests cannot race the same desktop menu', async t => {
  const { service, a, b, sync, json, select } = setup(t)
  const pending = sync()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(select.mock.calls.length, 1)
  await assert.rejects(sync())
  await assert.rejects(service.dispatch('POST', '/accounts/activate', { id: b.id }))
  await assert.rejects(async () => {
    const release = await acquireAccountGeneration(a.id)
    release()
  })
  assert.equal(service.getAccount()?.id, a.id)
  json.mockResolvedValue(identity(target.userId))
  await vi.advanceTimersByTimeAsync(10_000)
  await pending
  assert.equal(select.mock.calls.length, 1)
  assert.equal(service.getAccount()?.id, b.id)
})

test.for(['generation', 'cooldown', 'pause'] as const)('desktop switching respects an existing %s', async (block, t) => {
  const { service, a, b, sync, json, select } = setup(t)
  const release = block === 'generation' ? await acquireAccountGeneration(a.id) : undefined
  if (block === 'cooldown') getAccountScheduler(b.id).backoff()
  if (block === 'pause') getAccountScheduler(b.id).pause(new Error('verification required'))
  try {
    await assert.rejects(sync())
    assert.equal(json.mock.calls.length + select.mock.calls.length, 0)
    assert.equal(service.getAccount()?.id, a.id)
  } finally { release?.() }
})
