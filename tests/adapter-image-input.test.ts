import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { createDoubaoAdapter, type AdapterDeps, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, WorkRequestError, type WorkChatOptions } from '../src/doubao/client.js'
import { MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGES } from '../src/doubao/image-input.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-images', userAgent: 'Offline', capturedAt: '2026-12-06' }
const account: Account = { id: 'image-input-account', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'vision', modelItemKey: 'vision', name: 'Vision', mode: 'work', source: 'manual', enabled: true, images: true, contextWindow: 128000, maxTokens: 8192, tools: false, reasoning: false, thinking: 'disabled' }
const attachment = (id = 'first') => ({ id, mediaType: 'image/png', width: 20, height: 30, bytes: 3 })
const picture = (id = 'first') => ({ type: 'image', attachment: attachment(id) })
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const chunks: HostChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const failureDetail = (chunks: HostChunk[]) => { const last = chunks.at(-1); assert.ok(last?.type === 'finish'); return last.reason.failure }
const failure = (chunks: HostChunk[]) => failureDetail(chunks)?.code
function fixture(overrides: Partial<AdapterDeps> = {}, configured = model) {
  const calls: Array<{ prompt: string; options: WorkChatOptions }> = [], reads: unknown[] = []
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (prompt, options) {
    calls.push({ prompt, options })
    yield { conversation: { conversationId: 'image-thread' } }
    yield { text: 'Seen.' }; yield { done: true }
  }
  const conversations = new MemoryConversationStore()
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [configured], createClient: () => client, conversations,
    attachments: () => ({ readImageRequest: async (ref: unknown, target: unknown) => { reads.push({ ref, target }); return { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' } } }), ...overrides })
  return { adapter, client, calls, reads, conversations }
}

test('vision capability reaches both listing and call resolution', async () => {
  const { adapter } = fixture()
  assert.deepEqual((await adapter.listModels('doubao'))[0].inputModalities, ['text', 'image'])
  assert.deepEqual((await adapter.resolveModel('doubao', model.id)).inputModalities, ['text', 'image'])
})

test('image-only user and tool-result messages read native attachments and send image bytes in order', async () => {
  const f = fixture()
  const chunks = await collect(f.adapter.stream({ model: model.id, messages: [
    { role: 'user', content: [picture()] },
    { role: 'tool', toolCallId: 'screenshot', content: [{ type: 'text', text: 'Captured:' }, picture('second')] },
  ] }))
  assert.equal(failure(chunks), undefined)
  assert.match(f.calls[0].prompt, /\[user\].*\n\[图片附件 image-1\]/)
  assert.match(f.calls[0].prompt, /\[tool result screenshot\] Captured:/)
  assert.deepEqual(f.calls[0].options.images?.map(image => [image.name, image.mediaType, [...image.data]]), [
    ['image-1', 'image/png', [1, 2, 3]], ['image-2', 'image/png', [1, 2, 3]],
  ])
  assert.deepEqual(f.reads[0], { ref: attachment(), target: { width: 20, height: 30, maxBytes: 3, maxImageBytes: 3, imageTargetBytes: 3 } })
  assert.equal(f.calls[0].options.images?.[0].width, 20)
  assert.equal(f.calls[0].options.images?.[0].height, 30)
})

test('Harness 0.3 resized images use the encoded dimensions and media type for upload', async () => {
  const data = new Uint8Array([7, 8])
  const f = fixture({ attachments: () => ({
    readImageRequest: async () => ({ data, mediaType: 'image/jpeg', width: 10, height: 15 }),
  }) })
  const chunks = await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [picture()] }] }))
  assert.equal(failure(chunks), undefined)
  assert.deepEqual(f.calls[0].options.images, [{ data, name: 'image-1', mediaType: 'image/jpeg', width: 10, height: 15 }])
})

test.each(['user', 'tool', 'compaction'] as const)('offloaded %s images remain text placeholders without attachment reads or uploads', async scenario => {
  const f = fixture({ attachments: () => ({ readImageRequest: async () => { assert.fail('offloaded image must not be read') } }) }, { ...model, images: false })
  const chunks = await collect(f.adapter.stream({ model: model.id,
    ...(scenario === 'compaction' ? { purpose: 'compaction' } : {}),
    messages: [{ role: scenario === 'tool' ? 'tool' : 'user', ...(scenario === 'tool' ? { toolCallId: 'old-screenshot' } : {}), content: [{ type: 'image', offloaded: true }] }],
  }))
  assert.equal(failure(chunks), undefined)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].options.images, undefined)
  assert.match(f.calls[0].prompt, /图片附件 image-1 已卸载/)
  assert.match(f.calls[0].prompt, /未发送图片内容/)
  if (scenario === 'tool') assert.match(f.calls[0].prompt, /\[tool result old-screenshot\]/)
  if (scenario === 'compaction') assert.equal(f.calls[0].options.requestKind, 'compaction')
})

test('offloaded pictures retain attachment numbering for the active images beside them', async () => {
  const f = fixture()
  const chunks = await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [
    { ...picture('old'), offloaded: true }, picture('active'),
  ] }] }))
  assert.equal(failure(chunks), undefined)
  assert.equal(f.reads.length, 1)
  assert.deepEqual(f.calls[0].options.images?.map(image => image.name), ['image-2'])
  assert.match(f.calls[0].prompt, /图片附件 image-1 已卸载/)
  assert.match(f.calls[0].prompt, /\[图片附件 image-2\]/)
})

test('text-only models reject images before reading attachments or sending upstream', async () => {
  const f = fixture({}, { ...model, images: false })
  assert.equal(failure(await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [picture()] }] }))), 'UNSUPPORTED_IMAGE_INPUT')
  assert.equal(f.calls.length, 0)
  assert.equal(f.reads.length, 0)
})

test('reusing an image block caches bytes while retaining each prompt attachment name', async () => {
  const f = fixture(), block = picture()
  await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [block, block] }] }))
  assert.equal(f.reads.length, 1)
  assert.deepEqual(f.calls[0].options.images?.map(image => image.name), ['image-1', 'image-2'])
})

test('image attachment reads use the upload byte budget and request offloading before reading excess images', async () => {
  const f = fixture()
  assert.deepEqual(f.adapter.imageRequestTarget('doubao', model.id, { width: 20, height: 30, bytes: MAX_INPUT_IMAGE_BYTES + 1 }), { width: 20, height: 30, maxBytes: MAX_INPUT_IMAGE_BYTES, maxImageBytes: MAX_INPUT_IMAGE_BYTES, imageTargetBytes: MAX_INPUT_IMAGE_BYTES })
  const chunks = await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: Array.from({ length: MAX_INPUT_IMAGES + 1 }, (_, index) => picture(String(index))) }] }))
  assert.equal(failure(chunks), 'IMAGE_OFFLOAD_REQUIRED')
  assert.equal(failureDetail(chunks)?.offloadImages, 1)
  assert.equal(f.calls.length, 0)
  assert.equal(f.reads.length, 0)
})

test.each(['missing-service', 'unreadable', 'invalid-reference', 'invalid-bytes'] as const)('a %s image fails explicitly without a text-only upstream request', async scenario => {
  const f = fixture({ attachments: () => scenario === 'missing-service' ? undefined : ({ readImageRequest: async () => {
    if (scenario === 'unreadable') throw new Error('private upstream detail')
    return { data: new Uint8Array(), mediaType: 'image/png' }
  } }) })
  const chunks = await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [scenario === 'invalid-reference' ? { type: 'image' } : picture()] }] }))
  assert.equal(failure(chunks), scenario === 'missing-service' || scenario === 'unreadable' ? 'IMAGE_READ_FAILED' : 'INVALID_IMAGE')
  assert.equal(f.calls.length, 0)
  assert.doesNotMatch(JSON.stringify(chunks), /private upstream detail/)
})

test('cancellation during attachment reading prevents a model request', async () => {
  const controller = new AbortController()
  const f = fixture({ attachments: () => ({ readImageRequest: async () => { controller.abort(); throw new Error('read interrupted') } }) })
  assert.equal(failure(await collect(f.adapter.stream({ model: model.id, signal: controller.signal, messages: [{ role: 'user', content: [picture()] }] }))), 'ABORTED')
  assert.equal(f.calls.length, 0)
})

test('older attachment services can supply original image bytes', async () => {
  const f = fixture({ attachments: () => ({ readImage: async () => ({ data: new Uint8Array([7]) }) }) })
  await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: [picture()] }] }))
  assert.deepEqual([...f.calls[0].options.images![0].data], [7])
  assert.equal(f.calls[0].options.images![0].mediaType, 'image/png')
})

const first: GenerateOptions = { model: model.id, sessionId: 'host-with-pictures', messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe:' }, picture()] }] }
const reply = { role: 'assistant', content: 'Seen.' }
test('a proven prefix avoids rereading historical images and includes only new picture attachments', async () => {
  const f = fixture()
  await collect(f.adapter.stream(first))
  await collect(f.adapter.stream({ ...first, messages: [...first.messages!, reply, { role: 'user', content: 'Continue.' }] }))
  assert.equal(f.calls[1].options.clearContext, false)
  assert.equal(f.calls[1].options.images, undefined)
  assert.equal(f.reads.length, 1)
  await collect(f.adapter.stream({ ...first, messages: [...first.messages!, reply, { role: 'user', content: 'Continue.' }, reply, { role: 'user', content: [picture('new')] }] }))
  assert.equal(f.calls[2].options.images?.length, 1)
  assert.equal(f.calls[2].options.images?.[0].name, 'image-2')
  assert.equal(f.reads.length, 2)
})

test('editing a historical image resets context even when its surrounding text is unchanged', async () => {
  const f = fixture()
  await collect(f.adapter.stream(first))
  await collect(f.adapter.stream({ ...first, messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe:' }, picture('changed')] }, reply, { role: 'user', content: 'Continue.' }] }))
  assert.equal(f.calls[1].options.clearContext, true)
  assert.equal(f.calls[1].options.images?.length, 1)
  assert.equal(f.reads.length, 2)
})

test('offloading a historical image invalidates the incremental prefix without rereading it', async () => {
  const f = fixture()
  await collect(f.adapter.stream(first))
  const chunks = await collect(f.adapter.stream({ ...first, messages: [
    { role: 'user', content: [{ type: 'text', text: 'Describe:' }, { ...picture(), offloaded: true }] },
    reply, { role: 'user', content: 'Continue.' },
  ] }))
  assert.equal(failure(chunks), undefined)
  assert.equal(f.calls[1].options.clearContext, true)
  assert.equal(f.calls[1].options.images, undefined)
  assert.equal(f.reads.length, 1)
  assert.match(f.calls[1].prompt, /图片附件 image-1 已卸载/)
  assert.match(f.calls[1].prompt, /Describe:/)
})

test.each(['compaction', 'reset'] as const)('cumulative image history can request offloading and recover when %s replays the full history', async scenario => {
  const f = fixture()
  const messages: NonNullable<GenerateOptions['messages']> = []
  const options = { model: model.id, sessionId: 'cumulative-pictures' }
  for (let index = 0; index <= MAX_INPUT_IMAGES; index++) {
    messages.push({ role: 'user', content: [picture(String(index))] })
    assert.equal(failure(await collect(f.adapter.stream({ ...options, messages: [...messages] }))), undefined)
    assert.equal(f.calls[index].options.images?.length, 1)
    messages.push(reply)
  }
  assert.equal(f.reads.length, MAX_INPUT_IMAGES + 1)
  const previous = f.conversations.get(options.sessionId, account)
  const replay = { ...options, messages, ...(scenario === 'compaction' ? { purpose: 'compaction' } : { system: 'Reset the upstream context.' }) }
  const rejected = await collect(f.adapter.stream(replay))
  assert.equal(failure(rejected), 'IMAGE_OFFLOAD_REQUIRED')
  assert.equal(failureDetail(rejected)?.offloadImages, 1)
  assert.equal(f.calls.length, MAX_INPUT_IMAGES + 1)
  assert.equal(f.reads.length, MAX_INPUT_IMAGES + 1)
  assert.deepEqual(f.conversations.get(options.sessionId, account), previous, 'a local image budget failure must preserve the proven conversation prefix')

  const offloaded = messages.map((message, index) => index === 0 ? { ...message, content: [{ ...picture('0'), offloaded: true }] } : message)
  const recovered = await collect(f.adapter.stream({ ...replay, messages: offloaded }))
  assert.equal(failure(recovered), undefined)
  assert.equal(f.calls.at(-1)?.options.images?.length, MAX_INPUT_IMAGES)
  assert.equal(f.reads.length, MAX_INPUT_IMAGES * 2 + 1)
  assert.deepEqual(f.calls.at(-1)?.options.images?.map(image => image.name), Array.from({ length: MAX_INPUT_IMAGES }, (_, index) => `image-${index + 2}`))
  assert.match(f.calls.at(-1)!.prompt, /图片附件 image-1 已卸载/)
  if (scenario === 'reset') assert.equal(f.calls.at(-1)?.options.clearContext, true)
})

test('an oversized incremental suffix requests enough oldest images to offload for the full retry', async () => {
  const f = fixture()
  const options = { model: model.id, sessionId: 'oversized-image-suffix' }
  const history: NonNullable<GenerateOptions['messages']> = [{ role: 'user', content: [picture('0'), picture('1')] }]
  await collect(f.adapter.stream({ ...options, messages: history }))
  const previous = f.conversations.get(options.sessionId, account)
  const messages = [...history, reply, { role: 'user', content: Array.from({ length: MAX_INPUT_IMAGES + 1 }, (_, index) => picture(String(index + 2))) }]
  const rejected = await collect(f.adapter.stream({ ...options, messages }))
  assert.equal(failure(rejected), 'IMAGE_OFFLOAD_REQUIRED')
  assert.equal(failureDetail(rejected)?.offloadImages, 3, 'the host offloads from the oldest overall images, including the two already in the proven prefix')
  assert.equal(f.calls.length, 1)
  assert.equal(f.reads.length, 2)
  assert.deepEqual(f.conversations.get(options.sessionId, account), previous)

  let imageIndex = 0
  const offloaded = messages.map(message => ({ ...message, content: typeof message.content === 'string' ? message.content : message.content.map(block =>
    block.type === 'image' && imageIndex++ < 3 ? { ...block, offloaded: true } : block) }))
  const recovered = await collect(f.adapter.stream({ ...options, messages: offloaded }))
  assert.equal(failure(recovered), undefined)
  assert.equal(f.calls[1].options.clearContext, true)
  assert.equal(f.calls[1].options.images?.length, MAX_INPUT_IMAGES)
  assert.deepEqual(f.calls[1].options.images?.map(image => image.name), Array.from({ length: MAX_INPUT_IMAGES }, (_, index) => `image-${index + 4}`))
  assert.equal(f.reads.length, MAX_INPUT_IMAGES + 2)
})

test('a rejected incremental continuation reattaches full-history images for its single fresh retry', async () => {
  const f = fixture()
  await collect(f.adapter.stream(first))
  let attempts = 0
  const retryImages: WorkChatOptions['images'][] = []
  f.client.streamWorkChat = async function* (_prompt, options) {
    retryImages.push(options.images)
    if (++attempts === 1) throw new WorkRequestError(new DoubaoError('rejected', 'INVALID_REQUEST', 400, 710020202), { promptBytes: 20, toolCount: 0 })
    yield { text: 'Recovered' }; yield { done: true }
  }
  const chunks = await collect(f.adapter.stream({ ...first, messages: [...first.messages!, reply, { role: 'user', content: 'Continue.' }] }))
  assert.equal(failure(chunks), undefined)
  assert.equal(attempts, 2)
  assert.equal(retryImages[0], undefined)
  assert.equal(retryImages[1]?.length, 1)
})

test('a rejected incremental continuation requests offloading when its fresh retry needs too many historical images', async () => {
  const f = fixture()
  const messages: NonNullable<GenerateOptions['messages']> = []
  const options = { model: model.id, sessionId: 'rejected-cumulative-pictures' }
  for (let index = 0; index <= MAX_INPUT_IMAGES; index++) {
    messages.push({ role: 'user', content: [picture(String(index))] })
    await collect(f.adapter.stream({ ...options, messages: [...messages] }))
    messages.push(reply)
  }
  let attempts = 0
  f.client.streamWorkChat = async function* (_prompt, request) {
    attempts++
    if (attempts === 1) {
      assert.equal(request.images, undefined)
      throw new WorkRequestError(new DoubaoError('rejected', 'INVALID_REQUEST', 400, 710020202), { promptBytes: 20, toolCount: 0 })
    }
    assert.equal(request.images?.length, MAX_INPUT_IMAGES)
    yield { text: 'Recovered' }; yield { done: true }
  }
  messages.push({ role: 'user', content: 'Continue.' })
  const rejected = await collect(f.adapter.stream({ ...options, messages }))
  assert.equal(failure(rejected), 'IMAGE_OFFLOAD_REQUIRED')
  assert.equal(failureDetail(rejected)?.offloadImages, 1)
  assert.equal(attempts, 1, 'the fresh retry must check its image budget before sending a second request')
  assert.equal(f.reads.length, MAX_INPUT_IMAGES + 1)

  const offloaded = messages.map((message, index) => index === 0 ? { ...message, content: [{ ...picture('0'), offloaded: true }] } : message)
  assert.equal(failure(await collect(f.adapter.stream({ ...options, messages: offloaded }))), undefined)
  assert.equal(attempts, 2)
  assert.equal(f.reads.length, MAX_INPUT_IMAGES * 2 + 1)
})

test.each(['unsupported', 'oversize'])('an %s image returned by Harness fails before the next attachment read and leaves the prefix intact', async mode => {
  const f = fixture()
  await collect(f.adapter.stream(first))
  const before = f.conversations.get(first.sessionId!, account)
  let reads = 0
  const retry = fixture({ conversations: f.conversations, attachments: () => ({
    readImageRequest: async () => {
      reads++
      return mode === 'unsupported' ? { data: new Uint8Array(1), mediaType: 'image/unknown' }
        : { data: new Uint8Array(MAX_INPUT_IMAGE_BYTES + 1), mediaType: 'image/png' }
    },
  }) })
  const rows = await collect(retry.adapter.stream({ ...first, messages: [...first.messages!, reply, { role: 'user', content: [picture('second'), picture('third')] }] }))
  assert.equal(failure(rows), 'INVALID_IMAGE')
  assert.equal(retry.calls.length, 0)
  assert.equal(reads, 1)
  assert.deepEqual(f.conversations.get(first.sessionId!, account), before)
})

test('local image rejection cannot start a project lookup or create a project', async () => {
  let projects = 0
  const f = fixture({ resolveProject: async () => { projects++; return { projectId: '101' } } })
  const rows = await collect(f.adapter.stream({ ...first, messages: [{ role: 'user', content: [{ type: 'image' }] }] }))
  assert.equal(failure(rows), 'INVALID_IMAGE')
  assert.equal(f.calls.length, 0)
  assert.equal(projects, 0)
})

test.each(['readImageRequest', 'readImage'] as const)('cancelling a stalled %s releases both leases before the host returns', async method => {
  let started!: () => void, unblock!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const stalled = new Promise<void>(resolve => { unblock = resolve })
  const controller = new AbortController()
  const f = fixture({ attachments: () => ({ [method]: async () => {
    started()
    await stalled
    return { data: new Uint8Array([7]), mediaType: 'image/png' }
  } }) })
  const pending = collect(f.adapter.stream({ ...first, signal: controller.signal }))
  await reading
  controller.abort()
  try {
    const result = await Promise.race([pending, new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)))])
    assert.ok(result, 'a host that ignores cancellation must not block abort')
    assert.equal(failure(result), 'ABORTED')
    assert.equal(f.calls.length, 0)
    assert.equal(failure(await collect(f.adapter.stream({ ...first, messages: [{ role: 'user', content: 'retry' }] }))), undefined)
    assert.equal(f.calls.length, 1)
  } finally { unblock(); await pending }
})

test.each(['readImageRequest', 'readImage'] as const)('a batch of %s reads has one deadline and cannot strand either lease', async method => {
  vi.useFakeTimers()
  let unblock!: () => void
  const stalled = new Promise<void>(resolve => { unblock = resolve })
  const signals: AbortSignal[] = []
  const f = fixture({ attachments: () => ({ [method]: async (...args: unknown[]) => {
    signals.push(args.at(-1) as AbortSignal)
    if (signals.length === 1) await new Promise(resolve => setTimeout(resolve, 45_000))
    else await stalled // Older hosts may ignore cancellation.
    return { data: new Uint8Array([7]), mediaType: 'image/png' }
  } }) })
  try {
    const pending = collect(f.adapter.stream({ ...first, messages: [{ role: 'user', content: [picture(), picture('second'), picture('third')] }] }))
    await vi.advanceTimersByTimeAsync(59_999)
    assert.equal(signals.length, 2)
    assert.equal(signals[1].aborted, false)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(signals[1].aborted, true)
    const error = failureDetail(await pending)
    assert.equal(error?.code, 'IMAGE_READ_TIMEOUT')
    assert.equal(error?.status, 504)
    assert.match(error!.message, /本地图片附件超时.*60 秒/)
    assert.equal(f.calls.length, 0)
    assert.equal(failure(await collect(f.adapter.stream({ ...first, messages: [{ role: 'user', content: 'retry' }] }))), undefined)
    unblock()
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(f.calls.length, 1)
    assert.equal(signals.length, 2)
    assert.equal(vi.getTimerCount(), 0)
  } finally { unblock(); vi.useRealTimers() }
})

test('cancellation before the attachment deadline wins and clears the timer', async () => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController()
    const f = fixture({ attachments: () => ({ readImageRequest: async (_ref: unknown, _target: unknown, signal: AbortSignal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true })),
    }) })
    const pending = collect(f.adapter.stream({ ...first, signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(59_999)
    controller.abort()
    assert.equal(failure(await pending), 'ABORTED')
    assert.equal(f.calls.length, 0)
    assert.equal(vi.getTimerCount(), 0)
    assert.equal(failure(await collect(fixture().adapter.stream(first))), undefined)
    assert.equal(vi.getTimerCount(), 0)
  } finally { vi.useRealTimers() }
})

test.each(['attachment', 'project'] as const)('account removal during %s loading stops the pending generation', async phase => {
  let current = true, lookups = 0
  const f = fixture({
    isAccountCurrent: () => current,
    attachments: () => ({ readImageRequest: async () => {
      if (phase === 'attachment') current = false
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    } }),
    resolveProject: async () => { lookups++; current = false; return { projectId: '123' } },
  })
  assert.equal(failure(await collect(f.adapter.stream(first))), 'ACCOUNT_CHANGED')
  assert.equal(lookups, phase === 'attachment' ? 0 : 1)
  assert.equal(f.calls.length, 0)
})

test.each(['prepare', 'stream'] as const)('a prepared generation honours cancellation from %s', async phase => {
  const f = fixture()
  const prepare = new AbortController(), stream = new AbortController()
  const call = await f.adapter.prepareCall('doubao', model.id, prepare.signal)
  if (phase === 'prepare') prepare.abort()
  else stream.abort()
  assert.equal(failure(await collect(call.stream({ ...first, signal: stream.signal }))), 'ABORTED')
  assert.equal(f.reads.length, 0)
  assert.equal(f.calls.length, 0)
})
