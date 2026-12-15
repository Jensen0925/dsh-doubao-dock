import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore, type ConversationStore } from '../src/conversations.js'
import { HistoryTransferGate } from '../src/history-transfer.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import { DoubaoClient, DoubaoError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-session', userAgent: 'Offline Browser', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-03' }
const account: Account = { id: 'offline-account', label: 'Offline account', session, createdAt: '2026-12-03', source: 'manual' }
const model: ModelConfig = { id: 'work-model', modelItemKey: 'work-model', mode: 'work', source: 'fallback', name: 'Offline work', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const tools = [{ name: 'read_file', description: 'Read the declared file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]
const base: GenerateOptions = { model: model.id, sessionId: 'host-session', system: 'coding policy', tools, messages: [{ role: 'user', content: 'first question' }] }
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const result: HostChunk[] = []; for await (const chunk of stream) result.push(chunk); return result }
const assistant = (chunks: HostChunk[]): NonNullable<GenerateOptions['messages']>[number] => ({ role: 'assistant', content: chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) })
type Respond = (options: WorkChatOptions, index: number) => AsyncGenerator<WorkStreamEvent>

function setup(respond?: Respond, conversations: ConversationStore = new MemoryConversationStore(), historyTransfers?: HistoryTransferGate, isManuallySelectedAccount?: (account: Account) => boolean) {
  const calls: Array<{ prompt: string; options: WorkChatOptions }> = []
  let activeAccount = account
  const instance = new DoubaoClient({ session })
  instance.streamWorkChat = async function* (prompt, options) {
    const index = calls.length
    calls.push({ prompt, options: structuredClone({ ...options, signal: undefined, onProgress: undefined }) })
    if (respond) { yield* respond(options, index); return }
    yield { conversation: { conversationId: options.conversation?.conversationId ?? `cloud-${index}`, sectionId: `section-${index}`, messageIndex: index } }
    yield { text: `answer-${index}` }
    yield { done: true }
  }
  const adapter = createDoubaoAdapter({ getAccount: () => activeAccount, getModels: () => [model, { ...model, id: 'other-model', modelItemKey: 'other-model' }], createClient: () => instance, conversations, historyTransfers, isManuallySelectedAccount })
  return { adapter, calls, conversations, setAccount: (value: Account) => { activeAccount = value } }
}

test('cross-account continuation waits for one explicit approval and starts a fresh target-account thread', async () => {
  const store = new MemoryConversationStore(), gate = new HistoryTransferGate(), { adapter, calls, conversations, setAccount } = setup(undefined, store, gate)
  const first = await collect(adapter.stream(base))
  const firstReply = assistant(first)
  const otherAccount: Account = { ...account, id: 'offline-account-b', label: 'Offline account B', identity: { userId: 'offline-user-b' } }
  const latest = conversations.get(base.sessionId!, account)!
  store.set(base.sessionId!, otherAccount, { conversationId: 'older-target-thread', requestMode: 'chat' })
  store.set(base.sessionId!, account, latest)
  setAccount(otherAccount)

  const blocked = await collect(adapter.stream({ ...base, messages: [...base.messages!, firstReply, { role: 'user', content: 'follow up' }] }))
  assert.equal(calls.length, 1, 'the target account receives no request before approval')
  assert.equal(blocked.at(-1)?.type, 'finish')
  const failure = blocked.at(-1)
  assert.ok(failure?.type === 'finish' && failure.reason.failure?.code === 'HISTORY_TRANSFER_REQUIRED')
  assert.equal(conversations.getActiveAccountId?.(base.sessionId!), account.id)
  const requests = gate.list()
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.fromAccountId, account.id)
  assert.equal(requests[0]?.toAccountId, otherAccount.id)
  assert.equal(JSON.stringify(requests).includes('follow up'), false)

  gate.confirm(requests[0]!.id, true)
  const transferred = await collect(adapter.stream({ ...base, messages: [...base.messages!, firstReply, { role: 'user', content: 'follow up' }] }))
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.options.conversation, undefined, 'approval does not continue target account B\'s older cursor')
  assert.match(calls[1]!.prompt, /first question/)
  assert.match(calls[1]!.prompt, /follow up/)
  assert.ok(transferred.some(chunk => chunk.type === 'text-delta'))
  assert.equal(conversations.getActiveAccountId?.(base.sessionId!), otherAccount.id)
  assert.equal(gate.list().length, 0, 'approval is consumed once')

  const nextMessages = [...base.messages!, firstReply, { role: 'user', content: 'follow up' }, assistant(transferred), { role: 'user', content: 'one more' }]
  await collect(adapter.stream({ ...base, messages: nextMessages }))
  assert.equal(calls[2]?.options.conversation?.conversationId, 'cloud-1')
  assert.equal(calls[2]?.options.clearContext, false)
  assert.equal(calls[2]?.prompt, '[user] one more')
})

test('automatic account-pool selections keep their existing continuation behavior', async () => {
  const gate = new HistoryTransferGate(), store = new MemoryConversationStore()
  const { adapter, calls, setAccount } = setup(undefined, store, gate, () => false)
  const first = await collect(adapter.stream(base))
  setAccount({ ...account, id: 'pool-account-b', identity: { userId: 'pool-user-b' } })
  const switched = await collect(adapter.stream({ ...base, messages: [...base.messages!, assistant(first), { role: 'user', content: 'automatic retry context' }] }))
  assert.deepEqual(switched.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(calls.length, 2)
  assert.equal(gate.list().length, 0)
})

test.each(['compaction', 'image-gen'])('cross-account %s requires approval and leaves the ordinary chat cursor intact', async kind => {
  const conversations = new MemoryConversationStore(), gate = new HistoryTransferGate()
  const target = { ...account, id: 'isolated-target' }
  const cursor = { conversationId: 'private-original', messageIndex: 2, requestMode: 'chat' as const }
  conversations.set(base.sessionId!, account, cursor)
  const calls: string[] = []
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (prompt, options) {
    calls.push(prompt)
    assert.equal(options.conversation, undefined)
    yield { conversation: { conversationId: 'isolated', messageIndex: 5 } }
    if (kind === 'image-gen') yield { images: [{ url: 'https://example.invalid/offline.png' }] }
    else yield { text: 'summary' }
    yield { done: true }
  }
  const adapter = createDoubaoAdapter({
    getAccount: () => target, getModelProfileId: () => target.id, historyTransfers: gate, conversations,
    getModels: () => [model, { ...model, id: 'image-gen' }], createClient: () => client,
  })
  const options = { ...base, ...(kind === 'image-gen' ? { model: 'image-gen' } : { purpose: 'compaction' }) }
  const blocked = (await collect(adapter.stream(options))).at(-1)
  assert.ok(blocked?.type === 'finish' && blocked.reason.failure?.code === 'HISTORY_TRANSFER_REQUIRED')
  assert.equal(calls.length, 0)
  gate.confirm(gate.list()[0].id, true)
  const allowed = (await collect(adapter.stream(options))).at(-1)
  assert.deepEqual(allowed, { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(calls.length, 1)
  assert.match(calls[0], /first question/)
  assert.deepEqual(conversations.get(base.sessionId!, account), cursor)
  assert.equal(conversations.get(base.sessionId!, target), undefined)
  assert.deepEqual(gate.list(), [])
})

test.each(['manual', 'pool'])('a queued manual request cannot bypass confirmation after switching to a different %s selection', async change => {
  const conversations = new MemoryConversationStore(), gate = new HistoryTransferGate()
  conversations.set(base.sessionId!, account, { conversationId: 'owner-thread' })
  const target = { ...account, id: 'queued-target' }
  let profileId: string | null = target.id
  const adapter = createDoubaoAdapter({
    getAccount: () => target, getModelProfileId: () => profileId, getModels: () => [model],
    historyTransfers: gate, conversations, isAccountCurrent: () => true,
    createClient: () => assert.fail('an obsolete queued request must not create a client'),
  })
  const release = await acquireAccountGeneration(target.id)
  try {
    const pending = collect(adapter.stream(base))
    profileId = change === 'manual' ? account.id : null
    release()
    const blocked = (await pending).at(-1)
    assert.ok(blocked?.type === 'finish' && blocked.reason.failure?.code === 'ACCOUNT_CHANGED')
    assert.deepEqual(gate.list(), [])
  } finally { release() }
})

test('a proven complete prefix continues the same cloud thread with only new messages', async () => {
  const { adapter, calls, conversations } = setup()
  const first = await collect(adapter.stream(base))
  assert.deepEqual(first.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.match(calls[0].prompt, /\[system\] coding policy/)
  assert.match(calls[0].prompt, /可用工具：/)
  const saved = conversations.get(base.sessionId!, account)
  assert.equal(saved?.context?.messageHashes.length, 2)
  assert.equal(saved?.sectionId, 'section-0')
  const reply = assistant(first)
  reply.content = [{ type: 'reasoning', text: 'model-private reasoning' }, ...reply.content as Array<{ type: string }>]
  await collect(adapter.stream({ ...base, messages: [...base.messages!, reply, { role: 'user', content: 'next question' }] }))
  assert.equal(calls[1].options.conversation?.conversationId, 'cloud-0')
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, '[user] next question')
  assert.doesNotMatch(calls[1].prompt, /coding policy|可用工具|first question|answer-0/)
  assert.equal(conversations.get(base.sessionId!, account)?.context?.messageHashes.length, 4)
})

test('an old empty CUA signature refreshes once, then resumes incremental turns', async () => {
  const { adapter, calls, conversations } = setup()
  const branch = { properties: { method: { const: 'getCapabilities' }, params: { type: 'object' } }, required: ['method', 'params'], type: 'object' }
  const request = { ...base, tools: [{ name: 'cua', parameters: { oneOf: [branch], type: 'object' } }] }
  const first = await collect(adapter.stream(request))
  const saved = conversations.get(base.sessionId!, account)!
  // SHA-256 of the canonical tool list saved before method summaries were rendered.
  saved.context!.toolsHash = '53ff88ff3c56a9ca1e1e9310a9e77176d6487ad8d9784c73f5f5a9117ac19b62'
  conversations.set(base.sessionId!, account, saved)
  const messages = [...base.messages!, assistant(first), { role: 'user', content: 'next question' }]
  const second = await collect(adapter.stream({ ...request, messages }))
  assert.equal(calls[1].options.clearContext, true)
  assert.match(calls[1].prompt, /first question/)
  assert.match(calls[1].prompt, /method.*params.*getCapabilities/)
  await collect(adapter.stream({ ...request, messages: [...messages, assistant(second), { role: 'user', content: 'continue' }] }))
  assert.equal(calls[2].options.clearContext, false)
  assert.equal(calls[2].prompt, '[user] continue')
})

test('tool-result continuation matches the actual generated tool id and excludes replayed tool instructions', async () => {
  const { adapter, calls } = setup(async function* (options, index) {
    yield { conversation: { conversationId: options.conversation?.conversationId ?? 'tool-cloud', messageIndex: index } }
    yield { text: index === 0 ? 'Read first.\n```doubao-tool\n{"name":"read_file","arguments":{"path":"a.ts"}}\n```' : 'Reviewed.' }
    yield { done: true }
  })
  const first = await collect(adapter.stream(base))
  const reply = assistant(first)
  const call = (reply.content as Array<{ type: string; id?: string }>).find(block => block.type === 'tool-call')!
  assert.ok(call.id?.startsWith('doubao-'))
  await collect(adapter.stream({ ...base, messages: [...base.messages!, reply, { role: 'tool', source: { callId: call.id }, content: 'actual file contents' }] }))
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, `[tool result ${call.id}] actual file contents`)
})

test('native tool handoff commits its generated Host blocks as the resumable prefix', async () => {
  const { adapter, calls } = setup(async function* (options, index) {
    yield { conversation: { conversationId: options.conversation?.conversationId ?? 'native-cloud' } }
    if (index === 0) yield { handoff: true, toolCalls: [{ id: 'native-call', name: 'read_file', arguments: '{"path":"nested/a.ts"}' }] }
    else { yield { text: 'done' }; yield { done: true } }
  })
  const first = await collect(adapter.stream(base))
  assert.deepEqual(first.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  await collect(adapter.stream({ ...base, messages: [...base.messages!, assistant(first), { role: 'tool', toolCallId: 'native-call', content: 'source' }] }))
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, '[tool result native-call] source')
})

test.each(['system', 'model', 'schema', 'tool-description', 'edited-history', 'missing-assistant', 'changed-call-id', 'no-suffix'] as const)('a %s change resets context in the existing cloud conversation', async change => {
  const { adapter, calls } = setup()
  const first = await collect(adapter.stream(base))
  const reply = assistant(first)
  let next: GenerateOptions = { ...base, messages: [...base.messages!, reply, { role: 'user', content: 'next question' }] }
  if (change === 'system') next.system = 'updated policy'
  if (change === 'model') next.model = 'other-model'
  if (change === 'schema') next.tools = [{ ...tools[0], parameters: { ...tools[0].parameters, $defs: { notIncludedInSummary: { type: 'integer' } } } }]
  if (change === 'tool-description') next.tools = [{ ...tools[0], description: tools[0].description + ' updated' }]
  if (change === 'edited-history') next.messages = [{ role: 'user', content: 'edited question' }, reply, { role: 'user', content: 'next question' }]
  if (change === 'missing-assistant') next.messages = [...base.messages!, { role: 'user', content: 'next question' }]
  if (change === 'changed-call-id') next.messages = [...base.messages!, { role: 'assistant', content: [{ type: 'text', text: 'answer-0' }, { type: 'tool-call', id: 'unexpected-call', name: 'read_file', arguments: '{"path":"a"}' }] }, { role: 'user', content: 'next question' }]
  if (change === 'no-suffix') next.messages = [...base.messages!, reply]
  await collect(adapter.stream(next))
  assert.equal(calls[1].options.conversation?.conversationId, 'cloud-0')
  assert.equal(calls[1].options.clearContext, true)
  assert.match(calls[1].prompt, /\[system\]/)
  assert.match(calls[1].prompt, /可用工具：/)
})

test('equivalent schema key ordering and irrelevant message metadata do not break the prefix', async () => {
  const { adapter, calls } = setup()
  const first = await collect(adapter.stream(base))
  const reordered = [{ name: tools[0].name, description: tools[0].description, parameters: { required: ['path'], properties: { path: { type: 'string' } }, type: 'object' } }]
  await collect(adapter.stream({ ...base, tools: reordered, messages: [...base.messages!, { ...assistant(first), source: { callId: 'irrelevant-assistant-metadata' } }, { role: 'user', content: 'next' }] }))
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, '[user] next')
})

test.each(['before-metadata', 'after-metadata', 'cancelled'] as const)('an attempt failing %s invalidates its prefix and requires a full reset', async failure => {
  const controller = new AbortController()
  const { adapter, calls, conversations } = setup(async function* (options, index) {
    if (index === 1 && failure === 'before-metadata') throw new DoubaoError('offline transport failed', 'TRANSPORT', 502)
    yield { conversation: { conversationId: options.conversation?.conversationId ?? 'failure-cloud', sectionId: `section-${index}` } }
    if (index === 1) {
      if (failure === 'cancelled') { controller.abort(); yield { done: true }; return }
      throw new DoubaoError('offline transport failed', 'TRANSPORT', 502)
    }
    yield { text: `answer-${index}` }
    yield { done: true }
  })
  const first = await collect(adapter.stream(base))
  const history = [...base.messages!, assistant(first), { role: 'user', content: 'next' }]
  const failed = await collect(adapter.stream({ ...base, messages: history, ...(failure === 'cancelled' ? { signal: controller.signal } : {}) }))
  const terminal = failed.at(-1)
  assert.ok(terminal?.type === 'finish' && ['error', 'aborted'].includes(terminal.reason.kind))
  const saved = conversations.get(base.sessionId!, account)
  assert.equal(saved?.conversationId, 'failure-cloud')
  assert.equal(saved?.context, undefined)
  assert.equal(saved?.sectionId, failure === 'before-metadata' ? 'section-0' : 'section-1')
  await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(calls[2].options.conversation?.conversationId, 'failure-cloud')
  assert.equal(calls[2].options.clearContext, true)
  assert.match(calls[2].prompt, /first question/)
})

test.each(['first-thread', 'existing-cursor'] as const)('cancellation accompanying %s metadata retains the accepted cloud binding without committing context', async scenario => {
  const controller = new AbortController()
  const store = new MemoryConversationStore()
  const { adapter, calls, conversations } = setup(async function* (options, index) {
    if (index === 0) {
      controller.abort()
      yield { conversation: { conversationId: options.conversation?.conversationId ?? 'accepted-before-cancel', sectionId: 'new-section', messageIndex: 9 } }
      yield { text: 'must not be delivered' }
      yield { done: true }
      return
    }
    yield { conversation: { conversationId: options.conversation?.conversationId ?? 'unexpected-new-thread', sectionId: 'next-section', messageIndex: 10 } }
    yield { text: 'resumed' }
    yield { done: true }
  }, store)
  if (scenario === 'existing-cursor') store.set(base.sessionId!, account, { conversationId: 'existing-thread', sectionId: 'old-section', messageIndex: 8, requestMode: 'chat' })
  const failed = await collect(adapter.stream({ ...base, signal: controller.signal }))
  assert.deepEqual(failed, [{ type: 'finish', reason: { kind: 'aborted', failure: { message: '请求已取消。', code: 'ABORTED' } } }])
  const expectedId = scenario === 'first-thread' ? 'accepted-before-cancel' : 'existing-thread'
  assert.deepEqual(conversations.get(base.sessionId!, account), { conversationId: expectedId, sectionId: 'new-section', messageIndex: 9, requestMode: 'chat' })
  await collect(adapter.stream(base))
  assert.equal(calls[1].options.conversation?.conversationId, expectedId)
  assert.equal(calls[1].options.conversation?.sectionId, 'new-section')
  assert.equal(calls[1].options.conversation?.messageIndex, 9)
  assert.equal(calls[1].options.clearContext, true)
  assert.match(calls[1].prompt, /first question/)
})

test('separate Host sessions and accounts never share a cloud conversation', async () => {
  const { adapter, calls, setAccount } = setup()
  await collect(adapter.stream(base))
  await collect(adapter.stream({ ...base, sessionId: 'another-host-session' }))
  setAccount({ ...account, id: 'other-account' })
  await collect(adapter.stream(base))
  assert.equal(calls[0].options.conversation, undefined)
  assert.equal(calls[1].options.conversation, undefined)
  assert.equal(calls[2].options.conversation, undefined)
})

test('a store shared by remounted adapters resumes the committed thread', async () => {
  const store = new MemoryConversationStore()
  const firstAdapter = setup(undefined, store)
  const first = await collect(firstAdapter.adapter.stream(base))
  const remounted = setup(undefined, store)
  await collect(remounted.adapter.stream({ ...base, messages: [...base.messages!, assistant(first), { role: 'user', content: 'after reload' }] }))
  assert.equal(remounted.calls[0].options.conversation?.conversationId, 'cloud-0')
  assert.equal(remounted.calls[0].options.clearContext, false)
  assert.equal(remounted.calls[0].prompt, '[user] after reload')
})

test.each(['session-title', 'compaction', 'without-session'] as const)('%s calls never read or write an ordinary conversation binding', async purpose => {
  const forbidden: ConversationStore = { get: () => { throw new Error('unexpected store read') }, set: () => { throw new Error('unexpected store write') }, forget: () => { throw new Error('unexpected store delete') } }
  const { adapter, calls } = setup(undefined, forbidden)
  const chunks = await collect(adapter.stream({ ...base, ...(purpose === 'without-session' ? { sessionId: undefined } : { purpose }) }))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  if (purpose === 'session-title') assert.equal(calls.length, 0)
  else assert.equal(calls[0].options.conversation, undefined)
})

test('compaction uses an isolated chat request and leaves the ordinary cloud binding intact', async () => {
  const { adapter, calls, conversations } = setup()
  const first = await collect(adapter.stream(base))
  const saved = conversations.get(base.sessionId!, account)
  const checkpoint = await collect(adapter.stream({ ...base, purpose: 'compaction', messages: [...base.messages!, assistant(first), { role: 'user', content: 'Summarize the completed work.' }] }))
  assert.deepEqual(checkpoint.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(calls[1].options.requestMode, 'chat')
  assert.equal(calls[1].options.conversation, undefined)
  assert.equal(calls[1].options.clearContext, undefined)
  assert.deepEqual(conversations.get(base.sessionId!, account), saved)
  await collect(adapter.stream({ ...base, messages: [...base.messages!, assistant(first), { role: 'user', content: 'Continue reviewing src/nested.' }] }))
  assert.equal(calls[2].options.conversation?.conversationId, 'cloud-0')
  assert.equal(calls[2].options.clearContext, false)
  assert.equal(calls[2].prompt, '[user] Continue reviewing src/nested.')
})

test('an unknown helper reuses the Host cloud conversation and invalidates its ordinary prefix', async () => {
  const purpose = 'unknown-helper'
  const { adapter, calls, conversations } = setup()
  const first = await collect(adapter.stream(base))
  const checkpoint = await collect(adapter.stream({ ...base, purpose, messages: [...base.messages!, assistant(first), { role: 'user', content: 'Summarize the completed work.' }] }))
  assert.deepEqual(checkpoint.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(calls[1].options.conversation?.conversationId, 'cloud-0')
  assert.equal(calls[1].options.clearContext, true)
  assert.equal(conversations.get(base.sessionId!, account)?.context, undefined)
  await collect(adapter.stream({ ...base, messages: [{ role: 'user', content: 'Compacted summary: the first question is complete.' }, { role: 'user', content: 'Continue reviewing src/nested.' }] }))
  assert.equal(calls[2].options.conversation?.conversationId, 'cloud-0')
  assert.equal(calls[2].options.clearContext, true)
  assert.match(calls[2].prompt, /Compacted summary/)
  assert.equal(calls.filter(call => !call.options.conversation).length, 1)
})

test('overlapping requests for one bound Host session fail without dispatching another upstream call', async () => {
  const { adapter, calls } = setup()
  const stream = adapter.stream({ ...base, tools: [] })
  assert.equal((await stream.next()).value?.type, 'block-start')
  const overlapping = await collect(adapter.stream(base))
  const terminal = overlapping.at(-1)
  assert.ok(terminal?.type === 'finish' && terminal.reason.failure?.code === 'CONVERSATION_BUSY')
  assert.equal(calls.length, 1)
  await stream.return(undefined)
  await collect(adapter.stream(base))
  assert.equal(calls.length, 2)
})

test('a manually switched account waits for the previous owner before checking transfer consent', async () => {
  const gate = new HistoryTransferGate()
  const { adapter, calls, setAccount } = setup(async function* () {
    yield { text: 'started before receiving an upstream cursor' }
    yield { conversation: { conversationId: 'previous-thread', messageIndex: 1 } }
    yield { done: true }
  }, new MemoryConversationStore(), gate)
  const original = adapter.stream(base)
  try {
    assert.equal((await original.next()).value?.type, 'block-start')
    setAccount({ ...account, id: 'different-manual-account' })
    const overlap = (await collect(adapter.stream(base))).at(-1)
    assert.ok(overlap?.type === 'finish' && overlap.reason.failure?.code === 'CONVERSATION_BUSY')
    await collect(original)
    const next = (await collect(adapter.stream(base))).at(-1)
    assert.ok(next?.type === 'finish' && next.reason.failure?.code === 'HISTORY_TRANSFER_REQUIRED')
    assert.equal(calls.length, 1)
  } finally { await original.return(undefined) }
})

test.each(['stop', 'aborted'] as const)('a consumer can stop reading at %s without retaining the account or conversation', async kind => {
  const controller = new AbortController()
  const { adapter, calls } = setup(async function* (_options, index) {
    if (!index && kind === 'aborted') controller.abort()
    yield { text: 'answer' }
    yield { done: true }
  })
  const stream = adapter.stream({ ...base, signal: controller.signal })
  try {
    for (;;) {
      const { value } = await stream.next()
      assert.ok(value)
      if (value.type === 'finish') { assert.equal(value.reason.kind, kind); break }
    }
    const next = await collect(adapter.stream(base))
    assert.deepEqual(next.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    assert.equal(calls.length, 2)
  } finally { await stream.return(undefined) }
})
