import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { bridgeJson, bridgeStream } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'

afterEach(() => vi.unstubAllGlobals())

const expectedUserId = 'cleanup-selected-account'
const businessUrl = `https://www.doubao.com${PATHS.quota}`

/** Exercise the real page timeout while CDP is still observing business cookies. */
function fixture() {
  const sockets: Socket[] = []
  const pending = new Map<string, { url: string; resolve: (response: Response) => void; reject: (error: Error) => void }>()
  const wire: string[] = []
  let interception = false, sequence = 0, storeReads = 0, businessContinuations = 0, cleanups = 0
  let pageTimeout: (() => void) | undefined, releaseObservation: (() => void) | undefined
  const networkFetch: typeof fetch = async (url, init) => {
    assert.ok(interception)
    const requestId = String(++sequence)
    return new Promise<Response>((resolve, reject) => {
      pending.set(requestId, { url: String(url), resolve, reject })
      // A real renderer cancels the paused request when its own timer expires;
      // the bridge's caller signal remains live throughout this test.
      init?.signal?.addEventListener('abort', () => {
        pending.delete(requestId)
        reject(new DOMException('Aborted', 'AbortError'))
      }, { once: true })
      sockets.at(-1)!.emit({ method: 'Fetch.requestPaused', params: {
        requestId, request: { url: String(url), method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers)) },
      } })
    })
  }
  const context = createContext({
    window: { location: new URL('chrome://doubao-chat/') } as Record<string, unknown>,
    URL, fetch: networkFetch, AbortController, TextDecoder, TextEncoder,
    setTimeout: (callback: () => void, milliseconds: number) => {
      assert.ok(milliseconds === 30_000 || milliseconds === 300_000)
      pageTimeout = callback
      return undefined
    },
    clearTimeout,
  })
  class Socket extends EventTarget {
    constructor(_url: string) {
      super(); sockets.push(this)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.dispatchEvent(new Event('close')) }
    emit(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
    send(raw: string) {
      const command = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> }
      const reply = (result: unknown) => this.emit({ id: command.id, result })
      if (command.method === 'Fetch.enable') { interception = true; queueMicrotask(() => reply({})) }
      else if (command.method === 'Fetch.disable') { interception = false; queueMicrotask(() => reply({})) }
      else if (command.method === 'Network.getCookies') {
        storeReads++
        const result = { cookies: [{ name: 'sessionid', value: 'cleanup-cookie' }] }
        if (storeReads === 2) {
          releaseObservation = () => reply(result)
          assert.ok(pageTimeout)
          queueMicrotask(pageTimeout)
        } else queueMicrotask(() => reply(result))
      } else if (command.method === 'Fetch.continueRequest' || command.method === 'Fetch.failRequest') {
        const requestId = String(command.params.requestId)
        if (command.method === 'Fetch.continueRequest' && requestId === '2') businessContinuations++
        const paused = pending.get(requestId)
        pending.delete(requestId)
        if (paused) {
          if (command.method === 'Fetch.failRequest') paused.reject(new Error('Request blocked'))
          else {
            const path = new URL(paused.url).pathname
            wire.push(path)
            paused.resolve(path === PATHS.identity
              ? Response.json({ code: 0, data: { user_id_str: expectedUserId } })
              : new Response('must not dispatch'))
          }
        }
        queueMicrotask(() => reply({}))
      } else if (command.method === 'Runtime.addBinding') {
        context.window[String(command.params.name)] = (payload: string) => this.emit({ method: 'Runtime.bindingCalled', params: { name: command.params.name, payload } })
        queueMicrotask(() => reply({}))
      } else if (command.method === 'Runtime.evaluate') {
        const expression = String(command.params.expression)
        const value = runInContext(expression, context)
        if (expression.startsWith('try { window.') && expression.includes('?.cancel?.()')) {
          cleanups++
          // CDP cookie observation completes while page cleanup is awaiting its
          // reply. All resulting promise continuations run before setImmediate.
          assert.ok(releaseObservation)
          releaseObservation()
          setImmediate(() => reply({ result: { value } }))
        } else if (command.params.awaitPromise) {
          void Promise.resolve(value).then(value => reply({ result: { value } }))
        } else queueMicrotask(() => reply({ result: { value } }))
      } else queueMicrotask(() => reply({}))
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', async () => Response.json([
    { type: 'page', url: 'chrome://doubao-chat/', webSocketDebuggerUrl: 'ws://fixture/cleanup' },
  ]))
  return { wire, state: () => ({ storeReads, businessContinuations, cleanups }) }
}

test.each(['json', 'stream'] as const)('%s seals credential observation before awaiting page cleanup after its own timeout', async kind => {
  const f = fixture()
  let dispatches = 0
  const run = async () => {
    const options = { url: businessUrl, body: '{}', expectedUserId }
    if (kind === 'json') return bridgeJson(options)
    for await (const _chunk of bridgeStream({ ...options, onDispatch: () => { dispatches++ } })) { /* Drain. */ }
  }
  await assert.rejects(run(), { code: 'BRIDGE_TIMEOUT' })
  assert.deepEqual(f.state(), { storeReads: 2, businessContinuations: 0, cleanups: 1 })
  assert.deepEqual(f.wire, [PATHS.identity])
  assert.equal(dispatches, 0, 'a renderer timeout before release must not register generation intent')
})
