import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-model-profile', userAgent: 'Offline Browser', capturedAt: '2026-12-14T00:00:00.000Z' }
const model: ModelConfig = { id: 'profile-model', name: 'Profile model', modelItemKey: '9', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

function fixture(t: TestContext, options: { rows?: () => ModelConfig[]; automatic?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-model-profiles-')), store = new DockStore(directory)
  const first = store.saveSession(session, { userId: 'profile-first' }, 'First', 'manual')
  store.mutate(state => { state.models = [model] })
  const second = store.saveSession({ ...session, cookie: 'sessionid=offline-model-profile-second' }, { userId: 'profile-second' }, 'Second', 'manual')
  const updates: Array<string|null> = [], probes: ModelConfig[] = []
  const service = new DockService({
    store,
    onModelsUpdated: () => { updates.push(store.snapshot('activeAccountId').activeAccountId) },
    ...(options.automatic ? { accountSwitchSupported: true } : {}),
    createClient: () => ({ listModels: async () => options.rows?.() ?? [model], testModel: async (row: ModelConfig) => { probes.push(row); return { latencyMs: 1 } } }) as unknown as DoubaoClient,
  })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, store, service, first, second, updates, probes }
}

test('model profiles persist per account, restore after restart, and use the selected profile', async t => {
  const f = fixture(t)
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  assert.deepEqual(f.updates, [f.first.id])
  const firstView = f.service.state()
  assert.equal(firstView.modelProfilesSupported, true)
  await f.service.dispatch('POST', '/models/save', { expectedRevision: firstView.modelRevision, expectedAccountId: f.first.id, models: [{ ...model, enabled: false, maxTokens: 4096 }] })
  assert.equal(f.service.getModels()[0].enabled, false)
  await f.service.dispatch('POST', '/accounts/activate', { id: f.second.id })
  assert.equal(f.service.getModels()[0].enabled, true, 'account without a saved profile inherits the shared catalog')
  const secondView = f.service.state()
  await f.service.dispatch('POST', '/models/save', { expectedRevision: secondView.modelRevision, expectedAccountId: f.second.id, models: [{ ...model, maxTokens: 2048 }] })
  assert.equal(f.service.getModels()[0].maxTokens, 2048)
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  assert.equal(f.service.getModels()[0].maxTokens, 4096)
  assert.equal(new DockStore(f.directory).snapshot().modelProfiles?.[f.first.id]?.[0].enabled, false)

  await f.service.dispose()
  const restartedStore = new DockStore(f.directory), restarted = new DockService({ store: restartedStore })
  try {
    assert.equal(restarted.state().activeAccountId, f.first.id)
    assert.equal(restarted.state().modelProfilesSupported, true)
    assert.equal(restarted.getModels()[0].maxTokens, 4096)
    await restarted.dispatch('POST', '/accounts/activate', { id: f.second.id })
    assert.equal(restarted.getModels()[0].maxTokens, 2048)
  } finally { await restarted.dispose() }
})

test('model save CAS rejects a draft bound to another selected account', async t => {
  const f = fixture(t)
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  const draft = f.service.state()
  await f.service.dispatch('POST', '/accounts/activate', { id: f.second.id })
  assert.ok(f.service.state().modelRevision > draft.modelRevision, 'equal catalogs still have different owners')
  await assert.rejects(f.service.dispatch('POST', '/models/save', { expectedRevision: draft.modelRevision, models: [] }), { code: 'MODEL_CONFIG_CONFLICT' })
  await assert.rejects(f.service.dispatch('POST', '/models/save', { expectedRevision: f.service.state().modelRevision, expectedAccountId: draft.activeAccountId, models: [] }), { code: 'MODEL_CONFIG_CONFLICT' })
  await assert.rejects(f.service.dispatch('POST', '/models/save', { expectedRevision: draft.modelRevision, expectedAccountId: draft.activeAccountId, models: [{ ...model, enabled: false }] }), { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
  assert.equal(f.service.getModels()[0].enabled, true)
})

test('catalog synchronization rebases every account profile by stable model key', async t => {
  const rows: ModelConfig[] = [model]
  const f = fixture(t, { rows: () => rows })
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  let state = f.service.state()
  await f.service.dispatch('POST', '/models/save', { expectedRevision: state.modelRevision, expectedAccountId: f.first.id, models: [{ ...model, enabled: false, maxTokens: 4096 }] })
  await f.service.dispatch('POST', '/accounts/activate', { id: f.second.id })
  state = f.service.state()
  await f.service.dispatch('POST', '/models/save', { expectedRevision: state.modelRevision, expectedAccountId: f.second.id, models: [{ ...model, maxTokens: 2048 }] })
  rows.splice(0, 1, { ...model, id: 'renamed-model', name: 'Renamed model', modelItemKey: '9', contextWindow: 256000 })
  await f.service.dispatch('POST', '/models/discover')
  assert.deepEqual(f.service.getModels().map(row => [row.id, row.maxTokens, row.contextWindow]), [['renamed-model', 2048, 128000], ['image-gen', 8192, 128000]])
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  assert.deepEqual(f.service.getModels().map(row => [row.id, row.enabled, row.maxTokens, row.contextWindow]), [['renamed-model', false, 4096, 128000], ['image-gen', true, 8192, 128000]])
})

test('automatic account pool mode uses the shared model directory and reports no independent profile support', async t => {
  const f = fixture(t, { automatic: true })
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  let state = f.service.state()
  await f.service.dispatch('POST', '/models/save', { expectedRevision: state.modelRevision, expectedAccountId: f.first.id, models: [{ ...model, enabled: false }] })
  await f.service.dispatch('POST', '/accounts/auto-switch', { enabled: true, accountIds: [f.first.id, f.second.id] })
  state = f.service.state()
  assert.equal(state.modelProfilesSupported, false)
  assert.equal(f.service.getModels()[0].enabled, true, 'automatic pool calls use the shared catalog')
  await f.service.dispatch('POST', '/accounts/auto-switch', { enabled: false })
  assert.equal(f.service.state().modelProfilesSupported, true)
  assert.equal(f.service.getModels()[0].enabled, false)
})

test('removing an account also removes its model profile', async t => {
  const f = fixture(t)
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  const state = f.service.state()
  await f.service.dispatch('POST', '/models/save', { expectedRevision: state.modelRevision, expectedAccountId: f.first.id, models: [{ ...model, enabled: false }] })
  await f.service.dispatch('POST', '/accounts/remove', { id: f.first.id })
  assert.equal(new DockStore(f.directory).snapshot().modelProfiles?.[f.first.id], undefined)
})

test('model profile storage remains subject to the existing state capacity limit', t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-model-profile-capacity-')), store = new DockStore(directory)
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const accounts = Array.from({ length: 15 }, (_, index) => store.saveSession({ ...session, cookie: `sessionid=offline-capacity-${index}` }, { userId: `capacity-${index}` }, `Account ${index}`, 'manual'))
  const levels = Array.from({ length: 20 }, (_, level) => ({ id: `effort-${level}`, name: `Reasoning level ${String(level).padEnd(15, 'x')}`, level }))
  const largeCatalog = Array.from({ length: 200 }, (_, index): ModelConfig => ({ ...model, id: `capacity-model-${index}`, modelItemKey: `capacity-${index}`, name: `Catalog model ${String(index).padEnd(80, 'x')}`, reasoning: true, reasoningLevels: levels }))
  const before = store.snapshot(), disk = readFileSync(store.file, 'utf8')
  assert.throws(() => store.mutate(state => { state.modelProfiles = Object.fromEntries(accounts.map(account => [account.id, largeCatalog])) }), /配置超过 4 MB/)
  assert.deepEqual(store.snapshot(), before)
  assert.equal(readFileSync(store.file, 'utf8'), disk)
})

test('obsolete automatic routing flags cannot shadow manual preferences, tests or diagnostics', async t => {
  const f = fixture(t)
  f.store.mutate(s => { s.autoSwitch = true; s.accountPoolIds = [f.first.id] })
  assert.equal(f.service.getModelProfileId(), f.second.id)
  assert.equal(f.service.state().modelProfilesSupported, true)
  const saved = { ...model, maxTokens: 987, enabled: false }
  await f.service.dispatch('POST', '/models/save', { expectedRevision: f.service.state().modelRevision, models: [saved] })
  const state = await f.service.dispatch('GET', '/state')
  assert.deepEqual(state.models, [saved])
  assert.equal(Object.hasOwn(state, 'modelProfiles'), false)
  assert.equal(f.service.diagnostics().report.enabledModelCount, 0)
  assert.deepEqual(f.store.snapshot('models').models, [model])
  await f.service.dispatch('POST', '/models/test', { id: saved.id, expectedRevision: state.modelRevision })
  assert.deepEqual(f.probes, [saved])
  await f.service.dispatch('POST', '/accounts/activate', { id: f.first.id })
  assert.deepEqual(f.service.getModels(), [model])
  assert.equal(f.service.diagnostics().report.enabledModelCount, 1)
})

test('invalid or orphaned account catalogs cannot displace a saved empty profile', async t => {
  const { service, store, second } = fixture(t)
  await service.dispatch('POST', '/models/save', { expectedRevision: service.state().modelRevision, models: [] })
  const previous = store.snapshot()
  assert.deepEqual(service.getModels(), [])
  assert.deepEqual(new DockStore(store.directory).modelsFor(second.id), [])
  assert.throws(() => store.mutate(s => { s.modelProfiles = { missing: [model] } }), /账号模型配置无效/)
  assert.throws(() => store.mutate(s => { s.modelProfiles = { [second.id]: [{ ...model, maxTokens: -1 }] } }), /输出上限/)
  assert.deepEqual(store.snapshot(), previous)
  assert.deepEqual(new DockStore(store.directory).snapshot(), previous)
})

test('presentation preferences survive a refreshed catalog without replacing upstream names or keys', async t => {
  const extra = { ...model, name: 'Other', id: 'other', modelItemKey: '100' }
  const f = fixture(t, { rows: () => [{ ...model, name: 'Updated' }, extra] })
  await f.service.dispatch('POST', '/models/save', { expectedRevision: f.service.state().modelRevision, models: [
    { ...model, order: 1, displayName: '日常', tools: true, maxTokens: 3072 }, { ...extra, pinned: true, order: 0 },
  ] })
  await f.service.dispatch('POST', '/models/discover')
  const models = f.service.getModels()
  assert.deepEqual(models.map(m => m.id), ['other', model.id, 'image-gen'])
  assert.equal(models[0].pinned, true)
  assert.equal(models[1].displayName, '日常')
  assert.equal(models[1].name, 'Updated')
  assert.equal(models[1].tools, true)
  assert.equal(models[1].maxTokens, 3072)
  const { createDoubaoAdapter } = await import('../src/adapter.js')
  const adapter = createDoubaoAdapter({ getModels: () => models, getAccount: () => f.store.account() })
  const listing = await adapter.listModels('doubao')
  assert.equal(listing[1].name, '日常')
  assert.equal(listing[1].id, model.id)
  for (const patch of [{displayName:' '.repeat(5)}, {pinned:1}, {order:-1}]) {
    await assert.rejects(f.service.dispatch('POST', '/models/save', { expectedRevision:f.service.state().modelRevision, models:[{...model,...patch}] }))
  }
})
