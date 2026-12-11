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
