import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { DoubaoClient, type WorkStreamEvent } from '../src/doubao/client.js'
import type { ModelConfig } from '../src/types.js'
import { DoubaoFrameParser, FrameSizeError, parseFrames, type DoubaoFrame } from '../src/doubao/protocol.js'
import { readBoundedResponse } from '../src/response.js'
import { parseFrames as baseline } from './fixtures/legacy-frames.js'

const samples = [
  [': heartbeat\r\n\r\nevent: DELTA\r\nid: 1\r\ndata: 界😀\r\ndata: 第二行\r\n\r\nevent: incomplete',
    { frames: [{ event: 'DELTA', id: '1', data: '界😀\n第二行' }], rest: 'event: incomplete' }],
  ['event: a\n\r\ndata: x\r\n\nevent: b\n\ndata: tail',
    { frames: [{ event: 'a', data: '' }, { data: 'x' }, { event: 'b', data: '' }], rest: 'data: tail' }],
  ['\n\n\r\n\r\nevent\ndata\n\nevent: z\n\n', { frames: [{ event: 'z', data: '' }], rest: '' }],
] as const

test('incremental SSE parsing preserves every boundary split, CRLF, Unicode and partial rest', () => {
  for (const [sample, expected] of samples) {
    assert.deepEqual(parseFrames(sample), expected)
    for (let at = 0; at <= sample.length; at++) {
      const parser = new DoubaoFrameParser()
      assert.deepEqual([...parser.push(sample.slice(0, at)), ...parser.push(sample.slice(at))], expected.frames, `split ${at}`)
      assert.equal(parser.rest, expected.rest, `rest at ${at}`)
    }
    const parser = new DoubaoFrameParser()
    assert.deepEqual(Array.from(sample).flatMap(character => parser.push(character)), expected.frames)
    assert.equal(parser.rest, expected.rest)
  }
})

test('500 deterministic fragmented SSE inputs match the independent pre-change parser snapshot', () => {
  let seed = 0x5ee123
  const random = (limit: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit }
  const fragments = ['\r', '\n', '\r\n', '\n\r\n', '\r\n\r\n', '\n\n', ':heartbeat', 'event: DELTA', 'data: 界😀', 'id: 123', 'data: 第二行']
  for (let sample = 0; sample < 500; sample++) {
    let input = ''
    for (let part = 0, count = 10 + random(100); part < count; part++) input += fragments[random(fragments.length)]
    const expected = baseline(input), parser = new DoubaoFrameParser(), frames: DoubaoFrame[] = []
    for (let at = 0; at < input.length;) {
      const length = 1 + random(17)
      frames.push(...parser.push(input.slice(at, at + length)))
      at += length
    }
    assert.deepEqual({ frames, rest: parser.rest }, expected, `sample ${sample}`)
    const flushed = parser.push('', true)
    assert.deepEqual([...frames, ...flushed], baseline(input + (expected.rest.trim() ? '\n\n' : '')).frames, `EOF sample ${sample}`)
  }
})

test('SSE limits apply to individual frames and EOF flushes the final unterminated frame once', () => {
  const parser = new DoubaoFrameParser(13)
  assert.deepEqual(parser.push('data: 1234567\n\ndata: 1234567\n\n'), [{ data: '1234567' }, { data: '1234567' }])
  assert.deepEqual(parser.push('data: 尾部', true), [{ data: '尾部' }])
  assert.deepEqual(parser.push('', true), [])
  const split = new DoubaoFrameParser(13)
  assert.deepEqual(split.push('data: 1234567'), [])
  assert.deepEqual(split.push('\r\n\r'), [])
  assert.deepEqual(split.push('\n'), [{ data: '1234567' }])
  for (const ending of ['\r', '\n', '\r\n', '\n\r']) {
    const eof = new DoubaoFrameParser(13)
    assert.deepEqual(eof.push('data: 1234567' + ending, true), [{ data: '1234567' }])
  }
  const oversized = new DoubaoFrameParser(13)
  oversized.push('data: 1234567')
  assert.throws(() => oversized.push('8'), FrameSizeError)
  assert.throws(() => new DoubaoFrameParser(13).push('data: 12345678\n\n'), FrameSizeError)
})

test('bounded responses count bytes, preserve split UTF-8, and cancel oversized bodies', async () => {
  const bytes = new TextEncoder().encode('界😀')
  const response = () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
    controller.close()
  } }))
  assert.equal(await readBoundedResponse(response(), bytes.length), '界😀')
  assert.equal(await readBoundedResponse(new Response('\uFEFF{"ok":true}'), 14), '{"ok":true}')
  await assert.rejects(readBoundedResponse(response(), bytes.length - 1), /byte limit/)
  let cancelled = false
  await assert.rejects(readBoundedResponse(new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(10)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })), 9), /byte limit/)
  assert.equal(cancelled, true)
})

test('bounded response reads consume a reusable byte buffer before the next pull', async () => {
  const expected = '界😀'
  const bytes = new TextEncoder().encode(expected)
  const scratch = new Uint8Array(1)
  let offset = 0
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close()
      scratch[0] = bytes[offset++]
      controller.enqueue(scratch)
    },
  }, { highWaterMark: 0 }))
  assert.equal(await readBoundedResponse(response, bytes.length), expected)
  assert.equal(response.body?.locked, false)
})

test('cancellation releases a stalled body even when the source ignores the fetch signal and cancellation', async () => {
  const controller = new AbortController()
  let cancelled = false
  const response = new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; return new Promise(() => {}) } }))
  const pending = readBoundedResponse(response, 16, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(response.body?.locked, false)
  await assert.rejects(readBoundedResponse(Response.json({}), 16, controller.signal), { name: 'AbortError' })
})

test.each([true, false])('cancellation stops synchronous body pulls and takes priority over byte limits (pre-aborted: %s)', async before => {
  const controller = new AbortController()
  let pulls = 0, cancellations = 0
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(stream) {
      pulls++
      stream.enqueue(new Uint8Array(1))
      controller.abort()
    },
    cancel() { cancellations++; return new Promise(() => {}) },
  }, { highWaterMark: 0 }))
  if (before) controller.abort()
  await assert.rejects(readBoundedResponse(response, 16, controller.signal), { name: 'AbortError' })
  assert.equal(pulls, before ? 0 : 1)
  assert.equal(cancellations, 1)
  assert.equal(response.body?.locked, false)
})

test('identity reads reject oversized JSON and time out stalled bodies that ignore fetch abort', async () => {
  const session = { cookie: 'sessionid=test-private-session', userAgent: 'test browser', capturedAt: '2026-12-04' }
  let cancelled = false
  const large = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(8_388_609)) }, cancel() { cancelled = true },
  })) })
  await assert.rejects(large.getIdentity(), { code: 'INVALID_RESPONSE' })
  assert.equal(cancelled, true)
  vi.useFakeTimers()
  try {
    cancelled = false
    const stalled = new DoubaoClient({ session, timeoutMs: 10, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return new Promise(() => {}) },
    })) })
    const failure = assert.rejects(stalled.getIdentity(), { code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(10)
    await failure
    assert.equal(cancelled, true)
  } finally { vi.useRealTimers() }
})

test('HTTP error-envelope timeout does not wait for an uncooperative cancellation promise', async () => {
  vi.useFakeTimers()
  try {
    let cancelled = false
    const session = { cookie: 'sessionid=test-private-session', userAgent: 'test browser', capturedAt: '2026-12-04' }
    const client = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return new Promise(() => {}) },
    }), { status: 429, headers: { 'content-type': 'application/json' } }) })
    const failure = assert.rejects(client.getIdentity(), { code: 'RATE_LIMITED' })
    await vi.advanceTimersByTimeAsync(2000)
    await failure
    assert.equal(cancelled, true)
  } finally { vi.useRealTimers() }
})

test('HTTP failure bodies cancel without blocking while SSE waits for its cleanup to complete', async () => {
  const session = { cookie: 'sessionid=test-private-session', userAgent: 'test browser', query: { aid: 'test', device_id: 'device' }, capturedAt: '2026-12-04' }
  let cancelled = 0
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
    cancel() { cancelled++; return new Promise(() => {}) },
  }), { status: 500 }) })
  await assert.rejects(client.getIdentity(), { code: 'SERVER' })
  assert.equal(cancelled, 1)
  const model: ModelConfig = { id: 'work', modelItemKey: '5', name: 'Work', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
  let response: Response | undefined
  let finishCleanup!: () => void, cleanupStarted!: () => void
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve })
  const cleaning = new Promise<void>(resolve => { cleanupStarted = resolve })
  const streamClient = new DoubaoClient({ session, requestForTests: async () => response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('event: CHUNK_DELTA\ndata: {"text":"answer"}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n')) },
    cancel() { cancelled++; cleanupStarted(); return cleanup },
  })) })
  const events: WorkStreamEvent[] = []
  let settled = false
  const pending = (async () => {
    for await (const event of streamClient.streamWorkChat('hi', { model, requestMode: 'chat' })) events.push(event)
    settled = true
  })()
  await cleaning
  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(response?.body?.locked, true)
  finishCleanup()
  await pending
  assert.deepEqual(events, [{ text: 'answer', reasoning: '' }, { done: true }])
  assert.equal(cancelled, 2)
  assert.equal(response?.body?.locked, false)
})
