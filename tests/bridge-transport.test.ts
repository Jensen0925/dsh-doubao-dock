import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { randomUUID } from 'node:crypto'
import { afterEach, test, vi } from 'vitest'
import { BRIDGE_STREAM_BUFFER_MAX_BYTES, BRIDGE_STREAM_HIGH_WATER_BYTES, bridgeJson, bridgeStream, liveBridge, type BridgeJsonProtocol, type BridgeResponseMetadata } from '../src/doubao/bridge.js'
import { DoubaoClient, WorkTimeoutError } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { ModelConfig } from '../src/types.js'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

afterEach(() => vi.unstubAllGlobals())

/** A CDP peer that runs the real page programs in an isolated JavaScript context. */
function fixture(pageFetch: typeof fetch, autoOpen = true) {
  const sockets: Socket[] = []
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
  const created = deferred<void>()
  let interception = false, requestSequence = 0, failRuntimeEnable = false
  const pending = new Map<string, { url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }>()
  const networkFetch: typeof fetch = async (url, init) => {
    if (!interception) return pageFetch(url, init)
    const requestId = String(++requestSequence)
    return new Promise<Response>((resolve, reject) => {
      pending.set(requestId, { url: String(url), init, resolve, reject })
      sockets.at(-1)!.emit({ method: 'Fetch.requestPaused', params: { requestId, request: { url: String(url), method: init?.method ?? 'GET', headers: { ...Object.fromEntries(new Headers(init?.headers)), Cookie: 'sessionid=offline-lease-account' } } } })
    })
  }
  const context = createContext({ window: { location: new URL('doubao://doubao-chat') }, URL, fetch: networkFetch, AbortController, TextDecoder, TextEncoder, setTimeout, clearTimeout })
  class Socket extends EventTarget {
    closed = false
    constructor(_url: string) {
      super()
      sockets.push(this)
      created.resolve()
      if (autoOpen) queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.closed = true; this.dispatchEvent(new Event('close')) }
    emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
    send(raw: string) {
      const request = JSON.parse(raw)
      commands.push(request)
      const reply = (result: unknown) => this.emit({ id: request.id, result })
      if (request.method === 'Fetch.enable') { interception = true; queueMicrotask(() => reply({})) }
      else if (request.method === 'Fetch.disable') { interception = false; queueMicrotask(() => reply({})) }
      else if (request.method === 'Runtime.enable' && failRuntimeEnable) queueMicrotask(() => this.emit({ id: request.id, error: { message: 'fixture Runtime.enable failure' } }))
      else if (request.method === 'Fetch.continueRequest' || request.method === 'Fetch.failRequest') {
        const paused = pending.get(request.params.requestId)
        pending.delete(request.params.requestId)
        if (paused) {
          if (request.method === 'Fetch.failRequest') paused.reject(new Error('request blocked'))
          else {
            const headers = request.params.headers ? Object.fromEntries(request.params.headers.map((header: { name: string; value: string }) => [header.name, header.value])) : Object.fromEntries(new Headers(paused.init?.headers))
            void Promise.resolve(pageFetch(paused.url, { ...paused.init, headers })).then(paused.resolve, paused.reject)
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
  vi.stubGlobal('fetch', async () => Response.json([{ type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://fixture/chat' }]))
  // Location is native page state, not request-owned bridge state.
  Object.defineProperty(context.window, 'location', { enumerable: false })
  return { sockets, commands, created, pageWindow: context.window, failRuntimeEnable: () => { failRuntimeEnable = true } }
}

const request = (kind: 'stream' | 'json', signal: AbortSignal) => kind === 'stream'
  ? bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal })[Symbol.asyncIterator]().next()
  : bridgeJson({ url: 'https://www.doubao.com/request', signal })

test.each(['/im/project/list', '/im/project/create', '/im/message/break_stream_msg'])('signed IM JSON %s retains its protocol headers and the page-owned session', async path => {
  let dispatched = 0
  const body = JSON.stringify({ cmd: 4605, uplink_body: {} })
  const responseText = JSON.stringify({ status_code: 710022004 })
  const f = fixture(async (url, init) => {
    dispatched++
    assert.equal(String(url), `https://www.doubao.com${path}`)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.body, body)
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
      'agw-js-conv': 'str', 'content-type': 'application/json; encoding=utf-8',
    })
    assert.equal(init?.credentials, 'include', 'cross-origin client pages must send their own session cookies')
    return new Response(responseText, { status: 403 })
  })
  const result = await liveBridge.json(`https://www.doubao.com${path}`, body, 9222, undefined, 'im')
  assert.deepEqual(result, { status: 403, text: responseText })
  assert.equal(dispatched, 1)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test.each([
  ['https://www.doubao.com/request', '{}', undefined, 'application/json', null],
  ['https://www.doubao.com/im/project/list', '{}', undefined, 'application/json', null],
  ['https://www.doubao.com/request', '{}', 'im', 'application/json', null],
  ['https://www.doubao.com.attacker.invalid/im/project/list', '{}', 'im', 'application/json', null],
  ['https://www.doubao.com/im/project/list', undefined, 'im', null, null],
] as const)('the JSON header profile stays scoped to IM POST requests (%s, %s, %s)', async (url, body, protocol, contentType, encoding) => {
  const f = fixture(async (_url, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('content-type'), contentType)
    assert.equal(headers.get('is_use_enc'), encoding)
    assert.equal(init?.method, body === undefined ? 'GET' : 'POST')
    assert.equal(headers.get('cookie'), null)
    assert.equal(headers.get('authorization'), null)
    assert.equal(headers.get('origin'), null)
    return Response.json({ code: 0 })
  })
  assert.deepEqual(await bridgeJson({ url, body, protocol }), { status: 200, text: '{"code":0}' })
  assert.equal(f.sockets[0]?.closed, true)
})

test('an untyped JSON protocol cannot inject session or arbitrary headers into the page', async () => {
  const privateHeaders = { cookie: 'private-session-cookie', authorization: 'private-authorization', origin: 'https://private.invalid', 'content-type': 'application/private' }
  const f = fixture(async (_url, init) => {
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), { 'agw-js-conv': 'str', 'content-type': 'application/json' })
    return Response.json({ code: 0 })
  })
  await liveBridge.json('https://www.doubao.com/im/project/list', '{}', 9222, undefined, privateHeaders as unknown as BridgeJsonProtocol)
  assert.doesNotMatch(JSON.stringify(f.commands), /private-session|private-authorization|private\.invalid|application\/private/)
})

test.each([200, 403, 429])('stream preserves HTTP %s JSON response metadata and the original body', async status => {
  const body = JSON.stringify({ code: 710022004, decision: { type: 'verify' }, message: '安全校验' })
  const f = fixture(async () => new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  const metadata: BridgeResponseMetadata[] = []
  const chunks: string[] = []
  for await (const chunk of liveBridge.stream('https://www.doubao.com/request', '{}', 9222, undefined, response => metadata.push(response))) {
    assert.equal(metadata.length, 1, 'headers must arrive before the first body chunk')
    chunks.push(chunk)
  }
  assert.deepEqual(metadata, [{ status, contentType: 'application/json; charset=utf-8' }])
  assert.equal(chunks.join(''), body)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
  assert.equal(f.commands.filter(command => command.method === 'Runtime.removeBinding').length, 1)
})

test('stream reports HTTP 429 headers while the response body is still stalled', async () => {
  const headers = deferred<BridgeResponseMetadata>()
  const started = deferred<AbortSignal>()
  const f = fixture(async (_url, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }) },
    }), { status: 429, headers: { 'content-type': 'application/json' } })
  })
  const controller = new AbortController()
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal, onResponse: response => headers.resolve(response) })[Symbol.asyncIterator]()
  let settled = false
  const pending = iterator.next().finally(() => { settled = true })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  try {
    assert.deepEqual(await headers.promise, { status: 429, contentType: 'application/json' })
    assert.equal(settled, false, 'response metadata must not wait for a body chunk')
  } finally { controller.abort() }
  await rejected
  assert.equal((await started.promise).aborted, true)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test('a response without a body completes with its metadata and releases page state', async () => {
  const f = fixture(async () => new Response(null, { status: 204 }))
  const metadata: BridgeResponseMetadata[] = []
  const chunks: string[] = []
  for await (const chunk of bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', onResponse: response => metadata.push(response) })) chunks.push(chunk)
  assert.deepEqual(metadata, [{ status: 204, contentType: '' }])
  assert.deepEqual(chunks, [])
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test('incoming chunks wake a waiting consumer immediately without a polling timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let iterator: AsyncIterator<string> | undefined
  let output: ReadableStreamDefaultController<Uint8Array> | undefined
  try {
    const ready = deferred<ReadableStreamDefaultController<Uint8Array>>()
    fixture(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { ready.resolve(controller) } })))
    iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}' })[Symbol.asyncIterator]()
    const first = iterator.next()
    output = await ready.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    let received = false
    const observed = first.then(value => { received = true; return value })
    output.enqueue(new TextEncoder().encode('first chunk'))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(received, true, 'a streamed body chunk must not wait for the next 250 ms poll')
    assert.equal((await observed).value, 'first chunk')
    output.close()
    assert.equal((await iterator.next()).done, true)
  } finally {
    try { output?.close() } catch { /* Already closed on success. */ }
    await iterator?.return?.()
    vi.useRealTimers()
  }
})

test('cancellation discards buffered chunks before a suspended consumer resumes', async () => {
  const ready = deferred<ReadableStreamDefaultController<Uint8Array>>()
  fixture(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { ready.resolve(controller) } })))
  const controller = new AbortController()
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal })[Symbol.asyncIterator]()
  try {
    const first = iterator.next()
    const output = await ready.promise
    output.enqueue(new TextEncoder().encode('first'))
    assert.equal((await first).value, 'first')
    output.enqueue(new TextEncoder().encode('buffered'))
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.abort()
    await assert.rejects(iterator.next(), { name: 'AbortError' })
  } finally { await iterator.return?.() }
})

test.each([{ delay: 16_000, callerOwned: false }, { delay: 40_000, callerOwned: true }])('a page JSON request completes after $delay ms within its intended business deadline', async ({ delay, callerOwned }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const started = deferred<void>()
    fixture(async () => {
      started.resolve()
      await new Promise(resolve => setTimeout(resolve, delay))
      return Response.json({ code: 0 })
    })
    const pending = bridgeJson({ url: 'https://www.doubao.com/request', signal: callerOwned ? new AbortController().signal : undefined })
    void pending.catch(() => {})
    await started.promise
    await vi.advanceTimersByTimeAsync(delay)
    assert.deepEqual(await pending, { status: 200, text: '{"code":0}' })
  } finally { vi.useRealTimers() }
})

test('the bridge respects a custom first-response deadline beyond five minutes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const started = deferred<void>()
    let pageSignal: AbortSignal | undefined
    fixture(async (url, init) => {
      if (new URL(String(url)).pathname === PATHS.identity) return Response.json({ code: 0, data: { user_id_str: 'offline-user', name: 'Offline' } })
      pageSignal = init!.signal!
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        started.resolve()
        pageSignal!.addEventListener('abort', () => controller.error(pageSignal!.reason), { once: true })
      } }))
    })
    const model: ModelConfig = { id: 'slow', modelItemKey: 'slow', name: 'Slow', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
    const client = new DoubaoClient({
      session: { cookie: 'sessionid=offline', userAgent: 'Offline', query: { aid: 'app', device_id: 'device' }, capturedAt: '2026-12-07' },
      identity: { userId: 'offline-user' }, workTimeouts: { firstResponseSeconds: 360, idleSeconds: 180, totalMinutes: 30 },
    })
    let settled = false
    const completed = (async () => { for await (const _event of client.streamWorkChat('slow', { model, requestMode: 'chat' })) { /* Drain. */ } })()
    void completed.then(() => { settled = true }, () => { settled = true })
    const failed = assert.rejects(completed, error => error instanceof WorkTimeoutError && error.phase === 'first-response' && error.timeoutKind === 'first-response')
    void failed.catch(() => {})
    await started.promise
    await vi.advanceTimersByTimeAsync(359_999)
    assert.equal(settled, false)
    assert.equal(pageSignal?.aborted, false)
    await vi.advanceTimersByTimeAsync(1)
    await failed
    assert.equal(pageSignal?.aborted, true)
  } finally { vi.useRealTimers() }
})

test.each([
  { limit: 'UTF-8 byte', text: '界'.repeat(2731), maxPulls: Math.ceil(BRIDGE_STREAM_HIGH_WATER_BYTES / (2731 * 3)) + 1 },
  { limit: 'chunk count', text: 'x', maxPulls: 64 },
])('a paused consumer applies $limit backpressure, resumes, and cancels without waiting for more consumption', async ({ text, maxPulls }) => {
  let pulls = 0, cancelled = false
  const f = fixture(async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ >= 4096) { controller.close(); return }
      controller.enqueue(new TextEncoder().encode(text))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })))
  const controller = new AbortController()
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal })[Symbol.asyncIterator]()
  try {
    assert.ok((await iterator.next()).value)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(pulls <= maxPulls, 'renderer reads stop at the credit window')
    assert.equal(cancelled, false, 'a slow consumer is not an error')
    assert.equal(f.sockets[0].closed, false)
    assert.ok((await iterator.next()).value)
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(cancelled, true, 'cancellation must wake the blocked renderer immediately')
    assert.equal(f.sockets[0].closed, false, 'the iterator closes its connection when cleanup settles')
    await assert.rejects(iterator.next(), { name: 'AbortError' })
    assert.equal(f.sockets[0].closed, true)
    assert.deepEqual(Object.keys(f.pageWindow), [])
  } finally { controller.abort(); await iterator.return?.() }
})

test.each((['direct', 'transport'] as const).flatMap(source => (['first', 'next'] as const).flatMap(phase => (['return', 'throw'] as const).map(method => ({ source, phase, method })))))('$source stream $method cancels a pending $phase read and waits for cleanup', async ({ source, phase, method }) => {
  const ready = deferred<ReadableStreamDefaultController<Uint8Array>>()
  let cancelled = false
  const f = fixture(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { ready.resolve(controller) },
    cancel() { cancelled = true },
  })))
  const controller = new AbortController()
  const iterator = (source === 'direct'
    ? bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal })
    : liveBridge.stream('https://www.doubao.com/request', '{}', 9222, controller.signal))[Symbol.asyncIterator]()
  let pending = iterator.next()
  let ended: Promise<IteratorResult<string>> | undefined
  try {
    const output = await ready.promise
    if (phase === 'next') {
      output.enqueue(new TextEncoder().encode('first'))
      assert.equal((await pending).value, 'first')
      pending = iterator.next()
    }
    const error = new Error('consumer stopped the stream')
    const rejected = assert.rejects(pending, method === 'return' ? { name: 'AbortError' } : error)
    ended = method === 'return' ? iterator.return!() : iterator.throw!(error)
    const completed = method === 'return' ? ended : assert.rejects(ended, error)
    void completed.catch(() => {})
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(cancelled, true, 'iterator cancellation must interrupt its pending read')
    await rejected
    await completed
    assert.equal(f.sockets[0].closed, true)
    assert.deepEqual(Object.keys(f.pageWindow), [])
  } finally {
    controller.abort()
    await pending.catch(() => {})
    await ended?.catch(() => {})
    await iterator.return?.()
  }
})

test('an independent stream deadline discards buffered output and cleans up while its consumer is paused', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const ready = deferred<ReadableStreamDefaultController<Uint8Array>>()
  let cancelled = false
  const f = fixture(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { ready.resolve(controller) },
    cancel() { cancelled = true },
  })))
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}' })[Symbol.asyncIterator]()
  try {
    const first = iterator.next()
    const output = await ready.promise
    output.enqueue(new TextEncoder().encode('first'))
    assert.equal((await first).value, 'first')
    output.enqueue(new TextEncoder().encode('buffered'))
    await new Promise<void>(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(300_000)
    assert.equal(cancelled, true)
    assert.equal(f.sockets[0].closed, true)
    assert.deepEqual(Object.keys(f.pageWindow), [])
    await assert.rejects(iterator.next(), { code: 'BRIDGE_TIMEOUT' })
  } finally { await iterator.return?.(); vi.useRealTimers() }
})

test('the queue accepts its exact byte limit and releases capacity as chunks are consumed', async () => {
  const ready = deferred<ReadableStreamDefaultController<Uint8Array>>()
  let signal: AbortSignal | undefined
  const f = fixture(async (_url, init) => {
    signal = init!.signal!
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { ready.resolve(controller) } }))
  })
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}' })[Symbol.asyncIterator]()
  try {
    const first = iterator.next(), output = await ready.promise
    output.enqueue(new Uint8Array([65]))
    assert.equal((await first).value, 'A')
    const binding = Object.keys(f.pageWindow).find(key => key.startsWith('__dshDoubaoDockPush_'))!
    const exact = '界'.repeat(Math.floor(BRIDGE_STREAM_BUFFER_MAX_BYTES / 3)) + 'x'.repeat(BRIDGE_STREAM_BUFFER_MAX_BYTES % 3)
    for (let repeat = 0; repeat < 2; repeat++) {
      // Exercise Node's independent safety bound against a producer bypassing page credit.
      f.pageWindow[binding](JSON.stringify({ t: 'c', n: repeat + 2, d: exact }))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(signal?.aborted, false)
      assert.equal(Buffer.byteLength((await iterator.next()).value ?? ''), BRIDGE_STREAM_BUFFER_MAX_BYTES)
    }
    output.close()
    assert.equal((await iterator.next()).done, true)
  } finally { await iterator.return?.() }
})

test('overflow cleans the bridge before releasing the lease and blocks another unconfirmed generation', async () => {
  const flood = deferred<void>()
  let first = true, pulls = 0, cancelled = false, chats = 0
  const encode = (text: string) => new TextEncoder().encode(text)
  const text = 'event: CHUNK_DELTA\ndata: {"text":"answer"}\n\n'
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json({ data: { user_id_str: 'offline-user', name: 'Offline' } })
    assert.equal(new URL(String(url)).pathname, PATHS.chat)
    chats++
    if (chats === 2) {
      assert.equal(cancelled, true)
      assert.ok(f.sockets.slice(0, -1).every(socket => socket.closed), 'the next request must follow complete previous bridge cleanup')
      return new Response(text + 'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n')
    }
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (first) { first = false; controller.enqueue(encode(text)); return }
        await flood.promise
        if (pulls++ > 4096) { controller.close(); return }
        controller.enqueue(encode(':' + 'x'.repeat(8192) + '\n\n'))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }))
  })
  const model: ModelConfig = { id: 'overflow', modelItemKey: 'overflow', name: 'Overflow', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  const account = { id: randomUUID(), label: 'Offline', source: 'manual' as const, createdAt: '2026-12-07', identity: { userId: 'offline-user' }, session: { cookie: 'sessionid=offline', userAgent: 'Offline', query: { aid: 'app', device_id: 'device' }, capturedAt: '2026-12-07' } }
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: account => new DoubaoClient({ session: account.session, identity: account.identity }) })
  const iterator = adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'first' }] })[Symbol.asyncIterator]()
  const next = (async () => { const chunks: HostChunk[] = []; for await (const chunk of adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'second' }] })) chunks.push(chunk); return chunks })
  let queued: Promise<HostChunk[]> | undefined
  try {
    for (;;) {
      const item = await iterator.next()
      assert.equal(item.done, false, 'the initial generation must reach actual model output')
      if (item.value?.type === 'text-delta') break
    }
    queued = next()
    assert.equal(chats, 1)
    const binding = Object.keys(f.pageWindow).find(key => key.startsWith('__dshDoubaoDockPush_'))!
    f.pageWindow[binding](JSON.stringify({ t: 'c', n: 2, d: 'x'.repeat(BRIDGE_STREAM_BUFFER_MAX_BYTES + 1) }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(cancelled, true)
    assert.equal(chats, 1, 'the suspended first generation still owns its account lease')
    let finish: HostChunk | undefined
    for (;;) { const item = await iterator.next(); if (item.done) break; if (item.value.type === 'finish') finish = item.value }
    assert.equal(finish?.type === 'finish' ? finish.reason.failure?.code : undefined, 'BRIDGE_BUFFER_OVERFLOW')
    const chunks = await queued
    assert.equal(chats, 1, 'an interrupted generation without a stop target remains unconfirmed')
    assert.equal(chunks.at(-1)?.type === 'finish' ? (chunks.at(-1) as Extract<HostChunk, { type: 'finish' }>).reason.failure?.code : undefined, 'GENERATION_UNCONFIRMED')
  } finally { flood.resolve(); await iterator.return?.(undefined); await queued; resetAccountScheduler(account.id) }
})

test('CDP preparation failure before the business fetch leaves no generation barrier', async () => {
  let businessRequests = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json({ data: { user_id_str: 'dispatch-user', name: 'Offline' } })
    businessRequests++
    return Response.json({ code: 0 })
  })
  f.failRuntimeEnable()
  const accountId = randomUUID(), settled: string[] = []
  let admissions = 0
  const client = new DoubaoClient({
    session: { cookie: 'sessionid=offline', userAgent: 'Offline', query: { aid: 'app', device_id: 'device' }, capturedAt: '2026-12-07' },
    identity: { userId: 'dispatch-user' }, accountId,
    generationLifecycle: { beforeDispatch: () => { admissions++; return 'operation' }, settled: (_id, outcome) => settled.push(outcome) },
  })
  const model: ModelConfig = { id: 'dispatch', modelItemKey: 'dispatch', name: 'Dispatch', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  try {
    await assert.rejects(async () => { for await (const _event of client.streamWorkChat('hello', { model, requestMode: 'chat' })) { /* Drain. */ } }, { code: 'BRIDGE_TRANSPORT' })
    assert.equal(admissions, 0)
    assert.equal(businessRequests, 0)
    assert.deepEqual(settled, [])
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
  } finally { resetAccountScheduler(accountId) }
})

test('generation intent is persisted after bridge setup and before the business fetch is released', async () => {
  const order: string[] = []
  const f = fixture(async url => {
    const pathname = new URL(String(url)).pathname
    if (pathname === PATHS.identity) return Response.json({ data: { user_id_str: 'dispatch-user', name: 'Offline' } })
    assert.equal(pathname, PATHS.chat)
    order.push('business-request')
    return new Response(['event: STREAM_CHUNK', 'data: {"text":"done"}', '', 'event: SSE_REPLY_END', 'data: {"end_type":3}', '', ''].join('\n'), { headers: { 'content-type': 'text/event-stream' } })
  })
  const accountId = randomUUID(), outcomes: string[] = []
  const client = new DoubaoClient({
    session: { cookie: 'sessionid=offline', userAgent: 'Offline', query: { aid: 'app', device_id: 'device' }, capturedAt: '2026-12-07' },
    identity: { userId: 'dispatch-user' }, accountId,
    generationLifecycle: { beforeDispatch: () => { order.push('intent'); return 'operation' }, settled: (_id, outcome) => { outcomes.push(outcome); order.push('settled') } },
  })
  const model: ModelConfig = { id: 'dispatch', modelItemKey: 'dispatch', name: 'Dispatch', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  try {
    for await (const _event of client.streamWorkChat('hello', { model, requestMode: 'chat' })) { /* Drain. */ }
    assert.deepEqual(order, ['intent', 'business-request', 'settled'])
    assert.deepEqual(outcomes, ['completed'])
  } finally { resetAccountScheduler(accountId) }
})

test('an independent bridge JSON deadline retains its typed timeout diagnostic', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const started = deferred<void>()
    fixture(async () => {
      started.resolve()
      return new Response(new ReadableStream<Uint8Array>())
    })
    const failed = assert.rejects(bridgeJson({ url: 'https://www.doubao.com/request' }), { code: 'BRIDGE_TIMEOUT' })
    await started.promise
    await vi.advanceTimersByTimeAsync(30_000)
    await failed
  } finally { vi.useRealTimers() }
})

test.each(['stream', 'json'] as const)('%s cancelled during target discovery never opens a connection or sends a request', async kind => {
  const f = fixture(async () => { throw new Error('must not reach the page') })
  const discovered = deferred<Response>()
  vi.stubGlobal('fetch', () => discovered.promise)
  const controller = new AbortController()
  const pending = request(kind, controller.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  controller.abort()
  discovered.resolve(Response.json([{ type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://fixture/chat' }]))
  await rejected
  assert.equal(f.sockets.length, 0)
  assert.equal(f.commands.length, 0)
})

test.each(['stream', 'json'] as const)('%s cancelled during the WebSocket handshake closes the socket without dispatch', async kind => {
  const f = fixture(async () => { throw new Error('must not reach the page') }, false)
  const controller = new AbortController()
  const pending = request(kind, controller.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await f.created.promise
  controller.abort()
  await rejected
  assert.equal(f.sockets[0]?.closed, true)
  assert.equal(f.commands.length, 0)
})

test('cancelling a JSON request aborts the page fetch and releases the connection', async () => {
  const started = deferred<AbortSignal>()
  const f = fixture(async (_url, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const controller = new AbortController()
  const pending = bridgeJson({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  const pageSignal = await started.promise
  controller.abort()
  await rejected
  assert.equal(pageSignal.aborted, true)
  assert.equal(f.sockets[0]?.closed, true)
})

test('closing one stream aborts only its page fetch while a second stream stays usable', async () => {
  const requests = new Map<string, { signal: AbortSignal; controller: ReadableStreamDefaultController<Uint8Array> }>()
  const f = fixture(async (url, init) => {
    const signal = init!.signal!
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        requests.set(String(url), { signal, controller })
        controller.enqueue(new TextEncoder().encode(String(url)))
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    }))
  })
  const first = bridgeStream({ url: 'https://www.doubao.com/first', body: '{}' })[Symbol.asyncIterator]()
  const second = bridgeStream({ url: 'https://www.doubao.com/second', body: '{}' })[Symbol.asyncIterator]()
  try {
    assert.equal((await first.next()).value, 'https://www.doubao.com/first')
    assert.equal((await second.next()).value, 'https://www.doubao.com/second')
    await first.return?.()
    assert.equal(requests.get('https://www.doubao.com/first')?.signal.aborted, true)
    assert.equal(Object.keys(f.pageWindow).filter(key => key.startsWith('__dshDoubaoDockPush_')).length, 1)
    assert.equal(f.commands.filter(command => command.method === 'Runtime.removeBinding').length, 1)
    const remaining = requests.get('https://www.doubao.com/second')!
    assert.equal(remaining.signal.aborted, false)
    remaining.controller.enqueue(new TextEncoder().encode('second tail'))
    remaining.controller.close()
    assert.equal((await second.next()).value, 'second tail')
    assert.equal((await second.next()).done, true)
  } finally {
    await first.return?.()
    await second.return?.()
  }
  assert.equal(f.sockets.every(socket => socket.closed), true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
  const added = f.commands.filter(command => command.method === 'Runtime.addBinding').map(command => command.params?.name).sort()
  const removed = f.commands.filter(command => command.method === 'Runtime.removeBinding').map(command => command.params?.name).sort()
  assert.deepEqual(removed, added)
})

test('an unresponsive page cannot hold cancellation cleanup past its independent deadline', async () => {
  const started = deferred<void>()
  const f = fixture(async (_url, init) => {
    started.resolve()
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }))
  })
  const controller = new AbortController()
  const pending = bridgeJson({ url: 'https://www.doubao.com/request', signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await started.promise
  f.sockets[0].send = () => { /* The page stops answering all CDP commands. */ }
  const at = Date.now()
  controller.abort()
  await rejected
  // The real client owns this fetch after a lost CDP connection. Release the
  // isolated page's timer explicitly so the test leaves no background work.
  for (const key of Object.keys(f.pageWindow)) f.pageWindow[key]?.cancel?.()
  assert.ok(Date.now() - at < 3000, 'cleanup must use its own short deadline')
  assert.equal(f.sockets[0].closed, true)
})
