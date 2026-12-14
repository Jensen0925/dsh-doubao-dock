import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { DockService, ROUTE_PREFIX } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { handleHttp } from '../src/http.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-management-boundaries', userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' }
const model: ModelConfig = { id: 'offline-management', modelItemKey: '9', name: 'Offline model', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(testModel: (model: ModelConfig, signal?: AbortSignal) => Promise<{ latencyMs: number }>) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-management-boundaries-'))
  const store = new DockStore(directory)
  const account = store.saveSession(session, { userId: 'offline-management-user' }, 'Offline', 'manual')
  store.mutate(state => { state.models = [model] })
  const service = new DockService({ store, createClient: () => ({ testModel }) as unknown as DoubaoClient })
  return { directory, store, account, service, async close() { await service.dispose(); rmSync(directory, { recursive: true, force: true }) } }
}

async function httpFixture(service: DockService, ownerSignal?: AbortSignal) {
  const entered = deferred(), completed = deferred()
  const dispatch = service.dispatch.bind(service)
  service.dispatch = (...args: Parameters<DockService['dispatch']>) => {
    const result = dispatch(...args)
    if (args[1] === '/models/test') entered.resolve()
    return result
  }
  const server = createServer((req, res) => { void handleHttp(service, req, res, ownerSignal).finally(completed.resolve) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    entered: entered.promise,
    completed: completed.promise,
    url: `http://127.0.0.1:${address.port}${ROUTE_PREFIX}`,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) },
  }
}

const post = (url: string, body: unknown, signal?: AbortSignal) => fetch(url, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
})

test('closing an HTTP model test removes its queued generation before a paid request starts', async () => {
  let calls = 0
  const f = fixture(async () => { calls++; return { latencyMs: 1 } })
  const http = await httpFixture(f.service)
  const lease = acquireAccountGeneration(f.account.id), release = typeof lease === 'function' ? lease : await lease
  const controller = new AbortController()
  try {
    const pending = post(http.url + '/models/test', { id: model.id }, controller.signal)
    const rejected = assert.rejects(pending, { name: 'AbortError' })
    await http.entered
    assert.equal(calls, 0)
    controller.abort()
    await rejected
    await http.completed
    release()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls, 0, 'releasing the queue after disconnect cannot start the cancelled model test')
    assert.equal(f.store.snapshot('activities').activities.some(activity => activity.action === 'models.test' && activity.status === 'success'), false)
  } finally { controller.abort(); release(); await http.close(); await f.close() }
})

test('owner revocation cancels a queued HTTP model test while leaving its connection open for the failure', async () => {
  let calls = 0
  const f = fixture(async () => { calls++; return { latencyMs: 1 } })
  const owner = new AbortController(), http = await httpFixture(f.service, owner.signal)
  const lease = acquireAccountGeneration(f.account.id), release = typeof lease === 'function' ? lease : await lease
  try {
    const pending = post(http.url + '/models/test', { id: model.id })
    await http.entered
    owner.abort(new DOMException('Owner disconnected', 'AbortError'))
    const response = await pending
    assert.ok(response.status >= 400)
    assert.equal((await response.json() as { ok: boolean }).ok, false)
    await http.completed
    release()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls, 0)
  } finally { owner.abort(); release(); await http.close(); await f.close() }
})

test('HTTP cancellation reaches an already running model test and cannot record a successful result', async () => {
  const started = deferred()
  let receivedSignal: AbortSignal | undefined
  const f = fixture(async (_model, signal) => {
    assert.ok(signal, 'the running client must receive the caller lifecycle')
    receivedSignal = signal
    started.resolve()
    return new Promise((_resolve, reject) => {
      const abort = () => reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'))
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
    })
  })
  const http = await httpFixture(f.service), controller = new AbortController()
  try {
    const pending = post(http.url + '/models/test', { id: model.id }, controller.signal)
    const rejected = assert.rejects(pending, { name: 'AbortError' })
    await started.promise
    controller.abort()
    await rejected
    await http.completed
    assert.equal(receivedSignal?.aborted, true)
    assert.equal(f.store.snapshot('activities').activities.some(activity => activity.action === 'models.test' && activity.status === 'success'), false)
  } finally { controller.abort(); await http.close(); await f.close() }
})

test('disposing the service aborts a model test waiting behind another generation', async () => {
  let calls = 0
  const f = fixture(async () => { calls++; return { latencyMs: 1 } })
  const lease = acquireAccountGeneration(f.account.id), release = typeof lease === 'function' ? lease : await lease
  try {
    const pending = f.service.dispatch('POST', '/models/test', { id: model.id })
    const rejected = assert.rejects(pending)
    await f.service.dispose()
    await rejected
    release()
    assert.equal(calls, 0)
  } finally { release(); await f.close() }
})

test('model configuration compares revisions across views and preserves that revision after restart', async () => {
  const f = fixture(async () => ({ latencyMs: 1 }))
  let restarted: DockService | undefined
  try {
    const firstView = f.service.state(), secondView = f.service.state()
    assert.ok(Number.isSafeInteger(firstView.modelRevision) && firstView.modelRevision >= 0)
    const baseline = firstView.modelRevision
    const first = await f.service.dispatch('POST', '/models/save', { expectedRevision: baseline, models: firstView.models.map(row => ({ ...row, enabled: false })) })
    assert.equal(first.modelRevision, baseline + 1)
    await assert.rejects(f.service.dispatch('POST', '/models/save', { expectedRevision: secondView.modelRevision, models: secondView.models.map(row => ({ ...row, maxTokens: 4096 })) }), { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
    await assert.rejects(f.service.dispatch('POST', '/models/save', { models: secondView.models }), { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
    assert.equal(f.service.getModels()[0].enabled, false)
    assert.equal(f.service.getModels()[0].maxTokens, model.maxTokens)
    await f.service.dispose()
    restarted = new DockService({ store: new DockStore(f.directory) })
    assert.equal(restarted.state().modelRevision, baseline + 1)
    const latest = restarted.state()
    const changed = latest.models.map(row => ({ ...row, maxTokens: 4096 }))
    const saved = await restarted.dispatch('POST', '/models/save', { expectedRevision: latest.modelRevision, models: changed })
    assert.equal(saved.modelRevision, baseline + 2)
    const same = await restarted.dispatch('POST', '/models/save', { expectedRevision: saved.modelRevision, models: changed })
    assert.equal(same.modelRevision, baseline + 2, 'saving equal model content must not manufacture a new revision')
    restarted.store.mutate(state => { state.quota[f.account.id] = { available: 1, windows: [], updatedAt: new Date().toISOString() } })
    assert.equal(restarted.state().modelRevision, baseline + 2, 'unrelated state writes cannot conflict with a model draft')
  } finally { await restarted?.dispose(); await f.close() }
})

test('large valid catalogs remain editable over HTTP without raising unrelated route limits', async () => {
  const f = fixture(async () => ({ latencyMs: 1 }))
  const http = await httpFixture(f.service)
  try {
    const reasoningLevels = Array.from({ length: 15 }, (_, level) => ({ id: String(level), name: '推理档位' + level, level }))
    const models = Array.from({ length: 200 }, (_, i) => ({ ...model, id: 'model-' + i, modelItemKey: String(i), reasoning: true, reasoningLevels }))
    const payload = { expectedRevision: f.service.state().modelRevision, models }
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 128 * 1024)
    assert.equal((await post(http.url + '/models/save', payload)).status, 200)
    assert.equal(new DockStore(f.directory).snapshot().modelProfiles?.[f.account.id]?.length, models.length)
    assert.equal((await post(http.url + '/activities/clear', payload)).status, 413)
  } finally { await http.close(); await f.close() }
})

test('invalid media types and malformed UTF-8 cannot silently change an account name', async () => {
  const f = fixture(async () => ({ latencyMs: 1 }))
  const http = await httpFixture(f.service)
  try {
    const save = (type: string, body: string | Uint8Array<ArrayBuffer>) => fetch(http.url + '/accounts/save', {
      method: 'POST', headers: { 'content-type': type }, body,
    })
    const body = JSON.stringify({ id: f.account.id, label: 'valid' })
    assert.equal((await save('application/jsonp', body)).status, 415)
    const malformed = new TextEncoder().encode(body)
    malformed[body.indexOf('valid')] = 0xff
    assert.equal((await save('application/json', malformed)).status, 400)
    assert.equal(f.store.account()?.label, 'Offline')
    assert.equal((await save('Application/JSON; charset=UTF-8', body)).status, 200)
    assert.equal(f.store.account()?.label, 'valid')
  } finally { await http.close(); await f.close() }
})
