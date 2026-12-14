import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { AuthError, type BrowserLoginManager, type BrowserLoginOptions, type LoginStatus } from '../src/auth.js'
import { DockService, checkinDate, type ServiceOptions } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'

const session = { cookie: 'sessionid=automatic-offline-test', userAgent: 'Offline Browser', query: { aid: 'test', device_id: 'offline-device' }, capturedAt: '2026-12-01T00:00:00Z' }
type BrowserOptions = Parameters<NonNullable<ServiceOptions['checkinBrowser']>>[0]
type BrowserResult = Awaited<ReturnType<NonNullable<ServiceOptions['checkinBrowser']>>>
const success = (): BrowserResult => ({ status: 'success', reward: 20 })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
async function flush() { for (let i = 0; i < 40; i++) await Promise.resolve() }
async function until(check: () => boolean) { for (let i = 0; i < 100 && !check(); i++) await Promise.resolve(); assert.ok(check(), 'expected the offline operation to reach its next stage') }
function fixture(t: TestContext, count = 2, options: { enabled?: boolean; perform?: (input: BrowserOptions) => Promise<BrowserResult>; status?: ServiceOptions['checkinStatusBrowser']; createLogin?: ServiceOptions['createLogin'] } = {}) {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T01:00:00Z') })
    t.onTestFinished(() => { vi.useRealTimers() })
  }
  const directory = mkdtempSync(join(tmpdir(), 'doubao-production-auto-')), store = new DockStore(directory)
  const accounts = Array.from({ length: count }, (_, index) => {
    const saved = store.saveSession({ ...session, cookie: `sessionid=offline-${index}` }, { userId: `offline-user-${index}` }, `账号 ${index}`, 'browser')
    return store.account(saved.id)!
  })
  if (options.enabled) store.mutate(data => { data.autoCheckin = true })
  const calls: BrowserOptions[] = []
  let active = 0, maxActive = 0, nodeClaims = 0
  const service = new DockService({
    store: new DockStore(directory), createLogin: options.createLogin, checkinStatusBrowser: options.status,
    checkinBrowser: async input => {
      calls.push(input); active++; maxActive = Math.max(active, maxActive)
      try { return await (options.perform?.(input) ?? Promise.resolve(success())) }
      finally { active-- }
    },
    createClient: () => ({
      checkin: async () => { nodeClaims++; throw new Error('production must use the browser transport') },
      getQuota: async () => ({ available: 220, windows: [], updatedAt: new Date().toISOString() }),
      listModels: async () => [],
    }) as unknown as DoubaoClient,
  })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, store: service.store, accounts, calls, service, maxActive: () => maxActive, nodeClaims: () => nodeClaims }
}

test.for([false, true])('automation enabled before 09:00 Beijing time waits without consuming attempts (persisted: %s)', async (enabled, t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T17:36:26.538Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 2, { enabled })
  if (!enabled) await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.store.snapshot().checkins, {})
  assert.equal(f.store.snapshot().activities.some(activity => activity.action === 'checkin.auto'), false)
  vi.setSystemTime(new Date('2026-12-05T00:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 0, '08:00 must no longer trigger automatic check-in')
  vi.setSystemTime(new Date('2026-12-05T00:59:59.999Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 0, '08:59:59.999 is still outside the automatic window')
  vi.setSystemTime(new Date('2026-12-05T01:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2, '09:00:00 permits all saved accounts')
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2, 'completed accounts are skipped for the rest of the Beijing day')
})

test('the background timer starts check-in at 09:00 Beijing time without opening settings', async t => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-12-05T00:59:00Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 1, { enabled: true })
  await flush()
  await vi.advanceTimersByTimeAsync(59_999)
  assert.equal(f.calls.length, 0)
  await vi.advanceTimersByTimeAsync(1)
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].date, '2026-12-05')
})

test('manual check-in before 09:00 remains available and automation skips those completed accounts', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-05T00:59:59Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 2, { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 0)
  await f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  await f.service.dispatch('POST', '/checkin/all')
  assert.equal(f.calls.length, 2)
  vi.setSystemTime(new Date('2026-12-05T01:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2)
})

test('an automatic browser queued across midnight waits until the next 09:00 without consuming an attempt', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T15:59:59Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: input => { input.onClaimSubmitted!(); return gate.promise } })
  const manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[1].id })
  await until(() => f.calls.length === 1)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  const automatic = f.service.runAutoCheckin()
  await flush()
  vi.setSystemTime(new Date('2026-12-04T16:00:00Z'))
  gate.resolve(success())
  await Promise.all([manual, automatic])
  assert.equal(f.calls.length, 1, 'the queued automatic browser must not launch after midnight')
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id], undefined)
  vi.setSystemTime(new Date('2026-12-05T01:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 3, 'both accounts can check in on the next day from 09:00')
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].attempts, 1)
  assert.equal(f.maxActive(), 1)
})

test.for(['2026-12-04T16:00:00Z', '2026-12-05T00:00:00Z', '2026-12-05T00:59:59.999Z'])('an active automatic browser cannot submit before 09:00 after midnight: %s', async (claimTime, t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T15:59:59Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const gate = deferred<void>()
  let claims = 0
  const f = fixture(t, 1, { perform: async input => {
    await gate.promise
    input.onClaimSubmitted!()
    claims++
    return success()
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  vi.setSystemTime(new Date(claimTime))
  gate.resolve()
  await automatic
  assert.equal(claims, 0, 'the pre-submit barrier must stop a browser that already launched')
  assert.equal(f.calls[0].signal?.aborted, true)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id], undefined, 'a blocked claim consumes no attempt or unconfirmed-result record')
  assert.equal(new DockStore(f.directory).snapshot().checkins[f.accounts[0].id], undefined)
  vi.setSystemTime(new Date('2026-12-05T01:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2)
  assert.equal(claims, 1)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].date, '2026-12-05')
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].attempts, 1)
  await f.service.runAutoCheckin()
  assert.equal(claims, 1)
})

test('a manual waiter can submit an active automatic browser after midnight and records the actual claim day', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T15:59:59Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const gate = deferred<void>()
  let claims = 0
  const f = fixture(t, 1, { perform: async input => {
    await gate.promise
    input.onClaimSubmitted!()
    claims++
    return success()
  } })
  f.store.mutate(data => { data.checkins[f.accounts[0].id] = { date: '2026-12-04', checkedAt: '2026-12-04T14:00:00Z', status: 'error', code: 'BROWSER_NAVIGATION_FAILED', attempts: 2 } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  vi.setSystemTime(new Date('2026-12-04T16:00:00Z'))
  const manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  await flush()
  gate.resolve()
  await Promise.all([automatic, manual])
  assert.equal(f.calls.length, 1)
  assert.equal(claims, 1)
  assert.equal(f.calls[0].signal?.aborted, false, 'the explicit manual action removes the automatic time restriction')
  const recorded = f.store.snapshot().checkins[f.accounts[0].id]
  assert.equal(recorded.status, 'success')
  assert.equal(recorded.date, '2026-12-05')
  assert.equal(recorded.attempts, 1, 'the previous day\'s attempts must not carry over to the claim day')
  assert.equal(new DockStore(f.directory).snapshot().checkins[f.accounts[0].id].date, '2026-12-05')
  vi.setSystemTime(new Date('2026-12-05T01:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(claims, 1, 'automation skips the claim already completed manually that day')
})

test('a claim submitted before midnight keeps its submission day when confirmation arrives after midnight', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T15:59:59Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const gate = deferred<BrowserResult>()
  let claims = 0
  const f = fixture(t, 1, { perform: input => { input.onClaimSubmitted!(); claims++; return gate.promise } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => claims === 1)
  const automatic = f.service.runAutoCheckin()
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].date, '2026-12-04')
  vi.setSystemTime(new Date('2026-12-04T16:00:00Z'))
  gate.resolve(success())
  await automatic
  const recorded = f.store.snapshot().checkins[f.accounts[0].id]
  assert.equal(recorded.status, 'success')
  assert.equal(recorded.date, '2026-12-04', 'confirmation must not move an already submitted claim into the next day')
  assert.equal(recorded.attempts, 1)
  assert.equal(claims, 1)
})

test('production manual requests and automatic batches share one browser queue across accounts', async t => {
  const gates = Array.from({ length: 3 }, () => deferred<BrowserResult>())
  const f = fixture(t, 3, { perform: input => gates[Number(input.expectedUserId!.split('-').at(-1))].promise })
  const first = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  await until(() => f.calls.length === 1)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  const automatic = f.service.runAutoCheckin()
  const second = f.service.dispatch('POST', '/checkin', { id: f.accounts[1].id })
  await flush(); assert.equal(f.calls.length, 1)
  gates[0].resolve(success()); await until(() => f.calls.length === 2)
  gates[1].resolve(success()); await until(() => f.calls.length === 3)
  gates[2].resolve(success()); await Promise.all([first, second, automatic])
  assert.deepEqual(f.calls.map(call => call.expectedUserId), f.accounts.map(account => account.identity!.userId))
  assert.equal(f.maxActive(), 1, 'separate entry points never overlap real browser processes')
  assert.equal(f.nodeClaims(), 0)
})

test.for(['manual-first', 'auto-first'] as const)('disabling automation preserves an explicit same-account manual request: %s', async (order, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: () => gate.promise })
  let manual: Promise<Record<string, unknown>>
  if (order === 'manual-first') {
    manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
    await until(() => f.calls.length === 1)
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  } else {
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
    await until(() => f.calls.length === 1)
    manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  }
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  assert.equal(f.calls[0].signal?.aborted, false, 'an explicit manual waiter retains the shared operation')
  gate.resolve(success()); await Promise.all([manual, automatic])
  assert.equal(f.calls.length, 1, 'the remaining automatic account is left untouched')
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
  assert.equal(f.store.snapshot().checkins[f.accounts[1].id], undefined)
  assert.equal(f.store.snapshot().activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20, 'the shared claim is recorded once even when automation stops')
})

test('manual check-in waits for a cancelled automatic browser to close before starting a fresh request', async t => {
  const cleanup = deferred<void>()
  let attempts = 0
  const f = fixture(t, 1, { perform: async input => {
    if (attempts++ === 0) {
      await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
      await cleanup.promise
      throw new AuthError('签到已取消。', 'ABORTED', 499)
    }
    return success()
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  const manual = f.service.dispatch('POST', '/checkin/all')
  await flush()
  assert.equal(f.calls.length, 1, 'the previous browser must finish cleanup first')
  cleanup.resolve()
  const result = await manual
  await automatic
  assert.equal(result.failed, 0)
  assert.equal(result.succeeded, 1)
  assert.equal(f.calls.length, 2, 'the manual action starts a new operation instead of inheriting ABORTED')
  assert.equal(f.maxActive(), 1)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
})

test.for(['manual-first', 'auto-first', 'manual-only'] as const)('one shared claim contributes its reward to only one activity: %s', async (order, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 1, { perform: () => gate.promise })
  let first: Promise<unknown>, second: Promise<unknown>
  if (order === 'auto-first') {
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
    first = f.service.runAutoCheckin()
    second = f.service.dispatch('POST', '/checkin/all')
  } else {
    first = f.service.dispatch('POST', '/checkin/all')
    await until(() => f.calls.length === 1)
    if (order === 'manual-first') {
      await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
      second = f.service.runAutoCheckin()
    } else second = f.service.dispatch('POST', '/checkin/all')
  }
  await until(() => f.calls.length === 1)
  gate.resolve(success())
  await Promise.all([first, second])
  const activities = f.store.snapshot().activities.filter(activity => activity.items)
  const items = activities.flatMap(activity => activity.items ?? [])
  assert.equal(f.calls.length, 1)
  assert.equal(activities.length, 2, 'both requested operations remain visible')
  assert.equal(items.filter(item => item.outcome === 'success').length, 1)
  assert.equal(items.filter(item => item.outcome === 'already').length, 1)
  assert.equal(items.reduce((sum, item) => sum + (item.reward ?? 0), 0), 20)
  assert.equal(activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].reward, 20)
})

test('cancelling an unconfirmed submitted claim retains its attempts and blocks automatic retries after re-enabling', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T01:00:00Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
    throw new AuthError('尚未确认签到及奖励结果，请在官方页面检查。', 'CHECKIN_UNCONFIRMED', 502)
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  const beforeCancellation = new DockStore(f.directory).snapshot().checkins[f.accounts[0].id]
  assert.equal(beforeCancellation.code, 'CHECKIN_UNCONFIRMED', 'the retry barrier is durable before forwarding a claim')
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  await automatic
  const cancelled = f.store.snapshot().checkins[f.accounts[0].id]
  assert.equal(cancelled.code, 'CHECKIN_UNCONFIRMED')
  assert.equal(cancelled.attempts, 1)
  assert.ok(f.store.snapshot().activities.some(activity => activity.items?.some(item => item.errorCode === 'CHECKIN_UNCONFIRMED')))
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  vi.setSystemTime(new Date('2026-12-03T04:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1, 'enabling again cannot bypass manual confirmation or reset attempts')
  assert.deepEqual(f.store.snapshot().checkins[f.accounts[0].id], cancelled)
})

test('disposing after submission preserves the review barrier across plugin restart', async t => {
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
    throw new AuthError('尚未确认签到及奖励结果。', 'CHECKIN_UNCONFIRMED', 502)
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispose()
  await automatic
  const restored = new DockStore(f.directory)
  assert.equal(restored.snapshot().autoCheckin, true)
  assert.equal(restored.snapshot().checkins[f.accounts[0].id].code, 'CHECKIN_UNCONFIRMED')
  let retries = 0
  const restarted = new DockService({ store: restored, checkinBrowser: async () => { retries++; return success() } })
  try {
    await restarted.runAutoCheckin()
    assert.equal(retries, 0, 'reloading the plugin must not resubmit an uncertain claim')
  } finally { await restarted.dispose() }
})

test('a confirmed claim survives cancellation during cleanup and is recorded once', async t => {
  const cleanup = deferred<BrowserResult>()
  const f = fixture(t, 1, { perform: input => { input.onClaimSubmitted!(); return cleanup.promise } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  cleanup.resolve(success())
  await automatic
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
  assert.equal(f.store.snapshot().activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1)
})

test.for(['RISK_CONTROL', 'CHECKIN_UNCONFIRMED', 'CHECKIN_REWARD_FAILED'] as const)('an automatic batch rechecks a waiting account after its status changes: %s', async (code, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: () => gate.promise })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  f.store.mutate(data => { data.checkins[f.accounts[1].id] = { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', attempts: 1, code } })
  gate.resolve(success()); await automatic
  assert.equal(f.calls.length, 1, 'the batch must honor the newer manual-review status')
  assert.equal(f.store.snapshot().checkins[f.accounts[1].id].code, code)
})

test.for(['CHECKIN_UNCONFIRMED', 'CHECKIN_REWARD_FAILED', 'BROWSER_PROTOCOL', 'BROWSER_CLOSED', 'BROWSER_CLEANUP_FAILED'] as const)('production automation does not retry an outcome requiring manual confirmation: %s', async (code, t) => {
  const start = new Date('2026-12-02T01:00:00Z').getTime()
  vi.useFakeTimers({ toFake: ['Date'], now: start }); t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 1, { perform: async () => { throw new AuthError('请人工核对签到结果', code, 502) } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true }); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1); assert.equal(f.store.snapshot().checkins[f.accounts[0].id].code, code)
  for (let hour = 1; hour <= 4; hour++) { vi.setSystemTime(start + hour * 3_600_000); await f.service.runAutoCheckin() }
  assert.equal(f.calls.length, 1)
  vi.setSystemTime(new Date('2026-12-02T16:01:00Z')); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1, 'the next Beijing day still waits until 09:00')
  vi.setSystemTime(new Date('2026-12-03T01:00:00Z')); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2, 'the next Beijing day permits a new activity-state check from 09:00')
})

test('persisted production automation waits for login completion and then runs without opening settings', async t => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-12-02T01:00:00Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  let status: LoginStatus = { state: 'waiting', message: '离线登录中' }, loginOptions!: BrowserLoginOptions
  const f = fixture(t, 1, { enabled: true, createLogin: options => {
    loginOptions = options
    return { status: () => ({ ...status }), cancel: async () => ({ state: 'cancelled', message: '离线结束' }) } as unknown as BrowserLoginManager
  } })
  await flush(); assert.equal(f.calls.length, 0)
  await vi.advanceTimersByTimeAsync(60_000); assert.equal(f.calls.length, 0)
  await loginOptions.onSession({ ...session, cookie: 'sessionid=offline-renewed' }, { userId: 'offline-user-0' })
  await flush(); assert.equal(f.calls.length, 0, 'the session callback still occurs while login is waiting')
  status = { state: 'success', message: '离线登录完成' }
  await vi.advanceTimersByTimeAsync(60_000); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].session.cookie, 'sessionid=offline-renewed')
  assert.equal(new DockStore(f.directory).snapshot().autoCheckin, true)
  await f.service.dispose(); await vi.advanceTimersByTimeAsync(24 * 3_600_000)
  assert.equal(f.calls.length, 1, 'disposal removes the automatic timer')
})

test.for(['CHECKIN_UPSTREAM_ERROR','RATE_LIMITED','TIMEOUT','BRIDGE_TRANSPORT'] as const)('an error after forwarding a claim retains manual review instead of retrying automatically: %s',async(code,t)=>{
 const f=fixture(t,1,{perform:async input=>{input.onClaimSubmitted!();throw new AuthError('offline failure',code,502)}})
 await f.service.dispatch('POST','/checkin/settings',{enabled:true});await f.service.runAutoCheckin()
 const claim=f.store.snapshot().checkins[f.accounts[0].id]
 assert.equal(claim.code,'CHECKIN_UNCONFIRMED');assert.equal(claim.attempts,1)
 assert.equal(new DockStore(f.directory).snapshot().checkins[f.accounts[0].id].code,'CHECKIN_UNCONFIRMED')
 vi.setSystemTime(Date.now()+4*60*60*1000);await f.service.runAutoCheckin()
 assert.equal(f.calls.length,1,'a normal upstream error cannot erase the submitted-claim review barrier')
})

test('an upstream failure before forwarding remains eligible for a bounded automatic retry',async t=>{
 const f=fixture(t,1,{perform:async()=>{throw new AuthError('offline failure','CHECKIN_UPSTREAM_ERROR',502)}})
 await f.service.dispatch('POST','/checkin/settings',{enabled:true});await f.service.runAutoCheckin()
 assert.equal(f.store.snapshot().checkins[f.accounts[0].id].code,'CHECKIN_UPSTREAM_ERROR')
 vi.setSystemTime(Date.now()+60*60*1000);await f.service.runAutoCheckin()
 assert.equal(f.calls.length,2);assert.equal(f.store.snapshot().checkins[f.accounts[0].id].attempts,2)
})

test.for(['CHECKIN_UNCONFIRMED','CHECKIN_REWARD_FAILED'] as const)('a manual status-query failure cannot downgrade an existing %s barrier',async(code,t)=>{
 const f=fixture(t,1,{status:async()=>{throw new AuthError('offline query failed','CHECKIN_UPSTREAM_ERROR',502)}})
 f.store.mutate(d=>{d.checkins[f.accounts[0].id]={date:checkinDate(),checkedAt:new Date().toISOString(),status:'error',code,attempts:2}})
 const query=await f.service.dispatch('POST','/checkin/status',{id:f.accounts[0].id})
 assert.equal((query.checkinCheck as {status:string}).status,'error')
 assert.equal(f.store.snapshot().checkins[f.accounts[0].id].code,code)
 assert.equal(f.store.snapshot().checkins[f.accounts[0].id].attempts,2)
 await assert.rejects(f.service.dispatch('POST','/checkin',{id:f.accounts[0].id}),(error:{code?:string})=>error.code==='CHECKIN_REVIEW_REQUIRED')
 await f.service.dispatch('POST','/checkin/settings',{enabled:true});await f.service.runAutoCheckin()
 assert.equal(f.calls.length,0)
})

test('an unknown pre-submit error waits for a read-only pending confirmation before manual retry',async t=>{
 let claims=0
 const f=fixture(t,1,{status:async()=>({status:'pending'}),perform:async()=>{if(claims++===0)throw new Error('unknown offline failure');return success()}})
 const id=f.accounts[0].id
 await assert.rejects(f.service.dispatch('POST','/checkin',{id}))
 assert.equal(f.store.snapshot().checkins[id].code,'UPSTREAM_ERROR')
 assert.equal(f.service.state().checkinPlans[id].state,'review')
 await f.service.dispatch('POST','/checkin/settings',{enabled:true});await f.service.runAutoCheckin()
 assert.equal(f.calls.length,1,'an unknown error is never automatically retried')
 assert.equal(f.store.snapshot().checkins[id].attempts,1)
 vi.advanceTimersByTime(1)
 const query=await f.service.dispatch('POST','/checkin/status',{id})
 assert.equal((query.checkinCheck as {status:string}).status,'pending')
 assert.equal(f.service.state().checkinPlans[id].state,'retry')
 const retried=await f.service.dispatch('POST','/checkin',{id})
 assert.equal((retried.checkin as {status:string}).status,'success')
 assert.equal(f.store.snapshot().checkins[id].attempts,2)
 assert.equal(f.calls.length,2)
})

test.for(['already', 'unavailable'] as const)('a queued manual browser starting after midnight records %s on the new Beijing day', async (status, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: async input => {
    if (input.expectedUserId === 'offline-user-1') return { status }
    input.onClaimSubmitted!()
    return gate.promise
  } })
  vi.setSystemTime(new Date('2026-12-04T15:59:59Z'))
  const id = f.accounts[1].id
  f.store.mutate(d => { d.checkins[id] = { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', attempts: 2 } })
  const first = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  await until(() => f.calls.length === 1)
  const next = f.service.dispatch('POST', '/checkin', { id })
  vi.setSystemTime(new Date('2026-12-04T16:00:01Z'))
  gate.resolve(success())
  await Promise.all([first, next])
  const checkin = f.store.snapshot().checkins[id]
  assert.equal(checkin.date, '2026-12-05')
  assert.equal(checkin.status, status)
  assert.equal(checkin.attempts, 1)
})

test('a new Beijing day manual request waits for yesterday’s confirmed claim and then shares today’s attempt', async t => {
  const gate = deferred<BrowserResult>()
  let submitted = 0
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    if (++submitted === 1) return gate.promise
    return success()
  } })
  vi.setSystemTime(new Date('2026-12-04T15:59:59Z'))
  const id = f.accounts[0].id, start = () => f.service.dispatch('POST', '/checkin', { id })
  const old = start()
  await until(() => submitted === 1)
  vi.setSystemTime(new Date('2026-12-04T16:00:01Z'))
  const today = [start(), start()]
  assert.equal(submitted, 1)
  gate.resolve(success())
  const [yesterday, ...current] = await Promise.all([old, ...today])
  assert.equal((yesterday.checkin as { date: string }).date, '2026-12-04')
  for (const result of current) assert.equal((result.checkin as { date: string }).date, '2026-12-05')
  assert.equal(submitted, 2)
  assert.equal(f.store.snapshot().checkins[id].attempts, 1)
  assert.equal(f.maxActive(), 1)
})

test('a manual waiter after midnight cannot replay an unconfirmed submission from the previous day', async t => {
  const gate = deferred<void>()
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    await gate.promise
    throw new Error('offline response was lost')
  } })
  vi.setSystemTime(new Date('2026-12-04T15:59:59Z'))
  const id = f.accounts[0].id
  const start = () => assert.rejects(f.service.dispatch('POST', '/checkin', { id }), { code: 'CHECKIN_UNCONFIRMED' })
  const original = start()
  await until(() => f.calls.length === 1)
  vi.setSystemTime(new Date('2026-12-04T16:00:01Z'))
  const waiter = start()
  gate.resolve()
  await Promise.all([original, waiter])
  assert.equal(f.calls.length, 1)
  const checkin = f.store.snapshot().checkins[id]
  assert.equal(checkin.date, '2026-12-04')
  assert.equal(checkin.code, 'CHECKIN_UNCONFIRMED')
})

test('a status read that started before a claim cannot release the later submission barrier', async t => {
  const read = deferred<{ status: 'pending' }>()
  let reading = false
  const f = fixture(t, 1, {
    status: async () => { reading = true; return read.promise },
    perform: async input => { input.onClaimSubmitted!(); throw new Error('unconfirmed') },
  })
  const id = f.accounts[0].id
  const query = f.service.dispatch('POST', '/checkin/status', { id })
  await until(() => reading)
  const claim = assert.rejects(f.service.dispatch('POST', '/checkin', { id }), { code: 'CHECKIN_UNCONFIRMED' })
  await flush()
  assert.equal(f.calls.length, 0)
  vi.advanceTimersByTime(100)
  read.resolve({ status: 'pending' })
  await Promise.all([query, claim])
  assert.equal(f.service.state().checkinPlans[id].state, 'review')
  await assert.rejects(f.service.dispatch('POST', '/checkin', { id }), { code: 'CHECKIN_REVIEW_REQUIRED' })
  assert.equal(f.calls.length, 1)
})

test('a batch reports confirmed and unavailable rows, omits unsafe retries and only dispatches pending accounts', async t => {
  const f = fixture(t, 5)
  const [done, review, blocked, pending, unavailable] = f.accounts
  const stamp = { date: checkinDate(), checkedAt: new Date().toISOString() }
  f.store.mutate(s => {
    s.checkins[done.id] = { ...stamp, status: 'success', reward: 10 }
    s.checkins[review.id] = { ...stamp, status: 'error', code: 'CHECKIN_UNCONFIRMED' }
    s.checkins[blocked.id] = { ...stamp, status: 'error', code: 'UNRECOGNIZED_FAILURE' }
    s.checkinChecks[unavailable.id] = { ...stamp, status: 'unavailable' }
  })
  const result = await f.service.dispatch('POST', '/checkin/all')
  assert.deepEqual(f.calls.map(c => c.expectedUserId), [pending.identity!.userId])
  const rows = result.results as {accountId:string; checkin:{status:string}}[]
  assert.deepEqual(rows.map(r => [r.accountId, r.checkin.status]), [[done.id, 'already'], [pending.id, 'success'], [unavailable.id, 'unavailable']])
  assert.equal(result.reviewCount, 1)
  assert.equal(result.blockedCount, 1)
  assert.equal(result.skipped, 1)
  vi.advanceTimersByTime(2 * 60 * 60 * 1000)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1)
})

test('a fresh read after a submitted-but-unconfirmed claim enables only the manual retry', async t => {
  let forwarded = 0
  const f = fixture(t, 1, {
    status: async () => ({ status: 'pending' }),
    perform: async input => {
      input.onClaimSubmitted!()
      if (++forwarded === 1) throw new Error('offline unconfirmed')
      return success()
    },
  })
  const id = f.accounts[0].id
  await assert.rejects(f.service.dispatch('POST', '/checkin', { id }), { code: 'CHECKIN_UNCONFIRMED' })
  assert.equal((await f.service.dispatch('POST', '/checkin/all')).reviewCount, 1)
  vi.advanceTimersByTime(2 * 60 * 60 * 1000)
  assert.equal((await f.service.dispatch('POST', '/checkin/status', { id })).confirmedPending, true)
  assert.equal(f.service.state().checkinPlans[id].state, 'retry')
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(forwarded, 1)
  await f.service.dispatch('POST', '/checkin', { id })
  assert.equal(forwarded, 2)
  assert.equal(f.service.state().checkinPlans[id].state, 'done')
})
