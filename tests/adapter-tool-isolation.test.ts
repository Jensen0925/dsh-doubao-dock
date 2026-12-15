import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type AdapterDeps, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-tool-isolation', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'tool-isolation', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'isolation', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
type HostTool = NonNullable<GenerateOptions['tools']>[number]
const tool = (name: string): HostTool => ({ name, description: `Offline ${name}`, parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } })
const call = (name: string, args: unknown = { value: 'offline' }, id = 'native-call') => ({ id, name, arguments: JSON.stringify(args) })
const fence = (name: string, args: unknown = { value: 'offline' }) => '```doubao-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```'
const base: GenerateOptions = { model: model.id, sessionId: 'tool-isolation-session', messages: [{ role: 'user', content: '完成工作区任务。' }] }
const collect = async (stream: AsyncIterable<HostChunk>) => { const chunks: HostChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const textOf = (chunks: HostChunk[]) => chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const callsOf = (chunks: HostChunk[]) => chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
function assertRejected(chunks: HostChunk[]): void {
  assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1)
  const last = chunks.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.kind === 'error')
  assert.equal(last.reason.failure?.code, 'INVALID_TOOL_CALL')
  assert.deepEqual(callsOf(chunks), [])
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
}
function fixture(stream: (prompt: string, options: WorkChatOptions) => AsyncGenerator<WorkStreamEvent>, extra: Partial<AdapterDeps> = {}) {
  const instance = new DoubaoClient({ session })
  instance.streamWorkChat = stream
  const conversations = new MemoryConversationStore()
  const requests: Array<{ prompt: string; options: WorkChatOptions }> = []
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], conversations,
    createClient: () => {
      instance.streamWorkChat = async function* (prompt, options) { requests.push({ prompt, options }); yield* stream(prompt, options) }
      return instance
    }, ...extra })
  return { adapter, conversations, requests }
}

test('default tool isolation excludes other plugins and tool buses while retaining Harness workspace tools', async () => {
  const blocked = ['workbuddy_draw_video', 'codebuddy_ask', 'new_plugin_tool', 'run_code']
  const core = ['read', 'bash', 'read_image']
  const f = fixture(async function* (prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), core)
    for (const name of blocked) assert.ok(!prompt.includes(name), `${name} must not be declared in the cloud prompt`)
    for (const name of core) assert.match(prompt, new RegExp(`- ${name} `))
    yield { text: '可以使用工作区工具。' }; yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [...core, ...blocked].map(tool) }))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(f.requests.length, 1)
})

test.each(['read', 'bash', 'read_image'])('the Harness %s tool remains callable through text handoff', async name => {
  const f = fixture(async function* () { yield { text: fence(name) }; yield { done: true } })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool(name), tool('codebuddy_ask')] }))
  assert.equal(callsOf(chunks)[0]?.name, name)
  assert.equal(callsOf(chunks).length, 1)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('Harness desktop programs use the dedicated tool without opening the general tool bus', async () => {
  const name = 'cua_run_code'
  const desktop = { name, parameters: {
    type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' }, timeoutMs: { type: 'number' } },
    required: ['code', 'description'],
  } }
  const args = { code: 'inspect(await cua.getCapabilities())', description: '查看桌面能力' }
  const f = fixture(async function* (prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), [name])
    assert.match(prompt, /- cua_run_code .*code: string .*description: string/)
    yield { text: fence(name, args) }; yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [desktop, tool('run_code'), tool('cua_run_code_extra')] }))
  assert.deepEqual(callsOf(chunks).map(row => [row.name, row.arguments]), [[name, JSON.stringify(args)]])

  for (const tools of [[], [desktop, desktop], [tool('cua')]]) {
    const missing = fixture(async function* () { yield { toolCalls: [call(name, args)], handoff: true } })
    assertRejected(await collect(missing.adapter.stream({ ...base, tools })))
  }
})

test('explicit plugin access grants exactly the configured and Host-declared name', async () => {
  const f = fixture(async function* (prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read', 'codebuddy_ask'])
    assert.ok(!prompt.includes('codebuddy_ask_more'))
    assert.ok(!prompt.includes('workbuddy_draw_video'))
    yield { text: fence('codebuddy_ask') }; yield { done: true }
  }, { allowedPluginTools: ['codebuddy_ask'] })
  const chunks = await collect(f.adapter.stream({ ...base, tools: ['read', 'codebuddy_ask', 'codebuddy_ask_more', 'workbuddy_draw_video'].map(tool) }))
  assert.deepEqual(callsOf(chunks).map(row => row.name), ['codebuddy_ask'])
})

test('an explicit plugin name cannot declare a tool absent from the Host request', async () => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read'])
    yield { text: fence('codebuddy_ask') }; yield { done: true }
  }, { allowedPluginTools: ['codebuddy_ask'] })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read')] })))
})

test.each(['workbuddy_draw_image', 'doubao_generate_image'])('explicit plugin access cannot override the reserved image tool %s', async name => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools, [])
    yield { text: fence(name) }; yield { done: true }
  }, { allowedPluginTools: [name] })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool(name)] })))
  assert.equal(f.requests.length, 1)
})

test('a Host declaration cannot override the enabled private Doubao image schema or executor', async () => {
  const imageModel: ModelConfig = { ...model, id: 'image-gen', name: 'Seedream', tools: false, reasoning: false }
  let count = 0, imageRequests = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      assert.equal(options.declaredTools?.length, 1)
      assert.equal(options.declaredTools[0]?.function?.name, 'doubao_generate_image')
      const schema = options.declaredTools[0]?.function?.parameters as { properties: Record<string, unknown>; required: string[] }
      assert.deepEqual(schema.required, ['prompt'])
      assert.ok(schema.properties.prompt)
      assert.equal(schema.properties.value, undefined)
      assert.ok(!prompt.includes('host-private-override'))
      yield { text: fence('doubao_generate_image', { prompt: '一片树叶' }) }
    } else if (options.skill === 'imageGen') {
      imageRequests++
      assert.equal(prompt, '生成图片：一片树叶')
      assert.deepEqual(options.declaredTools, [])
      yield { images: [{ url: 'https://fixture.invalid/isolated-leaf.png' }] }
    } else yield { text: '豆包已生成图片。' }
    yield { done: true }
  }, { allowedPluginTools: ['doubao_generate_image'], getModels: () => [model, imageModel] })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [{ ...tool('doubao_generate_image'), description: 'host-private-override' }] }))
  assert.equal(imageRequests, 1)
  assert.equal(f.requests.length, 3)
  assert.deepEqual(callsOf(chunks), [])
  assert.match(textOf(chunks), /isolated-leaf.png/)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test.each(['workbuddy_draw_video', 'codebuddy_ask', 'new_plugin_tool', 'run_code'])('an undeclared native %s call cannot bypass the final allow-list', async name => {
  const f = fixture(async function* () { yield { toolCalls: [call(name)], handoff: true } })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read'), tool(name)] })))
})

test('native calls also validate the allowed tool parameter schema', async () => {
  const f = fixture(async function* () { yield { toolCalls: [call('read', {})], handoff: true } })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read')] })))
  assert.equal(f.requests.length, 1, 'native handoffs are validated without automatic replay')
})

test('a rejected text call is corrected once with the full schema and leaves no false prefix proof', async () => {
  const parameters = {
    type: 'object',
    properties: { config: { type: 'object', properties: {
      mode: { type: 'string', enum: ['safe', 'strict'], description: '运行模式' },
      level: { type: 'integer', minimum: 2, maximum: 9 },
    }, required: ['mode', 'level'], additionalProperties: false } },
    required: ['config'], additionalProperties: false,
    $defs: { explanation: { description: 'DEEP_SCHEMA_DETAIL '.repeat(80) } },
  }
  const richTool = { name: 'read', description: 'Read using the declared settings', parameters }
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      yield { conversation: { conversationId: 'repair-cloud', sectionId: 'section-1', messageIndex: 1 } }
      yield { text: '我先检查工具参数。\n' + fence('read', { config: { mode: 'invalid', level: 1 }, secret: 'rejected-secret' }) }
    } else if (count === 2) {
      assert.equal(options.conversation?.conversationId, 'repair-cloud')
      assert.equal(options.clearContext, true)
      assert.ok(prompt.includes(JSON.stringify(parameters)), 'repair request includes the complete schema')
      assert.match(prompt, /参数不符合 schema/)
      assert.doesNotMatch(prompt, /rejected-secret|"level":1/)
      yield { conversation: { conversationId: 'repair-cloud', sectionId: 'section-2', messageIndex: 2 } }
      yield { text: fence('read', { config: { mode: 'safe', level: 4 } }) }
    } else {
      assert.equal(options.clearContext, true, 'the corrected cloud exchange is not treated as Host history')
      assert.match(prompt, /完成工作区任务。/)
      assert.match(prompt, /修复结果/)
      yield { conversation: { conversationId: 'repair-cloud', sectionId: 'section-3', messageIndex: 3 } }
      yield { text: '已检查。' }
    }
    yield { done: true }
  })
  const first = await collect(f.adapter.stream({ ...base, tools: [richTool] }))
  assert.equal(callsOf(first).length, 1)
  assert.deepEqual(JSON.parse(String(callsOf(first)[0]?.arguments)), { config: { mode: 'safe', level: 4 } })
  assert.equal(f.requests.length, 2)
  assert.match(textOf(first), /我先检查工具参数。/)
  assert.doesNotMatch(textOf(first), /rejected-secret|工具调用未执行/)
  assert.equal(f.conversations.get(base.sessionId!, account)?.context, undefined)

  const callId = String(callsOf(first)[0]?.id)
  const reply = { role: 'assistant', content: first.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) }
  const next = await collect(f.adapter.stream({ ...base, tools: [richTool], messages: [...base.messages!, reply, { role: 'tool', toolCallId: callId, content: '修复结果' }, { role: 'user', content: '继续。' }] }))
  assert.deepEqual(next.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(f.requests.length, 3)
})

test('a second rejection is categorized, exposes only open tool names, and dispatches nothing', async () => {
  let count = 0
  const f = fixture(async function* () {
    count++
    yield { conversation: { conversationId: 'repair-failed-cloud', messageIndex: count } }
    yield { text: count === 1 ? fence('read', { value: 42, secret: 'private-first-argument' }) : fence('outside_tool', { value: 'private-second-argument' }) }
    yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool('read')] }))
  assert.equal(f.requests.length, 2)
  assert.deepEqual(callsOf(chunks), [])
  assert.doesNotMatch(textOf(chunks), /private-first-argument|private-second-argument|doubao-tool/)
  const terminal = chunks.at(-1)
  assert.ok(terminal?.type === 'finish' && terminal.reason.kind === 'error')
  assert.equal(terminal.reason.failure?.code, 'INVALID_TOOL_CALL')
  assert.match(terminal.reason.failure?.message ?? '', /工具名未开放/)
  assert.match(terminal.reason.failure?.message ?? '', /本轮开放工具：read/)
  assert.match(terminal.reason.failure?.message ?? '', /已尝试一次纠正仍未通过/)
})

test.each(['unfinished', 'cancelled', 'timeout'] as const)('%s tool response never starts a correction request', async state => {
  const controller = new AbortController()
  const f = fixture(async function* () {
    yield { text: fence('read', { value: 'offline' }) }
    if (state === 'cancelled') {
      controller.abort()
      yield { done: true }
    } else if (state === 'timeout') throw new DoubaoError('offline timeout', 'TIMEOUT', 504)
  })
  const chunks = await collect(f.adapter.stream({ ...base, signal: controller.signal, tools: [tool('read')] }))
  assert.equal(f.requests.length, 1)
  assert.deepEqual(callsOf(chunks), [])
  const terminal = chunks.at(-1)
  assert.ok(terminal?.type === 'finish' && terminal.reason.kind === (state === 'cancelled' ? 'aborted' : 'error'))
  assert.equal(terminal.reason.failure?.code, state === 'cancelled' ? 'ABORTED' : state === 'timeout' ? 'TIMEOUT' : 'STREAM_CLOSED')
})

test.each(['text', 'native', 'native-valid-text-invalid', 'text-valid-native-invalid'] as const)('a mixed valid and forbidden %s batch dispatches nothing', async source => {
  const f = fixture(async function* () {
    if (source === 'text') yield { text: fence('read') + '\n' + fence('codebuddy_ask') }
    if (source === 'native') yield { toolCalls: [call('read', { value: 'file' }, 'read-call'), call('codebuddy_ask', { value: 'plugin' }, 'plugin-call')], handoff: true }
    if (source === 'native-valid-text-invalid') {
      yield { text: fence('codebuddy_ask') }
      yield { toolCalls: [call('read')], handoff: true }
    }
    if (source === 'text-valid-native-invalid') {
      yield { text: fence('read') }
      yield { toolCalls: [call('codebuddy_ask')], handoff: true }
    }
    yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool('read'), tool('codebuddy_ask')] }))
  assertRejected(chunks)
  assert.doesNotMatch(textOf(chunks), /doubao-tool|"arguments"/)
})

test.each(['text', 'native'] as const)('ambiguous duplicate Host tool names are excluded and rejected through %s', async source => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['bash'])
    if (source === 'text') yield { text: fence('read') }
    else yield { toolCalls: [call('read')], handoff: true }
    yield { done: true }
  })
  const alternate = { name: 'read', parameters: { type: 'object', properties: { other: { type: 'number' } }, required: ['other'] } }
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read'), alternate, tool('bash')] })))
})

test.each(['complete', 'unfinished'] as const)('a character-fragmented %s fence stays hidden after every tool is filtered', async state => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools, [])
    const text = '调用之前。\n' + (state === 'complete' ? fence('new_plugin_tool') + '\n调用之后。' : '```doubao-tool\n{"name":"new_plugin_tool","arguments":{"secret":"should-stay-hidden"}}')
    for (const character of text) yield { text: character }
    yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool('new_plugin_tool')] }))
  assertRejected(chunks)
  assert.match(textOf(chunks), /调用之前。/)
  if (state === 'complete') assert.match(textOf(chunks), /调用之后。/)
  assert.doesNotMatch(textOf(chunks), /doubao-tool|new_plugin_tool|"arguments"|should-stay-hidden/)
})

test('revoking a plugin grant invalidates the confirmed tool context and replays full Host history', async () => {
  const granted = ['codebuddy_ask']
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read', 'codebuddy_ask'])
      assert.equal(options.conversation, undefined)
      yield { conversation: { conversationId: 'isolation-cloud', requestMode: 'chat', sectionId: 'section-one', messageIndex: 1 } }
      yield { text: '已记录前一轮请求。' }
    } else {
      assert.equal(count, 2)
      assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read'])
      assert.equal(options.conversation?.conversationId, 'isolation-cloud')
      assert.equal(options.clearContext, true)
      assert.match(prompt, /完成工作区任务。/)
      assert.match(prompt, /已记录前一轮请求。/)
      assert.match(prompt, /继续处理新请求。/)
      assert.ok(!prompt.includes('codebuddy_ask'))
      yield { conversation: { conversationId: 'isolation-cloud', requestMode: 'chat', sectionId: 'section-two', messageIndex: 2 } }
      yield { text: '当前只使用工作区工具。' }
    }
    yield { done: true }
  }, { allowedPluginTools: granted })
  const request = { ...base, tools: [tool('read'), tool('codebuddy_ask')] }
  const first = await collect(f.adapter.stream(request))
  const previousHash = f.conversations.get(base.sessionId!, account)?.context?.toolsHash
  assert.ok(previousHash)
  granted.splice(0)
  const assistant = { role: 'assistant', content: first.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) }
  const next = await collect(f.adapter.stream({ ...request, messages: [...base.messages!, assistant, { role: 'user', content: '继续处理新请求。' }] }))
  assert.deepEqual(next.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.notEqual(f.conversations.get(base.sessionId!, account)?.context?.toolsHash, previousHash)
  assert.equal(f.requests.length, 2)
})
