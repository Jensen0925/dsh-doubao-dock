import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DOUBAO_PROMPT_MAX_BYTES, DoubaoClient, DoubaoError, WorkRequestError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'
import { richMediaImageBlock } from './fixtures/image-output.js'

const session = { cookie: 'sessionid=capabilities-fixture', userAgent: 'Offline Review', referer: 'https://www.doubao.com/chat/', capturedAt: '2026-12-06T00:00:00.000Z' }
const account: Account = { id: 'capabilities-account', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'text-model', modelItemKey: '9', name: 'Text', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: false, thinking: 'enabled' }
const imageModel: ModelConfig = { ...model, id: 'image-gen', name: 'Seedream', reasoning: false, thinking: 'disabled' }
const rejected = (bytes = 100): WorkRequestError => new WorkRequestError(new DoubaoError('rejected', 'INVALID_REQUEST', 400, 710020202), { promptBytes: bytes, toolCount: 0 })
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const rows: HostChunk[] = []; for await (const row of stream) rows.push(row); return rows }
const textOf = (rows: HostChunk[]): string => rows.filter(row => row.type === 'text-delta').map(row => 'text' in row ? row.text : '').join('')
function fixture(stream: (prompt: string, options: WorkChatOptions) => AsyncGenerator<WorkStreamEvent>, selected = model, conversations = new MemoryConversationStore()) {
  const client = new DoubaoClient({ session })
  client.streamWorkChat = stream
  return { conversations, adapter: createDoubaoAdapter({ getAccount: () => account, getModels: () => [selected], createClient: () => client, conversations, project: () => ({ projectId: '123', projectName: 'Review' }) }) }
}
function boundStore(): MemoryConversationStore {
  const store = new MemoryConversationStore()
  store.set('host', account, { conversationId: 'old-thread', requestMode: 'chat' })
  return store
}
const request: GenerateOptions = { model: model.id, sessionId: 'host', messages: [{ role: 'user', content: 'earlier request' }, { role: 'assistant', content: 'earlier answer' }, { role: 'user', content: 'continue' }] }

test('rejected continuation retries full history once, after cleanup, preserving project settings', async () => {
  const calls: Array<{ prompt: string; options: WorkChatOptions }> = [], order: string[] = []
  const f = fixture(async function* (prompt, options) {
    calls.push({ prompt, options })
    if (calls.length === 1) {
      try { throw rejected() } finally { order.push('first-cleanup') }
    }
    order.push('fresh-start')
    yield { conversation: { conversationId: 'fresh-thread' } }
    yield { text: 'Recovered' }; yield { done: true }
  }, model, boundStore())
  const rows = await collect(f.adapter.stream(request))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].options.conversation?.conversationId, 'old-thread')
  assert.equal(calls[1].options.conversation, undefined)
  assert.deepEqual(calls[1].options.project, { projectId: '123', projectName: 'Review' })
  assert.match(calls[1].prompt, /earlier request[\s\S]*earlier answer[\s\S]*continue/)
  assert.deepEqual(order, ['first-cleanup', 'fresh-start'])
  assert.equal(f.conversations.get('host', account)?.conversationId, 'fresh-thread')
  assert.equal(textOf(rows), 'Recovered')
  assert.ok(rows.every(row => (row as { type: string }).type !== 'usage'))
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('a second continuation rejection does not loop', async () => {
  let attempts = 0
  const f = fixture(async function* () { attempts++; throw rejected() }, model, boundStore())
  const rows = await collect(f.adapter.stream(request))
  assert.equal(attempts, 2)
  assert.equal(f.conversations.get('host', account), undefined)
  assert.equal(rows.at(-1)?.type === 'finish' && (rows.at(-1) as Extract<HostChunk, { type: 'finish' }>).reason.kind, 'error')
})

test('a newly accepted thread is not replayed just because its ACK created a binding', async () => {
  let attempts = 0
  const f = fixture(async function* () {
    attempts++; yield { conversation: { conversationId: 'newly-accepted' } }; throw rejected()
  })
  await collect(f.adapter.stream(request))
  assert.equal(attempts, 1)
  assert.equal(f.conversations.get('host', account)?.conversationId, 'newly-accepted')
})

test.each(['text', 'reasoning', 'image', 'tool'] as const)('does not replay after receiving %s output', async kind => {
  let attempts = 0
  const f = fixture(async function* () {
    attempts++
    if (kind === 'text') yield { text: 'already emitted' }
    if (kind === 'reasoning') yield { reasoning: 'already thinking' }
    if (kind === 'image') yield { images: [{ url: 'https://fixture.invalid/image.png' }] }
    if (kind === 'tool') yield { toolCalls: [{ id: 'call', name: 'read_file', arguments: '{}' }] }
    throw rejected()
  }, model, boundStore())
  await collect(f.adapter.stream(request))
  assert.equal(attempts, 1)
  assert.equal(f.conversations.get('host', account)?.conversationId, 'old-thread')
})

test('fresh retry cannot turn a small rejected suffix into an oversized full-history replay', async () => {
  let attempts = 0
  const f = fixture(async function* () { attempts++; throw rejected(50) }, model, boundStore())
  await collect(f.adapter.stream({ ...request, messages: [{ role: 'user', content: 'x'.repeat(DOUBAO_PROMPT_MAX_BYTES) }, { role: 'user', content: 'continue' }] }))
  assert.equal(attempts, 1)
  assert.equal(f.conversations.get('host', account)?.conversationId, 'old-thread')
})

test('image alias uses a chat skill, keeps latest image, and emits no estimated usage', async () => {
  let captured: WorkChatOptions | undefined, prompt = ''
  const f = fixture(async function* (value, options) {
    captured = options; prompt = value
    yield { images: [{ taskId: 'image', url: 'https://fixture.invalid/preview.png' }] }
    yield { images: [{ taskId: 'image', url: 'https://fixture.invalid/original.png' }] }
    yield { done: true }
  }, imageModel)
  const rows = await collect(f.adapter.stream({ ...request, model: imageModel.id, tools: [{ name: 'read_file' }] }))
  assert.equal(captured?.skill, 'imageGen')
  assert.equal(captured?.requestMode, 'chat')
  assert.equal(captured?.conversation, undefined)
  assert.deepEqual(captured?.declaredTools, [])
  assert.ok(prompt.startsWith('生成图片：'))
  assert.equal(textOf(rows), '![生成图片](https://fixture.invalid/original.png)')
  assert.ok(rows.every(row => (row as { type: string }).type !== 'usage'))
  assert.equal(f.conversations.get('host', account), undefined)
})

test('image alias compaction stays on the text-summary path', async () => {
  let captured: WorkChatOptions | undefined, prompt = ''
  const f = fixture(async function* (value, options) {
    captured = options; prompt = value
    yield { text: 'Text checkpoint' }; yield { done: true }
  }, imageModel)
  const rows = await collect(f.adapter.stream({ ...request, model: imageModel.id, purpose: 'compaction' }))
  assert.equal(captured?.skill, undefined)
  assert.equal(captured?.requestKind, 'compaction')
  assert.equal(captured?.requestMode, 'chat')
  assert.ok(!prompt.startsWith('生成图片：'))
  assert.match(prompt, /仅为 Harness 上下文压缩/)
  assert.equal(textOf(rows), 'Text checkpoint')
  assert.ok(rows.every(row => (row as { type: string }).type !== 'usage'))
})

test('image metadata gaining a task id does not retain the old preview alias', async () => {
  const f = fixture(async function* () {
    yield { images: [{ key: 'stable-key', variant: 'image_preview', url: 'https://fixture.invalid/preview.png' }] }
    yield { images: [{ key: 'stable-key', taskId: 'later-id', variant: 'image_ori_raw', url: 'https://fixture.invalid/original.png' }] }
    yield { done: true }
  }, imageModel)
  const rows = await collect(f.adapter.stream({ model: imageModel.id }))
  assert.equal(textOf(rows), '![生成图片](https://fixture.invalid/original.png)')
})

test('a compaction result containing only images is not accepted as a checkpoint', async () => {
  const f = fixture(async function* () {
    yield { images: [{ url: 'https://fixture.invalid/image.png' }] }; yield { done: true }
  }, imageModel)
  const rows = await collect(f.adapter.stream({ model: imageModel.id, purpose: 'compaction' }))
  assert.equal(textOf(rows), '')
  const last = rows.at(-1)
  assert.equal(last?.type === 'finish' && last.reason.failure?.code, 'EMPTY_RESPONSE')
})

test('normal model image results remain visible instead of finishing with an empty response', async () => {
  const f = fixture(async function* () { yield { images: [{ url: 'https://fixture.invalid/image.png' }] }; yield { done: true } })
  const rows = await collect(f.adapter.stream({ model: model.id }))
  assert.match(textOf(rows), /fixture.invalid\/image.png/)
})

const imageParagraphCases = [
  { label: 'no trailing newline', text: '已生成，告诉我即可。', prefix: '已生成，告诉我即可。\n\n' },
  { label: 'one trailing newline', text: '已生成，告诉我即可。\n', prefix: '已生成，告诉我即可。\n\n' },
  { label: 'existing paragraph break', text: '已生成，告诉我即可。\n\n', prefix: '已生成，告诉我即可。\n\n' },
  { label: 'images only', text: '', prefix: '' },
]
const imageParagraphModels = [
  { mode: 'image alias', selected: imageModel },
  { mode: 'ordinary model with tools', selected: { ...model, tools: true } },
]
test.each(imageParagraphModels.flatMap(configured => imageParagraphCases.flatMap(paragraph => [1, 2].map(count => ({ ...configured, ...paragraph, count })))))
('generated images follow all streamed text in separate paragraphs ($mode, $label, $count images)', async ({ selected, text, prefix, count }) => {
  const images = [
    { url: 'https://fixture.invalid/first.png' },
    { url: 'https://fixture.invalid/second.png' },
  ].slice(0, count)
  const f = fixture(async function* () {
    const split = Math.floor(text.length / 2)
    if (split) yield { text: text.slice(0, split) }
    yield { images }
    if (text.slice(split)) yield { text: text.slice(split) }
    yield { done: true }
  }, selected)
  const rows = await collect(f.adapter.stream({ model: selected.id, tools: [{ name: 'read_file' }] }))
  const expected = prefix + (count === 1
    ? '![生成图片](https://fixture.invalid/first.png)'
    : '![生成图片](https://fixture.invalid/first.png)\n\n![生成图片](https://fixture.invalid/second.png)')
  assert.equal(textOf(rows), expected)
  assert.deepEqual(rows.filter(row => row.type === 'block-end' && row.block.type === 'text'), [
    { type: 'block-end', index: 0, block: { type: 'text', text: expected } },
  ])
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test.each([model, imageModel])('captured rich media results reach Harness once with the final original URL ($id)', async selected => {
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  const client = new DoubaoClient({ session: { ...session, query: { aid: 'fixture-app', device_id: 'fixture-device' } }, bridge: false, desktopIdentity: false, requestForTests: async () => new Response(
    frame('STREAM_CHUNK', { block_type: 10010, parent_id: 'thinking', content: { gen_image_block: {
      summary: '已完成图片生成', images: [{ uri: 'https://fixture.invalid/tool-image.png', full_size_url: ['https://fixture.invalid/tool-image.png'] }],
    } }, is_finish: true })
    + frame('STREAM_CHUNK', { block_type: 10000, content: { text_block: { text: '已生成。' } } })
    + frame('STREAM_CHUNK', richMediaImageBlock)
    + frame('STREAM_CHUNK', richMediaImageBlock)
    + frame('SSE_REPLY_END', { end_type: 3 }),
  ) })
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [selected], createClient: () => client })
  const rows = await collect(adapter.stream({ model: selected.id, messages: [{ role: 'user', content: '生成图片' }] }))
  const expected = '已生成。\n\n![生成图片](https://fixture.invalid/original-raw.png)'
  assert.equal(textOf(rows), expected)
  assert.deepEqual(rows.find(row => row.type === 'block-end' && row.block.type === 'text'), { type: 'block-end', index: 0, block: { type: 'text', text: expected } })
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('repetition guard stops only reasoning and permits the following answer and native tool call', async () => {
  const configured = { ...model, tools: true }
  const f = fixture(async function* () {
    yield { reasoning: 'Useful thought.\n' }
    yield { reasoning: 'A repeated line that contains nothing new.\n'.repeat(100) }
    yield { reasoning: 'This reasoning is also suppressed.' }
    yield { text: 'The answer still arrives.' }
    yield { toolCalls: [{ id: 'read', name: 'read_file', arguments: '{"path":"README.md"}' }], handoff: true }
  }, configured)
  const rows = await collect(f.adapter.stream({ model: configured.id, tools: [{ name: 'read_file' }] }))
  assert.equal(rows.filter(row => row.type === 'reasoning-delta').map(row => 'text' in row ? row.text : '').join(''), 'Useful thought.\n')
  assert.match(textOf(rows), /answer still arrives/)
  assert.equal(rows.filter(row => row.type === 'tool-call-delta').length, 1)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('guard state is fresh for the next generation', async () => {
  let attempts = 0
  const f = fixture(async function* () {
    attempts++
    yield { reasoning: attempts === 1 ? 'repeat this long line over and over again.\n'.repeat(100) : 'Normal new reasoning' }
    yield { text: 'Done' }; yield { done: true }
  })
  await collect(f.adapter.stream({ model: model.id }))
  const rows = await collect(f.adapter.stream({ model: model.id }))
  assert.ok(rows.some(row => row.type === 'reasoning-delta' && row.text === 'Normal new reasoning'))
})

test('resolves a name-only project once, before a new conversation, and not on continuation', async () => {
  const calls: WorkChatOptions[] = []
  let resolved = 0
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (_prompt, options) {
    calls.push(options)
    yield { conversation: { conversationId: 'project-thread' } }
    yield { done: true }
  }
  const adapter = createDoubaoAdapter({
    getAccount: () => account, getModels: () => [model], createClient: () => client,
    conversations: new MemoryConversationStore(),
    project: () => undefined,
    resolveProject: async resolvedAccount => { assert.equal(resolvedAccount.id, account.id); resolved++; return { projectId: 'p1', projectName: 'Alpha' } },
  })
  const one = { model: model.id, sessionId: 'host', messages: [{ role: 'user', content: 'one' }] } satisfies GenerateOptions
  await collect(adapter.stream(one))
  await collect(adapter.stream({ ...one, messages: [{ role: 'user', content: 'two' }] }))
  assert.equal(resolved, 1)
  assert.deepEqual(calls[0].project, { projectId: 'p1', projectName: 'Alpha' })
  assert.equal(calls[1].project, undefined)
})

test.each(['好', 'OK', '  \n  '])('compaction validates the entire summary after flushing buffered text %j', async text => {
  const f = fixture(async function* () {
    yield { text }
    yield { images: [{ url: 'https://fixture.invalid/image.png' }] }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, purpose: 'compaction' }))
  const last = rows.at(-1)
  assert.equal(textOf(rows), text)
  assert.ok(last?.type === 'finish')
  if (text.trim()) assert.equal(last.reason.kind, 'stop')
  else assert.equal(last.reason.failure?.code, 'EMPTY_RESPONSE')
})

test.each(['cursor', 'ack', 'progress'] as const)('a continuation with %s cannot be retried as a fresh generation', async kind => {
  let attempts = 0
  const f = fixture(async function* (_prompt, options) {
    attempts++
    if (kind === 'cursor') yield { conversation: { conversationId: 'old-thread', messageIndex: 21 } }
    else if (kind === 'ack') yield { conversationId: 'old-thread' }
    else options.onProgress?.()
    throw rejected()
  }, model, boundStore())
  const rows = await collect(f.adapter.stream(request))
  assert.equal(attempts, 1)
  const last = rows.at(-1)
  assert.ok(last?.type === 'finish')
  assert.equal(last.reason.failure?.code, 'INVALID_REQUEST')
  const cursor = f.conversations.get('host', account)
  assert.equal(cursor?.conversationId, 'old-thread')
  if (kind === 'cursor') assert.equal(cursor?.messageIndex, 21)
})
