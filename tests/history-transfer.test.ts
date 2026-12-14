import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HistoryTransferGate } from '../src/history-transfer.js'
import type { Account } from '../src/types.js'

const account: Account = {
  id: 'target-account', label: 'private label', source: 'manual', createdAt: '2026-12-03',
  session: { cookie: 'private-cookie', userAgent: 'private user agent', capturedAt: '2026-12-03' },
}

test('approval is short-lived, scoped to one local conversation, owner and target session, and omits conversation IDs', () => {
  let now = 1000
  let notifications = 0
  const gate = new HistoryTransferGate(() => { notifications++ }, () => now)
  const first = gate.authorize('private-host-session', 'source-account', account)
  assert.equal(first.allowed, false)
  assert.ok(first.requestId)
  const request = gate.list()[0]!
  assert.deepEqual(Object.keys(request).sort(), ['approved', 'expiresAt', 'fromAccountId', 'id', 'toAccountId'])
  assert.equal(JSON.stringify(request).includes('private-host-session'), false)
  assert.equal(JSON.stringify(request).includes('private-cookie'), false)
  assert.equal(notifications, 1)

  gate.confirm(first.requestId!, true)
  assert.equal(gate.list()[0]?.approved, true)
  assert.equal(gate.authorize('another-host-session', 'source-account', account).allowed, false)
  const renewed = { ...account, session: { ...account.session, cookie: 'new-private-cookie' } }
  assert.equal(gate.authorize('private-host-session', 'source-account', renewed).allowed, false)
  assert.equal(gate.authorize('private-host-session', 'other-source', account).allowed, false)
  const fresh = gate.authorize('private-host-session', 'source-account', account)
  assert.equal(fresh.allowed, false, 'a changed source or login invalidates earlier approval')
  gate.confirm(fresh.requestId!, true)
  assert.equal(gate.authorize('private-host-session', 'source-account', account).allowed, true)
  assert.equal(gate.list().length, 1)

  const pending = gate.list()[0]!
  now += 5 * 60_000
  assert.equal(gate.list().length, 0)
  assert.throws(() => gate.confirm(pending.id, true), /已过期或不存在/)
})
