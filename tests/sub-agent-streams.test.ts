import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DoubaoClient, DoubaoError, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-session', userAgent: 'Offline fixture', query: { aid: 'fixture-app', device_id: 'fixture-device' }, capturedAt: '2026-12-17' }
const model: ModelConfig = { id: 'fixture-model', modelItemKey: 'fixture-model', name: 'Offline', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown, id?: number): string => `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const text = (value: string, blockId: string, parentId = '') => ({ block_type: 10000, block_id: blockId, ...(parentId ? { parent_id: parentId } : {}), content: { text_block: { text: value } } })
const chunk = (messageId: string, ...blocks: unknown[]) => ({ message_id: messageId, patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: blocks } }] })
const card = (blockId: string, name: string, summary: string) => ({
  block_type: 10090, block_id: blockId,
  content: { complex_task_block: { display_type: 'sub_agent', agent_type: 'supertask', header: { name, summary }, title: name } },
})
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events }
const joined = (events: WorkStreamEvent[], key: 'text' | 'reasoning'): string => events.map(event => event[key] ?? '').join('')

/** A signer that answers identity/ACK JSON and replays one SSE sequence per path. */
function fixture(streams: Record<string, Array<string | Error>>) {
  const state = { requests: [] as Array<{ path: string; body: unknown }> }
  const transport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async (url) => {
      const path = new URL(url).pathname
      if (path === PATHS.identity) return { status: 200, text: JSON.stringify({ data: { user_id_str: 'fixture-user' } }) }
      if (path === PATHS.ack) return { status: 200, text: JSON.stringify({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } }) }
      throw new Error(`unexpected JSON request: ${path}`)
    },
    stream: async function* (url, body, _port, _signal, onResponse, _expectedUserId, onDispatch) {
      const path = new URL(url).pathname
      const parsed = body === undefined ? undefined : JSON.parse(body)
      state.requests.push({ path, body: parsed })
      onDispatch?.()
      onResponse?.({ status: 200, contentType: 'text/event-stream' })
      const sequence = streams[path === PATHS.asyncStream ? `${path}:${String((parsed as { task_id?: string })?.task_id)}` : path] ?? []
      for (const part of sequence) {
        if (part instanceof Error) throw part
        yield part
      }
    },
  }
  const client = () => new DoubaoClient({ session, identity: { userId: 'fixture-user' }, bridge: true, bridgePolicy: 'fallback', bridgeTransport: transport })
  return { state, client }
}

const mainEnd = [frame('SSE_ACK', { query_list: [{ question_id: 'q' }], ack_client_meta: { conversation_id: 'conv' } })]
const mainReply = (extra: string[] = []) => [
  ...mainEnd,
  frame('STREAM_CHUNK', chunk('main', text('已委派', 'main-text'))),
  ...extra,
  frame('SSE_REPLY_END', { end_type: 1, msg_finish_attr: { msgid: 'main' } }),
  frame('SSE_REPLY_END', { end_type: 2 }),
  frame('SSE_REPLY_END', { end_type: 3 }),
]
const handoff = (taskId: string, appendScene = 7, id?: number) => frame('FETCH_STREAM', { fetch_key: taskId, fetch_type: 2, msg_id: '0', append_scene: appendScene }, id)
const taskEnd = (id?: number) => frame('SSE_REPLY_END', { end_type: 3 }, id)

test('a handed-off async task stream is followed after the main reply ends', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 4)]),
    [`${PATHS.asyncStream}:task-1`]: [
      frame('STREAM_MSG_NOTIFY', { content: { content_block: [card('card-1', '调研 A', '已开始工作')] } }, 1),
      frame('STREAM_CHUNK', chunk('task-1', text('子智能体报告', 'task-text')), 2),
      taskEnd(3),
    ],
  })
  const events = await collect(f.client().streamWorkChat('研究 A 和 B', { model, requestMode: 'chat' }))
  assert.equal(joined(events, 'text'), '已委派子智能体报告')
  assert.match(joined(events, 'reasoning'), /子智能体「调研 A」已开始工作/)
  assert.deepEqual(events.at(-1), { done: true })
  const follow = f.state.requests.find(request => request.path === PATHS.asyncStream)
  assert.deepEqual(follow?.body, { task_id: 'task-1', seq_start: 0, append_scene: 7, ext: {} })
})

test('a task stream is not followed until the main reply finishes', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 0, 9)]),
    [`${PATHS.asyncStream}:task-1`]: [frame('STREAM_CHUNK', chunk('task-1', text('报告', 'task-text')), 1), taskEnd(2)],
  })
  const events = await collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' }))
  // A non-final boundary must not end the task, so its text still arrives.
  assert.equal(joined(events, 'text'), '已委派报告')
  assert.equal(f.state.requests.filter(request => request.path === PATHS.asyncStream).length, 1)
})

test('nested sub-agent streams are relayed as reasoning, not as the visible answer', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('organizer', 6, 3)]),
    [`${PATHS.asyncStream}:organizer`]: [
      frame('STREAM_CHUNK', chunk('organizer', text('汇总', 'organizer-text')), 1),
      handoff('child-1', 7, 2),
      taskEnd(3),
    ],
    [`${PATHS.asyncStream}:child-1`]: [frame('STREAM_CHUNK', chunk('child-1', text('子报告正文', 'child-text')), 1), taskEnd(2)],
  })
  const events = await collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' }))
  assert.equal(joined(events, 'text'), '已委派汇总')
  assert.match(joined(events, 'reasoning'), /子报告正文/)
  const bodies = f.state.requests.filter(request => request.path === PATHS.asyncStream).map(request => (request.body as { task_id: string }).task_id)
  assert.deepEqual(bodies, ['organizer', 'child-1'])
})

test('repeated card patches are relayed once', async () => {
  const repeated = card('card-1', '调研 A', '已开始工作')
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [
      frame('STREAM_MSG_NOTIFY', { content: { content_block: [repeated] } }, 1),
      frame('STREAM_CHUNK', chunk('task-1', repeated), 2),
      frame('STREAM_CHUNK', chunk('task-1', repeated), 3),
      taskEnd(4),
    ],
  })
  const events = await collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' }))
  assert.equal((joined(events, 'reasoning').match(/子智能体「调研 A」已开始工作/g) ?? []).length, 1)
})

test('a refused task stream keeps its upstream classification and never echoes upstream text', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [frame('STREAM_CHUNK', chunk('task-1', text('部分', 'task-text')), 1), frame('STREAM_ERROR', { error_code: 710010702, error_msg: '私有错误正文' }, 2)],
  })
  const events: WorkStreamEvent[] = []
  await assert.rejects((async () => { for await (const event of f.client().streamWorkChat('prompt', { model, requestMode: 'chat' })) events.push(event) })(), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'TASK_RUNTIME_UNAVAILABLE')
    assert.doesNotMatch(error.message, /私有错误正文/)
    return true
  })
  assert.equal(joined(events, 'text'), '已委派部分')
})

test('a risk challenge on a task stream keeps its own code and never echoes upstream text', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [frame('STREAM_ERROR', { error_code: 710022004, error_msg: '私有风控正文', decision: { type: 'verify' } }, 1)],
  })
  await assert.rejects(collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' })), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'RISK_CHALLENGE')
    assert.doesNotMatch(error.message, /私有风控正文/)
    return true
  })
})

test('a task stream that ends without its final boundary is not treated as complete', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [frame('STREAM_CHUNK', chunk('task-1', text('部分', 'task-text')), 1)],
  })
  const events: WorkStreamEvent[] = []
  await assert.rejects((async () => { for await (const event of f.client().streamWorkChat('prompt', { model, requestMode: 'chat' })) events.push(event) })(), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'STREAM_CLOSED')
    return true
  })
  assert.equal(joined(events, 'text'), '已委派部分')
})

test('a transport failure on a task stream surfaces the bridge error, not upstream text', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [new Error('transport down')],
  })
  await assert.rejects(collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' })), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'BRIDGE_TRANSPORT')
    assert.doesNotMatch(error.message, /transport down/)
    return true
  })
})

test('a gateway error on a task stream keeps the received answer and ends the turn as failed', async () => {
  const f = fixture({
    [PATHS.chat]: mainReply([handoff('task-1', 7, 2)]),
    [`${PATHS.asyncStream}:task-1`]: [frame('gateway-error', { error_msg: 'upstream' }, 1)],
  })
  await assert.rejects(collect(f.client().streamWorkChat('prompt', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'TASK_STREAM_CLOSED')
})
