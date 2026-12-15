import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, vi, type TestContext } from 'vitest'
import type { BrowserLoginManager, BrowserLoginOptions } from '../src/auth.js'
import { DoubaoClient, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { DockService } from '../src/service.js'
import { DockStore, requestBarrierKey } from '../src/store.js'
import type { Account, ModelConfig } from '../src/types.js'

const userId = 'offline-intent-private-user'
const session = { cookie: 'sessionid=offline-intent-private-cookie', userAgent: 'Offline intent browser', query: { aid: 'offline-aid', device_id: 'offline-device' }, capturedAt: '2026-12-08T00:00:00.000Z' }
const model: ModelConfig = { id: 'intent-model', modelItemKey: 'intent-model', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const answerText = frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'confirmed answer' } } })
const answerEnd = frame('SSE_REPLY_END', { end_type: 3 })
const answer = answerText + answerEnd
const accepted = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'intent-conversation' }, query_list: [{ question_id: 'intent-question' }] })
const acceptedResponse = () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(accepted)) } }))
const collect = async (stream: AsyncIterable<WorkStreamEvent>) => { const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext, transport: (path: string, init?: RequestInit) => Promise<Response> | Response) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-generation-intents-')), store = new DockStore(directory)
  const saved = store.saveSession(session, { userId }, 'Offline', 'manual'), account = store.account(saved.id)!
  const paths: string[] = [], dispatchedIntents: string[] = []
  let persist!: BrowserLoginOptions['onSession']
  const service = new DockService({ store,
    createLogin: options => {
      persist = options.onSession
      return { status: () => ({ state: 'idle', message: 'offline' }), cancel: async () => ({ state: 'cancelled', message: 'offline' }) } as BrowserLoginManager
    },
    checkinStatusBrowser: async () => ({ status: 'pending' }),
    clientOptions: { requestForTests: async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path !== PATHS.chat && path !== PATHS.breakStream) {
        // Verified login starts read-only follow-up checks through the same client.
        return Response.json({ code: 0, data: path === PATHS.identity ? { user_id_str: userId } : {} })
      }
      paths.push(path)
      if (path === PATHS.chat) {
        const intent = new DockStore(directory).requestIntent(account)
        assert.ok(intent, 'the upstream must observe the intent already committed to disk')
        dispatchedIntents.push(intent.operationId)
      }
      return transport(path, init)
    } },
  })
  t.onTestFinished(async () => {
    await service.dispose()
    resetAccountScheduler(account.id)
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
    rmSync(`${directory}.offline`, { recursive: true, force: true })
  })
  return { directory, store, account, service, paths, dispatchedIntents,
    login: () => persist({ ...session, capturedAt: '2026-12-08T01:00:00.000Z' }, { userId }),
    stream: () => service.createGenerationClient(store.account(account.id)!).streamWorkChat('offline private prompt', { model, requestMode: 'chat' }),
  }
}

function childBarrier(directory: string, accountId: string): { blocked: boolean; code?: string } {
  const source = (file: string) => pathToFileURL(join(process.cwd(), 'src', file)).href
  const code = `
    import { DockStore } from ${JSON.stringify(source('store.ts'))};
    import { DockService } from ${JSON.stringify(source('service.ts'))};
    import { getAccountScheduler } from ${JSON.stringify(source('doubao/request-scheduler.ts'))};
    const service = new DockService({store:new DockStore(${JSON.stringify(directory)})});
    let result = {blocked:false};
    try { getAccountScheduler(${JSON.stringify(accountId)}).assertAvailable(); }
    catch(error) { result = {blocked:true,code:error.code}; }
    await service.dispose();
    console.log(JSON.stringify(result));
  `
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim())
}

test('service generations persist their intent before dispatch and clear it after a final frame', async t => {
  const f = fixture(t, () => new Response(answer))
  assert.equal((await collect(f.stream())).at(-1)?.done, true)
  assert.deepEqual(f.paths, [PATHS.chat])
  assert.equal(f.dispatchedIntents.length, 1)
  assert.equal(f.store.requestIntent(f.account), undefined)
  assert.equal(new DockStore(f.directory).requestIntent(f.account), undefined)
  assert.equal(f.store.requestBarrier(f.account), undefined)
})

function queuedAnswer(t: TestContext, parts: string[], contentType = 'text/event-stream') {
  vi.useFakeTimers()
  let attempts = 0
  const f = fixture(t, () => {
    if (attempts++) return new Response(answer)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part))
        controller.close()
      },
    }), { headers: { 'content-type': contentType } })
  })
  // Reuse the same client so a local pause also fails the follow-up request.
  const client = f.service.createGenerationClient(f.account)
  const stream = () => client.streamWorkChat('test', { model, requestMode: 'chat' })
  const checkNext = async () => {
    const persisted = new DockStore(f.directory)
    assert.equal(persisted.requestIntent(f.account), undefined)
    assert.equal(persisted.requestBarrier(f.account), undefined)
    await vi.advanceTimersByTimeAsync(1000)
    assert.equal((await collect(stream())).at(-1)?.done, true)
    assert.deepEqual(f.paths, [PATHS.chat, PATHS.chat])
  }
  return { service: f.service, stream, checkNext }
}

test.for([
  { location: 'the same chunk', parts: [answer] },
  { location: 'the next queued chunk', parts: [answerText, answerEnd] },
])('a slow consumer can resume past idle with an unacknowledged final frame in $location', async ({ parts }, t) => {
  const f = queuedAnswer(t, parts)
  await f.service.dispatch('POST', '/work-timeouts', { firstResponseSeconds: 5, idleSeconds: 1, totalMinutes: 1 })
  const iterator = f.stream()
  assert.equal((await iterator.next()).value?.text, 'confirmed answer')
  await vi.advanceTimersByTimeAsync(1500)
  assert.deepEqual(await collect(iterator), [{ done: true }])
  await f.checkNext()
})

const ping = 'event: ping\ndata: ping\n\n'
test.for([
  { prefix: 'trace_id', parts: ['trace_id: abc\n' + answer] },
  { prefix: 'fragmented trace_id', parts: ['t', 'race_id: abc\n' + answer] },
  { prefix: 'ping in the same chunk', parts: [ping + answer] },
  { prefix: 'ping in a separate chunk', parts: [ping, answer] },
])('SSE labeled JSON accepts $prefix before the first work frame', async ({ parts }, t) => {
  const f = queuedAnswer(t, parts, 'application/json')
  const events = await collect(f.stream())
  assert.equal(events.map(event => event.text).join(''), 'confirmed answer')
  assert.deepEqual(events.at(-1), { done: true })
  await f.checkNext()
})

test('an ACK in SSE labeled JSON can stop a stalled turn without blocking the next generation', async t => {
  vi.useFakeTimers()
  let attempts = 0
  const f = fixture(t, path => {
    if (path === PATHS.breakStream) return Response.json({ code: 0 })
    if (attempts++) return new Response(answer)
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(accepted)) },
    }), { headers: { 'content-type': 'application/json' } })
  })
  await f.service.dispatch('POST', '/work-timeouts', { firstResponseSeconds: 1, idleSeconds: 2, totalMinutes: 1 })
  await Promise.all([
    assert.rejects(collect(f.stream()), { code: 'TIMEOUT', timeoutKind: 'first-response' }),
    vi.advanceTimersByTimeAsync(1000),
  ])
  assert.deepEqual(f.paths, [PATHS.chat, PATHS.breakStream])
  assert.equal(f.store.requestIntent(f.account), undefined)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  await vi.advanceTimersByTimeAsync(1000)
  assert.equal((await collect(f.stream())).at(-1)?.done, true)
})

test.for([65_536, 65_537])('a fragmented JSON business refusal respects the byte limit (%i bytes)', async (size, t) => {
  const body = JSON.stringify({ code: 710020202, msg: '示例' })
  const bytes = new TextEncoder().encode(' \n' + body + ' '.repeat(size - Buffer.byteLength(body) - 2))
  const f = fixture(t, () => new Response(new ReadableStream({
    start(controller) {
      for (const part of [bytes.slice(0, 2), bytes.slice(2, 3), bytes.slice(3)]) controller.enqueue(part)
      controller.close()
    },
  }), { headers: { 'content-type': 'application/problem+json; charset=utf-8' } }))
  const rejected = size === 65_536
  await assert.rejects(collect(f.stream()), rejected
    ? { code: 'INVALID_REQUEST', upstreamCode: 710020202 }
    : { code: 'INVALID_RESPONSE' })
  assert.deepEqual(f.paths, [PATHS.chat])
  assert.equal(f.store.requestBarrier(f.account)?.code, rejected ? undefined : 'GENERATION_UNCONFIRMED')
  assert.equal(!!f.store.requestIntent(f.account), !rejected)
})

test.for([
  { status: 403, code: 'AUTH', wait: 0 },
  { status: 429, code: 'RATE_LIMITED', wait: 0 },
  { status: 429, code: 'RATE_LIMITED', wait: 59_500 },
])('HTTP $status before the deadline settles a rejected generation even with a stalled body (headers at $wait ms)', async ({ status, code, wait }, t) => {
  vi.useFakeTimers()
  let cancelled = false
  const f = fixture(t, async () => {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait))
    return new Response(new ReadableStream({ cancel() { cancelled = true } }), {
      status, headers: { 'content-type': 'application/json' },
    })
  })
  await f.service.dispatch('POST', '/work-timeouts', { firstResponseSeconds: wait ? 60 : 1, idleSeconds: 1, totalMinutes: 1 })
  const elapsed = Math.min(2000, 60_000 - wait)
  await Promise.all([
    assert.rejects(collect(f.stream()), { code, status }),
    vi.advanceTimersByTimeAsync(wait + elapsed),
  ])
  assert.equal(cancelled, true)
  assert.deepEqual(f.paths, [PATHS.chat])
  const persisted = new DockStore(f.directory)
  assert.equal(persisted.requestIntent(f.account), undefined)
  assert.equal(persisted.requestBarrier(f.account), undefined)
  if (status === 429) assert.throws(() => getAccountScheduler(f.account.id).assertAvailable(), { retryAfterMs: 10_000 - elapsed })
})

test('caller cancellation after HTTP rejection stops the body read without leaving an unconfirmed generation', async t => {
  vi.useFakeTimers()
  const caller = new AbortController()
  let cancelled = false
  const f = fixture(t, () => new Response(new ReadableStream({ cancel() { cancelled = true } }), {
    status: 403, headers: { 'content-type': 'application/json' },
  }))
  const client = f.service.createGenerationClient(f.account)
  const pending = assert.rejects(collect(client.streamWorkChat('test', { model, requestMode: 'chat', signal: caller.signal })), { name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(0)
  caller.abort()
  await pending
  assert.equal(cancelled, true)
  assert.equal(f.store.requestIntent(f.account), undefined)
  assert.equal(f.store.requestBarrier(f.account), undefined)
})

test('the next generation uses the saved idle limit and an acknowledged timeout confirms the stop', async t => {
  vi.useFakeTimers()
  const partial = accepted + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'partial' } } })
  const f = fixture(t, path => path === PATHS.chat
    ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(partial)) } }))
    : Response.json({ code: 0 }))
  // The Harness adapter caches its client across multiple generations.
  const client = f.service.createGenerationClient(f.account)
  await f.service.dispatch('POST', '/work-timeouts', { firstResponseSeconds: 10, idleSeconds: 2, totalMinutes: 1 })
  const iterator = client.streamWorkChat('first', { model, requestMode: 'chat' })
  await iterator.next()
  assert.equal((await iterator.next()).value?.text, 'partial')
  await f.service.dispatch('POST', '/work-timeouts', { firstResponseSeconds: 10, idleSeconds: 20, totalMinutes: 1 })
  const expired = assert.rejects(iterator.next(), { code: 'TIMEOUT', phase: 'response', timeoutKind: 'idle', limitMs: 2000 })
  await vi.advanceTimersByTimeAsync(1999)
  assert.deepEqual(f.paths, [PATHS.chat])
  await vi.advanceTimersByTimeAsync(1)
  assert.deepEqual(f.paths, [PATHS.chat, PATHS.breakStream])
  await expired
  await vi.advanceTimersByTimeAsync(1000)
  const next = client.streamWorkChat('second', { model, requestMode: 'chat' })
  await next.next()
  assert.equal((await next.next()).value?.text, 'partial')
  const secondTimeout = assert.rejects(next.next(), { code: 'TIMEOUT', timeoutKind: 'idle', limitMs: 20_000 })
  await vi.advanceTimersByTimeAsync(19_999)
  assert.deepEqual(f.paths, [PATHS.chat, PATHS.breakStream, PATHS.chat])
  await vi.advanceTimersByTimeAsync(1)
  await secondTimeout
  assert.deepEqual(f.paths, [PATHS.chat, PATHS.breakStream, PATHS.chat, PATHS.breakStream])
  assert.equal(new DockStore(f.directory).requestIntent(f.account), undefined)
  assert.equal(f.store.requestBarrier(f.account), undefined)
})

test('a transport disconnect before the first byte retains the intent and blocks a new process', async t => {
  const f = fixture(t, () => { throw new Error('offline private transport disconnect') })
  await assert.rejects(collect(f.stream()), { code: 'TRANSPORT' })
  const persisted = new DockStore(f.directory)
  assert.equal(persisted.requestIntent(f.account)?.operationId, f.dispatchedIntents[0])
  assert.equal(persisted.requestBarrier(f.account)?.code, 'GENERATION_UNCONFIRMED')
  const raw = JSON.parse(readFileSync(f.store.file, 'utf8'))
  assert.deepEqual(Object.keys(raw.requestIntents), [requestBarrierKey(f.account)])
  assert.doesNotMatch(JSON.stringify(raw.requestIntents), /private|prompt|cookie/)
  await f.service.dispose()
  assert.deepEqual(childBarrier(f.directory, f.account.id), { blocked: true, code: 'GENERATION_UNCONFIRMED' })
})

test('a real persistence failure before dispatch never reaches the upstream', async t => {
  const f = fixture(t, () => { throw new Error('must not reach the upstream') })
  renameSync(f.directory, `${f.directory}.offline`)
  writeFileSync(f.directory, 'offline disk unavailable')
  try {
    await assert.rejects(collect(f.stream()))
    assert.deepEqual(f.paths, [])
    assert.equal(f.store.requestIntent(f.account), undefined)
    assert.equal(f.store.requestBarrier(f.account), undefined)
  } finally {
    rmSync(f.directory, { force: true })
    renameSync(`${f.directory}.offline`, f.directory)
  }
  assert.equal(new DockStore(f.directory).requestIntent(f.account), undefined)
})

test.for([true, false])('an ACKed cancellation settles its intent only after stop confirmation: %s', async (confirmed, t) => {
  const stopEntered = deferred(), finishStop = deferred()
  const f = fixture(t, async path => {
    if (path === PATHS.chat) return acceptedResponse()
    stopEntered.resolve()
    await finishStop.promise
    return Response.json({ code: confirmed ? 0 : 1 })
  })
  const iterator = f.stream()
  assert.equal((await iterator.next()).value?.conversationId, 'intent-conversation')
  const cancelling = iterator.return(undefined)
  await stopEntered.promise
  assert.equal(new DockStore(f.directory).requestIntent(f.account)?.operationId, f.dispatchedIntents[0], 'pending stop confirmation must retain the durable intent')
  finishStop.resolve()
  await cancelling
  assert.deepEqual(f.paths, [PATHS.chat, PATHS.breakStream])
  const persisted = new DockStore(f.directory)
  if (confirmed) {
    assert.equal(persisted.requestIntent(f.account), undefined)
    assert.equal(persisted.requestBarrier(f.account), undefined)
    getAccountScheduler(f.account.id).assertAvailable()
  } else {
    assert.equal(persisted.requestIntent(f.account)?.operationId, f.dispatchedIntents[0])
    assert.equal(persisted.requestBarrier(f.account)?.code, 'GENERATION_UNCONFIRMED')
    assert.throws(() => getAccountScheduler(f.account.id).assertAvailable(), { code: 'GENERATION_UNCONFIRMED' })
  }
})

test('stale cleanup cannot replace the new intent owned by a verified login', async t => {
  vi.useFakeTimers()
  // Keep the optional login quota probe from consuming the request slots needed
  // to start the new generation before the old stop request's independent deadline.
  const quota = vi.spyOn(DoubaoClient.prototype, 'getQuota').mockRejectedValue(new Error('offline optional quota probe unavailable'))
  t.onTestFinished(() => quota.mockRestore())
  const oldStopEntered = deferred(), finishOldStop = deferred()
  let stops = 0
  const f = fixture(t, async path => {
    if (path === PATHS.chat) return acceptedResponse()
    if (++stops === 1) {
      oldStopEntered.resolve()
      await finishOldStop.promise
      return Response.json({ code: 1 })
    }
    return Response.json({ code: 0 })
  })
  const old = f.stream()
  await old.next()
  await f.login()
  await oldStopEntered.promise
  assert.equal(f.store.requestIntent(f.account), undefined)
  const current = f.stream(), currentStarted = current.next()
  await vi.advanceTimersByTimeAsync(2500)
  assert.equal((await currentStarted).value?.conversationId, 'intent-conversation')
  const currentIntent = new DockStore(f.directory).requestIntent(f.account)!
  assert.ok(currentIntent)
  assert.notEqual(currentIntent.operationId, f.dispatchedIntents[0])
  finishOldStop.resolve()
  await old.return(undefined)
  assert.deepEqual(new DockStore(f.directory).requestIntent(f.account), currentIntent)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  getAccountScheduler(f.account.id).assertAvailable()
  await current.return(undefined)
  assert.equal(new DockStore(f.directory).requestIntent(f.account), undefined)
})
