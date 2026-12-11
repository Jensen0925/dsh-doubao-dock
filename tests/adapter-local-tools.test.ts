import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-local-tools', userAgent: 'Offline Browser', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-06' }
const account: Account = { id: 'offline-local-tools-account', label: 'Offline', session, source: 'manual', createdAt: '2026-12-06' }
const model: ModelConfig = { id: 'work-model', modelItemKey: 'work-model', name: 'Offline model', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const localPath = '/Users/offline/workspace/workbuddy-daily-checkin/workbuddy_daily.py'
const tools = [{ name: 'read_file', description: 'Read a file through the real Harness workspace', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }]
const base: GenerateOptions = { model: model.id, sessionId: 'offline-local-tools-session', system: 'Review local source using the declared tool.', tools, messages: [{ role: 'user', content: `Review ${localPath}` }] }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const text = (value: string, id: string): string => frame('STREAM_CHUNK', { block_type: 10000, block_id: id, content: { text_block: { text: value } } })
const metadata = (index: number): string => frame('SSE_ACK', { ack_client_meta: { conversation_id: 'offline-tools-cloud', section_id: `section-${index}`, index_in_conv: index } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const chunks: HostChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const assistant = (chunks: HostChunk[]): NonNullable<GenerateOptions['messages']>[number] => ({ role: 'assistant', content: chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) })
const visibleText = (chunks: HostChunk[]): string => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '').join('')

interface ChatBody {
  messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
  option: { conversation_mode: number; general_task_param?: unknown; support_lazy_fetch_stream: boolean; need_create_conversation: boolean; click_clear_context: boolean }
  ext: { general_task_param?: unknown }
  client_meta: { conversation_id: string; last_section_id: string; last_message_index: number | null }
}
const prompt = (body: ChatBody): string => body.messages[0].content_block[0].content.text_block.text

test('absolute local file reads use ordinary chat and continue after a Harness tool result without a native task', async () => {
  const paths: string[] = [], bodies: ChatBody[] = []
  const store = new MemoryConversationStore()
  const instance = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    assert.equal(path, PATHS.chat, 'Harness tools must not launch the native command channel')
    const body = JSON.parse(String(init?.body)) as ChatBody
    bodies.push(body)
    assert.equal(body.option.conversation_mode, 2)
    assert.equal(body.option.support_lazy_fetch_stream, false)
    assert.equal(body.option.general_task_param, undefined)
    assert.equal(body.ext.general_task_param, undefined)
    assert.doesNotMatch(JSON.stringify(body), /sandbox_id|agent_workspace|dsh-doubao-task|enable_sandbox/)
    if (bodies.length === 1) {
      assert.equal(body.client_meta.conversation_id, '')
      assert.equal(body.option.need_create_conversation, true)
      assert.match(prompt(body), /doubao-tool/)
      assert.ok(prompt(body).includes(localPath))
      return new Response(metadata(1) + text('我先读取本机文件。\n```dou', 'start')
        + text('bao-tool\n' + JSON.stringify({ name: 'read_file', arguments: { path: localPath } }) + '\n```', 'tool') + end)
    }
    assert.equal(bodies.length, 2)
    assert.equal(body.client_meta.conversation_id, 'offline-tools-cloud')
    assert.equal(body.client_meta.last_section_id, 'section-1')
    assert.equal(body.client_meta.last_message_index, 1)
    assert.equal(body.option.need_create_conversation, false)
    assert.equal(body.option.click_clear_context, false)
    return new Response(metadata(2) + text('根据 Harness 返回的文件内容，检查已完成。', 'answer') + end)
  } })
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => instance, conversations: store })
  const first = await collect(adapter.stream(base))
  const call = first.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.ok(call?.type === 'block-end' && call.block.type === 'tool-call')
  assert.equal(call.block.name, 'read_file')
  assert.deepEqual(JSON.parse(String(call.block.arguments)), { path: localPath })
  assert.equal(first.filter(chunk => chunk.type === 'tool-call-delta').length, 1)
  assert.match(visibleText(first), /本机文件/)
  assert.doesNotMatch(visibleText(first), /doubao-tool|"arguments"/)
  assert.deepEqual(first.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  const toolId = String(call.block.id)
  const result = 'Offline Harness result: def main(): pass'
  const second = await collect(adapter.stream({ ...base, messages: [...base.messages!, assistant(first), { role: 'tool', toolCallId: toolId, content: result }] }))
  assert.equal(prompt(bodies[1]), `[tool result ${toolId}] ${result}`)
  assert.doesNotMatch(prompt(bodies[1]), /可用工具：|Review local source/)
  assert.match(visibleText(second), /Harness 返回的文件内容/)
  assert.deepEqual(second.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.deepEqual(paths, [PATHS.chat, PATHS.chat])
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
  assert.equal(store.get(base.sessionId!, account)?.conversationId, 'offline-tools-cloud')
})

test.each([
  { name: 'unfinished response', tool: 'read_file', arguments: { path: localPath }, terminal: false, code: 'STREAM_CLOSED' },
  { name: 'undeclared tool', tool: 'delete_file', arguments: { path: localPath }, terminal: true, code: 'INVALID_TOOL_CALL' },
  { name: 'invalid declared arguments', tool: 'read_file', arguments: {}, terminal: true, code: 'INVALID_TOOL_CALL' },
])('ordinary chat never dispatches a tool from an $name', async scenario => {
  const paths: string[] = []
  const instance = new DoubaoClient({ session, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    assert.equal(path, PATHS.chat)
    const fence = '```doubao-tool\n' + JSON.stringify({ name: scenario.tool, arguments: scenario.arguments }) + '\n```'
    return new Response(metadata(1) + text(fence, 'tool') + (scenario.terminal ? end : ''))
  } })
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => instance })
  const chunks = await collect(adapter.stream(base))
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
  const last = chunks.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.kind === 'error' && last.reason.failure?.code === scenario.code)
  assert.deepEqual(paths, scenario.name === 'invalid declared arguments' ? [PATHS.chat, PATHS.chat] : [PATHS.chat])
})

test.each(['```doubao-tool', '```doubao-tool\n{"name":"read_file","arguments":{"path":"unfinished.ts"}}'])('a terminal reply with an unfinished tool fence fails without exposing the call: %s', async fence => {
  const instance = new DoubaoClient({ session, requestForTests: async () => new Response(metadata(1) + text(`我先读取文件。\n${fence}`, 'unfinished-tool') + end) })
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => instance })
  const chunks = await collect(adapter.stream(base))
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
  assert.doesNotMatch(visibleText(chunks), /doubao-tool|"arguments"/)
  const last = chunks.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.kind === 'error' && last.reason.failure?.code === 'INVALID_TOOL_CALL')
})
