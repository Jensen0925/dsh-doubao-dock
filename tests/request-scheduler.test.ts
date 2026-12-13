import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { getAccountScheduler, RequestCooldownError, RequestSessionChangedError, resetAccountScheduler, resumeAccountScheduler, retireAccountScheduler } from '../src/doubao/request-scheduler.js'

const accounts = new Set<string>()
const signal = (): AbortSignal => new AbortController().signal
const account = (): string => { const id = randomUUID(); accounts.add(id); return id }
const cooldown = (delay: number) => (error: unknown): boolean => error instanceof RequestCooldownError && error.retryAfterMs === delay

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  for (const id of accounts) resetAccountScheduler(id)
  accounts.clear()
  vi.useRealTimers()
})

test('one account admits requests FIFO at one-second intervals across shared controls', async () => {
  const id = account(), first = getAccountScheduler(id), second = getAccountScheduler(id)
  const start = Date.now(), admitted: Array<[string, number]> = []
  assert.equal(first, second)
  const a = first.acquire(signal()).then(() => { admitted.push(['first', Date.now() - start]) })
  const b = second.acquire(signal()).then(() => { admitted.push(['second', Date.now() - start]) })
  const c = first.acquire(signal()).then(() => { admitted.push(['third', Date.now() - start]) })
  await a
  assert.deepEqual(admitted, [['first', 0]])
  await vi.advanceTimersByTimeAsync(999)
  assert.deepEqual(admitted, [['first', 0]])
  await vi.advanceTimersByTimeAsync(1)
  assert.deepEqual(admitted, [['first', 0], ['second', 1000]])
  await vi.advanceTimersByTimeAsync(1000)
  await Promise.all([b, c])
  assert.deepEqual(admitted, [['first', 0], ['second', 1000], ['third', 2000]])
})

test('different accounts have independent tokens and cooldowns', async () => {
  const first = getAccountScheduler(account()), second = getAccountScheduler(account())
  await Promise.all([first.acquire(signal()), second.acquire(signal())])
  first.backoff()
  assert.throws(() => first.assertAvailable(), cooldown(10000))
  assert.doesNotThrow(() => second.assertAvailable())
  const next = second.acquire(signal())
  await vi.advanceTimersByTimeAsync(1000)
  await next
})

test('cancelling a waiting request removes it without consuming the next token', async () => {
  const bucket = getAccountScheduler(account()), controller = new AbortController()
  const start = Date.now(), admitted: number[] = []
  await bucket.acquire(signal())
  const cancelled = assert.rejects(bucket.acquire(controller.signal), { name: 'AbortError' })
  const next = bucket.acquire(signal()).then(() => { admitted.push(Date.now() - start) })
  controller.abort()
  await cancelled
  await vi.advanceTimersByTimeAsync(1000)
  await next
  assert.deepEqual(admitted, [1000])
})

test('an already cancelled request cannot consume an available token', async () => {
  const bucket = getAccountScheduler(account()), controller = new AbortController()
  controller.abort()
  await assert.rejects(bucket.acquire(controller.signal), { name: 'AbortError' })
  let admitted = false
  await bucket.acquire(signal()).then(() => { admitted = true })
  assert.equal(admitted, true)
  assert.equal(vi.getTimerCount(), 0)
})

test('the 128-waiter limit excludes the active token and cancellation frees one position immediately', async () => {
  const scheduler = getAccountScheduler(account())
  await scheduler.acquire(signal())
  const controllers = Array.from({ length: 128 }, () => new AbortController())
  const pending = controllers.map((controller, index) => assert.rejects(scheduler.acquire(controller.signal),
    index === 64 ? { name: 'AbortError' } : cooldown(10_000)))
  await assert.rejects(scheduler.acquire(signal()), /队列已满/)
  controllers[64].abort()
  pending.push(assert.rejects(scheduler.acquire(signal()), cooldown(10_000)))
  await assert.rejects(scheduler.acquire(signal()), /队列已满/)
  scheduler.backoff()
  await Promise.all(pending)
  assert.equal(vi.getTimerCount(), 0)
})

test('429 immediately rejects existing waiters and expiry never resumes them', async () => {
  const id = account(), bucket = getAccountScheduler(id)
  await bucket.acquire(signal())
  let admitted = 0
  const waiting = [1, 2].map(() => assert.rejects(bucket.acquire(signal()).then(() => { admitted++ }), cooldown(10000)))
  assert.equal(bucket.backoff().retryAfterMs, 10000)
  await Promise.all(waiting)
  await assert.rejects(getAccountScheduler(id).acquire(signal()), cooldown(10000))
  await vi.advanceTimersByTimeAsync(9999)
  assert.throws(() => bucket.assertAvailable(), cooldown(1))
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(admitted, 0)
  assert.equal(vi.getTimerCount(), 0)
  assert.doesNotThrow(() => bucket.assertAvailable())
  await bucket.acquire(signal())
  assert.equal(admitted, 0, 'only the new explicit request may be admitted')
})

test('successive upstream refusals escalate 10s, 30s, 120s and remain capped', async () => {
  const bucket = getAccountScheduler(account())
  for (const delay of [10000, 30000, 120000, 120000]) {
    await bucket.acquire(signal())
    assert.equal(bucket.backoff().retryAfterMs, delay)
    await assert.rejects(bucket.acquire(signal()), cooldown(delay))
    await vi.advanceTimersByTimeAsync(delay)
  }
})

test('verification pause rejects waiters and persists for later controls after time passes', async () => {
  const id = account(), bucket = getAccountScheduler(id), verification = new Error('offline verification required')
  await bucket.acquire(signal())
  const waiting = assert.rejects(bucket.acquire(signal()), error => error === verification)
  bucket.pause(verification)
  await waiting
  await vi.advanceTimersByTimeAsync(300000)
  assert.throws(() => getAccountScheduler(id).assertAvailable(), error => error === verification)
  await assert.rejects(getAccountScheduler(id).acquire(signal()), error => error === verification)
  assert.equal(vi.getTimerCount(), 0)
})

test('cooldown takes priority over verification pause and expiry preserves the pause', async () => {
  const id = account(), bucket = getAccountScheduler(id), verification = new Error('offline verification required')
  bucket.pause(verification)
  bucket.backoff()
  assert.throws(() => bucket.assertAvailable(), cooldown(10000))
  await assert.rejects(getAccountScheduler(id).acquire(signal()), cooldown(10000))
  await vi.advanceTimersByTimeAsync(10000)
  assert.throws(() => bucket.assertAvailable(), error => error === verification)
  await assert.rejects(getAccountScheduler(id).acquire(signal()), error => error === verification)
})

test('explicit login recovery lifts pause while retaining cooldown and escalation', async () => {
  const id = account(), bucket = getAccountScheduler(id)
  bucket.pause(new Error('offline verification required'))
  bucket.backoff()
  resumeAccountScheduler(id)
  assert.throws(() => bucket.assertAvailable(), cooldown(10000))
  await vi.advanceTimersByTimeAsync(10000)
  await bucket.acquire(signal())
  assert.equal(bucket.backoff().retryAfterMs, 30000)
})

test('explicit login recovery retains the previous request admission cadence', async () => {
  const id = account(), bucket = getAccountScheduler(id), start = Date.now()
  await bucket.acquire(signal())
  bucket.pause(new Error('offline verification required'))
  await vi.advanceTimersByTimeAsync(500)
  resumeAccountScheduler(id)
  const admitted: number[] = []
  const next = bucket.acquire(signal()).then(() => { admitted.push(Date.now() - start) })
  await vi.advanceTimersByTimeAsync(499)
  assert.deepEqual(admitted, [])
  await vi.advanceTimersByTimeAsync(1)
  await next
  assert.deepEqual(admitted, [1000])
})

test('reset rejects existing waiters and restores tokens on the same control', async () => {
  const id = account(), bucket = getAccountScheduler(id)
  await bucket.acquire(signal())
  const cancelled = assert.rejects(bucket.acquire(signal()), RequestSessionChangedError)
  resetAccountScheduler(id)
  await cancelled
  assert.equal(getAccountScheduler(id), bucket)
  assert.equal(vi.getTimerCount(), 0)
  await bucket.acquire(signal())
})

test('reset clears verification pause, cooldown and escalation', async () => {
  const id = account(), bucket = getAccountScheduler(id)
  bucket.backoff()
  bucket.backoff()
  bucket.pause(new Error('offline verification required'))
  resetAccountScheduler(id)
  assert.doesNotThrow(() => bucket.assertAvailable())
  await bucket.acquire(signal())
  assert.equal(bucket.backoff().retryAfterMs, 10000)
})

test('saving a verified session invalidates the old epoch and its waiting requests without replay', async () => {
  const id = account(), bucket = getAccountScheduler(id), oldEpoch = bucket.epoch
  await bucket.acquire(signal())
  let replayed = false
  const waiting = assert.rejects(bucket.acquire(signal()).then(() => { replayed = true }), RequestSessionChangedError)
  resumeAccountScheduler(id)
  await waiting
  assert.throws(() => bucket.assertCurrent(oldEpoch), RequestSessionChangedError)
  assert.doesNotThrow(() => bucket.assertCurrent(bucket.epoch))
  await vi.advanceTimersByTimeAsync(1000)
  assert.equal(replayed, false)
  await bucket.acquire(signal())
})

test('retiring an account rejects old and newly created clients until explicit recovery', async () => {
  const id = account(), bucket = getAccountScheduler(id), oldEpoch = bucket.epoch
  await bucket.acquire(signal())
  const waiting = assert.rejects(bucket.acquire(signal()), RequestSessionChangedError)
  retireAccountScheduler(id)
  await waiting
  assert.throws(() => bucket.assertCurrent(oldEpoch), RequestSessionChangedError)
  assert.throws(() => bucket.assertCurrent(bucket.epoch), RequestSessionChangedError)
  await vi.advanceTimersByTimeAsync(300000)
  await assert.rejects(getAccountScheduler(id).acquire(signal()), RequestSessionChangedError)
  resumeAccountScheduler(id)
  await bucket.acquire(signal())
  assert.throws(() => bucket.assertCurrent(oldEpoch), RequestSessionChangedError)
})

test('retiring and restoring an account keeps the existing cooldown and escalation', async () => {
  const id = account(), bucket = getAccountScheduler(id)
  bucket.backoff()
  await vi.advanceTimersByTimeAsync(2500)
  retireAccountScheduler(id)
  resumeAccountScheduler(id)
  await assert.rejects(bucket.acquire(signal()), cooldown(7500))
  await vi.advanceTimersByTimeAsync(7500)
  await bucket.acquire(signal())
  assert.equal(bucket.backoff().retryAfterMs, 30000)
})

test.each([-1, 1])('wall clock jumps (%i hour) cannot stall or accelerate newly queued requests', async hours => {
  const bucket = getAccountScheduler(account())
  await bucket.acquire(signal())
  vi.setSystemTime(Date.now() + hours * 3_600_000)
  let admitted = false
  const waiting = bucket.acquire(signal()).then(() => { admitted = true })
  void waiting.catch(() => {})
  await vi.advanceTimersByTimeAsync(999)
  assert.equal(admitted, false)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(admitted, true)
  await waiting
})

test.each([-1, 1])('wall clock jumps (%i hour) move the displayed retry date without changing the cooldown', async hours => {
  const bucket = getAccountScheduler(account())
  bucket.backoff()
  await vi.advanceTimersByTimeAsync(2000)
  vi.setSystemTime(Date.now() + hours * 3_600_000)
  assert.equal(bucket.retryAt, Date.now() + 8000)
  assert.throws(() => bucket.assertAvailable(), cooldown(8000))
  await vi.advanceTimersByTimeAsync(8000)
  assert.equal(bucket.retryAt, undefined)
  assert.doesNotThrow(() => bucket.assertAvailable())
})
