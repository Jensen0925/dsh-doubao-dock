import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkTimeoutError, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import { resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-queue-drain', userAgent: 'Offline browser', query: { aid: 'offline', device_id: 'offline' }, capturedAt: '2026-12-04' }
const model: ModelConfig = { id: 'work', modelItemKey: 'work', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const tools = [{ type: 'function', function: { name: 'write_file' } }]
const accounts = new Set<string>(), controllers: AbortController[] = [], runs: Promise<unknown>[] = []
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const text = frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'preparing write' } } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const identity = () => Response.json({ code: 0, data: { user_id_str: 'offline-user', name: 'Offline' } })
const command = () => Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'not-written.txt', content: 'offline' }] }) } } }] } })
const track = <T>(promise: Promise<T>): Promise<T> => { runs.push(promise); void promise.catch(() => {}); return promise }
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => {
  const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events
}
const pendingUntilAbort = (signal: AbortSignal | null | undefined): Promise<Response> => new Promise((_resolve, reject) => {
  const abort = () => reject(signal?.reason ?? new DOMException('offline cancellation', 'AbortError'))
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
})

beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => {
  for (const controller of controllers) controller.abort()
  for (const id of accounts) resetAccountScheduler(id)
  await Promise.allSettled(runs)
  accounts.clear(); controllers.length = 0; runs.length = 0
  vi.useRealTimers()
})

function fixture() {
  const accountId = randomUUID(), controller = new AbortController(), start = Date.now()
  accounts.add(accountId); controllers.push(controller)
  let ready: () => void = () => {}
  const started = new Promise<void>(resolve => { ready = resolve })
  const requests: Array<{ path: string; at: number }> = []
  const note = (url: string | URL | Request): string => {
    const path = new URL(String(url)).pathname; requests.push({ path, at: Date.now() - start }); return path
  }
  const observe = (completed: Promise<WorkStreamEvent[]>) => {
    let settled = false
    void completed.then(() => { settled = true }, () => { settled = true })
    return { completed, settled: () => settled }
  }
  return { accountId, controller, started, ready: () => ready(), requests, note, observe }
}

function terminalFixture(ack: 'command' | 'stalled-request' | 'stalled-body', timeoutMs = 30000) {
  const f = fixture()
  let observer: DoubaoClient, ackSignal: AbortSignal | null | undefined
  const fetcher: typeof fetch = async (url, init) => {
    const path = f.note(url)
    if (path === PATHS.chat) {
      for (let index = 0; index < 5; index++) track(observer.getIdentity())
      f.ready()
      return new Response(text + end)
    }
    if (path === PATHS.identity) return identity()
    if (path === PATHS.ack) {
      ackSignal = init?.signal
      if (ack === 'command') return command()
      if (ack === 'stalled-request') return pendingUntilAbort(init?.signal)
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        init?.signal?.addEventListener('abort', () => stream.error(new DOMException('offline cancellation', 'AbortError')), { once: true })
      } }))
    }
    assert.ok(path === PATHS.upload || path === PATHS.complete)
    return Response.json({ code: 0 })
  }
  const client = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher, timeoutMs })
  observer = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher })
  return { ...f, ...f.observe(track(collect(client.streamWorkChat('offline', { model, declaredTools: tools, signal: f.controller.signal })))), ackSignal: () => ackSignal }
}

test('SSE terminal preserves a native command whose ACK is still waiting for account admission', async () => {
  const f = terminalFixture('command')
  await f.started
  await vi.advanceTimersByTimeAsync(4500)
  assert.equal(f.settled(), false)
  assert.ok(!f.requests.some(row => row.path === PATHS.ack))
  await vi.advanceTimersByTimeAsync(3500)
  const events = await f.completed
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.[0].name, 'write_file')
  assert.ok(!events.some(event => event.done))
  assert.deepEqual(f.requests.filter(row => [PATHS.ack, PATHS.upload, PATHS.complete].some(path => row.path === path)), [
    { path: PATHS.ack, at: 6000 }, { path: PATHS.upload, at: 7000 }, { path: PATHS.complete, at: 8000 },
  ])
})

test.each(['stalled-request', 'stalled-body'] as const)('a queued ACK %s drains within 4.5 seconds after actual dispatch', async ack => {
  const f = terminalFixture(ack)
  await f.started
  await vi.advanceTimersByTimeAsync(6000)
  assert.equal(f.settled(), false)
  assert.deepEqual(f.requests.filter(row => row.path === PATHS.ack), [{ path: PATHS.ack, at: 6000 }])
  await vi.advanceTimersByTimeAsync(4499)
  assert.equal(f.settled(), false)
  assert.equal(f.ackSignal()?.aborted, false)
  await vi.advanceTimersByTimeAsync(1)
  const events = await f.completed
  assert.equal(events.at(-1)?.done, true)
  assert.equal(f.ackSignal()?.aborted, true)
})

test('signed ACK polling leaves the queue when the JSON transport starts and drains after the terminal frame', async () => {
  const f = fixture()
  let ackSignal: AbortSignal | undefined
  const client = new DoubaoClient({ session, accountId: f.accountId, identity: { userId: 'offline-user' }, bridgeTransport: {
    available: async () => true, ensure: async () => true,
    stream: async function* () { f.ready(); yield text + end },
    json: async (url, _body, _port, signal) => {
      if (f.note(url) === PATHS.identity) return { status: 200, text: await identity().text() }
      assert.equal(new URL(url).pathname, PATHS.ack)
      assert.ok(signal)
      ackSignal = signal
      return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  } })
  const run = f.observe(track(collect(client.streamWorkChat('offline', { model, signal: f.controller.signal }))))
  await f.started
  await vi.advanceTimersByTimeAsync(1000)
  assert.equal(ackSignal?.aborted, false)
  await vi.advanceTimersByTimeAsync(4499)
  assert.equal(run.settled(), false)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(ackSignal?.aborted, true)
  assert.equal((await run.completed).at(-1)?.done, true)
})

test('completed metadata commands after the terminal frame do not consume the empty ACK budget', async () => {
  let polls = 0, complete = 0, release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const client = new DoubaoClient({ session, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    if (path === PATHS.chat) return new Response(text + end)
    if (path === PATHS.ack) {
      await waiting
      if (++polls === 5) return command()
      const metadata = { id: 'init_agent_workspace', input: { operations: [{ type: 'ensure_dir', path: '.sessions' }] } }
      return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: metadata } }] } })
    }
    if (path === PATHS.complete) complete++
    return Response.json({ code: 0 })
  } })
  const stream = client.streamWorkChat('offline', { model, declaredTools: tools })
  assert.equal((await stream.next()).value?.text, 'preparing write')
  const pending = track(collect(stream))
  await vi.advanceTimersByTimeAsync(0)
  release()
  const events = await pending
  assert.equal(polls, 5)
  assert.equal(complete, 5)
  assert.equal(events.at(-1)?.handoff, true)
})

test.each(['timeout', 'cancel'] as const)('overall %s stops an ACK still in the account queue without reporting success', async stop => {
  const f = terminalFixture('command', stop === 'timeout' ? 4500 : 30000)
  const failed = assert.rejects(f.completed, error => stop === 'timeout'
    ? error instanceof WorkTimeoutError && error.phase === 'draining' && error.diagnostics.ackPolls === 0
    : error instanceof Error && error.name === 'AbortError')
  await f.started
  await vi.advanceTimersByTimeAsync(stop === 'timeout' ? 4500 : 3000)
  if (stop === 'cancel') f.controller.abort()
  await failed
  assert.ok(!f.requests.some(row => row.path === PATHS.ack))
})

function runtimeFixture(complete: 'success' | 'stalled' | 'auth', timeoutMs = 30000) {
  const f = fixture()
  let observer: DoubaoClient, stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const fetcher: typeof fetch = async (url, init) => {
    const path = f.note(url)
    if (path === PATHS.chat) return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller; f.ready()
      init?.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('offline cancellation', 'AbortError')) } catch { /* Already cancelled. */ } }, { once: true })
    } }))
    if (path === PATHS.ack) return command()
    if (path === PATHS.upload) {
      track(observer.getIdentity())
      stream!.enqueue(new TextEncoder().encode(frame('STREAM_ERROR', { error_code: 710010702 })))
      return Response.json({ code: 0 })
    }
    if (path === PATHS.identity) return identity()
    assert.equal(path, PATHS.complete)
    if (complete === 'stalled') return pendingUntilAbort(init?.signal)
    return complete === 'auth' ? new Response(null, { status: 401 }) : Response.json({ code: 0 })
  }
  const client = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher, timeoutMs })
  observer = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher })
  return { ...f, ...f.observe(track(collect(client.streamWorkChat('offline', { model, declaredTools: tools, signal: f.controller.signal })))) }
}

test('710010702 preserves an accepted handoff while complete waits behind another account request', async () => {
  const f = runtimeFixture('success')
  await f.started
  await vi.advanceTimersByTimeAsync(3500)
  assert.equal(f.settled(), false)
  assert.ok(!f.requests.some(row => row.path === PATHS.complete))
  await vi.advanceTimersByTimeAsync(500)
  const events = await f.completed
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.length, 1)
  assert.ok(!events.some(event => event.done))
  assert.deepEqual(f.requests, [
    { path: PATHS.chat, at: 0 }, { path: PATHS.ack, at: 1000 }, { path: PATHS.upload, at: 2000 },
    { path: PATHS.identity, at: 3000 }, { path: PATHS.complete, at: 4000 },
  ])
})

test('710010702 without an accepted command still fails within the short grace window', async () => {
  const f = fixture()
  let observer: DoubaoClient
  const fetcher: typeof fetch = async url => {
    const path = f.note(url)
    if (path === PATHS.chat) {
      for (let index = 0; index < 5; index++) track(observer.getIdentity())
      f.ready()
      return new Response(frame('STREAM_ERROR', { error_code: 710010702 }))
    }
    assert.equal(path, PATHS.identity)
    return identity()
  }
  const client = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher })
  observer = new DoubaoClient({ session, accountId: f.accountId, requestForTests: fetcher })
  const run = f.observe(track(collect(client.streamWorkChat('offline', { model, signal: f.controller.signal }))))
  const failed = assert.rejects(run.completed, error => error instanceof DoubaoError && error.code === 'TASK_RUNTIME_UNAVAILABLE')
  await f.started
  await vi.advanceTimersByTimeAsync(1499)
  assert.equal(run.settled(), false)
  await vi.advanceTimersByTimeAsync(1)
  await failed
  assert.ok(!f.requests.some(row => row.path === PATHS.ack))
})

test.each(['timeout', 'cancel'] as const)('overall %s still stops a stalled accepted handoff after 710010702', async stop => {
  const f = runtimeFixture('stalled', stop === 'timeout' ? 5000 : 30000)
  const failed = assert.rejects(f.completed, error => stop === 'timeout'
    ? error instanceof WorkTimeoutError && error.phase === 'handoff'
    : error instanceof Error && error.name === 'AbortError')
  await f.started
  await vi.advanceTimersByTimeAsync(4000)
  assert.equal(f.settled(), false)
  if (stop === 'timeout') await vi.advanceTimersByTimeAsync(1000)
  else f.controller.abort()
  await failed
  assert.equal(f.requests.filter(row => row.path === PATHS.complete).length, 1)
})

test('710010702 cannot turn an authentication error from queued completion into a tool handoff', async () => {
  const f = runtimeFixture('auth')
  const failed = assert.rejects(f.completed, error => error instanceof DoubaoError && error.code === 'AUTH')
  await f.started
  await vi.advanceTimersByTimeAsync(4000)
  await failed
  assert.equal(f.requests.filter(row => row.path === PATHS.complete).length, 1)
})
