import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { DoubaoClient, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-output-boundaries', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'offline-output-boundaries', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'output-boundaries', modelItemKey: '5', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const tools = [{ name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }]
const callJson = '{"name":"read_file","arguments":{"path":"README.md"}}'
const toolFence = '```doubao-tool\n' + callJson + '\n```'
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => {
  const chunks: HostChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
const visibleText = (chunks: HostChunk[]): string => chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const terminal = (chunks: HostChunk[]) => {
  const finishes = chunks.filter(chunk => chunk.type === 'finish')
  assert.equal(finishes.length, 1)
  return finishes[0].reason
}
function assertClosedOnce(chunks: HostChunk[]): void {
  const starts = chunks.filter(chunk => chunk.type === 'block-start')
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.deepEqual(ends.map(chunk => chunk.index).sort(), starts.map(chunk => chunk.index).sort())
  for (const start of starts) {
    const end = ends.find(chunk => chunk.index === start.index)!
    assert.equal(end.block.type, start.blockType)
    if (start.blockType === 'text' || start.blockType === 'reasoning') {
      const text = chunks.flatMap(chunk => (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.index === start.index ? [chunk.text] : []).join('')
      assert.equal(end.block.text, text)
    }
  }
}
function fixture(stream: () => AsyncGenerator<WorkStreamEvent>) {
  const client = new DoubaoClient({ session })
  client.streamWorkChat = stream
  return createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => client })
}
type Ending = 'done' | 'error' | 'cancelled' | 'eof'
async function output(text: string, ending: Ending, fragmented = false): Promise<HostChunk[]> {
  const controller = new AbortController()
  const adapter = fixture(async function* () {
    for (const part of fragmented ? Array.from(text) : [text]) yield { text: part }
    if (ending === 'done') yield { done: true }
    if (ending === 'cancelled') { controller.abort(); throw new DOMException('cancelled', 'AbortError') }
    if (ending === 'error') throw new Error('offline transport failed')
  })
  return collect(adapter.stream({ model: model.id, tools, signal: controller.signal }))
}

test.each(['done', 'error', 'cancelled', 'eof'] as const)('each streamed text delta is independently UTF-8 encodable on %s', async ending => {
  const text = '前😀后𠮷。'
  for (const fragmented of [false, true]) {
    const chunks = await output(text, ending, fragmented)
    const encoded = chunks.flatMap(chunk => chunk.type === 'text-delta' ? [Buffer.from(chunk.text)] : [])
    assert.equal(Buffer.concat(encoded).toString(), text)
    assertClosedOnce(chunks)
  }
})

test.each([false, true])('cancellation after a text block ends closes every block once (reasoning: %s)', async reasoning => {
  const controller = new AbortController()
  const adapter = fixture(async function* () {
    if (reasoning) yield { reasoning: 'Thinking before answering.' }
    yield { text: 'Hello' }
    yield { done: true }
  })
  const chunks: HostChunk[] = []
  for await (const chunk of adapter.stream({ model: model.id, signal: controller.signal })) {
    chunks.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'text') controller.abort()
  }
  assertClosedOnce(chunks)
  assert.equal(visibleText(chunks), 'Hello')
  assert.equal(terminal(chunks).kind, 'aborted')
})

test('cancellation after prose closes prevents buffered tools from being dispatched', async () => {
  const controller = new AbortController()
  const adapter = fixture(async function* () {
    yield { text: '读取文件前先说明。\n' + toolFence }
    yield { done: true }
  })
  const chunks: HostChunk[] = []
  for await (const chunk of adapter.stream({ model: model.id, tools, signal: controller.signal })) {
    chunks.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'text') controller.abort()
  }
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, 'aborted')
})

test.each(['block-start', 'tool-call-delta'])('cancellation during a tool %s never finalizes that call', async boundary => {
  const controller = new AbortController()
  const adapter = fixture(async function* () {
    yield { text: toolFence }
    yield { done: true }
  })
  const chunks: HostChunk[] = []
  for await (const chunk of adapter.stream({ model: model.id, tools, signal: controller.signal })) {
    chunks.push(chunk)
    if ((chunk.type === 'block-start' && chunk.blockType === 'tool-call' && boundary === 'block-start')
      || (chunk.type === 'tool-call-delta' && boundary === 'tool-call-delta')) controller.abort()
  }
  assert.ok(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
  assert.ok(!chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
  assert.equal(chunks.filter(chunk => chunk.type === 'tool-call-delta').length, boundary === 'block-start' ? 0 : 1)
  assert.equal(terminal(chunks).kind, 'aborted')
})

test.each(['error', 'cancelled', 'eof'] as const)('a tool-capable reply preserves received ordinary text when ending with %s', async ending => {
  const chunks = await output('Hello', ending)
  assert.equal(visibleText(chunks), 'Hello')
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, ending === 'cancelled' ? 'aborted' : 'error')
})

test.each(['error', 'cancelled', 'eof'] as const)('a tool-capable reply preserves ordinary code when ending with %s', async ending => {
  const text = '示例：\n\n```js\nconst answer = 42\n```\n\n以上为示例。\n'
  const chunks = await output(text, ending)
  assert.equal(visibleText(chunks), text)
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, ending === 'cancelled' ? 'aborted' : 'error')
})

test.each(['error', 'cancelled', 'eof'] as const)('failed complete tool fences keep surrounding prose without exposing or dispatching calls (%s)', async ending => {
  const chunks = await output('工具之前。\n' + toolFence + '\n工具之后。', ending)
  const text = visibleText(chunks)
  assert.match(text, /工具之前。/)
  assert.match(text, /工具之后。/)
  assert.doesNotMatch(text, /doubao-tool|"name"|"arguments"|README\.md/)
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, ending === 'cancelled' ? 'aborted' : 'error')
})

test.each(['done', 'error', 'cancelled', 'eof'] as const)('unfinished tool fences keep preceding prose without exposing or dispatching calls (%s)', async ending => {
  const chunks = await output('工具之前。\n```doubao-tool\n' + callJson, ending)
  const text = visibleText(chunks)
  assert.match(text, /工具之前。/)
  assert.doesNotMatch(text, /doubao-tool|"name"|"arguments"|README\.md/)
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, ending === 'cancelled' ? 'aborted' : 'error')
})

test.each([false, true])('a tool example whose opening backticks are not at a line start stays entirely visible (fragmented: %s)', async fragmented => {
  const text = '行内工具示例：' + toolFence + '\n仅供说明。'
  const chunks = await output(text, 'done', fragmented)
  assert.equal(visibleText(chunks), text)
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta'))
  assertClosedOnce(chunks)
  assert.equal(terminal(chunks).kind, 'stop')
})

const fragmentCases = [
  { label: 'ordinary whitespace', text: '第一行。\n\n 第二段尾部  \n\n', visible: '第一行。\n\n 第二段尾部  \n\n', call: false },
  { label: 'ordinary fenced code', text: '示例：\n\n```js\nconst answer = 42\n```\n\n后文。\n', visible: '示例：\n\n```js\nconst answer = 42\n```\n\n后文。\n', call: false },
  { label: 'declared tool fence', text: '工具之前。\n' + toolFence + '\n工具之后。\n', visible: '工具之前。\n\n工具之后。\n', call: true },
  { label: 'indented declared tool fence', text: '工具之前。\n   ' + toolFence + '\n工具之后。\n', visible: '工具之前。\n\n工具之后。\n', call: true },
]
test.each(fragmentCases)('whole and character-fragmented streams preserve identical output ($label)', async ({ text, visible, call }) => {
  const rows = []
  for (const fragmented of [false, true]) {
    const chunks = await output(text, 'done', fragmented)
    assert.equal(visibleText(chunks), visible)
    assertClosedOnce(chunks)
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [{ name: chunk.block.name, arguments: chunk.block.arguments }] : [])
    assert.deepEqual(calls, call ? [{ name: 'read_file', arguments: '{"path":"README.md"}' }] : [])
    assert.equal(terminal(chunks).kind, call ? 'tool-calls' : 'stop')
    rows.push({ text: visibleText(chunks), calls, kind: terminal(chunks).kind })
  }
  assert.deepEqual(rows[0], rows[1])
})

test.each(['\n', '\r\n', '\r'])('every split preserves an indented tool fence and surrounding paragraphs (%j)', async newline => {
  const text = `前段。${newline}${newline}   \`\`\`doubao-tool${newline}${callJson}${newline}   \`\`\`${newline}${newline}后段。`
  const expected = `前段。${newline}${newline}${newline}${newline}后段。`
  for (let split = 0; split <= text.length; split++) {
    const adapter = fixture(async function* () {
      yield { text: text.slice(0, split) }
      yield { text: text.slice(split) }
      yield { done: true }
    })
    const chunks = await collect(adapter.stream({ model: model.id, tools }))
    assert.equal(visibleText(chunks), expected, `split ${split}`)
    assert.equal(chunks.filter(chunk => chunk.type === 'tool-call-delta').length, 1, `split ${split}`)
    assertClosedOnce(chunks)
    assert.equal(terminal(chunks).kind, 'tool-calls')
  }
})
