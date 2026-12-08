import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { bridgeStream, liveBridge } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { ModelConfig } from '../src/types.js'

afterEach(() => vi.unstubAllGlobals())

const userId = 'offline-abort-selected-account'
const model: ModelConfig = { id: 'abort', modelItemKey: 'abort', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

/** Run the real page program and cancel after its business pause event has returned. */
function fixture(controller: AbortController, termination: 'abort' | 'disconnect' = 'abort') {
  const wire: string[] = []
  const pausedBusiness: string[] = []
  const sockets: Socket[] = []
  const pending = new Map<string, { path: string; resolve: (response: Response) => void; reject: (error: Error) => void }>()
  let sequence = 0, storeReads = 0, cancelNextBusiness = true
  const networkFetch: typeof fetch = async (url, init) => {
    const requestId = String(++sequence), path = new URL(String(url)).pathname
    return new Promise<Response>((resolve, reject) => {
      pending.set(requestId, { path, resolve, reject })
      sockets.at(-1)!.emit({ method: 'Fetch.requestPaused', params: { requestId, request: {
        url: String(url), method: init?.method ?? 'GET',
        headers: { ...Object.fromEntries(new Headers(init?.headers)), Cookie: 'sessionid=offline-abort; sid_tt=offline-abort' },
      } } })
      if (path !== PATHS.identity) {
        pausedBusiness.push(path)
        if (cancelNextBusiness) {
          cancelNextBusiness = false
          // observe() has returned its resolved promise, but its continuation
          // has not run yet. No store probe is needed to expose this window.
          if (termination === 'disconnect') sockets.at(-1)!.close()
          else controller.abort()
        }
      }
    })
  }
  const context = createContext({ window: { location: new URL('chrome://doubao-chat/chat') }, URL, fetch: networkFetch, AbortController, TextDecoder, TextEncoder, setTimeout, clearTimeout })
  class Socket extends EventTarget {
    constructor(_url: string) {
      super()
      sockets.push(this)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.dispatchEvent(new Event('close')) }
    emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
    send(raw: string) {
      const request = JSON.parse(raw)
      const reply = (result: unknown) => this.emit({ id: request.id, result })
      if (request.method === 'Network.getCookies') { storeReads++; queueMicrotask(() => reply({ cookies: [] })) }
      else if (request.method === 'Fetch.continueRequest' || request.method === 'Fetch.failRequest') {
        const paused = pending.get(request.params.requestId)
        pending.delete(request.params.requestId)
        if (paused) {
          if (request.method === 'Fetch.failRequest') paused.reject(new Error('request blocked'))
          else {
            wire.push(paused.path)
            paused.resolve(paused.path === PATHS.identity
              ? Response.json({ code: 0, data: { user_id_str: userId } })
              : new Response('event: STREAM_CHUNK\ndata: {"text":"OK"}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
          }
        }
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.addBinding') {
        context.window[request.params.name] = (payload: string) => this.emit({ method: 'Runtime.bindingCalled', params: { name: request.params.name, payload } })
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.evaluate') {
        const value = runInContext(request.params.expression, context)
        if (request.params.awaitPromise) void Promise.resolve(value).then(value => reply({ result: { value } }))
        else queueMicrotask(() => reply({ result: { value } }))
      } else queueMicrotask(() => reply({}))
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', async () => Response.json([{ type: 'page', url: 'chrome://doubao-chat/chat', webSocketDebuggerUrl: 'ws://fixture/abort-dispatch' }]))
  return { wire, pausedBusiness, storeReads: () => storeReads }
}

test('cancelling after a request Cookie pause never invokes the generation dispatch callback', async () => {
  const controller = new AbortController(), f = fixture(controller)
  const dispatch = vi.fn()
  await assert.rejects(async () => {
    for await (const _chunk of bridgeStream({ url: `https://www.doubao.com${PATHS.chat}`, body: '{}', expectedUserId: userId, signal: controller.signal, onDispatch: dispatch })) { /* Drain. */ }
  }, { name: 'AbortError' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.pausedBusiness, [PATHS.chat], 'the cancellation must exercise business interception, after identity verification')
  assert.equal(f.storeReads(), 0, 'this regression also affects the synchronous request Cookie observation')
  assert.deepEqual(f.wire, [PATHS.identity], 'the cancelled business fetch never reached the network')
  assert.equal(dispatch.mock.calls.length, 0, 'a request that never reached the network must not acquire a generation intent')
})

test('a page disconnect after a request Cookie pause cannot register dispatch intent', async () => {
  const controller = new AbortController(), f = fixture(controller, 'disconnect')
  const dispatch = vi.fn()
  await assert.rejects(async () => {
    for await (const _chunk of bridgeStream({ url: `https://www.doubao.com${PATHS.chat}`, body: '{}', expectedUserId: userId, signal: controller.signal, onDispatch: dispatch })) { /* Drain. */ }
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.signal.aborted, false, 'peer disconnect has no caller abort to protect the dispatch boundary')
  assert.deepEqual(f.pausedBusiness, [PATHS.chat])
  assert.deepEqual(f.wire, [PATHS.identity])
  assert.equal(dispatch.mock.calls.length, 0)
})

test('a cancelled intercepted generation leaves no durable intent or account pause and can be retried', async () => {
  const controller = new AbortController(), f = fixture(controller)
  const directory = mkdtempSync(join(tmpdir(), 'doubao-aborted-dispatch-')), store = new DockStore(directory)
  const saved = store.saveSession({ cookie: 'sessionid=offline-abort', userAgent: 'Offline', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-08' }, { userId }, 'Offline', 'manual')
  const account = store.account(saved.id)!
  const service = new DockService({ store, clientOptions: { bridge: true, bridgeTransport: liveBridge } })
  const beginIntent = vi.spyOn(store, 'beginRequestIntent'), settleIntent = vi.spyOn(store, 'settleRequestIntent'), saveBarrier = vi.spyOn(store, 'saveRequestBarrier')
  try {
    const client = service.createGenerationClient(account)
    await assert.rejects(async () => {
      for await (const _event of client.streamWorkChat('offline', { model, requestMode: 'chat', signal: controller.signal })) { /* Drain. */ }
    }, { name: 'AbortError' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(f.pausedBusiness, [PATHS.chat])
    assert.equal(f.storeReads(), 0)
    assert.deepEqual([...new Set(f.wire)], [PATHS.identity], 'neither chat nor a stop request was sent')
    assert.equal(beginIntent.mock.calls.length, 0, 'the real service lifecycle must not persist a pre-dispatch cancellation')
    assert.equal(settleIntent.mock.calls.length, 0)
    assert.equal(saveBarrier.mock.calls.length, 0, 'cleanup must not persist GENERATION_UNCONFIRMED for an unsent request')
    assert.doesNotThrow(() => getAccountScheduler(account.id).assertAvailable())
    assert.equal(store.requestIntent(account), undefined)
    assert.equal(store.requestBarrier(account), undefined)
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'))
    assert.deepEqual(persisted.requestIntents, {})
    assert.deepEqual(persisted.requestBarriers, {})
    const reloaded = new DockStore(directory)
    assert.equal(reloaded.requestIntent(account), undefined)
    assert.equal(reloaded.requestBarrier(account), undefined)

    const text: string[] = []
    for await (const event of client.streamWorkChat('retry', { model, requestMode: 'chat' })) text.push(event.text ?? '')
    assert.equal(text.join(''), 'OK', 'the same client remains usable after a cancellation before dispatch')
    assert.equal(beginIntent.mock.calls.length, 1)
    assert.equal(settleIntent.mock.calls[0]?.[2], 'completed')
    assert.equal(f.wire.filter(path => path === PATHS.chat).length, 1)
  } finally {
    vi.restoreAllMocks()
    await service.dispose()
    resetAccountScheduler(account.id)
    rmSync(directory, { recursive: true, force: true })
  }
})
