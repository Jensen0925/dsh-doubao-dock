import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { DoubaoClient, WorkTimeoutError } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import { resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { DockService, publicError } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { BrowserLoginManager, BrowserLoginOptions } from '../src/auth.js'
import type { ModelConfig } from '../src/types.js'

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const model: ModelConfig = { id: 'harness', modelItemKey: 'harness', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const frame = (event: string, data: unknown) => new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
const failure = (chunks: HostChunk[]) => chunks.at(-1)?.type === 'finish' ? (chunks.at(-1) as Extract<HostChunk, { type: 'finish' }>).reason.failure?.code : undefined
const collect = async (stream: AsyncIterable<HostChunk>) => { const chunks: HostChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }

function fixture(t: TestContext) {
  vi.useFakeTimers()
  const directory = mkdtempSync(join(tmpdir(), 'doubao-generation-lifecycle-')), store = new DockStore(directory)
  const session = { cookie: 'sessionid=offline-generation-old', userAgent: 'Offline generation browser', query: { aid: 'offline-aid', device_id: 'offline-device' }, capturedAt: '2026-12-04T00:00:00Z' }
  const saved = store.saveSession(session, { userId: 'generation-user' }, 'Offline', 'manual')
  store.mutate(d => { d.models = [model] })
  const jobs = new Map<string, { started: ReturnType<typeof deferred>; cleaning: ReturnType<typeof deferred>; cleanup: ReturnType<typeof deferred>; controller?: ReadableStreamDefaultController<Uint8Array> }>()
  const requests: Array<{ name: string; cookie: string }> = []
  const runs: Promise<unknown>[] = []
  let persist!: BrowserLoginOptions['onSession']
  const createClient = (account: ReturnType<DockStore['account']> & {}) => {
    const client = new DoubaoClient({ session: account.session, accountId: account.id, requestForTests: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, PATHS.chat, 'generation fixtures must never use another upstream endpoint')
      const body = JSON.parse(String(init?.body))
      const name = body.option.model_config.model_item_key === model.modelItemKey
        ? /\[user\] ([^\n]+)/u.exec(body.messages[0].content_block[0].content.text_block.text)?.[1] ?? ''
        : body.option.model_config.model_item_key
      const job = jobs.get(name)
      assert.ok(job, `unexpected offline generation: ${name}`)
      requests.push({ name, cookie: new Headers(init?.headers).get('cookie')! })
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          job.controller = controller
          job.started.resolve()
        },
        async cancel() { job.cleaning.resolve(); await job.cleanup.promise },
      }))
    } })
    // Login follow-up checks remain local; generation still uses the real SSE transport.
    client.getIdentity = async () => ({ userId: 'generation-user' })
    client.getQuota = async () => ({ available: 99, windows: [], updatedAt: new Date().toISOString() })
    client.listModels = async () => store.snapshot().models
    return client
  }
  const service = new DockService({ store, createClient,
    createLogin: options => {
      persist = options.onSession
      return { status: () => ({ state: 'idle', message: 'offline' }), cancel: async () => ({ state: 'cancelled', message: 'offline' }) } as BrowserLoginManager
    },
    checkinStatusBrowser: async () => ({ status: 'pending' }),
  })
  const adapter = createDoubaoAdapter({ getAccount: service.getAccount, getModels: service.getModels, isAccountCurrent: service.isAccountCurrent, createClient })
  const job = (name: string, holdCleanup = false) => {
    const value = { started: deferred(), cleaning: deferred(), cleanup: deferred() }
    if (!holdCleanup) value.cleanup.resolve()
    jobs.set(name, value)
    return value
  }
  const finish = (name: string, error = false) => {
    const job = jobs.get(name)!
    if (!job.controller) return
    if (error) job.controller.enqueue(frame('STREAM_ERROR', { error_code: 999999 }))
    else {
      job.controller.enqueue(frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'offline reply' } } }))
      job.controller.enqueue(frame('SSE_REPLY_END', { end_type: 3 }))
    }
  }
  const harness = (name: string, signal?: AbortSignal) => {
    const run = collect(adapter.stream({ model: model.id, sessionId: `session-${name}`, messages: [{ role: 'user', content: name }], signal }))
    runs.push(run)
    void run.catch(() => {})
    return run
  }
  const testModel = (name: string) => {
    store.mutate(d => { d.models.push({ ...model, id: name, modelItemKey: name }) })
    const run = service.dispatch('POST', '/models/test', { id: name })
    runs.push(run)
    void run.catch(() => {})
    return run
  }
  t.onTestFinished(async () => {
    for (const [name, value] of jobs) { value.cleanup.resolve(); try { finish(name) } catch { /* closed reader */ } }
    await vi.runOnlyPendingTimersAsync()
    for (const [name] of jobs) { try { finish(name) } catch { /* closed reader */ } }
    await Promise.allSettled(runs)
    await service.dispose()
    resetAccountScheduler(saved.id)
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
  })
  return { store, service, saved, session, job, finish, harness, testModel, requests,
    persist: () => persist({ ...session, cookie: 'sessionid=offline-generation-renewed', capturedAt: '2026-12-04T01:00:00Z' }, { userId: 'generation-user' }),
  }
}

test.each(['first-response', 'idle'] as const)('native workspace initialization resumes the %s deadline based on model output', async kind => {
  vi.useFakeTimers()
  const uploading = deferred(), release = deferred(), initialized = deferred()
  let writer!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false, ackCount = 0
  const client = new DoubaoClient({
    session: { cookie: 'sessionid=offline', userAgent: 'Offline', query: { aid: 'test', device_id: 'test' }, capturedAt: '2026-12-14' },
    workTimeouts: { firstResponseSeconds: 5, idleSeconds: 2, totalMinutes: 1 },
    requestForTests: async url => {
      const path = new URL(String(url)).pathname
      if (path === PATHS.chat) return new Response(new ReadableStream<Uint8Array>({
        start(controller) { writer = controller },
        cancel() { cancelled = true },
      }))
      if (path === PATHS.ack) {
        const init = { id: 'init_agent_workspace', input: { operations: [{ type: 'ensure_dir', path: '.sessions' }] } }
        const body = ackCount++ === 0 ? { cmd_call: init } : { agent_finished: {} }
        if (ackCount === 2) initialized.resolve()
        return Response.json({ code: 0, data: { msgs: [{ body }] } })
      }
      if (path === PATHS.upload) { uploading.resolve(); await release.promise }
      else assert.equal(path, PATHS.complete)
      return Response.json({ code: 0 })
    },
  })
  const result = (async () => {
    for await (const event of client.streamWorkChat('test', { model, requestMode: 'task' })) assert.equal(event.text, 'partial')
  })().catch((error: unknown) => error)
  try {
    await uploading.promise
    if (kind === 'idle') writer.enqueue(frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'partial' } } }))
    await vi.advanceTimersByTimeAsync(6000)
    assert.equal(cancelled, false, 'the active command is governed only by the total deadline')
    release.resolve()
    await initialized.promise
    await vi.advanceTimersByTimeAsync(kind === 'idle' ? 1999 : 4999)
    assert.equal(cancelled, false, 'workspace metadata alone does not start the idle deadline')
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(cancelled, true)
    const error = await result
    assert.ok(error instanceof WorkTimeoutError)
    assert.equal(error.timeoutKind, kind)
    assert.equal(error.diagnostics.nativeCommands, 1)
  } finally {
    release.resolve()
    await vi.runAllTimersAsync()
    await result
    vi.useRealTimers()
  }
})

test('Harness and multiple settings model tests share FIFO generation admission through complete SSE cleanup', async t => {
  const f = fixture(t), active = f.job('active', true), firstTest = f.job('test-one', true), secondTest = f.job('test-two')
  const harness = f.harness('active')
  await active.started.promise
  const one = f.testModel('test-one'), two = f.testModel('test-two')
  await vi.advanceTimersByTimeAsync(3000)
  assert.deepEqual(f.requests.map(row => row.name), ['active'])
  f.finish('active')
  await active.cleaning.promise
  assert.deepEqual(f.requests.map(row => row.name), ['active'])
  active.cleanup.resolve()
  await firstTest.started.promise
  assert.equal(failure(await harness), undefined)
  assert.deepEqual(f.requests.map(row => row.name), ['active', 'test-one'])
  f.finish('test-one')
  await firstTest.cleaning.promise
  await vi.advanceTimersByTimeAsync(2000)
  assert.deepEqual(f.requests.map(row => row.name), ['active', 'test-one'])
  firstTest.cleanup.resolve()
  await secondTest.started.promise
  f.finish('test-two')
  assert.equal((await one).ok, true)
  assert.equal((await two).ok, true)
})

test('a final SSE frame releases the account after at most three seconds of stalled reader cleanup', async t => {
  const f = fixture(t), active = f.job('active', true)
  f.job('next')
  const run = f.harness('active')
  await active.started.promise
  const next = f.testModel('next')
  f.finish('active')
  await active.cleaning.promise
  await vi.advanceTimersByTimeAsync(2999)
  assert.deepEqual(f.requests.map(row => row.name), ['active'])
  await vi.advanceTimersByTimeAsync(1)
  assert.deepEqual(f.requests.map(row => row.name), ['active', 'next'])
  assert.deepEqual((await run).at(-1), { type: 'finish', reason: { kind: 'stop' } })
  f.finish('next')
  assert.equal((await next).ok, true)
})

test('a timed-out generation with stalled reader cleanup keeps unconfirmed work blocked after three seconds', async t => {
  const f = fixture(t), active = f.job('unconfirmed', true)
  f.job('queued')
  let settled = false
  const run = f.harness('unconfirmed').then(chunks => { settled = true; return chunks })
  await active.started.promise
  const queued = assert.rejects(f.testModel('queued'), { code: 'GENERATION_UNCONFIRMED' })
  await vi.advanceTimersByTimeAsync(180_000)
  await active.cleaning.promise
  await vi.advanceTimersByTimeAsync(2999)
  assert.equal(settled, false)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(settled, true)
  assert.equal(failure(await run), 'TIMEOUT')
  await queued
  active.cleanup.resolve()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(failure(await f.harness('queued')), 'GENERATION_UNCONFIRMED')
  assert.deepEqual(f.requests.map(row => row.name), ['unconfirmed'])
})

test('a rejected model test releases its lease, while cancellation without an ACK pauses queued generations after cleanup', async t => {
  const f = fixture(t), active = f.job('failing-test'), next = f.job('cancellable', true), last = f.job('last-test')
  const failed = assert.rejects(f.testModel('failing-test'), { code: 'UPSTREAM_ERROR' })
  await active.started.promise
  const controller = new AbortController(), harness = f.harness('cancellable', controller.signal), test = assert.rejects(f.testModel('last-test'), { code: 'GENERATION_UNCONFIRMED' })
  f.finish('failing-test', true)
  await failed
  await vi.advanceTimersByTimeAsync(1000)
  await next.started.promise
  controller.abort()
  await vi.advanceTimersByTimeAsync(2000)
  assert.deepEqual(f.requests.map(row => row.name), ['failing-test', 'cancellable'])
  next.cleanup.resolve()
  assert.equal(failure(await harness), 'ABORTED')
  await test
  assert.deepEqual(f.requests.map(row => row.name), ['failing-test', 'cancellable'], 'an unconfirmed old request must not silently admit the next billable request')
})

for (const action of ['remove', 'login'] as const) test(`${action} invalidates old Harness and settings waiters without sending the saved old cookie`, async t => {
  const f = fixture(t), active = f.job('active', true)
  f.job('old-waiting'); f.job('old-test')
  const harness = f.harness('active')
  await active.started.promise
  const waiting = f.harness('old-waiting'), test = assert.rejects(f.testModel('old-test'), error => {
    assert.deepEqual(publicError(error), { status: 409, error: '账号已移除或会话已更新，请重新发起请求。', code: 'ACCOUNT_CHANGED' })
    return true
  })
  if (action === 'remove') await f.service.dispatch('POST', '/accounts/remove', { id: f.saved.id })
  else await f.persist()
  assert.equal(failure(await waiting), 'ACCOUNT_CHANGED')
  await test
  assert.deepEqual(f.requests.map(row => row.name), ['active'])
  await active.cleaning.promise
  active.cleanup.resolve()
  assert.equal(failure(await harness), 'ACCOUNT_CHANGED')
  await vi.advanceTimersByTimeAsync(2000)
  assert.deepEqual(f.requests.map(row => row.name), ['active'])
  if (action === 'login') {
    const fresh = f.job('fresh'), next = f.harness('fresh')
    await fresh.started.promise
    assert.equal(f.requests.at(-1)?.cookie, 'sessionid=offline-generation-renewed')
    f.finish('fresh')
    assert.equal(failure(await next), undefined)
  }
})
