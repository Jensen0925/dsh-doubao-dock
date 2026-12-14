import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { DoubaoClient, type WorkChatOptions } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=model-snapshot-fixture', userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' }
const account: Account = { id: 'model-snapshot-account', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'snapshot-model', name: 'Original model', modelItemKey: 'original-key', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

test('prepareCall binds model metadata and generation to the same configuration before yielding', async () => {
  let configured = { ...model }, received: WorkChatOptions | undefined
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (_prompt, options) { received = options; yield { text: 'offline answer' }; yield { done: true } }
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [configured], createClient: () => client })
  const preparing = adapter.prepareCall('doubao', model.id)
  configured = { ...model, modelItemKey: 'replacement-key', name: 'Replacement model', contextWindow: 512000 }
  const prepared = await preparing
  const chunks: HostChunk[] = []
  for await (const chunk of prepared.stream({ model: model.id, messages: [{ role: 'user', content: 'offline test' }] })) chunks.push(chunk)
  assert.equal(prepared.model.name, model.name)
  assert.deepEqual(prepared.model.context, { contextWindow: model.contextWindow })
  assert.equal(received?.model.modelItemKey, model.modelItemKey)
  assert.equal(received?.model.contextWindow, model.contextWindow)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test.each(['prepareCall', 'stream'])('%s cannot use a model snapshot after changing the active profile', async entry => {
  let active = account
  const adapter = createDoubaoAdapter({
    getAccount: () => active, getModelProfileId: () => active.id,
    getModels: () => [{ ...model, modelItemKey: active.id }],
    createClient: () => assert.fail('no dispatch is allowed using a different profile'),
  })
  const options = { model: model.id, messages: [{ role: 'user', content: 'offline' }] }
  const prepared = entry === 'prepareCall' ? await adapter.prepareCall('doubao', model.id) : undefined
  const deferred = prepared ? undefined : adapter.stream(options)
  active = { ...account, id: 'another-account' }
  const chunks: HostChunk[] = []
  for await (const chunk of (prepared ? prepared.stream(options) : deferred!)) chunks.push(chunk)
  const blocked = chunks.at(-1)
  assert.ok(blocked?.type === 'finish' && blocked.reason.failure?.code === 'ACCOUNT_CHANGED')
})
