import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import type { DoubaoClient } from '../src/doubao/client.js'
import type { DoubaoProjectSummary } from '../src/doubao/project.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { Account } from '../src/types.js'

const session = { cookie: 'sessionid=project-service', userAgent: 'Offline Project', capturedAt: '2026-12-07T00:00:00.000Z' }
const project = (projectId: string): DoubaoProjectSummary => ({ projectId, name: 'Alpha', conversationCount: 0 })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(t: TestContext, resolve: (account: Account, signal: AbortSignal) => Promise<DoubaoProjectSummary>) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-project-service-'))
  const store = new DockStore(directory)
  const service = new DockService({ store, projectName: 'Alpha', createClient: account => ({
    resolveProjectByName: (_name: string, signal: AbortSignal) => resolve(account, signal),
  }) as unknown as DoubaoClient })
  const saved = store.saveSession(session, { userId: 'project-user' }, 'Account', 'manual')
  const account = store.account(saved.id)!
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { store, service, account }
}

test('one cancelled project waiter does not cancel another caller of the shared lookup', async t => {
  const gate = deferred<DoubaoProjectSummary>()
  let calls = 0, upstream!: AbortSignal
  const { service, account } = fixture(t, async (_account, signal) => { calls++; upstream = signal; return gate.promise })
  const first = new AbortController(), second = new AbortController()
  const cancelled = service.resolveProject(account, first.signal)
  const rejected = assert.rejects(cancelled, { name: 'AbortError' })
  const waiting = service.resolveProject(account, second.signal)
  first.abort()
  await rejected
  assert.equal(upstream.aborted, false)
  gate.resolve(project('101'))
  assert.deepEqual(await waiting, { projectId: '101', projectName: 'Alpha' })
  assert.deepEqual(await service.resolveProject(account), { projectId: '101', projectName: 'Alpha' })
  assert.equal(calls, 1)
})

test('the last cancelled project waiter stops upstream and a late result cannot poison a retry', async t => {
  const gate = deferred<DoubaoProjectSummary>()
  let calls = 0, upstream!: AbortSignal
  const { service, account } = fixture(t, async (_account, signal) => {
    calls++
    if (calls === 1) { upstream = signal; return gate.promise }
    return project('202')
  })
  const controller = new AbortController()
  const cancelled = service.resolveProject(account, controller.signal)
  const rejected = assert.rejects(cancelled, { name: 'AbortError' })
  controller.abort()
  assert.equal(upstream.aborted, true)
  await rejected
  assert.deepEqual(await service.resolveProject(account), { projectId: '202', projectName: 'Alpha' })
  gate.resolve(project('101'))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(await service.resolveProject(account), { projectId: '202', projectName: 'Alpha' })
  assert.equal(calls, 2)
})

test('an already cancelled caller cannot use the project cache or start a lookup', async t => {
  let calls = 0
  const { service, account } = fixture(t, async () => { calls++; return project('101') })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(service.resolveProject(account, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 0)
  await service.resolveProject(account)
  await assert.rejects(service.resolveProject(account, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('a changed login session cannot reuse the previous session project cache', async t => {
  const calls: string[] = []
  const { service, store, account } = fixture(t, async bound => {
    calls.push(bound.session.cookie)
    return project(calls.length === 1 ? '101' : '202')
  })
  await service.resolveProject(account)
  store.saveSession({ ...session, cookie: 'sessionid=project-updated' }, { userId: 'project-user' }, account.label, 'manual')
  const updated = store.account(account.id)!
  assert.deepEqual(await service.resolveProject(updated), { projectId: '202', projectName: 'Alpha' })
  assert.equal(await service.resolveProject(account), undefined)
  assert.deepEqual(calls, [session.cookie, updated.session.cookie])
})

test('a changed login replaces pending work and ignores its late project result', async t => {
  const gate = deferred<DoubaoProjectSummary>()
  let calls = 0, upstream!: AbortSignal
  const { service, store, account } = fixture(t, async (_bound, signal) => {
    calls++
    if (calls === 1) { upstream = signal; return gate.promise }
    return project('202')
  })
  const old = service.resolveProject(account)
  const rejected = assert.rejects(old, { name: 'AbortError' })
  store.saveSession({ ...session, cookie: 'sessionid=project-updated' }, { userId: 'project-user' }, account.label, 'manual')
  const updated = store.account(account.id)!
  assert.deepEqual(await service.resolveProject(updated), { projectId: '202', projectName: 'Alpha' })
  assert.equal(upstream.aborted, true)
  gate.resolve(project('101'))
  await rejected
  assert.deepEqual(await service.resolveProject(updated), { projectId: '202', projectName: 'Alpha' })
  assert.equal(calls, 2)
})

test.for(['remove', 'dispose'] as const)('%s cancels pending project work', async (action, t) => {
  let upstream!: AbortSignal
  const { service, account } = fixture(t, async (_account, signal) => {
    upstream = signal
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }) })
  })
  const pending = service.resolveProject(account)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  if (action === 'remove') await service.dispatch('POST', '/accounts/remove', { id: account.id })
  else await service.dispose()
  assert.equal(upstream.aborted, true)
  await rejected
})

test('the project cache expires at ten minutes and on a backwards clock jump', async t => {
  vi.useFakeTimers({ toFake: ['Date'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const now = Date.now()
  let calls = 0
  const { service, account } = fixture(t, async () => project(String(++calls)))
  const lookup = async () => (await service.resolveProject(account))?.projectId
  assert.equal(await lookup(), '1')
  vi.setSystemTime(now + 599_999)
  assert.equal(await lookup(), '1')
  vi.setSystemTime(now + 600_000)
  assert.equal(await lookup(), '2')
  vi.setSystemTime(now + 599_999)
  assert.equal(await lookup(), '3')
})
