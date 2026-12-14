import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { DockService, type ServiceOptions } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'

const session = { cookie: 'sessionid=audit-fixture', userAgent: 'Offline Browser', query: { aid: 'fixture', device_id: 'original-device' }, capturedAt: '2026-12-04T00:00:00.000Z' }
const model = { id: 'audit-model', name: '测试模型', modelItemKey: 'audit-model', mode: 'work' as const, source: 'remote' as const, enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' as const }
function fixture(t: TestContext, client: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-audit-')), store = new DockStore(directory)
  const { id } = store.saveSession(session, { userId: 'audit-user', nickname: '原昵称' }, '离线账号', 'browser')
  const options: ServiceOptions = { store, accountSwitchSupported: true, createClient: () => client as unknown as DoubaoClient }
  const service = new DockService(options)
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { store, service, id }
}

test('public account responses cannot mutate persisted identities or nested quota data', t => {
  const { store, service, id } = fixture(t)
  store.mutate(state => {
    state.health[id] = { state: 'available', checkedAt: new Date().toISOString() }
    state.quota[id] = { windows: [{ name: '原套餐', remaining: 20 }], updatedAt: new Date().toISOString() }
  })
  const before = store.snapshot(), disk = readFileSync(store.file, 'utf8')
  for (const accounts of [store.publicAccounts(), service.state().accounts]) {
    accounts[0].identity!.nickname = '被外部修改'
    accounts[0].health!.state = 'credentials'
    accounts[0].quota!.windows[0].remaining = 0
  }
  assert.deepEqual(store.snapshot(), before)
  assert.equal(readFileSync(store.file, 'utf8'), disk)
})

test('selective snapshots include only requested fields and retain deep isolation', t => {
  const { store } = fixture(t)
  store.mutate(state => { state.models = [model] })
  const snapshot = store.snapshot('models', 'autoCheckin')
  assert.deepEqual(Object.keys(snapshot).sort(), ['autoCheckin', 'models'])
  snapshot.models[0].name = '外部变更'
  assert.equal(store.snapshot('models').models[0].name, model.name)
})

test('model discovery rejects a late catalog when request identity changes with the same cookie and capture time', async t => {
  let finish!: (models: typeof model[]) => void
  const { store, service } = fixture(t, { listModels: () => new Promise(resolve => { finish = resolve }) })
  const pending = service.dispatch('POST', '/models/discover')
  const rejected = assert.rejects(pending, (error: { code?: string }) => error.code === 'ACCOUNT_CHANGED')
  store.saveSession({ ...session, query: { ...session.query, device_id: 'renewed-device' } }, { userId: 'audit-user' }, undefined, 'browser')
  finish([model])
  await rejected
  assert.deepEqual(store.snapshot().models, [])
})

test('quota cache timestamps in the future trigger a fresh upstream query', async t => {
  let requests = 0
  const { store, service, id } = fixture(t, { getQuota: async () => { requests++; return { available: 42, windows: [], updatedAt: new Date().toISOString() } } })
  store.mutate(state => { state.quota[id] = { available: 999, windows: [], updatedAt: new Date(Date.now() + 86400000).toISOString() } })
  const response = await service.dispatch('GET', '/quota')
  assert.equal(requests, 1)
  assert.equal((response.quota as { available: number }).available, 42)
})

test('disposed services reject later settings writes before touching disk or creating clients', async t => {
  const { store, service, id } = fixture(t)
  await service.dispose()
  const before = readFileSync(store.file, 'utf8')
  for (const [path, body] of [
    ['/accounts/save', { id, label: '停用后的改名' }],
    ['/accounts/activate', { id }],
    ['/accounts/remove', { id }],
    ['/models/save', { models: [model] }],
    ['/activities/clear', {}],
  ] as const) await assert.rejects(service.dispatch('POST', path, body), (error: { code?: string }) => error.code === 'DISPOSED')
  assert.equal(readFileSync(store.file, 'utf8'), before)
})

test('disposing during a quota batch prevents the remaining accounts from starting upstream reads', async t => {
  let requests = 0, release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { store, service } = fixture(t, { getQuota: async () => { requests++; await gate; return { windows: [], updatedAt: new Date().toISOString() } } })
  for (let index = 1; index < 6; index++) store.saveSession(session, { userId: `audit-user-${index}` }, '离线账号', 'manual')
  const pending = service.dispatch('POST', '/quotas/refresh')
  const rejected = assert.rejects(pending, (error: { code?: string }) => error.code === 'DISPOSED')
  assert.equal(requests, 4)
  await service.dispose()
  release()
  await rejected
  assert.equal(requests, 4)
  assert.deepEqual(store.snapshot('quota').quota, {})
})

test('a full 200-model catalog keeps its generated image entry through restart and editing', async t => {
  const rows = Array.from({ length: 200 }, (_, index) => ({ ...model, id: String(index), modelItemKey: String(index) }))
  const { store, service } = fixture(t, { listModels: async () => rows })
  await service.dispatch('POST', '/models/discover')
  const catalog = service.getModels()
  assert.equal(catalog.length, 201)
  assert.equal(catalog.at(-1)?.id, 'image-gen')
  assert.deepEqual(new DockStore(store.directory).snapshot().models, catalog)
  await service.dispatch('POST', '/models/save', { models: catalog, expectedRevision: service.state().modelRevision })
  rows.push(model)
  await assert.rejects(service.dispatch('POST', '/models/discover'), { code: 'INVALID_INPUT' })
  assert.deepEqual(service.getModels(), catalog)
})

test('a reserved-only discovery result cannot replace a working catalog or become its own carrier', async t => {
  const { service, store } = fixture(t, { listModels: async () => [{ ...model, id: 'image-gen' }] })
  store.mutate(state => { state.models = [model] })
  await assert.rejects(service.dispatch('POST', '/models/discover'), { code: 'EMPTY_CATALOG' })
  assert.deepEqual(service.getModels(), [model])
})

test.for(['discover', 'save'] as const)('a late model discovery cannot replace a newer %s', async (action, t) => {
  let finish!: (rows: typeof model[]) => void
  let calls = 0
  const { store, service } = fixture(t, { listModels: () => ++calls === 1 ? new Promise(resolve => { finish = resolve }) : [model] })
  const pending = service.dispatch('POST', '/models/discover')
  if (action === 'discover') await service.dispatch('POST', '/models/discover')
  else await service.dispatch('POST', '/models/save', { expectedRevision: service.state().modelRevision, models: [model] })
  const before = store.snapshot('models', 'modelProfiles', 'modelRevision')
  finish([{ ...model, id: 'obsolete', modelItemKey: 'obsolete' }])
  await assert.rejects(pending, { code: 'MODEL_CONFIG_CONFLICT' })
  assert.deepEqual(store.snapshot('models', 'modelProfiles', 'modelRevision'), before)
})

const balance = (available: number) => ({ available, updatedAt: new Date().toISOString(), windows: [] })

test('a late passive quota read returns the newer manual balance without overwriting it', async t => {
  let finish!: (value: ReturnType<typeof balance>) => void
  let calls = 0
  const { service, store, id } = fixture(t, { getQuota: () => ++calls === 1 ? new Promise(resolve => { finish = resolve }) : balance(20) })
  const pending = service.dispatch('GET', '/quota')
  const refreshed = await service.dispatch('POST', '/quota/refresh')
  finish(balance(10))
  assert.deepEqual((await pending).quota, refreshed.quota)
  assert.equal(new DockStore(store.directory).snapshot().quota[id].available, 20)
})

test('a newer failed quota request does not discard the last successful in-flight balance', async t => {
  let finish!: (value: ReturnType<typeof balance>) => void
  let calls = 0
  const { service, store, id } = fixture(t, { getQuota: async () => {
    if (++calls === 1) return new Promise(resolve => { finish = resolve })
    throw new Error('offline')
  } })
  const pending = service.dispatch('GET', '/quota')
  await assert.rejects(service.dispatch('POST', '/quota/refresh'), /offline/)
  finish(balance(10))
  await pending
  assert.equal(store.snapshot().quota[id].available, 10)
})

test.for(['/quota', '/quota/refresh', '/quotas/refresh', '/models/discover'])('cancellation prevents late %s replies from being committed', async (path, t) => {
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  let forwarded: AbortSignal | undefined
  const { store, service } = fixture(t, {
    listModels: async ({ signal }: { signal?: AbortSignal }) => { forwarded = signal; await gate; return [model] },
    getQuota: async ({ signal }: { signal?: AbortSignal }) => { forwarded = signal; await gate; return balance(20) },
  })
  const controller = new AbortController()
  const pending = service.dispatch(path === '/quota' ? 'GET' : 'POST', path, {}, { signal: controller.signal })
  controller.abort()
  finish()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(forwarded?.aborted)
  assert.deepEqual(store.snapshot('quota', 'models'), { quota: {}, models: [] })
})

test('a quota batch skips accounts removed while awaiting a worker', async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  const { store, service } = fixture(t, { getQuota: async () => { reads++; await gate; return balance(20) } })
  for (let i = 1; i <= 4; i++) store.saveSession(session, { userId: String(i) }, String(i), 'manual')
  const pending = service.dispatch('POST', '/quotas/refresh')
  assert.equal(reads, 4)
  await service.dispatch('POST', '/accounts/remove', { id: store.account()!.id })
  release()
  const batch = await pending
  assert.equal(batch.failed, 1)
  assert.equal(reads, 4)
})

test('a superseded quota failure cannot mark a more recently verified balance as expired', async t => {
  let reject!: (error: Error) => void
  let calls = 0
  const { service, store, id } = fixture(t, { getQuota: () => ++calls === 1 ? new Promise((_resolve, fail) => { reject = fail }) : balance(20) })
  const pending = service.dispatch('GET', '/quota')
  await service.dispatch('POST', '/quota/refresh')
  reject(Object.assign(new Error('obsolete'), { status: 401 }))
  await assert.rejects(pending, /obsolete/)
  assert.equal(store.snapshot().health[id], undefined)
  assert.equal(store.snapshot().quota[id].available, 20)
})

test('a reserved upstream alias cannot consume the last catalog slot or override user preferences', async t => {
  const rows = Array.from({ length: 200 }, (_, index) => ({ ...model, id: String(index), modelItemKey: String(index) }))
  const { service } = fixture(t, { listModels: async () => [...rows, { ...model, id: 'image-gen', images: true }] })
  await service.dispatch('POST', '/models/discover')
  const catalog = service.getModels()
  assert.equal(catalog.length, 201)
  assert.equal(catalog[200].id, 'image-gen')
  assert.equal(catalog[200].source, 'fallback')
  assert.equal(catalog[200].images, false)
})

test('catalog refresh retains the saved effort and last supported level across an expanded upstream menu', async t => {
  const reasoningLevels = Array.from({ length: 125 }, (_, level) => ({ level, id: String(level), name: '档位' + level }))
  const row = { ...model, reasoning: true, thinking: 'enabled' as const }
  const { service, store } = fixture(t, { listModels: async () => [{ ...row, reasoningLevels }] })
  store.mutate(state => { state.models = [{ ...row, reasoningLevels: [reasoningLevels[71]], defaultReasoningEffort: '71' }] })
  await service.dispatch('POST', '/models/discover')
  const [saved] = new DockStore(store.directory).snapshot().models
  assert.equal(saved.defaultReasoningEffort, '71')
  assert.equal(saved.reasoningLevels?.length, 20)
  assert.equal(saved.reasoningLevels?.at(-1)?.level, 100)
})

test('a model with a shared key retains its own settings over earlier aliases', async t => {
  const { service, store } = fixture(t, { listModels: async () => [model] })
  store.mutate(state => { state.models = [{ ...model, id: 'other-alias', images: true, enabled: false }, model] })
  await service.dispatch('POST', '/models/discover')
  const [saved] = service.getModels()
  assert.equal(saved.enabled, true)
  assert.equal(saved.images, false)
})
