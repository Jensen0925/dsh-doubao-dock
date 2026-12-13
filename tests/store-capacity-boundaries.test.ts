import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { DockStore, RequestIntentPendingError, requestBarrierKey } from '../src/store.js'

const timestamp = '2026-12-10T00:00:00.000Z'
const barrier = { code: 'GENERATION_UNCONFIRMED' as const, recordedAt: timestamp }
const key = (index: number) => requestBarrierKey({ id: 'test-' + index })

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'dock-store-capacity-'))
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return new DockStore(directory)
}

test('an uncertain generation remains recoverable after restart at the barrier capacity', t => {
  const store = fixture(t), account = { id: 'pending' }
  const operationId = store.beginRequestIntent(account)
  const barriers = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [key(index), barrier]))
  store.mutate(state => { state.requestBarriers = barriers })
  store.settleRequestIntent(account, operationId, 'uncertain')

  const reopened = new DockStore(store.directory)
  assert.equal(reopened.requestIntent(account)?.operationId, operationId)
  // Startup reconciliation mirrors an abandoned intent back to the scheduler.
  reopened.saveRequestBarrier(account, barrier)
  assert.deepEqual(reopened.snapshot('requestBarriers').requestBarriers, barriers)
  assert.throws(() => reopened.beginRequestIntent(account), RequestIntentPendingError)
  assert.throws(() => reopened.saveRequestBarrier({ id: 'unrelated' }, barrier), /上限/)
  reopened.saveRequestBarrier({ id: 'test-0' }, undefined)
  reopened.settleRequestIntent(account, operationId, 'uncertain')
  assert.equal(new DockStore(store.directory).requestBarrier(account)?.code, barrier.code)
  reopened.saveRequestBarrier(account, undefined)
  assert.equal(new DockStore(store.directory).requestIntent(account), undefined)
})

test('bulk edits exceeding the reader limits leave the prior state readable', t => {
  const store = fixture(t)
  const operationId = store.beginRequestIntent({ id: 'test-0' })
  const before = readFileSync(store.file, 'utf8')
  assert.throws(() => store.mutate(state => {
    for (let i = 0; i <= 1000; i++) state.requestBarriers[key(i)] = barrier
  }), /上限/)
  assert.throws(() => store.mutate(state => {
    for (let i = 1; i <= 1000; i++) state.requestIntents[key(i)] = { operationId, createdAt: timestamp }
  }), /上限/)
  assert.equal(readFileSync(store.file, 'utf8'), before)
  assert.deepEqual(new DockStore(store.directory).snapshot(), store.snapshot())
})

test('automatic recovery over capacity keeps the original file and all metadata available on restart', t => {
  const store = fixture(t)
  const row = { label: 'Fixture', source: 'manual', createdAt: timestamp }
  const accounts = Array.from({ length: 1000 }, (_, index) => ({
    ...row, id: 'old-' + index, backupFile: 'state.credential-recovery-aaa.json',
  }))
  const source = JSON.stringify({
    ...store.snapshot(), credentialRecovery: { version: 1, accounts },
    accounts: [{ ...row, id: 'pending', session: { sealed: 'unavailable' } }],
  })
  writeFileSync(store.file, source)
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = new DockStore(store.directory)
    assert.equal(reopened.credentialRecovery()?.accountCount, 1001)
    assert.equal(reopened.credentialRecovery()?.pendingBackup, true)
    assert.throws(() => reopened.mutate(state => { state.autoCheckin = true }), /上限/)
    assert.equal(reopened.snapshot().autoCheckin, false)
    assert.equal(readFileSync(store.file, 'utf8'), source)
    assert.deepEqual(readdirSync(store.directory), ['state.json'])
  }
})

test('malformed request records cannot replace the last readable snapshot', t => {
  const store = fixture(t), id = key(1)
  store.mutate(state => { state.requestBarriers[id] = barrier })
  const before = store.snapshot(), bytes = readFileSync(store.file)
  assert.throws(() => store.mutate(state => { state.requestBarriers[id].code = ['GENERATION_UNCONFIRMED'] as never }))
  assert.throws(() => store.mutate(state => { state.requestBarriers[id].recordedAt = 'invalid' }))
  assert.throws(() => store.mutate(state => { state.requestIntents[id] = { operationId: 'short', createdAt: timestamp } }))
  assert.throws(() => store.mutate(state => { state.requestIntents = [] as never }))
  assert.deepEqual(store.snapshot(), before)
  assert.deepEqual(readFileSync(store.file), bytes)
  assert.deepEqual(new DockStore(store.directory).snapshot(), before)
})
