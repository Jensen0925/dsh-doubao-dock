import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { ImageInputError, imageCrc32, MAX_INPUT_IMAGE_BYTES, uploadWorkImages, validateWorkImages, type WorkInputImage } from '../src/doubao/image-input.js'
import { buildWorkBody, PATHS } from '../src/doubao/protocol.js'
import type { DoubaoSessionSecret, ModelConfig } from '../src/types.js'

const session: DoubaoSessionSecret = { cookie: 'sessionid=image-private-session', userAgent: 'Image Test Browser', query: { aid: '123', device_id: '456' }, capturedAt: '2026-12-06' }
const model: ModelConfig = { id: 'vision', modelItemKey: 'vision', name: 'Vision', mode: 'work', source: 'remote', enabled: true, images: true, tools: false, reasoning: false, thinking: 'disabled', contextWindow: 128000, maxTokens: 8192 }
const image: WorkInputImage = { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), mediaType: 'image/png', name: 'test', width: 2, height: 3 }
const prepared = { code: 0, data: { service_id: 'image-service', upload_auth_token: { access_key: 'temporary-access', secret_key: 'temporary-secret', session_token: 'temporary-token' } } }
const applied = (host = 'tos-d-hl.bytedancevod.com') => ({ ResponseMetadata: {}, Result: { UploadAddress: { StoreInfos: [{ StoreUri: 'tos-cn-i-test/image.png', Auth: 'binary-auth' }], UploadHosts: [host], SessionKey: 'commit-session' } } })
const committed = { ResponseMetadata: {}, Result: { Results: [{ Uri: 'tos-cn-i-test/image.png', UriStatus: 2000 }], PluginResult: [{ ImageUri: 'tos-cn-i-test/image.png', ImageWidth: 2, ImageHeight: 3 }] } }
const collect = async (stream: AsyncIterable<unknown>) => { const events = []; for await (const event of stream) events.push(event); return events }
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

test('vision input uploads actual bytes before sending a chat attachment, without leaking session credentials to storage', async () => {
  const seen: string[] = []
  let sent: any
  const client = new DoubaoClient({ session, requestForTests: async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers)
    const action = url.searchParams.get('Action')
    seen.push(action ?? url.pathname)
    if (url.pathname === '/alice/resource/prepare_upload') {
      assert.deepEqual(JSON.parse(String(init?.body)), { tenant_id: '5', scene_id: '5', resource_type: 2 })
      assert.equal(headers.get('cookie'), session.cookie)
      return Response.json(prepared)
    }
    if (action) {
      assert.equal(url.origin, 'https://www.doubao.com')
      assert.equal(url.pathname, '/top/v1')
      assert.equal(headers.get('cookie'), null)
      assert.equal(headers.get('x-amz-security-token'), 'temporary-token')
      assert.match(headers.get('authorization')!, /^AWS4-HMAC-SHA256 Credential=temporary-access\/\d{8}\/cn-north-1\/imagex\/aws4_request,/)
      if (action === 'ApplyImageUpload') assert.equal(url.searchParams.get('FileExtension'), '.png', 'ImageX requires the leading dot used by the official uploader')
      if (action === 'CommitImageUpload') assert.deepEqual(JSON.parse(String(init?.body)), { SessionKey: 'commit-session' })
      return Response.json(action === 'ApplyImageUpload' ? applied() : committed)
    }
    if (url.pathname.startsWith('/upload/v1/')) {
      assert.equal(url.hostname, 'tos-d-hl.bytedancevod.com')
      assert.equal(headers.get('cookie'), null)
      assert.equal(headers.get('authorization'), 'binary-auth')
      assert.equal(headers.get('x-amz-security-token'), null)
      assert.equal(headers.get('content-crc32'), imageCrc32(image.data))
      assert.deepEqual(init?.body, Buffer.from(image.data))
      assert.equal(init?.redirect, 'error')
      return Response.json({ code: 2000 })
    }
    assert.equal(url.pathname, PATHS.chat)
    sent = JSON.parse(String(init?.body))
    return new Response(frame('STREAM_CHUNK', { block_type: 10000, block_id: 'reply', content: { text_block: { text: 'A PNG image.' } } }) + frame('SSE_REPLY_END', { end_type: 3 }))
  } })
  const events = await collect(client.streamWorkChat('Describe this', { model, requestMode: 'chat', images: [image] }))
  assert.deepEqual(seen, ['/alice/resource/prepare_upload', 'ApplyImageUpload', '/upload/v1/tos-cn-i-test/image.png', 'CommitImageUpload', PATHS.chat])
  const blocks = sent.messages[0].content_block
  assert.deepEqual(blocks.map((block: any) => block.block_type), [10052, 10000])
  assert.equal(blocks[0].content.attachment_block.attachments[0].image.uri, 'tos-cn-i-test/image.png')
  assert.equal(blocks[0].content.attachment_block.attachments[0].image.name, 'test.png')
  assert.equal(blocks[1].content.text_block.text, 'Describe this')
  assert.ok(JSON.stringify(events).includes('A PNG image.'))
  assert.ok(!JSON.stringify(sent).includes('temporary-'))
  assert.ok(!JSON.stringify(sent).includes(Buffer.from(image.data).toString('base64')))
})

test('unsupported models and invalid images are rejected before any upload or model request', async () => {
  let requests = 0
  const client = new DoubaoClient({ session, requestForTests: async () => { requests++; throw Error('should not send') } })
  await assert.rejects(collect(client.streamWorkChat('x', { model: { ...model, images: false }, images: [image] })), (error: unknown) => error instanceof DoubaoError && error.code === 'UNSUPPORTED_IMAGE')
  await assert.rejects(collect(client.streamWorkChat('x', { model, images: [{ ...image, mediaType: 'text/html' }] })), (error: unknown) => error instanceof DoubaoError && error.code === 'INVALID_IMAGE')
  for (const images of [[{ ...image, data: new Uint8Array() }], Array(11).fill(image), [{ ...image, data: new Uint8Array(MAX_INPUT_IMAGE_BYTES + 1) }]]) assert.throws(() => validateWorkImages(images), ImageInputError)
  assert.equal(requests, 0)
})

test('image upload failures stop before chat and expose only fixed diagnostics', async () => {
  for (const stage of ['prepare', 'apply', 'binary', 'commit']) {
    let chatRequests = 0
    const client = new DoubaoClient({ session, requestForTests: async (input, init) => {
      const url = new URL(String(input)), action = url.searchParams.get('Action')
      const current = url.pathname === '/alice/resource/prepare_upload' ? 'prepare' : action === 'ApplyImageUpload' ? 'apply' : action === 'CommitImageUpload' ? 'commit' : url.pathname.startsWith('/upload/v1/') ? 'binary' : 'chat'
      if (current === 'chat') { chatRequests++; throw Error('chat should not be sent') }
      if (current === stage) return Response.json(current === 'prepare' ? { code: 0, data: {} } : current === 'binary' ? { code: 500, secret: 'temporary-secret' } : { ResponseMetadata: { Error: { Message: 'temporary-secret image-private-session' } } })
      return Response.json(current === 'prepare' ? prepared : current === 'apply' ? applied() : current === 'commit' ? committed : { code: 2000 })
    } })
    await assert.rejects(collect(client.streamWorkChat('x', { model, requestMode: 'chat', images: [image] })), (error: unknown) => error instanceof DoubaoError && error.code === 'IMAGE_UPLOAD_FAILED' && !/temporary-secret|image-private-session/.test(error.message))
    assert.equal(chatRequests, 0)
  }
})

test('storage address validation prevents external or insecure upload redirects', async () => {
  for (const host of ['localhost', '127.0.0.1', 'https://unrelated.example', 'http://tos.byteimg.com', 'https://tos.byteimg.com:444', 'https://user@tos.byteimg.com', 'https://tos.byteimg.com/path']) {
    let calls = 0
    await assert.rejects(uploadWorkImages([image], { prepare: async () => prepared, fetch: async () => { calls++; return Response.json(applied(host)) }, signal: new AbortController().signal, assertCurrent() {} }), ImageInputError)
    assert.equal(calls, 1)
  }
})

test('signed upload transport failures cannot expose temporary credentials in diagnostics', async () => {
  const client = new DoubaoClient({ session, requestForTests: async input => {
    if (new URL(String(input)).pathname === '/alice/resource/prepare_upload') return Response.json(prepared)
    throw Error('temporary-secret temporary-token image-private-session')
  } })
  await assert.rejects(collect(client.streamWorkChat('describe', { model, requestMode: 'chat', images: [image] })), error => error instanceof DoubaoError
    && error.code === 'IMAGE_UPLOAD_FAILED' && error.status === 502 && !/temporary|image-private-session/.test(error.message))
})

test('cancelling an image upload aborts binary transfer and prevents committing or chatting', async () => {
  const controller = new AbortController()
  const seen: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async (input, init) => {
    const url = new URL(String(input)), action = url.searchParams.get('Action')
    seen.push(action ?? url.pathname)
    if (url.pathname === '/alice/resource/prepare_upload') return Response.json(prepared)
    if (action === 'ApplyImageUpload') return Response.json(applied())
    controller.abort(new DOMException('cancelled', 'AbortError'))
    init?.signal?.throwIfAborted()
    throw Error('cancel must propagate')
  } })
  await assert.rejects(collect(client.streamWorkChat('x', { model, requestMode: 'chat', images: [image], signal: controller.signal })), (error: unknown) => error instanceof Error && error.name === 'AbortError')
  assert.deepEqual(seen, ['/alice/resource/prepare_upload', 'ApplyImageUpload', '/upload/v1/tos-cn-i-test/image.png'])
})

test('CRC32 uses the standard upload checksum and task input preserves attachments', () => {
  assert.equal(imageCrc32(new TextEncoder().encode('123456789')), 'cbf43926')
  const uploaded = [{ key: 'tos-cn-i-test/image.png', name: 'image.png', size: 123, width: 2, height: 3 }]
  const body: any = buildWorkBody('describe', { model, images: uploaded, runtimeRoot: '/private/runtime', deviceId: 'device', aid: '123', clientEnvId: 'env' })
  assert.equal(body.messages[0].content_block[0].content.attachment_block.attachments[0].type, 1)
  assert.equal(body.messages[0].content_block[0].content.attachment_block.attachments[0].image.uri, uploaded[0].key)
  assert.deepEqual(JSON.parse(body.option.general_task_param.task_input_json).files, [])
})

const uploadStage = (url: URL): string => url.searchParams.get('Action') ?? url.pathname
const uploadResponse = (stage: string): Response => Response.json(stage === '/alice/resource/prepare_upload' ? prepared
  : stage === 'ApplyImageUpload' ? applied() : stage === 'CommitImageUpload' ? committed : { code: 2000 })

async function uploadWithReceipt(result: Record<string, unknown>, input = image) {
  const [uploaded] = await uploadWorkImages([input], {
    prepare: async () => prepared,
    fetch: async input => {
      const stage = uploadStage(new URL(String(input)))
      return stage === 'CommitImageUpload' ? Response.json({ Result: result }) : uploadResponse(stage)
    },
    signal: new AbortController().signal, assertCurrent() {},
  })
  return uploaded
}

test('a malformed or failed commit status cannot be treated as an absent status even with a plugin URI', async () => {
  for (const UriStatus of [false, null, [], {}, '', 'failed', '2000.00000000000001', -1, 0, 2000.1, 4000]) {
    await assert.rejects(uploadWithReceipt({ ...committed.Result, Results: [{ UriStatus }] }), ImageInputError, JSON.stringify(UriStatus))
  }
})

test('commit accepts the numeric or string success code, optional status, and plugin-only results', async () => {
  for (const result of [
    { Results: [{ Uri: 'image', UriStatus: 2000 }] },
    { Results: [{ ImageUri: 'image', UriStatus: '2000' }] },
    { Results: [{ Uri: 'image' }] },
    { PluginResult: [{ ImageUri: 'image' }] },
    { PluginResult: [{ ImageUri: '  ' }], Results: [{ Uri: 'image' }] },
  ]) assert.equal((await uploadWithReceipt(result)).key, 'image')
  await assert.rejects(uploadWithReceipt({ Results: [{ Uri: ' ', UriStatus: 2000 }] }), ImageInputError)
})

test('commit dimensions must be positive safe integers with independent input fallbacks', async () => {
  for (const ImageWidth of [null, 'bad', false, 0, '0', -2, 1.5, '1.5', Number.MAX_SAFE_INTEGER + 1, 1e300]) {
    const result = { PluginResult: [{ ImageUri: 'image', ImageWidth, ImageHeight: '640' }] }
    const uploaded = await uploadWithReceipt(result)
    assert.equal(uploaded.width, image.width, JSON.stringify(ImageWidth))
    assert.equal(uploaded.height, 640)
    const missing = await uploadWithReceipt(result, { ...image, width: 0 })
    assert.equal(Object.hasOwn(missing, 'width'), false)
  }
  for (const height of [0, -1, 1.5, Number.MAX_VALUE, Infinity, NaN]) {
    const uploaded = await uploadWithReceipt({ PluginResult: [{ ImageUri: 'image', ImageWidth: 320 }] }, { ...image, height })
    assert.equal(uploaded.width, 320)
    assert.equal(Object.hasOwn(uploaded, 'height'), false)
  }
})

test('all image upload stages share the account HTTP bucket with other clients without sending cookies', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID(), start = Date.now(), starts: Array<{ stage: string; at: number }> = []
  try {
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input)), stage = uploadStage(url), headers = new Headers(init?.headers)
      starts.push({ stage, at: Date.now() - start })
      if (stage === 'ApplyImageUpload' || stage === 'CommitImageUpload' || stage.startsWith('/upload/v1/')) {
        assert.equal(headers.get('cookie'), null)
        assert.equal(headers.get('user-agent'), null)
        assert.equal(init?.redirect, 'error')
      }
      if (stage === PATHS.identity) return Response.json({ code: 0, data: { user_id_str: 'image-user', name: 'Image user' } })
      if (stage === PATHS.chat) return new Response(frame('STREAM_CHUNK', { block_type: 10000, block_id: 'reply', content: { text_block: { text: 'image reply' } } }) + frame('SSE_REPLY_END', { end_type: 3 }))
      return uploadResponse(stage)
    }
    // The five seconds spent uploading and waiting for tokens must not
    // consume even a one-second first-response budget.
    const client = new DoubaoClient({ session, accountId, requestForTests: fetcher,
      workTimeouts: { firstResponseSeconds: 1, idleSeconds: 2, totalMinutes: 1 } })
    const generated = collect(client.streamWorkChat('describe', { model, requestMode: 'chat', images: [image] }))
    await vi.advanceTimersByTimeAsync(0)
    const identity = new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity()
    await vi.advanceTimersByTimeAsync(5000)
    await Promise.all([generated, identity])
    assert.deepEqual(starts, [
      { stage: '/alice/resource/prepare_upload', at: 0 }, { stage: 'ApplyImageUpload', at: 1000 },
      { stage: PATHS.identity, at: 2000 }, { stage: '/upload/v1/tos-cn-i-test/image.png', at: 3000 },
      { stage: 'CommitImageUpload', at: 4000 }, { stage: PATHS.chat, at: 5000 },
    ])
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

const uploadRefusalStages = [
  ['ApplyImageUpload', 1000], ['/upload/v1/tos-cn-i-test/image.png', 2000], ['CommitImageUpload', 3000],
] as const

test.each(uploadRefusalStages)('%s 429 headers reject queued HTTP calls and generations, cool once, and never replay', async (rejectedStage, rejectedAt) => {
  vi.useFakeTimers()
  const accountId = randomUUID(), starts: string[] = []
  const release = acquireAccountGeneration(accountId)
  assert.equal(typeof release, 'function')
  let respond!: (response: Response) => void, cancelled = false, hold = true
  const refused = new Promise<Response>(resolve => { respond = resolve })
  try {
    const fetcher: typeof fetch = async input => {
      const stage = uploadStage(new URL(String(input)))
      starts.push(stage)
      if (stage === rejectedStage) return hold ? refused : Response.json({}, { status: 429 })
      assert.notEqual(stage, PATHS.chat, 'an upload refusal must never dispatch a model request')
      return uploadResponse(stage)
    }
    const client = new DoubaoClient({ session, accountId, requestForTests: fetcher })
    const run = () => collect(client.streamWorkChat('describe', { model, requestMode: 'chat', images: [image] }))
    const first = assert.rejects(run(), error => error instanceof DoubaoError && error.code === 'IMAGE_UPLOAD_FAILED' && error.status === 429 && error.retryAfterMs === 10000)
    await vi.advanceTimersByTimeAsync(rejectedAt)
    assert.equal(starts.at(-1), rejectedStage)
    const queuedHttp = assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), { code: 'REQUEST_COOLDOWN', retryAfterMs: 10000 })
    const queuedGeneration = assert.rejects(Promise.resolve(acquireAccountGeneration(accountId)), { code: 'REQUEST_COOLDOWN', retryAfterMs: 10000 })
    respond(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 429 }))
    await Promise.all([first, queuedHttp, queuedGeneration])
    assert.equal(cancelled, true, 'cooldown must not wait for the error body')
    let count = starts.length
    await vi.advanceTimersByTimeAsync(10000)
    assert.equal(starts.length, count, 'cooldown expiry must not replay the upload or queued work')

    hold = false
    for (const delay of [30000, 120000]) {
      const failed = assert.rejects(run(), error => error instanceof DoubaoError && error.status === 429 && error.retryAfterMs === delay)
      await vi.advanceTimersByTimeAsync(rejectedAt)
      await failed
      await assert.rejects(new DoubaoClient({ session, accountId, requestForTests: fetcher }).getIdentity(), { code: 'REQUEST_COOLDOWN', retryAfterMs: delay })
      count = starts.length
      await vi.advanceTimersByTimeAsync(delay)
      assert.equal(starts.length, count)
    }
    assert.equal(starts.filter(stage => stage === rejectedStage).length, 3, 'one explicit attempt produces exactly one refusal and escalation')
  } finally { if (typeof release === 'function') release(); resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(uploadRefusalStages)('a late %s 429 cannot cool a renewed login', async (rejectedStage, rejectedAt) => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let respond!: (response: Response) => void, oldSignal: AbortSignal | undefined, cancelled = false
  const response = new Promise<Response>(resolve => { respond = resolve })
  try {
    const old = new DoubaoClient({ session, accountId, requestForTests: async (input, init) => {
      const stage = uploadStage(new URL(String(input)))
      if (stage === rejectedStage) { oldSignal = init?.signal ?? undefined; return response }
      return uploadResponse(stage)
    } })
    const failed = assert.rejects(collect(old.streamWorkChat('describe', { model, requestMode: 'chat', images: [image] })), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    await vi.advanceTimersByTimeAsync(rejectedAt)
    assert.ok(oldSignal)
    resumeAccountScheduler(accountId)
    assert.equal(oldSignal.aborted, true)
    respond(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 429 }))
    await failed
    assert.equal(cancelled, true)
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
    let freshRequests = 0
    const fresh = new DoubaoClient({ session: { ...session, cookie: 'sessionid=renewed-image-session' }, accountId, requestForTests: async () => {
      freshRequests++
      return Response.json({ code: 0, data: { user_id_str: 'image-user', name: 'Image user' } })
    } }).getIdentity()
    await vi.advanceTimersByTimeAsync(1000)
    await fresh
    assert.equal(freshRequests, 1)
    assert.equal(getAccountScheduler(accountId).backoff().retryAfterMs, 10000, 'obsolete upload responses must not advance escalation')
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['cancel', 'timeout'] as const)('%s during image-upload admission prevents later dispatch', async mode => {
  vi.useFakeTimers()
  const accountId = randomUUID(), controller = new AbortController(), starts: string[] = []
  try {
    const client = new DoubaoClient({ session, accountId, timeoutMs: mode === 'timeout' ? 500 : 5000, requestForTests: async input => {
      const stage = uploadStage(new URL(String(input)))
      starts.push(stage)
      return uploadResponse(stage)
    } })
    const failed = assert.rejects(collect(client.streamWorkChat('describe', { model, requestMode: 'chat', images: [image], signal: controller.signal })), mode === 'cancel' ? { name: 'AbortError' } : { code: 'TIMEOUT', status: 504, phase: 'preparing', timeoutKind: 'total' })
    await vi.advanceTimersByTimeAsync(0)
    if (mode === 'cancel') controller.abort()
    await vi.advanceTimersByTimeAsync(1000)
    await failed
    assert.deepEqual(starts, ['/alice/resource/prepare_upload'])
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})
