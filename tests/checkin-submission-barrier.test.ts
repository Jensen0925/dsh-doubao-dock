import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { AuthError } from '../src/auth.js'
import { DockService, checkinDate, publicError, type ServiceOptions } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { CheckinRequestError, DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import type { CheckinStatus } from '../src/types.js'

const session = { cookie: 'sessionid=submission-barrier-fixture', userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' }
function fixture(t: TestContext, checkinBrowser: NonNullable<ServiceOptions['checkinBrowser']>) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-07T01:00:00Z') })
  const directory = mkdtempSync(join(tmpdir(), 'doubao-checkin-barrier-')), store = new DockStore(directory)
  const account = store.saveSession(session, { userId: 'barrier-user' }, 'Offline account', 'manual')
  const service = new DockService({ store, checkinBrowser, createClient: () => ({ getQuota: async () => ({ windows: [], updatedAt: new Date().toISOString() }) }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }) })
  return { store, service, account, directory }
}

test.for(['unknown', 'transport', 'upstream', 'reward'] as const)('a submitted claim keeps its durable review barrier after %s failure', async (kind, t) => {
  let claims = 0
  const failures = {
    unknown: new Error('offline unknown failure'),
    transport: new AuthError('offline transport failure', 'BROWSER_PROTOCOL', 502),
    upstream: new CheckinRequestError(new DoubaoError('offline HTTP 500', 'TRANSPORT', 502), 'claim', 500),
    reward: new AuthError('offline reward failure', 'CHECKIN_REWARD_FAILED', 502),
  }
  const f = fixture(t, async input => { input.onClaimSubmitted!(); claims++; throw failures[kind] })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true }); await f.service.runAutoCheckin()
  const code = kind === 'reward' ? 'CHECKIN_REWARD_FAILED' : 'CHECKIN_UNCONFIRMED'
  assert.equal(f.store.snapshot('checkins').checkins[f.account.id].code, code)
  assert.equal(new DockStore(f.directory).snapshot('checkins').checkins[f.account.id].code, code)
  vi.setSystemTime(new Date('2026-12-07T04:00:00Z')); await f.service.runAutoCheckin()
  assert.equal(claims, 1, 'an unknown submitted result cannot become an automatic retry')
  vi.setSystemTime(new Date('2026-12-08T01:00:00Z')); await f.service.runAutoCheckin()
  assert.equal(claims, 2, 'a new Beijing day has an independent claim budget')
})

test.for(['login', 'import'] as const)('same-user %s preserves review outcomes and attempt budgets across restart', async (mode, t) => {
  let claims = 0
  const f = fixture(t, async input => { input.onClaimSubmitted!(); claims++; throw new Error('offline unknown result') })
  for (const code of ['CHECKIN_UNCONFIRMED', 'CHECKIN_REWARD_FAILED', 'BROWSER_CLOSED', 'TIMEOUT']) {
    const previous: CheckinStatus = { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', code, attempts: 3 }
    f.store.mutate(state => { state.checkins[f.account.id] = previous })
    const renewed = { ...session, cookie: `sessionid=barrier-${mode}-${code}` }
    if (mode === 'login') assert.equal(f.store.saveSession(renewed, { userId: 'barrier-user' }, undefined, 'browser').id, f.account.id)
    else assert.equal(f.store.importAccounts([{ label: 'Offline account', session: renewed, identity: { userId: 'barrier-user' } }]).updated, 1)
    assert.deepEqual(f.store.snapshot('checkins').checkins[f.account.id], previous)
    assert.deepEqual(new DockStore(f.directory).snapshot('checkins').checkins[f.account.id], previous)
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true }); await f.service.runAutoCheckin()
    assert.equal(claims, 0)
  }
})

test('a manual retry failing before submission cannot erase an earlier uncertain claim', async t => {
  const f = fixture(t, async () => { throw new Error('offline failure before another submission') })
  f.store.mutate(state => { state.checkins[f.account.id] = { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', code: 'CHECKIN_UNCONFIRMED', attempts: 1 } })
  await assert.rejects(f.service.dispatch('POST', '/checkin', { id: f.account.id }), error => publicError(error).code === 'CHECKIN_REVIEW_REQUIRED')
  assert.equal(f.service.state().checkinPlans[f.account.id].state, 'review')
  assert.deepEqual(f.store.snapshot('checkins').checkins[f.account.id], { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', code: 'CHECKIN_UNCONFIRMED', attempts: 1 })
  assert.equal(f.store.snapshot('checkins').checkins[f.account.id].code, 'CHECKIN_UNCONFIRMED')
})
