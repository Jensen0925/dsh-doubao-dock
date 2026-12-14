import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { test } from 'vitest'
import { DoubaoClient, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import { DockService, publicError } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-probe', userAgent: 'Offline', capturedAt: '2026-12-14T00:00:00Z' }
const model: ModelConfig = { id: 'work', name: 'Offline', modelItemKey: '9', mode: 'work', source: 'remote', enabled: true, contextWindow: 128000, maxTokens: 8192, images: true, reasoning: true, tools: false, thinking: 'disabled' }
const seedream: ModelConfig = { ...model, id: 'image-gen', name: 'Seedream', images: false, reasoning: false }
const url = 'https://offline.byteimg.com/generated.png?private=preview-only'

function offline(...frames: WorkStreamEvent[]) {
  const client = new DoubaoClient({ session, requestForTests: async () => assert.fail('no network') })
  const calls: Array<{ prompt: string; options: WorkChatOptions }> = []
  client.streamWorkChat = async function* (prompt, options) {
    calls.push({ prompt, options })
    yield* frames
    yield { done: true }
  }
  return { client, calls }
}

test('image recognition sends a red PNG without disclosing the answer in the prompt or filename', async () => {
  const { client, calls } = offline({ text: '红' }, { text: '色。' })
  const result = await client.testModel(model, undefined, 'image-input')
  assert.equal(result.capability, 'image-input')
  assert.equal(calls.length, 1)
  const { prompt, options } = calls[0]
  assert.equal(options.images?.length, 1)
  const image = options.images![0]
  assert.doesNotMatch(prompt + image.name, /红|red/i)
  assert.equal(image.mediaType, 'image/png')
  const png = Buffer.from(image.data)
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
  assert.equal(png.readUInt32BE(16), image.width)
  assert.equal(png.readUInt32BE(20), image.height)
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))
  assert.equal(pixels.length, 32 * (1 + 3 * 32))
  assert.deepEqual([...pixels.subarray(0, 4)], [0, 240, 16, 16])
  for (const answer of ['不是红色', 'unrelated', 'blue', '']) {
    const failure = offline({ text: answer })
    await assert.rejects(failure.client.testModel(model, undefined, 'image-input'), { code: 'IMAGE_INPUT_UNCONFIRMED' })
  }
})

test('reasoning follows menu order, reports visibility separately and never exposes the answer', async () => {
  const levels = [3, 8, 5].map((level, i) => ({ id: String(level), name: ['低', '中', '高'][i], level }))
  for (const reasoning of ['', 'private analysis']) {
    const { client, calls } = offline({ reasoning }, { text: 'private answer' })
    const result = await client.testModel({ ...model, reasoningLevels: levels }, undefined, 'reasoning')
    assert.equal(calls[0].options.reasoningEffort, '5')
    assert.equal(calls[0].options.model.thinking, 'enabled')
    assert.equal(calls[0].options.skill, undefined)
    assert.equal(result.reasoningVisible, Boolean(reasoning))
    assert.doesNotMatch(JSON.stringify(result), /private/)
  }
  const { client } = offline({ images: [{ url }] })
  await assert.rejects(client.testModel(model), { code: 'TEXT_OUTPUT_UNCONFIRMED' })
})

test('image generation requires explicit selection, filters previews, and never persists links or metadata', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-model-probe-')), store = new DockStore(directory)
  store.saveSession(session, { userId: 'probe' }, 'Probe', 'manual')
  store.mutate(s => { s.models = [seedream, { ...model, images: false, reasoning: false }] })
  const previews = Array.from({ length: 6 }, (_, i) => ({ url: url + i, width: 512, height: 512, key: 'private-image-key', taskId: 'private-task' }))
  const { calls, client } = offline({ images: [{ url: url + 'thumb' }] }, { images: previews }, { text: 'private-text' })
  const service = new DockService({ store, createClient: () => client })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const probe = (id: string, capability?: unknown) => service.dispatch('POST', '/models/test', { id, capability })
  for (const capability of [undefined, 'text', ['image-generation'], null]) {
    await assert.rejects(probe(seedream.id, capability), { code: 'INVALID_INPUT' })
  }
  for (const capability of ['image-generation', 'image-input', 'reasoning', 'invalid']) {
    await assert.rejects(probe(model.id, capability), { code: 'INVALID_INPUT' })
  }
  assert.equal(calls.length, 0)
  const result = await probe(seedream.id, 'image-generation')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.skill, 'imageGen')
  assert.equal(calls[0].options.requestKind, 'model-test')
  assert.deepEqual(result.images, previews.slice(0, 4).map(({ url, width, height }) => ({ url, width, height })))
  assert.doesNotMatch(JSON.stringify(result), /private-image-key|private-task|private-text/)
  assert.doesNotMatch(JSON.stringify([service.state(), service.diagnostics()]) + readFileSync(store.file, 'utf8'), /byteimg|preview-only|private-text|private-task/)
})

test('text-only and unsafe image responses cannot pass a generation probe or leak a URL in public errors', async () => {
  const invalid = ['https://offline.byteimg.com:9999/x', 'http://offline.byteimg.com/x', 'https://fakebyteimg.com/x', 'https://offline.byteimg.com/', 'https://user@offline.byteimg.com/x', url + 'x'.repeat(8200)]
  for (const images of [[], invalid.map(url => ({ url }))]) {
    const { client } = offline({ text: url, images })
    await assert.rejects(client.testModel(seedream, undefined, 'image-generation'), error => {
      assert.equal(publicError(error).code, 'IMAGE_OUTPUT_UNCONFIRMED')
      assert.doesNotMatch(publicError(error).error, /byteimg|preview-only/)
      return true
    })
  }
})
