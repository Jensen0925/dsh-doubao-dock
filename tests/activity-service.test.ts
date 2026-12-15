import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { DOUBAO_PROMPT_MAX_BYTES, DoubaoError, WorkRequestError, type DoubaoClient } from '../src/doubao/client.js'
import { DockService, publicError } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { Account, Activity, ModelConfig } from '../src/types.js'

const session = {
  cookie: 'sessionid=activity-private-session',
  userAgent: 'activity-private-user-agent',
  query: { aid: 'activity-test', device_id: 'activity-private-device-id' },
  capturedAt: new Date().toISOString(),
}
const model: ModelConfig = {
  id: 'doubao-work-5', name: '活动测试工作模型', modelItemKey: '5', mode: 'work', source: 'remote',
  enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true,
  tools: true, thinking: 'auto',
}

// Keep these optional so a missing metadata implementation fails a useful runtime
// assertion rather than preventing this independent contract test from loading.
interface ActivityItemContext {
  id?: string
  accountId?: string
  accountLabel?: string
  outcome?: 'success' | 'already' | 'unavailable' | 'error'
  detail?: string
  reward?: number
  errorCode?: string
}
type ActivityWithContext = Activity & {
  category?: 'checkin' | 'account' | 'model' | 'quota' | 'connection'
  accountId?: string
  accountLabel?: string
  modelName?: string
  source?: 'manual' | 'auto'
  outcome?: 'success' | 'error' | 'partial' | 'info'
  durationMs?: number
  errorCode?: string
  fromId?: string | null
  toId?: string
  fromLabel?: string
  toLabel?: string
  switchReason?: string
  requestResult?: string
  items?: ActivityItemContext[]
}
type ClientOverrides = Partial<Pick<DoubaoClient, 'getQuota' | 'testModel' | 'checkin'>>

function setup(t: TestContext, override?: (account: Account) => ClientOverrides) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-activity-service-'))
  const store = new DockStore(directory)
  const modelCalls: Array<{ accountId: string; modelId: string }> = []
  const service = new DockService({checkinStatusBrowser:async()=>({status:'pending'}),
    store,
    checkinForTests: true,
    accountSwitchSupported: true,
    createClient: account => ({
      listModels: async () => [model],
      getIdentity: async () => ({ userId: account.identity?.userId ?? account.id, nickname: account.label }),
      getQuota: async () => ({ available: 123, windows: [], updatedAt: new Date().toISOString() }),
      testModel: async (requested: ModelConfig) => {
        modelCalls.push({ accountId: account.id, modelId: requested.id })
        return { latencyMs: 42 }
      },
      checkin: async () => ({ status: 'success' as const, reward: 20 }),
      ...override?.(account),
    }) as unknown as DoubaoClient,
  })
  t.onTestFinished(async () => {
    await service.dispose()
    rmSync(directory, { recursive: true, force: true })
  })
  return { store, service, modelCalls }
}

function addAccounts(store: DockStore) {
  const primary = store.saveSession(session, { userId: 'activity-primary' }, '日常开发', 'browser')
  const backup = store.saveSession({ ...session, cookie: 'sessionid=activity-backup-private-session' }, { userId: 'activity-backup' }, '备用空间', 'manual')
  return { primary, backup }
}

function findActivity(store: DockStore, action: string, matches: (record: ActivityWithContext) => boolean = () => true) {
  const record = (store.snapshot().activities as ActivityWithContext[]).find(row => row.action === action && matches(row))
  assert.ok(record, `missing contextual activity for ${action}`)
  return record
}

function assertNoCredentials(value: unknown) {
  const serialized = JSON.stringify(value)
  for (const secret of [session.cookie, session.userAgent, session.query.device_id, 'activity-backup-private-session']) {
    assert.ok(!serialized.includes(secret), `activity must not contain private fixture value: ${secret}`)
  }
}

test('manual account selection records its target and keeps the original label after a later rename', async t => {
  const { store, service } = setup(t)
  const { primary } = addAccounts(store)

  await service.dispatch('POST', '/accounts/activate', { id: primary.id })
  const selected = findActivity(store, 'account.activate', row => row.accountId === primary.id)
  assert.equal(selected.accountLabel, '日常开发')
  assert.equal(selected.category, 'account')
  assert.equal(selected.source, 'manual')
  assert.equal(selected.outcome, 'success')

  await service.dispatch('POST', '/accounts/save', { id: primary.id, label: '改名后的开发账号' })
  assert.equal(findActivity(store, 'account.activate', row => row.id === selected.id).accountLabel, '日常开发', 'historical selection labels are snapshots, not current account lookups')
  assertNoCredentials(selected)
})

test('account rename activity identifies the renamed account and preserves that completed rename snapshot', async t => {
  const { store, service } = setup(t)
  const { backup } = addAccounts(store)

  await service.dispatch('POST', '/accounts/save', { id: backup.id, label: '第一版备用名称' })
  const renamed = findActivity(store, 'account.rename', row => row.accountId === backup.id && row.accountLabel === '第一版备用名称')
  assert.equal(renamed.category, 'account')
  assert.equal(renamed.source, 'manual')
  assert.equal(renamed.outcome, 'success')

  await service.dispatch('POST', '/accounts/save', { id: backup.id, label: '第二版备用名称' })
  assert.equal(findActivity(store, 'account.rename', row => row.id === renamed.id).accountLabel, '第一版备用名称')
  assertNoCredentials(renamed)
})

test('model test activity records the actual selected account, requested model and returned latency', async t => {
  const { store, service, modelCalls } = setup(t)
  const { primary } = addAccounts(store)
  store.mutate(data => { data.models = [model] })
  await service.dispatch('POST', '/accounts/activate', { id: primary.id })

  await service.dispatch('POST', '/models/test', { id: model.id })
  assert.deepEqual(modelCalls, [{ accountId: primary.id, modelId: model.id }])
  const recorded = findActivity(store, 'models.test', row => row.accountId === primary.id)
  assert.equal(recorded.accountLabel, '日常开发')
  assert.equal(recorded.modelName, model.name)
  assert.equal(recorded.durationMs, 42, 'latency must come from the model test response, not an invented display value')
  assert.equal(recorded.category, 'model')
  assert.equal(recorded.source, 'manual')
  assert.equal(recorded.outcome, 'success')
  assertNoCredentials(recorded)
})

test('failed model test activity uses publicError text and never stores private upstream credentials', async t => {
  const privateError = new Error(`upstream Cookie: ${session.cookie}; UA: ${session.userAgent}; device_id=${session.query.device_id}`)
  const { store, service } = setup(t, () => ({ testModel: async () => { throw privateError } }))
  const { primary } = addAccounts(store)
  store.mutate(data => { data.models = [model] })
  await service.dispatch('POST', '/accounts/activate', { id: primary.id })

  await assert.rejects(service.dispatch('POST', '/models/test', { id: model.id }), error => error === privateError)
  const recorded = findActivity(store, 'models.test', row => row.accountId === primary.id && row.status === 'error')
  const safe = publicError(privateError)
  assert.equal(recorded.outcome, 'error')
  assert.equal(recorded.accountLabel, '日常开发')
  assert.equal(recorded.modelName, model.name)
  assert.equal(recorded.errorCode, safe.code)
  assert.ok(recorded.detail?.includes(safe.error), 'the visible failure reason must retain the safe public error message')
  assertNoCredentials(store.snapshot().activities)
})

test('one-click check-in records a partial batch with truthful per-account results and safe failure details', async t => {
  const privateError = new DoubaoError(`expired ${session.cookie}`, 'AUTH', 401)
  const { store, service } = setup(t, account => ({
    checkin: async () => {
      if (account.label === '备用空间') throw privateError
      return { status: 'success', reward: 20 }
    },
  }))
  const { primary, backup } = addAccounts(store)

  await service.dispatch('POST', '/checkin/all', {})
  const batch = findActivity(store, 'checkin.manual', row => Boolean(row.items?.some(item => item.accountId === primary.id) && row.items?.some(item => item.accountId === backup.id)))
  assert.equal(batch.category, 'checkin')
  assert.equal(batch.source, 'manual')
  assert.equal(batch.outcome, 'partial')
  const claimed = batch.items?.find(item => item.accountId === primary.id)
  const failed = batch.items?.find(item => item.accountId === backup.id)
  assert.ok(claimed)
  assert.ok(failed)
  assert.equal(claimed.accountLabel, '日常开发')
  assert.equal(claimed.outcome, 'success')
  assert.equal(claimed.reward, 20)
  assert.equal(failed.accountLabel, '备用空间')
  assert.equal(failed.outcome, 'error')
  assert.equal(failed.errorCode, publicError(privateError).code)
  assert.ok(failed.detail?.includes(publicError(privateError).error))
  assert.equal(failed.reward, undefined, 'a failed account must never receive another account\'s claimed reward')
  assertNoCredentials(batch)
})

test('partial bulk quota refresh is logged as partial rather than an unqualified success', async t => {
  const { store, service } = setup(t, account => ({
    getQuota: async () => {
      if (account.label === '备用空间') throw new Error(`quota unavailable for ${session.cookie}`)
      return { available: 88, windows: [], updatedAt: new Date().toISOString() }
    },
  }))
  addAccounts(store)

  await service.dispatch('POST', '/quotas/refresh', {})
  const batch = findActivity(store, 'quota.refresh', row => !row.accountId)
  assert.equal(batch.category, 'quota')
  assert.equal(batch.source, 'manual')
  assert.equal(batch.outcome, 'partial', 'one updated balance must not hide another account\'s failed refresh')
  assertNoCredentials(batch)
})

test('automatic account selection logs stable source and target snapshots without inventing request completion', async t => {
  const { store, service, modelCalls } = setup(t)
  const { primary, backup } = addAccounts(store)
  await service.dispatch('POST', '/accounts/activate', { id: primary.id })
  await service.dispatch('POST', '/accounts/auto-switch', { enabled: true, accountIds: [primary.id, backup.id] })

  const binding = service.bindAccountPool()
  assert.equal(binding.resolve()?.id, primary.id)
  assert.equal(binding.next(new DoubaoError('quota exhausted', 'QUOTA_EXHAUSTED', 429))?.id, backup.id)
  const selected = findActivity(store, 'account.autoswitch', row => row.toId === backup.id || row.accountId === backup.id)
  assert.equal(selected.fromId, primary.id)
  assert.equal(selected.toId, backup.id)
  assert.equal(selected.fromLabel, '日常开发')
  assert.equal(selected.toLabel, '备用空间')
  assert.equal(selected.category, 'account')
  assert.equal(selected.source, 'auto')
  assert.ok(selected.switchReason, 'the account selection reason must be retained')
  assert.ok(selected.requestResult === undefined || /未记录|未知|未确认|待确认|尚未/.test(selected.requestResult), 'selecting a backup account is not evidence that the subsequent request succeeded')
  assert.equal(modelCalls.length, 0, 'this fixture never runs a subsequent model request')
  assert.equal(store.account()?.id, primary.id, 'request-scoped selection must not change the manually selected account')
  assertNoCredentials(selected)
})

test('request error activity retains the executing account after a manual switch and never guesses a missing account', async t => {
  const { store, service } = setup(t)
  const { primary, backup } = addAccounts(store)
  await service.dispatch('POST', '/accounts/activate', { id: primary.id })
  const executingAccount = service.getAccount()
  assert.ok(executingAccount)

  await service.dispatch('POST', '/accounts/activate', { id: backup.id })
  assert.equal(service.getAccount()?.id, backup.id)
  const privateMessage = `Cookie: ${session.cookie}; UA: ${session.userAgent}; query=${JSON.stringify(session.query)}`
  const requestError = new Error(`failed original request; ${privateMessage}`)
  service.recordRequestError(requestError, executingAccount)

  const recorded = findActivity(store, 'models.request', row => row.accountId === primary.id)
  const safe = publicError(requestError)
  assert.equal(recorded.accountLabel, '日常开发', 'the current selection must not replace the account that actually executed the request')
  assert.equal(recorded.category, 'model')
  assert.equal(recorded.source, 'auto')
  assert.equal(recorded.outcome, 'error')
  assert.equal(recorded.errorCode, safe.code)
  assert.equal(recorded.detail, safe.error, 'request error details must contain only the publicError message')

  const unknownAccountError = new DoubaoError(`failed request without account; ${privateMessage}`, 'AUTH', 401)
  service.recordRequestError(unknownAccountError)
  const unknownSafe = publicError(unknownAccountError)
  const unassigned = findActivity(store, 'models.request', row => row.accountId === undefined && row.errorCode === unknownSafe.code)
  assert.equal(unassigned.accountId, undefined)
  assert.equal(unassigned.accountLabel, undefined, 'missing execution context must remain unassigned even while an account is selected')
  assert.equal(unassigned.detail, unknownSafe.error)
  assert.equal(unassigned.outcome, 'error')
  assertNoCredentials(store.snapshot().activities)
})

test('local image read timeouts retain their safe diagnosis after activity reload', t => {
  const { store, service } = setup(t)
  const { primary } = addAccounts(store)
  const error = new DoubaoError(`/private/PRIVATE_ATTACHMENT.png ${session.cookie}`, 'IMAGE_READ_TIMEOUT', 504, undefined, true)
  const safe = publicError(error)
  assert.deepEqual(safe, {
    status: 504, code: 'IMAGE_READ_TIMEOUT',
    error: '读取本地图片附件超时（60 秒），请减少图片数量或重新上传后重试。',
  })
  service.recordRequestError(error, store.account(primary.id))
  const recorded = findActivity(store, 'models.request', row => row.accountId === primary.id)
  const reloaded = findActivity(new DockStore(store.directory), 'models.request', row => row.id === recorded.id)
  for (const row of [recorded, reloaded]) {
    assert.equal(row.errorCode, safe.code)
    assert.equal(row.detail, safe.error)
    assertNoCredentials(row)
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE_ATTACHMENT/)
  }
})

test.for([
  [DOUBAO_PROMPT_MAX_BYTES + 1, 710020202, 502, 'CONTEXT_WINDOW_EXCEEDED'],
  [DOUBAO_PROMPT_MAX_BYTES, 710020202, 502, 'INVALID_REQUEST'],
  [123, undefined, 413, 'CONTEXT_WINDOW_EXCEEDED'],
] as const)('work request diagnostics survive activity reload without raw upstream text (%i bytes)', async ([promptBytes, upstreamCode, status, code], t) => {
  const { store, service } = setup(t)
  const { primary } = addAccounts(store)
  const privateText = `PRIVATE_PROMPT Cookie: ${session.cookie}; UA: ${session.userAgent}; device_id=${session.query.device_id}`
  const error = new WorkRequestError(new DoubaoError(privateText, 'UPSTREAM_ERROR', status, upstreamCode), { promptBytes, toolCount: 7 })
  error.message = privateText
  const safe = publicError(error)
  assert.equal(safe.code, code)
  assert.match(safe.error, new RegExp(`${promptBytes} 字节`))
  assert.match(safe.error, /7 个/)
  if (upstreamCode) assert.match(safe.error, /710020202/)
  service.recordRequestError(error, store.account(primary.id))
  const recorded = findActivity(store, 'models.request', row => row.accountId === primary.id)
  assert.equal(recorded.errorCode, code)
  assert.equal(recorded.detail, safe.error)
  const reloaded = new DockStore(store.directory).snapshot().activities.find(row => row.id === recorded.id)
  assert.equal(reloaded?.detail, safe.error)
  assertNoCredentials(reloaded)
  assert.doesNotMatch(JSON.stringify(reloaded), /PRIVATE_PROMPT/)
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE_PROMPT|activity-private/)
})
