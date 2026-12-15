import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { DoubaoClient, WorkTimeoutError, formatWorkTimeoutError, type WorkStreamEvent } from '../src/doubao/client.js'
import type { WorkTimeouts } from '../src/doubao/work-timeouts.js'
import type { ModelConfig } from '../src/types.js'
import { richMediaImageBlock } from './fixtures/image-output.js'

const session = { cookie: 'sessionid=fixture', userAgent: 'test', query: { aid: 'test', device_id: 'fixture' }, capturedAt: '2026-12-14' }
const model: ModelConfig = { id: 'test', modelItemKey: 'test', name: 'Test', mode: 'work', source: 'fallback', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, payload: unknown) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
const chunk = (text: string, thinking = false) => frame('STREAM_CHUNK', {
  block_type: thinking ? 10040 : 10000, block_id: thinking ? 'thinking' : 'answer', content: { text_block: { text } },
})
const heartbeat = ': ping\n\n' + frame('SSE_ACK', {}) + frame('STREAM_CHUNK', {}) + frame('SSE_REPLY_END', { end_type: 1 })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

async function startChat(workTimeouts?: WorkTimeouts, contentType = 'text/event-stream') {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { writer = controller },
    cancel() { cancelled = true },
  })
  const caller = new AbortController()
  const events: WorkStreamEvent[] = []
  const client = new DoubaoClient({ session, workTimeouts, requestForTests: async () => new Response(body, { headers: { 'content-type': contentType } }) })
  const result = (async () => {
    for await (const event of client.streamWorkChat('test', { model, requestMode: 'chat', signal: caller.signal })) events.push(event)
  })().catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(0)

  async function sendAfter(ms: number, data: string) {
    await vi.advanceTimersByTimeAsync(ms)
    assert.equal(cancelled, false, 'stream ended before the next scheduled chunk')
    writer.enqueue(new TextEncoder().encode(data))
    await vi.advanceTimersByTimeAsync(0)
  }
  async function expectTimeoutIn(ms: number, kind: 'first-response' | 'idle' | 'total', reason: RegExp) {
    await vi.advanceTimersByTimeAsync(ms - 1)
    assert.equal(cancelled, false)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(cancelled, true, 'the deadline must release a stalled stream')
    const error = await result
    assert.ok(error instanceof WorkTimeoutError)
    assert.equal(error.timeoutKind, kind)
    assert.equal(error.phase, kind === 'first-response' ? 'first-response' : 'response')
    assert.match(error.message, reason)
    assert.equal(formatWorkTimeoutError(error), error.message)
    assert.ok(!events.some(event => event.done || event.toolCalls))
    assert.equal(vi.getTimerCount(), 0)
  }
  return { caller, events, result, sendAfter, expectTimeoutIn }
}

test('default Harness generation can reason for 234s and finish after the former five-minute ceiling', async () => {
  const chat = await startChat()
  await chat.sendAfter(1_000, chunk('开始', true))
  await chat.sendAfter(124_000, chunk('核对', true))
  await chat.sendAfter(109_000, chunk('报告'))
  await chat.sendAfter(76_000, chunk('完成') + frame('SSE_REPLY_END', { end_type: 3 }))
  assert.equal(await chat.result, undefined)
  assert.equal(chat.events.map(event => event.reasoning).join(''), '开始核对')
  assert.equal(chat.events.map(event => event.text).join(''), '报告完成')
  assert.deepEqual(chat.events.at(-1), { done: true })
  assert.equal(vi.getTimerCount(), 0)
})

test('a buffered report keeps the stream alive beyond five minutes and reaches Harness only after completion', async () => {
  const account = { id: 'report', label: 'Fixture', createdAt: session.capturedAt, source: 'manual' as const, session }
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller } })
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model],
    createClient: () => new DoubaoClient({ session, requestForTests: async () => new Response(body) }) })
  const tool = { name: 'write', parameters: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] } }
  const chunks: HostChunk[] = []
  const result = (async () => {
    for await (const event of adapter.stream({ model: model.id, tools: [tool] })) chunks.push(event)
  })()
  const send = async (data: string) => {
    writer.enqueue(new TextEncoder().encode(data))
    await vi.advanceTimersByTimeAsync(0)
  }
  await send(chunk('开始整理报告。\n```doubao-tool\n{"name":"write","arguments":{"content":"第一部分'))
  await vi.advanceTimersByTimeAsync(160_000)
  await send(chunk('第二部分'))
  await vi.advanceTimersByTimeAsync(160_000)
  await send(chunk('第三部分"}}\n```'))
  assert.equal(chunks.some(event => event.type === 'finish' || event.type === 'tool-call-delta'), false)
  await send(frame('SSE_REPLY_END', { end_type: 3 }))
  await result
  const calls = chunks.flatMap(event => event.type === 'block-end' && event.block.type === 'tool-call' ? [event.block] : [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'write')
  assert.deepEqual(JSON.parse(calls[0].arguments!), { content: '第一部分第二部分第三部分' })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.equal(vi.getTimerCount(), 0)
})

test('heartbeats and empty ACKs cannot extend the first-response deadline', async () => {
  const chat = await startChat({ firstResponseSeconds: 2, idleSeconds: 3, totalMinutes: 1 })
  await chat.sendAfter(1_000, heartbeat)
  await chat.expectTimeoutIn(1_000, 'first-response', /2 秒内未收到首段内容/)
})

test.each(['first-response', 'idle'] as const)('delivering a conversation ACK preserves the remaining %s budget', async kind => {
  const chat = await startChat({ firstResponseSeconds: 2, idleSeconds: 3, totalMinutes: 1 })
  if (kind === 'idle') await chat.sendAfter(500, chunk('开始'))
  await chat.sendAfter(1_000, frame('SSE_ACK', { ack_client_meta: { conversation_id: 'offline' } }))
  assert.equal(chat.events.at(-1)?.conversationId, 'offline')
  await chat.expectTimeoutIn(kind === 'idle' ? 2_000 : 1_000, kind, kind === 'idle' ? /连续 3 秒没有新内容/ : /2 秒内未收到首段内容/)
})

test('SSE labeled JSON delivers split frames before EOF and switches from first-response to idle', async () => {
  const chat = await startChat({ firstResponseSeconds: 1, idleSeconds: 2, totalMinutes: 1 }, 'application/json; charset=utf-8')
  const first = chunk('开始', true)
  await chat.sendAfter(100, '\r\n: ping\r\n\r\n' + first.slice(0, 3))
  await chat.sendAfter(100, first.slice(3))
  assert.equal(chat.events[0]?.reasoning, '开始')
  await chat.sendAfter(1_200, chunk('回复'))
  await chat.sendAfter(1_900, frame('SSE_REPLY_END', { end_type: 3 }))
  assert.equal(await chat.result, undefined)
  assert.equal(chat.events.map(event => event.text).join(''), '回复')
  assert.deepEqual(chat.events.at(-1), { done: true })
  assert.equal(vi.getTimerCount(), 0)
})

test('SSE labeled JSON still times out on idle after a large first frame', async () => {
  const chat = await startChat({ firstResponseSeconds: 1, idleSeconds: 2, totalMinutes: 1 }, 'application/problem+json')
  const first = chunk('文'.repeat(24_000))
  await chat.sendAfter(100, first.slice(0, -4))
  await chat.sendAfter(100, first.slice(-4))
  assert.equal(chat.events[0]?.text?.length, 24_000)
  await chat.sendAfter(1_200, heartbeat)
  await chat.expectTimeoutIn(800, 'idle', /连续 2 秒没有新内容/)
})

test('new content resets idle time while duplicate images and empty frames do not', async () => {
  const chat = await startChat({ firstResponseSeconds: 2, idleSeconds: 3, totalMinutes: 1 })
  const image = frame('FULL_MSG_NOTIFY', richMediaImageBlock)
  await chat.sendAfter(1_000, chunk('开始'))
  await chat.sendAfter(2_000, image)
  await chat.sendAfter(2_000, image + heartbeat)
  await chat.expectTimeoutIn(1_000, 'idle', /连续 3 秒没有新内容/)
  assert.equal(chat.events.filter(event => event.images).length, 1)
})

test('a hard total deadline still applies while new text keeps arriving', async () => {
  const chat = await startChat({ firstResponseSeconds: 5, idleSeconds: 20, totalMinutes: 1 })
  await chat.sendAfter(1_000, chunk('开始'))
  for (let index = 0; index < 3; index++) await chat.sendAfter(18_000, chunk('继续'))
  await chat.expectTimeoutIn(5_000, 'total', /达到单次请求 1 分钟的总时限/)
})

test('caller cancellation during progress releases all timers and preserves AbortError', async () => {
  const chat = await startChat()
  await chat.sendAfter(1_000, chunk('开始'))
  chat.caller.abort()
  const error = await chat.result
  assert.ok(error instanceof Error && error.name === 'AbortError')
  assert.ok(!chat.events.some(event => event.done))
  assert.equal(vi.getTimerCount(), 0)
})
