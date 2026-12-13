import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test, vi, type TestContext } from 'vitest'
import { BrowserLoginManager, type LoginBrowser, type LoginBrowserLaunchOptions } from '../src/auth.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { Account, DoubaoSessionSecret, SessionIdentity } from '../src/types.js'

const secret: DoubaoSessionSecret = {
  cookie: 'sessionid=private-recovery-cookie; msToken=private-recovery-token',
  userAgent: 'Offline recovery browser',
  query: { aid: '497858', device_id: 'private-recovery-device' },
  capturedAt: '2026-12-07T00:00:00.000Z',
}
const identity = { userId: 'private-recovery-user', nickname: '恢复测试账号' }

async function until(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('offline recovery did not settle')
    await delay(5)
  }
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-verification-recovery-'))
  const store = new DockStore(directory)
  store.mutate(state => { state.autoCheckin = false })
  const saved = store.saveSession(secret, identity, '恢复测试账号', 'browser')
  const account = store.account(saved.id)!
  let verifications = 0, closed = 0, launches = 0
  let pageIdentity: SessionIdentity = identity
  let pageSecret = secret
  let verificationGate: Promise<void> | undefined
  let launchedWith: LoginBrowserLaunchOptions | undefined
  const browser: LoginBrowser = {
    snapshot: async () => pageSecret,
    verifySession: async () => { verifications++; await verificationGate; return pageIdentity },
    close: async () => { closed++ },
  }
  const service = new DockService({
    store,
    createLogin: options => new BrowserLoginManager({ ...options, pollIntervalMs: 10,
      launch: async options => { launches++; launchedWith = options; return browser },
    }),
    createClient: (row: Account) => ({
      getIdentity: async () => row.identity,
      getQuota: async () => ({ available: 10, windows: [], updatedAt: new Date().toISOString() }),
      listModels: async () => [],
      streamWorkChat: () => { assert.fail('account recovery must never submit a generation') },
      testModel: () => { assert.fail('account recovery must never test a model') },
    }) as unknown as DoubaoClient,
    checkinStatusBrowser: async () => ({ status: 'pending' as const }),
  })
  const scheduler = getAccountScheduler(account.id)
  scheduler.pause(new DoubaoError('private raw error ' + secret.cookie, 'RISK_CHALLENGE', 429, undefined, true))
  t.onTestFinished(async () => {
    vi.restoreAllMocks()
    await service.dispose()
    resetAccountScheduler(account.id)
    for (const row of store.snapshot('accounts').accounts) resetAccountScheduler(row.id)
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    directory, store, account, service, scheduler,
    verifications: () => verifications, closed: () => closed, launches: () => launches,
    launchedWith: () => launchedWith,
    setPageIdentity: (value: SessionIdentity) => { pageIdentity = value },
    setPageSecret: (value: DoubaoSessionSecret) => { pageSecret = value },
    holdVerification: (gate: Promise<void>) => { verificationGate = gate },
  }
}

test('opening and cancelling account verification keeps its durable pause and waits for the user', async t => {
  const f = fixture(t), before = f.store.account(f.account.id)!.session
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.launches() === 1 && f.service.login.status().state === 'waiting')
  await delay(35)
  assert.deepEqual(f.launchedWith()?.initialSession, before)
  assert.notEqual(f.launchedWith()?.headless, true)
  assert.equal(f.service.login.status().verification, true)
  assert.equal(f.service.login.status().awaitingConfirmation, true)
  assert.equal(f.verifications(), 0, 'opening the page alone must not verify or save the account')
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  await f.service.dispatch('POST', '/login/cancel')
  assert.equal(f.service.login.status().state, 'cancelled')
  assert.equal(f.closed(), 1)
  assert.deepEqual(f.store.account(f.account.id)!.session, before)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  assert.throws(() => f.scheduler.assertAvailable(), { code: 'RISK_CHALLENGE' })
})

test('explicit confirmation verifies the restored account and only then saves and resumes it', async t => {
  const f = fixture(t), epoch = f.scheduler.epoch
  const renewed = { ...secret, cookie: 'sessionid=private-renewed-recovery-cookie' }
  f.setPageSecret(renewed)
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  assert.equal(f.verifications(), 0)
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.service.login.status().state === 'success')
  assert.equal(f.verifications(), 1)
  assert.equal(f.store.account(f.account.id)!.session.cookie, renewed.cookie)
  assert.equal(f.store.account(f.account.id)!.identity?.userId, identity.userId)
  assert.equal(f.store.snapshot('accounts').accounts.length, 1)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account), undefined)
  assert.equal(f.scheduler.epoch, epoch + 1)
  f.scheduler.assertAvailable()
})

test('confirming a different page account cannot save or resume the target and allows correction', async t => {
  const f = fixture(t), before = f.store.account(f.account.id)!.session
  f.setPageIdentity({ userId: 'private-different-page-user', nickname: '其他账号' })
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.verifications() === 1 && f.service.login.status().awaitingConfirmation === true)
  await delay(35)
  assert.equal(f.service.login.status().state, 'waiting')
  assert.equal(f.verifications(), 1, 'a mismatched account must not be polled repeatedly')
  assert.deepEqual(f.store.account(f.account.id)!.session, before)
  assert.equal(f.store.snapshot('accounts').accounts.length, 1)
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  f.setPageIdentity(identity)
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.service.login.status().state === 'success')
  assert.equal(f.verifications(), 2)
  assert.equal(f.store.requestBarrier(f.account), undefined)
})

test('a changed login cookie during verification requires confirmation again even when sessionid stays the same', async t => {
  const f = fixture(t), before = f.store.account(f.account.id)!.session
  const original = { ...secret, cookie: secret.cookie + '; sid_tt=private-original-login-cookie' }
  f.setPageSecret(original)
  let release!: () => void
  f.holdVerification(new Promise<void>(resolve => { release = resolve }))
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.verifications() === 1)
  f.setPageSecret({ ...original, cookie: original.cookie.replace('private-original-login-cookie', 'private-changed-login-cookie') })
  release()
  await until(() => f.service.login.status().awaitingConfirmation === true)
  assert.equal(f.service.login.status().state, 'waiting')
  assert.match(f.service.login.status().message, /会话已变化/)
  assert.deepEqual(f.store.account(f.account.id)!.session, before)
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  await delay(35)
  assert.equal(f.verifications(), 1, 'changed login credentials must not trigger an automatic verification retry')
})

test('a refreshed non-login token during verification may be saved without another confirmation', async t => {
  const f = fixture(t)
  let release!: () => void
  f.holdVerification(new Promise<void>(resolve => { release = resolve }))
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.verifications() === 1)
  const refreshed = { ...secret, cookie: secret.cookie.replace('private-recovery-token', 'private-refreshed-recovery-token') }
  f.setPageSecret(refreshed)
  release()
  await until(() => f.service.login.status().state === 'success')
  assert.equal(f.store.account(f.account.id)!.session.cookie, refreshed.cookie)
  assert.equal(f.verifications(), 1)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  f.scheduler.assertAvailable()
})

test('a failed durable resume retries the accepted local save without reverifying or losing the pause', async t => {
  const f = fixture(t), epoch = f.scheduler.epoch
  const renewed = { ...secret, cookie: 'sessionid=private-recovery-save-retry' }
  f.setPageSecret(renewed)
  let now = Date.now(), clears = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const save = f.store.saveRequestBarrier.bind(f.store)
  vi.spyOn(f.store, 'saveRequestBarrier').mockImplementation((account, barrier) => {
    if (!barrier && ++clears === 1) throw new Error('private disk failure')
    save(account, barrier)
  })
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => clears === 1)
  assert.equal(f.store.account(f.account.id)!.session.cookie, renewed.cookie)
  assert.equal(f.scheduler.epoch, epoch)
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  assert.equal(f.verifications(), 1)
  now += 5001
  await until(() => f.service.login.status().state === 'success')
  assert.equal(f.verifications(), 1, 'retrying a local persistence failure must not send another upstream verification')
  assert.equal(f.launches(), 1)
  assert.equal(f.scheduler.epoch, epoch + 1)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account), undefined)
})

for (const change of ['removed', 'replaced'] as const) test(`an account ${change} while its verification page is open is never recreated or overwritten`, async t => {
  const f = fixture(t)
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  const external = { ...secret, cookie: 'sessionid=private-external-new-session', capturedAt: '2026-12-08T01:00:00.000Z' }
  if (change === 'removed') await f.service.dispatch('POST', '/accounts/remove', { id: f.account.id })
  else f.store.saveSession(external, identity, '外部更新账号', 'browser')
  await f.service.dispatch('POST', '/login/confirm').catch(() => {})
  await delay(50)
  assert.notEqual(f.service.login.status().state, 'success')
  if (change === 'removed') assert.equal(f.store.account(f.account.id), undefined)
  else assert.deepEqual(f.store.account(f.account.id)!.session, external)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

for (const change of ['removed', 'replaced'] as const) test(`an account ${change} during upstream verification ends recovery without a save retry`, async t => {
  const f = fixture(t)
  let release!: () => void
  f.holdVerification(new Promise<void>(resolve => { release = resolve }))
  await f.service.dispatch('POST', '/accounts/verify', { id: f.account.id })
  await until(() => f.service.login.status().state === 'waiting')
  await f.service.dispatch('POST', '/login/confirm')
  await until(() => f.verifications() === 1)
  const external = { ...secret, cookie: 'sessionid=private-racing-updated-session', capturedAt: '2026-12-08T02:00:00.000Z' }
  if (change === 'removed') await f.service.dispatch('POST', '/accounts/remove', { id: f.account.id })
  else f.store.saveSession(external, identity, '外部更新账号', 'browser')
  const save = vi.spyOn(f.store, 'saveSession')
  release()
  await until(() => f.service.login.status().state === 'error')
  assert.match(f.service.login.status().message, /账号.*(?:移除|更新)|停止恢复/)
  assert.doesNotMatch(f.service.login.status().message, /自动重试/)
  assert.equal(save.mock.calls.length, 0)
  assert.equal(f.verifications(), 1)
  assert.equal(f.closed(), 1)
  if (change === 'removed') assert.equal(f.store.account(f.account.id), undefined)
  else assert.deepEqual(f.store.account(f.account.id)!.session, external)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

test('account request state prioritizes verification pause over cooldown without exposing raw errors', t => {
  const f = fixture(t)
  f.scheduler.backoff()
  const state = f.service.state()
  const status = state.accountRequests[f.account.id]
  assert.equal(status?.state, 'paused')
  assert.equal(status?.code, 'RISK_CHALLENGE')
  assert.equal(typeof status.message, 'string')
  assert.match(status.message, /验证|校验/)
  assert.doesNotMatch(JSON.stringify(status), /private|sessionid|msToken|raw error/)
  const report = f.service.diagnostics().report
  assert.equal(report.pausedAccountCount, 1)
  assert.equal(report.coolingAccountCount, 1)
  assert.doesNotMatch(JSON.stringify(report), /private-recovery|raw error/)
})

test('reading request status does not label a normal active generation as paused or alter its intent', t => {
  const f = fixture(t)
  resumeAccountScheduler(f.account.id)
  const operationId = f.store.beginRequestIntent(f.account)
  assert.equal(f.service.state().accountRequests[f.account.id], undefined)
  const report = f.service.diagnostics().report
  assert.equal(report.pausedAccountCount, 0)
  assert.equal(report.coolingAccountCount, 0)
  assert.equal(f.store.requestIntent(f.account)?.operationId, operationId)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  f.scheduler.assertAvailable()
  f.store.settleRequestIntent(f.account, operationId, 'completed')
})

test('cooldown status expires by time and never starts a browser or verification', t => {
  const f = fixture(t)
  resumeAccountScheduler(f.account.id)
  vi.useFakeTimers()
  t.onTestFinished(() => { vi.useRealTimers() })
  const now = Date.now()
  const cooling = f.scheduler.backoff()
  const status = f.service.state().accountRequests[f.account.id]
  assert.equal(status?.state, 'cooldown')
  assert.equal(status?.code, 'REQUEST_COOLDOWN')
  assert.equal(status?.retryAt, new Date(now + cooling.retryAfterMs).toISOString())
  assert.equal(f.service.diagnostics().report.coolingAccountCount, 1)
  vi.advanceTimersByTime(cooling.retryAfterMs)
  assert.equal(f.service.state().accountRequests[f.account.id], undefined)
  assert.equal(f.service.diagnostics().report.coolingAccountCount, 0)
  assert.equal(f.launches(), 0)
  assert.equal(f.verifications(), 0)
})

test('a missing target or premature confirmation never opens a browser or lifts a pause', async t => {
  const f = fixture(t)
  await assert.rejects(f.service.dispatch('POST', '/accounts/verify', { id: 'missing-offline-account' }))
  await assert.rejects(f.service.dispatch('POST', '/login/confirm'))
  assert.equal(f.launches(), 0)
  assert.equal(f.verifications(), 0)
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

test('there is no endpoint that blindly resumes a paused account', async t => {
  const f = fixture(t)
  for (const path of ['/resume', '/accounts/resume', '/login/resume']) {
    await assert.rejects(f.service.dispatch('POST', path, { id: f.account.id }), { code: 'NOT_FOUND' })
  }
  assert.equal(f.launches(), 0)
  assert.equal(f.verifications(), 0)
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})
