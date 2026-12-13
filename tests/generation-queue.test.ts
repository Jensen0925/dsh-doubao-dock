import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { acquireAccountGeneration, onAccountGenerationIdle } from '../src/doubao/generation-queue.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'

test.each(['cooldown', 'pause', 'abort'] as const)('a %s during generation handoff invalidates the new lease and lets cleanup finish', async reason => {
  vi.useFakeTimers()
  const id = randomUUID(), controller = new AbortController(), scheduler = getAccountScheduler(id)
  const release = await acquireAccountGeneration(id)
  try {
    const waiting = Promise.resolve(acquireAccountGeneration(id, controller.signal))
    let idle = 0
    onAccountGenerationIdle(id, () => { idle++ })
    release()
    const pause = new Error('offline pause')
    if (reason === 'cooldown') {
      scheduler.backoff()
      // Even if the event loop stalls across the entire cooldown, old work must not run.
      vi.advanceTimersByTime(10_000)
    } else if (reason === 'pause') scheduler.pause(pause)
    else controller.abort()
    await assert.rejects(waiting, reason === 'cooldown' ? { code: 'REQUEST_COOLDOWN', retryAfterMs: 0 }
      : reason === 'abort' ? { name: 'AbortError' } : (error: unknown) => error === pause)
    assert.equal(idle, 1)
    resetAccountScheduler(id)
    const next = acquireAccountGeneration(id)
    assert.equal(typeof next, 'function')
    if (typeof next === 'function') next()
  } finally { release(); resetAccountScheduler(id); vi.useRealTimers() }
})
