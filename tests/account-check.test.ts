import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { DockStore } from '../src/store.js'
import { ACCOUNT_CHECK_INTERVAL_MS, DockService, type ServiceOptions } from '../src/service.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import type { Account, Health, QuotaSummary, SessionIdentity } from '../src/types.js'

const now = Date.parse('2026-12-03T02:00:00.000Z')
const session = { cookie: 'sessionid=check-fixture', userAgent: 'Fixture Browser', query: { aid: 'fixture', device_id: 'fixture-device' }, capturedAt: new Date(now).toISOString() }
function fixture(t: TestContext, identity?: (account: Account) => Promise<SessionIdentity>, quota?: () => Promise<QuotaSummary>, observation?: ServiceOptions['checkinStatusBrowser'], claim?: ServiceOptions['checkinBrowser']) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const dir = mkdtempSync(join(tmpdir(), 'doubao-daily-check-'))
  const store = new DockStore(dir), services: DockService[] = [], checks: string[] = [], quotas: string[] = [], checkinReads: string[] = []
  const accounts = ['first', 'second'].map(userId => store.saveSession({ ...session, cookie: `sessionid=${userId}-fixture` }, { userId }, userId, 'browser'))
  const reopen = () => {
    const service = new DockService({ store: services.length ? new DockStore(dir) : store, accountSwitchSupported: true, createClient: account => ({
      getIdentity: async () => { checks.push(account.id); return identity ? identity(account) : { userId: account.identity?.userId } },
      getQuota: async () => { quotas.push(account.id); return quota ? quota() : { available: 42, windows: [], updatedAt: new Date().toISOString() } },
    }) as unknown as DoubaoClient, checkinStatusBrowser: async options => {
      checkinReads.push(options.expectedUserId!)
      return observation ? observation(options) : { status: 'pending' }
    }, checkinBrowser: claim ?? (async () => { throw new Error('unexpected reward claim') }) })
    services.push(service); return service
  }
  t.onTestFinished(async () => { for (const service of services) await service.dispose(); rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })
  return { store, accounts, checks, quotas, checkinReads, reopen, service: reopen() }
}

test('automatic checks reuse persisted results for 24 hours, while manual checks remain available', async t => {
  const { store, service, accounts, checks, quotas, reopen } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, accounts.map(account => account.id))
  assert.deepEqual(quotas, checks)
  const checked = store.snapshot()
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(store.snapshot(), checked, 'a skipped check must not update timestamps or create activity')
  const restarted = reopen()
  vi.setSystemTime(now + ACCOUNT_CHECK_INTERVAL_MS - 1)
  await restarted.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2, 'plugin restart must not reset the daily limit')
  await restarted.dispatch('POST', '/accounts/check', {})
  await restarted.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  assert.equal(checks.length, 5, 'each completed manual check must still reach upstream')
})

test('restarting retains every account quota while fresh daily checks skip upstream probes', async t => {
  const { service, accounts, checks, quotas, reopen } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const before = service.state()
  const activeId = before.activeAccountId, backupId = accounts.find(account => account.id !== activeId)!.id
  const backupQuota = before.accounts.find(account => account.id === backupId)!.quota
  assert.ok(backupQuota)
  vi.setSystemTime(now + 60_000)
  const restarted = reopen()
  await restarted.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(restarted.state().accounts, before.accounts, 'a restart must preserve displayed balances for non-active accounts as well as their fresh health')
  assert.equal(checks.length, accounts.length)
  assert.equal(quotas.length, accounts.length, 'restoring cached balances must not add automatic upstream calls')
  await restarted.dispatch('GET', '/quota')
  assert.equal(quotas.length, accounts.length + 1, 'the settings page may refresh the active quota independently')
  assert.equal(quotas.at(-1), activeId)
  assert.deepEqual(restarted.state().accounts.find(account => account.id === backupId)!.quota, backupQuota)
})

test('automatic checks only recheck expired accounts and include the exact 24-hour boundary', async t => {
  const { store, service, accounts, checks } = fixture(t)
  store.mutate(d => {
    d.health[accounts[0].id] = { state: 'available', checkedAt: new Date(now - ACCOUNT_CHECK_INTERVAL_MS).toISOString() }
    d.health[accounts[1].id] = { state: 'available', checkedAt: new Date(now - ACCOUNT_CHECK_INTERVAL_MS + 1).toISOString() }
  })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [accounts[0].id])
  vi.setSystemTime(now + 1)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, accounts.map(account => account.id))
})

test.for(['available', 'credentials', 'rate_limited', 'network', 'error'] as const)('recent %s results do not trigger repeated automatic retries', async (state, t) => {
  const { store, service, accounts, checks } = fixture(t)
  const health: Health = { state, checkedAt: new Date(now - 1).toISOString() }
  store.mutate(d => { for (const account of accounts) d.health[account.id] = health })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [])
  assert.deepEqual(store.publicAccounts().map(account => account.health), [health, health])
})

test.for([
  { state: 'unknown', checkedAt: new Date(now).toISOString() },
  { state: 'available', checkedAt: 'not-a-date' },
  { state: 'available', checkedAt: new Date(now + 1).toISOString() },
  undefined,
] as Array<Health | undefined>)('unknown, missing and invalid check times remain due: %j', async (health, t) => {
  const { store, service, accounts, checks } = fixture(t)
  if (health) store.mutate(d => { d.health[accounts[0].id] = health })
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.deepEqual(checks, [accounts[0].id])
  assert.equal(store.snapshot().health[accounts[0].id].state, 'available')
})

test('simultaneous page openings share one in-flight check per account and session', async t => {
  let release: (() => void) | undefined
  let hold = true
  const { service, checks } = fixture(t, async account => {
    if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve }) }
    return { userId: account.identity?.userId }
  })
  const first = service.dispatch('POST', '/accounts/check', { automatic: true })
  const second = service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 1)
  assert.ok(release); release()
  assert.deepEqual(await first, await second)
  assert.equal(checks.length, 2)
})

test('failed checks are cached as failures rather than retried on every opening', async t => {
  const { service, store, checks } = fixture(t, async () => { throw new DoubaoError('fixture expired', 'AUTH', 401) })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.ok(store.publicAccounts().every(account => account.health?.state === 'credentials'))
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2)
  await service.dispatch('POST', '/accounts/check', {})
  assert.equal(checks.length, 4)
})

test('renewing a session invalidates its daily check without rechecking unrelated accounts', async t => {
  const { service, store, accounts, checks } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const renewed = store.saveSession({ ...session, cookie: 'sessionid=renewed-fixture' }, { userId: 'first' }, 'first', 'browser')
  assert.equal(renewed.id, accounts[0].id)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [accounts[0].id, accounts[1].id, accounts[0].id])
})

test('real authentication failures mark the bound account immediately and ignore obsolete sessions', async t => {
  const { service, store, accounts, checks } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const original = store.account(accounts[0].id)!
  await service.dispatch('POST', '/accounts/activate', { id: accounts[1].id })
  service.reportAccountError(original, new DoubaoError('fixture expired', 'AUTH', 401))
  assert.equal(store.snapshot().health[accounts[0].id].state, 'credentials')
  assert.equal(store.snapshot().health[accounts[1].id].state, 'available')
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2, 'an observed authentication failure must not trigger another probe')
  const before = store.snapshot()
  service.reportAccountError(original, new DoubaoError('fixture offline', 'TRANSPORT', 502))
  assert.deepEqual(store.snapshot(), before)
  store.saveSession({ ...session, cookie: 'sessionid=renewed-fixture' }, { userId: 'first' }, 'first', 'browser')
  const renewed = store.snapshot()
  service.reportAccountError(original, new DoubaoError('old fixture expired', 'AUTH', 401))
  assert.deepEqual(store.snapshot(), renewed)
  const current = store.account(accounts[0].id)!
  await service.dispose()
  service.reportAccountError(current, new DoubaoError('disposed fixture expired', 'AUTH', 401))
  assert.deepEqual(store.snapshot(), renewed)
})

test('automatic-check flags are validated before any upstream calls', async t => {
  const { service, checks } = fixture(t)
  await assert.rejects(service.dispatch('POST', '/accounts/check', { automatic: 'true' }), /布尔值/)
  assert.deepEqual(checks, [])
})

test.for(['identity', 'quota'] as const)('an in-flight %s check cannot overwrite a newer real authentication failure', async (phase, t) => {
  let release: (() => void) | undefined
  let entered: (() => void) | undefined
  const started = new Promise<void>(resolve => { entered = resolve })
  const wait = () => new Promise<void>(resolve => { release = resolve; entered!() })
  const { service, store, accounts } = fixture(t,
    async account => { if (phase === 'identity') await wait(); return { userId: account.identity?.userId } },
    async () => { if (phase === 'quota') await wait(); return { windows: [], updatedAt: new Date().toISOString() } },
  )
  const pending = service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  await started
  assert.ok(release)
  service.reportAccountError(store.account(accounts[0].id)!, new DoubaoError('fixture expired', 'AUTH', 401))
  const observed = store.snapshot().health[accounts[0].id]
  release()
  const result = await pending
  assert.deepEqual(result.health, observed, 'even failures in the same millisecond take precedence over the pending probe')
  assert.deepEqual(store.snapshot().health[accounts[0].id], observed)
})

test.for(['pending', 'already', 'unavailable'] as const)('account checks read and persist the official %s daily status without claiming', async (status, t) => {
  const { service, store, accounts, checkinReads, reopen } = fixture(t, undefined, undefined, async () => ({ status }))
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  const observed = store.publicAccounts()[0].checkinCheck
  assert.equal(observed?.date, '2026-12-03')
  assert.equal(observed?.status, status)
  assert.equal(observed?.checkedAt, new Date(now).toISOString())
  assert.equal(store.snapshot().health[accounts[0].id].state, 'available')
  assert.deepEqual(checkinReads, ['first'])
  assert.equal(store.snapshot().autoCheckin, false)
  assert.equal(store.snapshot().activities.some(activity => activity.action === 'checkin.manual' || activity.action === 'checkin.auto'), false, 'observations must not be logged as reward claims')
  assert.deepEqual(reopen().state().accounts[0].checkinCheck, observed)
})

test('a failed daily-status query keeps login healthy and preserves an uncertain claim and its retry barrier', async t => {
  const { service, store, accounts, checkinReads } = fixture(t, undefined, undefined, async () => { throw new DoubaoError('private-session private-upstream-text', 'TRANSPORT', 502) })
  const uncertain = { date: '2026-12-03', checkedAt: new Date(now - 1000).toISOString(), status: 'error' as const, code: 'CHECKIN_UNCONFIRMED', attempts: 2, message: '请先核对领取结果。' }
  store.mutate(d => { d.checkins[accounts[0].id] = uncertain })
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.equal(store.snapshot().health[accounts[0].id].state, 'available')
  assert.deepEqual(store.snapshot().checkins[accounts[0].id], uncertain)
  const observed = store.publicAccounts()[0].checkinCheck
  assert.equal(observed?.status, 'error')
  assert.ok(observed?.message)
  assert.doesNotMatch(JSON.stringify(service.state()), /private-session|private-upstream-text/)
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.equal(checkinReads.length, 1, 'opening settings again must not retry a failed observation immediately')
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  assert.equal(checkinReads.length, 2, 'an explicit account check may retry the observation')
  assert.deepEqual(store.snapshot().checkins[accounts[0].id], uncertain)
})

test('a pending daily-status observation does not reset claim attempts or review requirements', async t => {
  const { service, store, accounts } = fixture(t)
  const uncertain = { date: '2026-12-03', checkedAt: new Date(now - 1000).toISOString(), status: 'error' as const, code: 'CHECKIN_UNCONFIRMED', attempts: 3 }
  store.mutate(d => { d.checkins[accounts[0].id] = uncertain })
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  assert.equal(store.publicAccounts()[0].checkinCheck?.status, 'pending')
  assert.deepEqual(store.snapshot().checkins[accounts[0].id], uncertain)
})

test('an expired session observed during the daily-status query also invalidates the account login state', async t => {
  const { service, store, accounts, checkinReads } = fixture(t, undefined, undefined, async () => { throw new DoubaoError('fixture rejected', 'AUTH', 401) })
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.equal(store.snapshot().health[accounts[0].id].state, 'credentials')
  assert.equal(store.publicAccounts()[0].checkinCheck?.status, 'error')
  assert.equal(store.publicAccounts()[0].checkinCheck?.code, 'SESSION_EXPIRED')
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.equal(checkinReads.length, 1)
})

test('an already-checked-in observation skips manual and automatic claims without counting historical rewards', async t => {
  let claims = 0
  const { service, store, accounts } = fixture(t, undefined, undefined,
    async () => ({ status: 'already', reward: 200 }),
    async () => { claims++; return { status: 'success', reward: 200 } },
  )
  await service.dispatch('POST', '/accounts/check', {})
  const manual = await service.dispatch('POST', '/checkin', { id: accounts[0].id })
  assert.equal((manual.checkin as { status: string }).status, 'already')
  assert.equal((manual.checkin as { reward?: number }).reward, undefined)
  const activity = store.snapshot().activities.find(item => item.action === 'checkin.manual')!
  assert.equal(activity.items?.[0].outcome, 'already')
  assert.equal(activity.items?.[0].reward, undefined)
  assert.equal(activity.reward, undefined, 'an observed prior reward must not appear as newly earned credits')
  await service.dispatch('POST', '/checkin/settings', { enabled: true })
  await service.runAutoCheckin()
  assert.equal(claims, 0)
  assert.deepEqual(store.snapshot().checkins, {}, 'observation-only skips must not create reward attempts')
})

test.for(['pending', 'unavailable', 'error'] as const)('a %s observation preserves review barriers while allowing only eligible automatic claims', async (status, t) => {
  const claims: string[] = []
  const { service, store, accounts } = fixture(t, undefined, undefined,
    async () => {
      if (status === 'error') throw new DoubaoError('fixture query offline', 'TRANSPORT', 502)
      return { status }
    },
    async options => { claims.push(options.expectedUserId!); return { status: 'success', reward: 200 } },
  )
  const uncertain = { date: '2026-12-03', checkedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(), status: 'error' as const, code: 'CHECKIN_UNCONFIRMED', attempts: 2 }
  store.mutate(d => { d.checkins[accounts[0].id] = uncertain })
  await service.dispatch('POST', '/accounts/check', {})
  assert.deepEqual(store.snapshot().checkins[accounts[0].id], uncertain)
  assert.equal(store.snapshot().checkins[accounts[1].id], undefined, 'a status query must not consume a claim attempt')
  await service.dispatch('POST', '/checkin/settings', { enabled: true })
  await service.runAutoCheckin()
  assert.deepEqual(store.snapshot().checkins[accounts[0].id], uncertain, 'automatic check-in must retain an existing unconfirmed-claim barrier')
  assert.deepEqual(claims, status === 'unavailable' ? [] : ['second'])
  if (status === 'unavailable') {
    const manual = await service.dispatch('POST', '/checkin', { id: accounts[1].id })
    assert.equal((manual.checkin as { status: string }).status, 'success', 'an unavailable observation suppresses automatic attempts but permits an explicit retry')
    assert.deepEqual(claims, ['second'])
  }
  assert.equal(store.snapshot().checkins[accounts[1].id].attempts, 1, 'only the actual claim consumes the retry budget')
})

test('Beijing midnight refreshes daily status independently of the 24-hour login cache', async t => {
  const { service, accounts, checks, quotas, checkinReads, reopen } = fixture(t)
  vi.setSystemTime(Date.parse('2026-12-03T15:59:59.999Z'))
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const health = service.state().accounts.map(account => account.health)
  const restarted = reopen()
  vi.setSystemTime(Date.parse('2026-12-03T16:00:00.000Z'))
  await restarted.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, accounts.length, 'fresh login validation must remain cached after midnight')
  assert.equal(quotas.length, accounts.length, 'daily observations must not force an unrelated balance refresh')
  assert.deepEqual(checkinReads, ['first', 'second', 'first', 'second'])
  assert.deepEqual(restarted.state().accounts.map(account => account.health), health)
  assert.ok(restarted.state().accounts.every(account => account.checkinCheck?.date === '2026-12-04'))
})

test('concurrent account checks share the pending daily-status query and expose progress until it finishes', async t => {
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const { service, accounts, checks, checkinReads } = fixture(t, undefined, undefined, async () => {
    await new Promise<void>(resolve => { release = resolve; entered() })
    return { status: 'pending' }
  })
  const first = service.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  await started
  assert.deepEqual(service.state().accountCheckingIds, [accounts[0].id])
  const second = service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.equal(checks.length, 1)
  assert.equal(checkinReads.length, 1)
  release()
  assert.deepEqual(await first, await second)
  assert.deepEqual(service.state().accountCheckingIds, [])
})

test.for(['renew', 'remove', 'dispose'] as const)('daily-status results are discarded after the account changes: %s', async (action, t) => {
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const { service, store, accounts } = fixture(t, undefined, undefined, async () => {
    await new Promise<void>(resolve => { release = resolve; entered() })
    return { status: 'already' }
  })
  const pending = service.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  const rejected = assert.rejects(pending, (error: unknown) => {
    assert.equal((error as { code?: string }).code, action === 'dispose' ? 'DISPOSED' : 'ACCOUNT_CHANGED')
    return true
  })
  await started
  if (action === 'renew') store.saveSession({ ...session, cookie: 'sessionid=renewed-status-fixture' }, { userId: 'first' }, 'first', 'browser')
  else if (action === 'remove') await service.dispatch('POST', '/accounts/remove', { id: accounts[0].id })
  else await service.dispose()
  const before = store.snapshot()
  release()
  await rejected
  assert.deepEqual(store.snapshot(), before, 'an obsolete observation must not restore check-in status or any other account state')
})

test('an explicitly expired login during quota refresh takes precedence over a successful identity probe', async t => {
  const { service, accounts, checkinReads, store } = fixture(t, undefined, async () => { throw new DoubaoError('offline expired', 'AUTH', 401) })
  const id = accounts[0].id
  const result = await service.dispatch('POST', '/accounts/check', { id })
  assert.equal((result.health as Health).state, 'credentials')
  assert.equal(store.snapshot().checkinChecks[id].code, 'SESSION_EXPIRED')
  assert.deepEqual(checkinReads, [])
})

test.for(['already', 'unavailable'] as const)('an automatic claim queued behind a daily %s observation skips the browser and consumes no attempt', async (status, t) => {
  let release!: () => void, entered!: () => void, claims = 0
  const started = new Promise<void>(resolve => { entered = resolve })
  const { service, store, accounts } = fixture(t, undefined, undefined, async () => {
    await new Promise<void>(resolve => { release = resolve; entered() })
    return { status }
  }, async input => { claims++; input.onClaimSubmitted!(); return { status: 'success' } })
  const id = accounts[0].id
  await service.dispatch('POST', '/accounts/remove', { id: accounts[1].id })
  const checking = service.dispatch('POST', '/accounts/check', { id })
  await started
  await service.dispatch('POST', '/checkin/settings', { enabled: true })
  const automatic = service.runAutoCheckin()
  release()
  await Promise.all([checking, automatic])
  assert.equal(claims, 0)
  assert.equal(store.snapshot().checkinChecks[id].status, status)
  assert.equal(store.snapshot().checkins[id], undefined)
  const manual = await service.dispatch('POST', '/checkin', { id })
  assert.equal((manual.checkin as { status: string }).status, status === 'already' ? 'already' : 'success')
  assert.equal(claims, status === 'already' ? 0 : 1)
})

test('a manual claim queued behind an already-signed observation consumes no attempt', async t => {
  let release!: () => void, entered!: () => void, claims = 0
  const started = new Promise<void>(resolve => { entered = resolve })
  const { service, store, accounts } = fixture(t, undefined, undefined, async () => {
    await new Promise<void>(resolve => { release = resolve; entered() })
    return { status: 'already' }
  }, async () => { claims++; return { status: 'success' } })
  const id = accounts[0].id, checking = service.dispatch('POST', '/accounts/check', { id })
  await started
  const manual = service.dispatch('POST', '/checkin', { id })
  release()
  const [, response] = await Promise.all([checking, manual])
  assert.equal(claims, 0)
  assert.equal((response.checkin as { status: string }).status, 'already')
  assert.equal(store.snapshot().checkins[id], undefined)
})

test('invalid optional profile fields cannot break the next restart or replace good display fields', async t => {
  const { service, accounts, store, reopen } = fixture(t, async account => ({
    userId: account.identity!.userId, nickname: '长'.repeat(101), avatarUrl: 'https://example.org/' + 'a'.repeat(2048),
  }))
  const id = accounts[0].id
  const saved = { userId: 'first', nickname: '离线账号', avatarUrl: 'https://example.org/first' }
  store.mutate(d => { d.accounts[0].identity = saved })
  await service.dispatch('POST', '/accounts/check', { id })
  const restarted = reopen()
  assert.deepEqual(store.account(id)?.identity, saved)
  assert.deepEqual(restarted.state().accounts.find(row => row.id === id)?.identity, saved)
  assert.equal(store.snapshot().health[id].state, 'available')
})
