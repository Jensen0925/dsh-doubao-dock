import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=model-lifecycle-fixture', userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' }
const model: ModelConfig = { id: 'lifecycle-model', name: 'Offline model', modelItemKey: '9', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

function fixture(t: TestContext, testModel: () => Promise<{ latencyMs: number }>) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-model-lifecycle-')), store = new DockStore(directory)
  const account = store.saveSession(session, { userId: 'lifecycle-user' }, 'Offline account', 'manual')
  store.mutate(state => { state.models = [model]; state.health[account.id] = { state: 'available', checkedAt: new Date().toISOString() } })
  const service = new DockService({ store, createClient: () => ({ testModel }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { store, service, account }
}

test.for(['renew', 'remove', 'dispose'] as const)('late model-test success is rejected after %s', async (action, t) => {
  let finish!: (result: { latencyMs: number }) => void
  const { store, service, account } = fixture(t, () => new Promise(resolve => { finish = resolve }))
  const pending = service.dispatch('POST', '/models/test', { id: model.id })
  const rejected = assert.rejects(pending, (error: { code?: string }) => error.code === (action === 'dispose' ? 'DISPOSED' : 'ACCOUNT_CHANGED'))
  assert.ok(finish)
  if (action === 'renew') store.saveSession({ ...session, cookie: 'sessionid=renewed-lifecycle-fixture' }, { userId: 'lifecycle-user' }, undefined, 'manual')
  else if (action === 'remove') await service.dispatch('POST', '/accounts/remove', { id: account.id })
  else await service.dispose()
  const before = store.snapshot()
  finish({ latencyMs: 42 })
  await rejected
  assert.deepEqual(store.snapshot(), before, 'obsolete tests must not add successful activity to the replacement session')
})

test('a model-test authentication failure immediately marks its account credentials expired', async t => {
  const original = new DoubaoError('offline expired session', 'AUTH', 401)
  const { store, service, account } = fixture(t, async () => { throw original })
  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id }), error => error === original)
  assert.equal(store.snapshot('health').health[account.id].state, 'credentials')
})

test('model-test revision checks reject a stale or deleted model before dispatch and allow legacy requests', async t => {
  let calls = 0
  const { store, service } = fixture(t, async () => { calls++; return { latencyMs: 2 } })
  const expectedRevision = service.state().modelRevision
  const testModel = (revision?: unknown) => service.dispatch('POST', '/models/test', { id: model.id, expectedRevision: revision })
  for (const invalid of [null, -1, 1.5, String(expectedRevision), Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(testModel(invalid), { code: 'INVALID_INPUT' })
  }
  store.mutate(state => { state.models[0].modelItemKey = 'replacement' })
  await assert.rejects(testModel(expectedRevision), { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
  assert.equal(calls, 0)
  await testModel(service.state().modelRevision)
  await testModel()
  store.mutate(state => { state.models = [] })
  await assert.rejects(testModel(expectedRevision), { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
  assert.equal(calls, 2)
})

test('a model-test waiting for generation capacity rechecks its saved revision and releases the lease on conflict', async t => {
  let calls = 0
  const { store, service, account } = fixture(t, async () => { calls++; return { latencyMs: 2 } })
  const release = await acquireAccountGeneration(account.id)
  try {
    const pending = service.dispatch('POST', '/models/test', { id: model.id, expectedRevision: service.state().modelRevision })
    const rejected = assert.rejects(pending, { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
    store.mutate(state => { state.models[0].maxTokens = 1024 })
    release(); await rejected
    assert.equal(calls, 0)
    await service.dispatch('POST', '/models/test', { id: model.id, expectedRevision: service.state().modelRevision })
    assert.equal(calls, 1)
  } finally { release() }
})

test.for(['success', 'failure'] as const)('a late model-test %s for an obsolete revision cannot update history or account state', async (outcome, t) => {
  let finish!: () => void
  const { store, service } = fixture(t, () => new Promise((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve({ latencyMs: 3 }) : reject(new DoubaoError('offline failure', 'AUTH', 401))
  }))
  const pending = service.dispatch('POST', '/models/test', { id: model.id, expectedRevision: service.state().modelRevision })
  const rejected = assert.rejects(pending, { code: 'MODEL_CONFIG_CONFLICT', status: 409 })
  store.mutate(state => { state.models[0].modelItemKey = 'updated' })
  const before = store.snapshot()
  finish(); await rejected
  assert.deepEqual(store.snapshot(), before)
})

test('an obsolete model-test authentication failure cannot affect the renewed account or its activity', async t => {
  let fail!: (error: Error) => void
  const { store, service } = fixture(t, () => new Promise((_resolve, reject) => { fail = reject }))
  const pending = service.dispatch('POST', '/models/test', { id: model.id })
  const rejected = assert.rejects(pending, (error: { code?: string }) => error.code === 'ACCOUNT_CHANGED')
  store.saveSession({ ...session, cookie: 'sessionid=renewed-model-lifecycle' }, { userId: 'lifecycle-user' }, undefined, 'manual')
  const before = store.snapshot()
  fail(new DoubaoError('offline old authentication failure', 'AUTH', 401))
  await rejected
  assert.deepEqual(store.snapshot(), before)
})

test('explicit model-test account and session bindings reject a switched account while legacy calls use the current one', async t => {
  const used: string[] = []
  const directory = mkdtempSync(join(tmpdir(), 'doubao-model-binding-')), store = new DockStore(directory)
  const first = store.saveSession(session, { userId: 'binding-first' }, 'First', 'manual')
  const second = store.saveSession({ ...session, cookie: 'sessionid=model-binding-second' }, { userId: 'binding-second' }, 'Second', 'manual')
  store.mutate(state => { state.models = [model] })
  const service = new DockService({ store, createClient: account => ({ testModel: async () => { used.push(account.id); return { latencyMs: 42 } } }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  await service.dispatch('POST', '/accounts/activate', { id: first.id })
  const binding = { accountId: first.id, accountSessionVersion: service.state().accountVersions[first.id] }
  const initial = await service.dispatch('POST', '/models/test', { id: model.id, ...binding })
  assert.equal(initial.accountId, first.id); assert.equal(initial.accountSessionVersion, binding.accountSessionVersion)
  await service.dispatch('POST', '/accounts/activate', { id: second.id })
  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id, ...binding }), { code: 'ACCOUNT_CHANGED', status: 409 })
  const legacy = await service.dispatch('POST', '/models/test', { id: model.id })
  assert.deepEqual(used, [first.id, second.id]); assert.equal(legacy.accountId, second.id)
  assert.equal(store.account()?.id, second.id, 'a stale batch cannot change the selected account or test its replacement')
  for (const body of [{ accountId: first.id }, { accountSessionVersion: binding.accountSessionVersion }, { accountId: '', accountSessionVersion: binding.accountSessionVersion }, { accountId: 42, accountSessionVersion: binding.accountSessionVersion }]) {
    await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id, ...body }), { code: 'INVALID_INPUT' })
  }
  await service.dispatch('POST', '/accounts/remove', { id: first.id })
  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id, ...binding }), { code: 'ACCOUNT_CHANGED', status: 409 })
  await service.dispatch('POST', '/accounts/remove', { id: second.id })
  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id, ...binding }), { code: 'ACCOUNT_CHANGED', status: 409 })
  assert.equal(used.length, 2)
})

test('account versions are opaque and stable across unrelated writes and change with the full login identity', async t => {
  const { store, service, account } = fixture(t, async () => ({ latencyMs: 1 }))
  const version = service.state().accountVersions[account.id]
  assert.match(version, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(JSON.stringify(service.state()), /sessionid=|model-lifecycle-fixture|Offline Browser/)
  store.rename(account.id, 'Renamed')
  store.mutate(d => { d.quota[account.id] = { available: 1, windows: [], updatedAt: new Date().toISOString() } })
  assert.equal(service.state().accountVersions[account.id], version)
  store.saveSession({ ...session, query: { aid: 'test', device_id: 'first' } }, { userId: 'lifecycle-user' }, undefined, 'manual')
  const first = service.state().accountVersions[account.id]
  assert.notEqual(first, version)
  store.saveSession({ ...session, query: { device_id: 'first', aid: 'test' } }, { userId: 'lifecycle-user' }, undefined, 'manual')
  assert.equal(service.state().accountVersions[account.id], first, 'query key ordering does not change the semantic login version')
  store.saveSession({ ...session, query: { aid: 'test', device_id: 'second' } }, { userId: 'lifecycle-user' }, undefined, 'manual')
  assert.notEqual(service.state().accountVersions[account.id], first, 'a changed device with the same cookie invalidates the version')
  const stale = { accountId: account.id, accountSessionVersion: first }
  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id, ...stale }), { code: 'ACCOUNT_CHANGED' })
  const restored=new DockService({store:new DockStore(store.directory)})
  try { assert.equal(restored.state().accountVersions[account.id], service.state().accountVersions[account.id]) }
  finally { await restored.dispose() }
})

test.for(['switch', 'renew', 'remove'] as const)('a model test waiting for generation capacity rechecks its account binding after %s', async (action, t) => {
  let calls = 0
  const { store, service, account } = fixture(t, async () => { calls++; return { latencyMs: 1 } })
  const binding = { accountId: account.id, accountSessionVersion: service.state().accountVersions[account.id] }
  const lock = acquireAccountGeneration(account.id), release = typeof lock === 'function' ? lock : await lock
  try {
    const pending = service.dispatch('POST', '/models/test', { id: model.id, ...binding })
    const rejected = assert.rejects(pending, { code: 'ACCOUNT_CHANGED', status: 409 })
    if (action === 'switch') store.saveSession({ ...session, cookie: 'sessionid=other-lock-account' }, { userId: 'other-lock-user' }, 'Other', 'manual')
    else if (action === 'renew') store.saveSession({ ...session, cookie: 'sessionid=renewed-lock-account' }, { userId: 'lifecycle-user' }, undefined, 'manual')
    else await service.dispatch('POST', '/accounts/remove', { id: account.id })
    release(); await rejected
    assert.equal(calls, 0, 'no upstream test may start after an awaited binding changes')
  } finally { release() }
})

test('a bound model-test result cannot be attributed to an account selected during the in-flight request', async t=>{
 let finish!:(value:{latencyMs:number})=>void
 const {store,service,account}=fixture(t,()=>new Promise(resolve=>{finish=resolve}))
 const binding={accountId:account.id,accountSessionVersion:service.state().accountVersions[account.id]}
 const pending=service.dispatch('POST','/models/test',{id:model.id,...binding})
 const rejected=assert.rejects(pending,{code:'ACCOUNT_CHANGED',status:409})
 store.saveSession({...session,cookie:'sessionid=late-switched-account'},{userId:'late-switch-user'},'Other','manual')
 finish({latencyMs:1});await rejected
 assert.equal(store.snapshot().activities.some(activity=>activity.action==='models.test'),false)
})

test.for(['target', 'other'] as const)('a queued legacy model test checks only its target after a change to %s', async (changed, t) => {
  let calls = 0
  const { store, service, account } = fixture(t, async () => { calls++; return { latencyMs: 2 } })
  const release = await acquireAccountGeneration(account.id)
  try {
    const pending = service.dispatch('POST', '/models/test', { id: model.id })
    store.mutate(state => {
      if (changed === 'target') state.models[0].maxTokens = 4096
      else state.models.push({ ...model, id: 'other', modelItemKey: 'other' })
    })
    release()
    if (changed === 'target') await assert.rejects(pending, { code: 'MODEL_CONFIG_CONFLICT' })
    else assert.equal((await pending).ok, true)
    assert.equal(calls, changed === 'target' ? 0 : 1)
  } finally { release() }
})
