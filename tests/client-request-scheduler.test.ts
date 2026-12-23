import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkCooldownError, WorkRiskDiagnosticError } from '../src/doubao/client.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { PATHS } from '../src/doubao/protocol.js'
import { publicError } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-scheduler-fixture', userAgent: 'Offline browser', query: { aid: 'fixture-aid', device_id: 'fixture-device' }, capturedAt: '2026-12-04' }
const identity = () => Response.json({ code: 0, data: { user_id_str: 'fixture-user', name: 'Fixture' } })
const model: ModelConfig = { id: 'work', modelItemKey: 'work', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

test.each(['timeoutMs', 'bridgePrepareTimeoutMs', 'bridgeConfirmTimeoutMs'] as const)('%s cannot overflow a Node timer and turn into a one-millisecond timeout', key => {
  assert.doesNotThrow(() => new DoubaoClient({ session, [key]: 2_147_483_647 }))
  assert.throws(() => new DoubaoClient({ session, [key]: 2_147_483_648 }), { code: 'INVALID_CONFIG' })
})

test.each(['cancel', 'timeout'] as const)('a %s while suspended between frames discards the rest of the same SSE chunk', async reason => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const chunk = (value: string) => `event: STREAM_CHUNK\ndata: {"text":"${value}"}\n\n`
  const client = new DoubaoClient({ session, timeoutMs: 50, requestForTests: async () =>
    new Response(chunk('first') + chunk('second') + 'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n') })
  const stream = client.streamWorkChat('offline', { model, requestMode: 'chat', signal: controller.signal })
  try {
    assert.equal((await stream.next()).value?.text, 'first')
    if (reason === 'timeout') await vi.advanceTimersByTimeAsync(50)
    else controller.abort()
    await assert.rejects(stream.next(), reason === 'timeout' ? { code: 'TIMEOUT', phase: 'response' } : { name: 'AbortError' })
  } finally { await stream.return(undefined); vi.useRealTimers() }
})

test.each(['cancel', 'timeout'] as const)('a %s during a read-only request cannot succeed with a late response', async reason => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController()
    let finish!: (response: Response) => void
    const client = new DoubaoClient({ session, timeoutMs: 50, requestForTests: async () => new Promise<Response>(resolve => { finish = resolve }) })
    const pending = assert.rejects(client.getIdentity(controller.signal), reason === 'timeout' ? { code: 'TIMEOUT' } : { name: 'AbortError' })
    if (reason === 'cancel') controller.abort()
    await vi.advanceTimersByTimeAsync(50)
    finish(identity())
    await pending
  } finally { vi.useRealTimers() }
})

test('a cancellation between token admission and request dispatch skips the transport', async () => {
  const accountId = randomUUID(), controller = new AbortController()
  let requests = 0
  try {
    const client = new DoubaoClient({ session, accountId, requestForTests: async () => { requests++; return identity() } })
    const pending = assert.rejects(client.getIdentity(controller.signal), { name: 'AbortError' })
    await Promise.resolve()
    controller.abort()
    await pending
    assert.equal(requests, 0)
  } finally { resetAccountScheduler(accountId) }
})

test('a cooldown invalidates HTTP work awaiting the admitted token even after the cooldown expires', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0
  try {
    const client = new DoubaoClient({ session, accountId, requestForTests: async () => { requests++; return identity() } })
    const pending = assert.rejects(client.getIdentity(), { code: 'REQUEST_COOLDOWN', retryAfterMs: 0 })
    getAccountScheduler(accountId).backoff()
    vi.advanceTimersByTime(10_000)
    await pending
    assert.equal(requests, 0)
    await client.getIdentity()
    assert.equal(requests, 1)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('clients created for one account share a capacity-one HTTP token bucket', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID(), times: number[] = [], start = Date.now()
  try {
    const fetcher: typeof fetch = async () => { times.push(Date.now() - start); return identity() }
    const first = new DoubaoClient({ session, accountId, requestForTests: fetcher }), second = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    const a = first.getIdentity(), b = second.getIdentity()
    await vi.advanceTimersByTimeAsync(0)
    assert.deepEqual(times, [0])
    await vi.advanceTimersByTimeAsync(999)
    assert.deepEqual(times, [0])
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([a, b])
    assert.deepEqual(times, [0, 1000])
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('new upstream 429 responses advance 10s, 30s and 120s cooldown without auto replay', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0
  try {
    const fetcher: typeof fetch = async () => { requests++; return Response.json({}, { status: 429 }) }
    const client = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    for (const delay of [10000, 30000, 120000]) {
      await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === 'RATE_LIMITED' && error.retryAfterMs === delay)
      const before = requests
      const another = new DoubaoClient({ session, accountId, requestForTests: fetcher })
      await assert.rejects(another.getIdentity(), error => error instanceof WorkCooldownError && error.local && error.retryAfterMs === delay)
      await vi.advanceTimersByTimeAsync(delay)
      assert.equal(requests, before, 'cooldown expiry must never resend the failed generation or queued work')
    }
    assert.equal(requests, 3)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('429 headers freeze queued requests before an error body finishes', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0, headersReady: () => void = () => {}, cancelled = false
  try {
    const ready = new Promise<void>(resolve => { headersReady = resolve })
    const fetcher: typeof fetch = async () => {
      requests++; headersReady()
      return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 429, headers: { 'content-type': 'application/json' } })
    }
    const first = new DoubaoClient({ session, accountId, requestForTests: fetcher }), second = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    const failed = assert.rejects(first.getIdentity(), { code: 'RATE_LIMITED' })
    await ready
    await vi.advanceTimersByTimeAsync(0)
    await assert.rejects(second.getIdentity(), { code: 'REQUEST_COOLDOWN' })
    await vi.advanceTimersByTimeAsync(2000)
    await failed
    assert.equal(requests, 1)
    assert.equal(cancelled, true)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['cancel', 'timeout'] as const)('%s interrupts a stalled HTTP error body while keeping the header cooldown', async reason => {
  vi.useFakeTimers()
  const accountId = randomUUID(), controller = new AbortController()
  let cancelled = false
  const client = new DoubaoClient({ session, accountId, timeoutMs: 100, requestForTests: async () => new Response(
    new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 429, headers: { 'content-type': 'application/json' } },
  ) })
  const pending = assert.rejects(client.getIdentity(controller.signal), reason === 'timeout' ? { code: 'TIMEOUT' } : { name: 'AbortError' })
  try {
    await vi.advanceTimersByTimeAsync(0)
    if (reason === 'cancel') controller.abort()
    await vi.advanceTimersByTimeAsync(reason === 'timeout' ? 100 : 0)
    assert.equal(cancelled, true)
    await pending
    assert.throws(() => getAccountScheduler(accountId).assertAvailable(), { retryAfterMs: reason === 'timeout' ? 9900 : 10_000 })
  } finally {
    await vi.advanceTimersByTimeAsync(2000)
    await pending
    resetAccountScheduler(accountId)
    vi.useRealTimers()
  }
})

test('a temporary local refusal expires after the same elapsed time as the shared cooldown when the clock moves backwards', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0
  try {
    const client = new DoubaoClient({ session, accountId, requestForTests: async () =>
      ++requests === 1 ? Response.json({ code: 710022004 }) : identity() })
    await assert.rejects(client.getIdentity(), { code: 'REQUEST_RESTRICTED', retryAfterMs: 10_000 })
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(9999)
    await assert.rejects(client.getIdentity(), { code: 'REQUEST_RESTRICTED', local: true })
    assert.equal(requests, 1)
    await vi.advanceTimersByTimeAsync(1)
    await client.getIdentity()
    assert.equal(requests, 2)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('reading a slow 429 body does not restart a temporary refusal countdown', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0
  try {
    const client = new DoubaoClient({ session, accountId, requestForTests: async () => {
      if (++requests > 1) return identity()
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ code: 710022004 })))
          controller.close()
        }, 1500)
      } })
      return new Response(stream, { status: 429, headers: { 'content-type': 'application/json' } })
    } })
    await Promise.all([
      assert.rejects(client.getIdentity(), { code: 'REQUEST_RESTRICTED', retryAfterMs: 8500 }),
      vi.advanceTimersByTimeAsync(1500),
    ])
    await vi.advanceTimersByTimeAsync(8500)
    await client.getIdentity()
    assert.equal(requests, 2)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('a verification response cools the account and leaves all clients paused after expiry', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0
  try {
    const fetcher: typeof fetch = async () => {
      requests++
      return new Response('event: STREAM_ERROR\ndata: ' + JSON.stringify({ error_code: 710022004, decision: { type: 'verify', subtype: 'device' } }) + '\n\n')
    }
    const client = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    await assert.rejects((async () => { for await (const _event of client.streamWorkChat('offline', { model, requestMode: 'chat' })) { /* no output expected */ } })(), error => error instanceof WorkRiskDiagnosticError && error.code === 'RISK_CHALLENGE' && error.retryAfterMs === 10000)
    await assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), { code: 'REQUEST_COOLDOWN' })
    await vi.advanceTimersByTimeAsync(10000)
    await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.local && error.code === 'RISK_CHALLENGE')
    await assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), error => error instanceof DoubaoError && error.local && error.code === 'RISK_CHALLENGE')
    assert.equal(requests, 1)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['sse', 'json', 'http429'] as const)('verification from %s rejects other clients already waiting and counts one refusal', async transport => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let requests = 0, respond: (response: Response) => void = () => {}
  const response = new Promise<Response>(resolve => { respond = resolve })
  const payload = { error_code: 710022004, decision: { type: 'verify', subtype: 'device' } }
  try {
    const fetcher: typeof fetch = async () => { requests++; return response }
    const active = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    const failed = assert.rejects((async () => { for await (const _event of active.streamWorkChat('offline', { model, requestMode: 'chat' })) { /* consume */ } })(), error => error instanceof WorkRiskDiagnosticError && error.code === 'RISK_CHALLENGE' && error.retryAfterMs === 10000)
    await vi.advanceTimersByTimeAsync(0)
    const waiting = assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), { code: 'REQUEST_COOLDOWN' })
    respond(transport === 'sse'
      ? new Response('event: STREAM_ERROR\ndata: ' + JSON.stringify(payload) + '\n\n')
      : Response.json(payload, transport === 'http429' ? { status: 429 } : undefined))
    await Promise.all([failed, waiting])
    await vi.advanceTimersByTimeAsync(10000)
    await assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), { code: 'RISK_CHALLENGE', local: true })
    assert.equal(requests, 1)
    resumeAccountScheduler(accountId)
    const next = new DoubaoClient({ session, accountId, requestForTests: async () => { requests++; return Response.json({}, { status: 429 }) } })
    await assert.rejects(next.getIdentity(), error => error instanceof DoubaoError && error.retryAfterMs === 30000)
    assert.equal(requests, 2, 'only the new explicit request is sent after verification recovery')
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('native ACK shares the bucket while streamed content uses one SSE connection', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID(), start = Date.now(), starts: Array<{ path: string; at: number }> = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let chatStarted: () => void = () => {}
  const started = new Promise<void>(resolve => { chatStarted = resolve })
  const frame = (event: string, data: unknown) => new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  try {
    const client = new DoubaoClient({ session, accountId, requestForTests: async (url, init) => {
      const path = new URL(String(url)).pathname
      starts.push({ path, at: Date.now() - start })
      if (path === PATHS.chat) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; chatStarted(); init?.signal?.addEventListener('abort', () => { try { controller.close() } catch { /* reader already cancelled */ } }, { once: true }) } }))
      return Response.json({ code: 0, data: { msgs: [{ body: { agent_finished: {} } }] } })
    } })
    const events: Array<{ text?: string; reasoning?: string; done?: boolean }> = []
    const completed = (async () => { for await (const event of client.streamWorkChat('offline', { model })) events.push(event) })()
    await started
    assert.equal(starts.length, 1)
    stream!.enqueue(frame('CHUNK_DELTA', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'answer' } } }))
    stream!.enqueue(frame('SSE_REPLY_END', { end_type: 3 }))
    await vi.advanceTimersByTimeAsync(1000)
    await completed
    assert.equal(starts.length, 2)
    assert.deepEqual(starts.map(row => row.at), [0, 1000])
    assert.deepEqual(starts.map(row => row.path), [PATHS.chat, PATHS.ack])
    assert.equal(events.map(event => event.text ?? '').join(''), 'answer')
    assert.equal(events.at(-1)?.done, true)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('public cooldown diagnostics use numeric retry fields instead of overwritten error text', () => {
  const error = new WorkCooldownError(30000)
  error.message = 'private-cookie raw server response'
  assert.deepEqual(publicError(error), { status: 429, error: new WorkCooldownError(30000).message, code: 'REQUEST_COOLDOWN' })
})

test.each(['http429', 'json', 'sse'] as const)('a late %s refusal from the previous login cannot pause or cool the renewed session', async transport => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let respond!: (response: Response) => void, oldSignal: AbortSignal | undefined
  const response = new Promise<Response>(resolve => { respond = resolve })
  try {
    const old = new DoubaoClient({ session, accountId, requestForTests: async (_url, init) => { oldSignal = init?.signal ?? undefined; return response } })
    const pending = transport === 'sse'
      ? (async () => { for await (const _event of old.streamWorkChat('old request', { model, requestMode: 'chat' })) { /* consume */ } })()
      : old.getIdentity()
    const failed = assert.rejects(pending, { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    await vi.advanceTimersByTimeAsync(0)
    resumeAccountScheduler(accountId)
    assert.equal(oldSignal?.aborted, true)
    const payload = { error_code: 710022004, decision: { type: 'verify', subtype: 'device' } }
    respond(transport === 'sse'
      ? new Response(`event: STREAM_ERROR\ndata: ${JSON.stringify(payload)}\n\n`)
      : Response.json(payload, transport === 'http429' ? { status: 429 } : undefined))
    await failed

    let freshRequests = 0
    const fresh = new DoubaoClient({ session: { ...session, cookie: 'sessionid=renewed-fixture' }, accountId, requestForTests: async () => { freshRequests++; return identity() } })
    const completed = fresh.getIdentity()
    await vi.advanceTimersByTimeAsync(1000)
    await completed
    assert.equal(freshRequests, 1)
    assert.equal(getAccountScheduler(accountId).backoff().retryAfterMs, 10000, 'obsolete responses must not advance cooldown escalation')
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['json-body', 'sse-frame'] as const)('renewal invalidates an already-reading %s before its buffered verification refusal is handled', async transport => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let stream!: ReadableStreamDefaultController<Uint8Array>, cancelled = false
  try {
    const old = new DoubaoClient({ session, accountId, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller }, cancel() { cancelled = true },
    }), transport === 'json-body' ? { headers: { 'content-type': 'application/json' } } : undefined) })
    const pending = transport === 'json-body' ? old.getIdentity()
      : (async () => { for await (const _event of old.streamWorkChat('old stream', { model, requestMode: 'chat' })) { /* consume */ } })()
    const failed = assert.rejects(pending, { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    await vi.advanceTimersByTimeAsync(0)
    const payload = JSON.stringify({ error_code: 710022004, decision: { type: 'verify', subtype: 'device' } })
    stream.enqueue(new TextEncoder().encode(transport === 'json-body' ? payload : `event: STREAM_ERROR\ndata: ${payload}\n\n`))
    if (transport === 'json-body') stream.close()
    resumeAccountScheduler(accountId)
    await failed
    if (transport === 'sse-frame') assert.equal(cancelled, true)
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
    assert.equal(getAccountScheduler(accountId).backoff().retryAfterMs, 10000)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('renewal rejects old HTTP waiters and prevents reuse of an obsolete client without replaying them', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID(), starts: number[] = [], start = Date.now()
  try {
    const fetcher: typeof fetch = async () => { starts.push(Date.now() - start); return identity() }
    const old = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    await old.getIdentity()
    const discarded = assert.rejects(old.getIdentity(), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    resumeAccountScheduler(accountId)
    await discarded
    await assert.rejects(old.getIdentity(), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    const fresh = new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity()
    await vi.advanceTimersByTimeAsync(1000)
    await fresh
    assert.deepEqual(starts, [0, 1000], 'only the new explicit call may use the next token')
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})
