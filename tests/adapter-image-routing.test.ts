import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type AdapterDeps, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import { NATIVE_IMAGE_TOOL } from '../src/doubao/image-routing.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-routing', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'image-routing', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'pro', modelItemKey: '5', name: '豆包 2.1 Pro', mode: 'work', source: 'remote', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const imageModel: ModelConfig = { ...model, id: 'image-gen', modelItemKey: '9', name: '豆包 生图（Seedream）', reasoning: false, tools: false, thinking: 'disabled' }
const fileTool = { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const request: GenerateOptions = { model: model.id, sessionId: 'routing-session', tools: [{ name: 'workbuddy_draw_image' }, fileTool], messages: [{ role: 'user', content: '生成一张图片并保存到文件夹' }] }
const fence = (name = NATIVE_IMAGE_TOOL, args: unknown = { prompt: '春日动漫肖像' }) => '```doubao-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```'
const collect = async (stream: AsyncIterable<HostChunk>) => { const rows: HostChunk[] = []; for await (const row of stream) rows.push(row); return rows }
const textOf = (rows: HostChunk[]) => rows.flatMap(row => row.type === 'text-delta' ? [row.text] : []).join('')
const toolNames = (rows: HostChunk[]) => rows.flatMap(row => row.type === 'block-end' && row.block.type === 'tool-call' ? [row.block.name] : [])
const failureOf = (rows: HostChunk[]) => { const last = rows.at(-1); return last?.type === 'finish' ? last.reason.failure?.code : undefined }
function fixture(stream: (prompt: string, options: WorkChatOptions) => AsyncGenerator<WorkStreamEvent>, models = [model, imageModel], extra: Partial<AdapterDeps> = {}) {
  const client = new DoubaoClient({ session })
  client.streamWorkChat = stream
  const conversations = new MemoryConversationStore()
  const selectedAccounts: string[] = []
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => models, conversations,
    createClient: selected => { selectedAccounts.push(selected.id); return client }, ...extra })
  return { adapter, conversations, selectedAccounts }
}

test('ordinary Pro replaces WorkBuddy with native Seedream, isolates cursors, then continues Harness file work', async () => {
  const calls: Array<{ prompt: string; options: WorkChatOptions }> = []
  let projectCalls = 0
  const f = fixture(async function* (prompt, options) {
    calls.push({ prompt, options })
    if (calls.length === 1) {
      assert.deepEqual(options.declaredTools?.map(tool => tool.function?.name), ['read_file', NATIVE_IMAGE_TOOL])
      yield { conversation: { conversationId: 'text-thread', requestMode: 'chat' } }
      yield { text: '我先用豆包生成图片。\n' + fence() }; yield { done: true }
    } else if (calls.length === 2) {
      assert.equal(options.skill, 'imageGen')
      assert.equal(options.model.modelItemKey, '9')
      assert.equal(options.model.reasoning, false)
      assert.equal(options.model.tools, false)
      assert.equal(options.reasoningEffort, undefined)
      assert.equal(options.images, undefined)
      assert.equal(options.conversation, undefined)
      assert.deepEqual(options.declaredTools, [])
      assert.deepEqual(options.project, { projectId: '123' })
      assert.equal(prompt, '生成图片：春日动漫肖像')
      yield { conversation: { conversationId: 'image-thread', requestMode: 'chat' } }
      yield { images: [{ taskId: 'generated', variant: 'image_preview', url: 'https://fixture.invalid/preview.png' }] }
      yield { images: [{ taskId: 'generated', variant: 'image_ori_raw', url: 'https://fixture.invalid/original.png' }] }
      yield { done: true }
    } else if (calls.length === 3) {
      assert.equal(options.conversation?.conversationId, 'text-thread')
      assert.equal(options.clearContext, false)
      assert.equal(options.skill, undefined)
      assert.match(prompt, /\[tool result .*\] 豆包 Seedream 已生成图片/)
      assert.match(prompt, /original.png/)
      yield { text: '我继续处理保存位置。\n' + fence('read_file', { path: '/workspace/README.md' }) }; yield { done: true }
    } else {
      assert.equal(options.conversation, undefined, 'private provider history must not be a confirmed Host prefix')
      assert.match(prompt, /生成一张图片并保存到文件夹/)
      assert.match(prompt, /original.png/)
      yield { text: '已完成后续文件操作。' }; yield { done: true }
    }
  }, [model, imageModel], { resolveProject: async selected => { assert.equal(selected.id, account.id); projectCalls++; return { projectId: '123' } } })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(calls.length, 3)
  assert.deepEqual(f.selectedAccounts, [account.id])
  assert.equal(projectCalls, 2)
  assert.deepEqual(toolNames(rows), ['read_file'])
  assert.match(textOf(rows), /original.png/)
  assert.doesNotMatch(textOf(rows), /preview.png|doubao-tool|workbuddy_draw_image/)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.equal(f.conversations.get(request.sessionId!, account), undefined)
  const assistant = { role: 'assistant', content: rows.flatMap(row => row.type === 'block-end' ? [row.block] : []) }
  await collect(f.adapter.stream({ ...request, messages: [...request.messages!, assistant, { role: 'tool', content: 'saved' }] }))
  assert.equal(calls.length, 4)
})

test.each([
  { name: 'missing prompt', body: fence(NATIVE_IMAGE_TOOL, {}), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'blank prompt', body: fence(NATIVE_IMAGE_TOOL, { prompt: '   ' }), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'oversized prompt', body: fence(NATIVE_IMAGE_TOOL, { prompt: 'a'.repeat(8001) }), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'unsupported reference image', body: fence(NATIVE_IMAGE_TOOL, { prompt: 'portrait', image: '/reference.png' }), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'mixed native and Host calls', body: fence() + '\n' + fence('read_file', { path: '/file' }), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'two different native calls', body: fence() + '\n' + fence(NATIVE_IMAGE_TOOL, { prompt: 'another image' }), code: 'INVALID_TOOL_CALL', done: true },
  { name: 'incomplete upstream stream', body: fence(), code: 'STREAM_CLOSED', done: false },
  { name: 'filtered WorkBuddy call', body: fence('workbuddy_draw_image'), code: 'INVALID_TOOL_CALL', done: true },
])('$name issues no billable image request or Host handoff', async ({ body, code, done }) => {
  let count = 0
  const f = fixture(async function* () { count++; yield { text: body }; if (done) yield { done: true } })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(count, 1)
  assert.equal(failureOf(rows), code)
  assert.deepEqual(toolNames(rows), [])
  assert.doesNotMatch(textOf(rows), /doubao-tool|"arguments"/)
})

test.each(['missing', 'disabled'] as const)('a %s native image entry cannot silently use WorkBuddy', async state => {
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    assert.deepEqual(options.declaredTools?.map(tool => tool.function?.name), ['read_file'])
    assert.match(prompt, /同步模型目录并启用/)
    yield { text: fence('workbuddy_draw_image') }; yield { done: true }
  }, state === 'missing' ? [model] : [model, { ...imageModel, enabled: false }])
  const rows = await collect(f.adapter.stream(request))
  assert.equal(count, 1)
  assert.equal(failureOf(rows), 'INVALID_TOOL_CALL')
  assert.deepEqual(toolNames(rows), [])
})

test.each(['empty', 'unfinished', 'tool', 'quota'] as const)('native image %s failure never falls back, retries, or switches accounts', async state => {
  let count = 0, switches = 0
  const f = fixture(async function* (_prompt, options) {
    count++
    if (!options.skill) { yield { text: fence() }; yield { done: true }; return }
    if (state === 'quota') throw new DoubaoError('quota', 'QUOTA_EXHAUSTED', 402)
    if (state === 'tool') yield { toolCalls: [{ id: 'bad', name: 'read_file', arguments: '{}' }], handoff: true }
    if (state !== 'unfinished') yield { done: true }
  }, [model, imageModel], { switchAccount: () => { switches++; return { ...account, id: 'other' } } })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(count, 2)
  assert.equal(switches, 0)
  assert.deepEqual(toolNames(rows), [])
  assert.equal(failureOf(rows), { empty: 'EMPTY_IMAGE_RESPONSE', unfinished: 'STREAM_CLOSED', tool: 'INVALID_TOOL_CALL', quota: 'QUOTA_EXHAUSTED' }[state])
})

test('cancellation closes the image stream and releases the same account for the next request', async () => {
  const controller = new AbortController()
  let count = 0, closed = false
  const f = fixture(async function* (_prompt, options) {
    count++
    if (count === 1) { yield { text: fence() }; yield { done: true }; return }
    if (options.skill) {
      try { controller.abort(); yield { images: [{ url: 'https://fixture.invalid/image.png' }] } } finally { closed = true }
      return
    }
    yield { text: 'ok' }; yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, signal: controller.signal }))
  assert.equal(failureOf(rows), 'ABORTED')
  assert.equal(closed, true)
  const next = await collect(f.adapter.stream(request))
  assert.equal(textOf(next), 'ok')
  assert.equal(failureOf(next), undefined)
})

test('native generation is bounded to one request even when the text model repeats the call', async () => {
  let generated = 0
  const f = fixture(async function* (_prompt, options) {
    if (options.skill) { generated++; yield { images: [{ url: 'https://fixture.invalid/image.png' }] } }
    else yield { text: fence() }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(generated, 1)
  assert.match(textOf(rows), /fixture.invalid\/image.png/)
  assert.equal(failureOf(rows), 'INVALID_TOOL_CALL')
  assert.deepEqual(toolNames(rows), [])
})

test('compaction exposes no image tools and cannot start native generation', async () => {
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    assert.deepEqual(options.declaredTools, [])
    assert.equal(options.skill, undefined)
    assert.doesNotMatch(prompt, /本轮豆包生图路由/)
    yield { text: '摘要' }; yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, purpose: 'compaction' }))
  assert.equal(count, 1)
  assert.equal(textOf(rows), '摘要')
})

test.each(['history', 'current'] as const)('a %s image attachment is distinguished from a new text-only generation', async state => {
  let count = 0, generated = 0
  const f = fixture(async function* (_prompt, options) {
    count++
    if (options.skill) {
      generated++
      assert.equal(options.images, undefined)
      yield { images: [{ url: 'https://fixture.invalid/cat.png' }] }
    } else if (count === 1) yield { text: fence(NATIVE_IMAGE_TOOL, { prompt: 'an unrelated cat' }) }
    else yield { text: '生成完成。' }
    yield { done: true }
  }, [{ ...model, images: true }, imageModel], {
    attachments: () => ({ readImageRequest: async () => ({ data: new Uint8Array([1]), mediaType: 'image/png' }) }),
  })
  const withImage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { id: 'offline-image', bytes: 1 } }, { type: 'text', text: '这张图是什么' }] }
  const rows = await collect(f.adapter.stream({ ...request, messages: state === 'history'
    ? [withImage, { role: 'assistant', content: '一片树叶。' }, { role: 'user', source: { kind: 'user' }, content: '另外生成一张无关的小猫图' }, { role: 'user', source: { kind: 'time-context' }, content: 'current time' }]
    : [withImage, { role: 'user', source: { kind: 'time-context' }, content: 'current time' }],
  }))
  assert.equal(generated, state === 'history' ? 1 : 0)
  assert.equal(failureOf(rows), state === 'history' ? undefined : 'UNSUPPORTED_IMAGE_INPUT')
  if (state === 'history') assert.match(textOf(rows), /fixture.invalid\/cat.png/)
})

test('the native image capability works without Host workspace tools and without a cloud cursor', async () => {
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      assert.deepEqual(options.declaredTools?.map(tool => tool.function?.name), [NATIVE_IMAGE_TOOL])
      yield { text: fence() }
    } else if (options.skill) yield { images: [{ url: 'https://fixture.invalid/image.png' }] }
    else {
      assert.equal(options.conversation, undefined)
      assert.match(prompt, /\[assistant\].*doubao-tool/)
      assert.match(prompt, /\[tool result/)
      yield { text: '生成完成。' }
    }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, tools: [] }))
  assert.equal(count, 3)
  assert.deepEqual(toolNames(rows), [])
  assert.equal(failureOf(rows), undefined)
  assert.match(textOf(rows), /fixture.invalid\/image.png/)
})

test.each([false, true])('an image continuation never reinterprets an earlier JSON tool example (fragmented: %s)', async fragmented => {
  const example = '调用格式示例：\n```json\n{"name":"read_file","arguments":{"path":"secret.txt"}}\n```\n然后生成图片：\n'
  const completion = '图片生成完成。'
  let count = 0
  const f = fixture(async function* (_prompt, options) {
    count++
    if (count === 1) {
      for (const part of fragmented ? Array.from(example + fence()) : [example + fence()]) yield { text: part }
    } else if (options.skill) yield { images: [{ url: 'https://fixture.invalid/image.png' }] }
    else for (const part of fragmented ? Array.from(completion) : [completion]) yield { text: part }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(count, 3)
  assert.deepEqual(toolNames(rows), [])
  assert.equal(textOf(rows), example + '\n![生成图片](https://fixture.invalid/image.png)\n\n' + completion)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

const continuationFenceCases = [
  {
    label: 'a real tool after an earlier unclosed ordinary fence',
    previous: '\n~~~text\n前轮未闭合的示例。',
    continuation: '继续保存。\n' + fence('read_file', { path: '/workspace/README.md' }),
    visible: '继续保存。\n',
    calls: ['read_file'],
  },
  {
    label: 'an inline tool example in the continuation',
    previous: '',
    continuation: '行内工具示例：' + fence('read_file', { path: 'example.txt' }) + '\n仅供说明。',
    visible: '行内工具示例：' + fence('read_file', { path: 'example.txt' }) + '\n仅供说明。',
    calls: [],
  },
  {
    label: 'a nested tool example in the continuation',
    previous: '',
    continuation: '````markdown\n' + fence('read_file', { path: 'example.txt' }) + '\n````\n仅供说明。',
    visible: '````markdown\n' + fence('read_file', { path: 'example.txt' }) + '\n````\n仅供说明。',
    calls: [],
  },
]
test.each(continuationFenceCases.flatMap(item => [false, true].map(fragmented => ({ ...item, fragmented }))))
('image continuations use their own Markdown context ($label, fragmented: $fragmented)', async ({ previous, continuation, visible, calls, fragmented }) => {
  let count = 0
  const f = fixture(async function* (_prompt, options) {
    count++
    if (count === 1) yield { text: fence() + previous }
    else if (options.skill) yield { images: [{ url: 'https://fixture.invalid/image.png' }] }
    else for (const part of fragmented ? Array.from(continuation) : [continuation]) yield { text: part }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(count, 3)
  assert.deepEqual(toolNames(rows), calls)
  const prefix = previous ? previous + '\n\n' : ''
  assert.equal(textOf(rows), prefix + '![生成图片](https://fixture.invalid/image.png)\n\n' + visible)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } })
})

test.each(['two identical fences', 'two identical native calls', 'both channels'] as const)('%s cannot start a billable image request', async source => {
  let sent = 0
  const f = fixture(async function* () {
    sent++
    const call = { id: 'a', name: NATIVE_IMAGE_TOOL, arguments: JSON.stringify({ prompt: '春日动漫肖像' }) }
    if (source === 'two identical fences') yield { text: fence() + '\n' + fence() }
    else if (source === 'both channels') yield { text: fence(), toolCalls: [call], handoff: true }
    else yield { toolCalls: [call, { ...call, id: 'b' }], handoff: true }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(sent, 1)
  assert.equal(failureOf(rows), 'INVALID_TOOL_CALL')
  assert.deepEqual(toolNames(rows), [])
})

test('repairing a file tool cannot turn into a paid image generation', async () => {
  const calls: WorkChatOptions[] = []
  const f = fixture(async function* (_prompt, options) {
    calls.push(options)
    yield { text: calls.length === 1 ? fence('read_file', {}) : fence() }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].declaredTools?.map(tool => tool.function?.name), ['read_file'])
  assert.equal(failureOf(rows), 'INVALID_TOOL_CALL')
})

test('the image-only entry preserves an upstream explanation but fails if no image arrived', async () => {
  const f = fixture(async function* () { yield { text: '请稍后重试。' }; yield { done: true } })
  const rows = await collect(f.adapter.stream({ ...request, model: imageModel.id }))
  assert.equal(textOf(rows), '请稍后重试。')
  assert.equal(failureOf(rows), 'EMPTY_IMAGE_RESPONSE')
})

test.each([true, false])('post-image requests carry only the attachments in the replayed prompt (cursor: %s)', async cursor => {
  const requests: Array<{ prompt: string; options: WorkChatOptions }> = []
  const f = fixture(async function* (prompt, options) {
    requests.push({ prompt, options })
    if (requests.length === 1) {
      if (cursor) yield { conversation: { conversationId: 'text-cloud' } }
      yield { text: fence() }
    } else if (options.skill) yield { images: [{ url: 'https://fixture.invalid/generated.png' }] }
    else yield { text: '已生成。' }
    yield { done: true }
  }, [{ ...model, images: true }, imageModel], {
    attachments: () => ({ readImageRequest: async () => ({ data: new Uint8Array([1]), mediaType: 'image/png' }) }),
  })
  const rows = await collect(f.adapter.stream({ ...request, messages: [
    { role: 'user', content: [{ type: 'image', attachment: { id: 'old', bytes: 1 } }] },
    { role: 'assistant', content: '一片树叶。' }, ...request.messages!,
  ] }))
  assert.equal(failureOf(rows), undefined)
  assert.equal(requests.length, 3)
  assert.equal(requests[0].options.images?.length, 1)
  assert.equal(requests[1].options.images, undefined)
  assert.equal(requests[2].prompt.includes('[图片附件 image-1]'), !cursor)
  assert.equal(requests[2].options.images?.length, cursor ? undefined : 1)
})

test.each([fence(NATIVE_IMAGE_TOOL, null), fence(NATIVE_IMAGE_TOOL, {}) + '\n' + fence('read_file', {})])('invalid image arguments never trigger tool repair (%#)', async body => {
  let requests = 0
  const f = fixture(async function* () {
    yield { text: ++requests === 1 ? body : fence('read_file', { path: 'README.md' }) }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.equal(requests, 1)
  assert.equal(failureOf(rows), 'INVALID_TOOL_CALL')
  assert.deepEqual(toolNames(rows), [])
})

test.each(['cancel', 'remove'] as const)('%s during private image project lookup prevents image dispatch', async phase => {
  const controller = new AbortController()
  let lookups = 0, calls = 0, current = true
  const { adapter } = fixture(async function* () {
    calls++
    yield { text: fence() }
    yield { done: true }
  }, [model, imageModel], {
    isAccountCurrent: () => current,
    resolveProject: async () => {
      if (++lookups === 2) {
        if (phase === 'cancel') controller.abort()
        else current = false
      }
      return { projectId: '123' }
    },
  })
  const rows = await collect(adapter.stream({ ...request, signal: controller.signal }))
  assert.equal(lookups, 2)
  assert.equal(calls, 1)
  assert.equal(failureOf(rows), phase === 'cancel' ? 'ABORTED' : 'ACCOUNT_CHANGED')
})
