import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { WorkConfirmations } from '../src/work-confirmations.js'

test('work notices are live-view only, scoped to the conversation and account, cancellable and single-use', async () => {
  const queue = new WorkConfirmations(), controller = new AbortController()
  const wait = () => queue.wait('one', 'a', {label: '操作'}, controller.signal)
  assert.equal(await wait(), 'unavailable')
  queue.list('one', 'b')
  assert.equal(await wait(), 'unavailable')
  queue.list('one', 'a')
  const first = wait(), second = wait()
  assert.equal(queue.list('two', 'a').length, 0)
  assert.equal(queue.list('one', 'b').length, 0)
  const cards = queue.list('one', 'a')
  assert.equal(cards.length, 2)
  const {id} = cards[0]
  assert.equal(queue.answer('two', 'a', id, 'handled'), false)
  assert.equal(queue.answer('one', 'b', id, 'handled'), false)
  assert.equal(queue.answer('one', 'a', id, 'handled'), true)
  assert.equal(queue.answer('one', 'a', id, 'handled'), false)
  assert.equal(await first, 'handled')
  controller.abort()
  assert.equal(await second, 'stop')
  assert.deepEqual(queue.list('one', 'a'), [])
})

test('confirmation deadline and missed heartbeat do not leave a hanging request', async t => {
  vi.useFakeTimers()
  t.onTestFinished(() => { vi.useRealTimers() })
  const queue = new WorkConfirmations()
  queue.list('session', 'a')
  const wait = () => queue.wait('session', 'a', {label:'确认'}, new AbortController().signal)
  const pending = wait()
  await vi.advanceTimersByTimeAsync(300_001)
  assert.equal(await pending, 'expired')
  assert.equal(await wait(), 'unavailable')
  assert.deepEqual(queue.list('session', 'a'), [])
})
