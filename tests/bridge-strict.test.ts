import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type DoubaoClientOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { imageCrc32 } from '../src/doubao/image-input.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-strict-session', userAgent: 'Offline strict fixture', query: { aid: 'fixture-app', device_id: 'fixture-device' }, capturedAt: '2026-12-07' }
const identity = { userId: 'fixture-user' }
const model: ModelConfig = { id: 'fixture-model', modelItemKey: 'fixture-model', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: true, reasoning: false, tools: true, thinking: 'disabled' }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const answer = frame('STREAM_CHUNK', { block_type: 10000, block_id: 'fixture-answer', content: { text_block: { text: 'OK' } } }) + frame('SSE_REPLY_END', { end_type: 3 })
const accepted = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'fixture-conversation' }, query_list: [{ question_id: 'fixture-question' }] })
const identityPayload = { code: 0, data: { name: 'Offline', user_id_str: identity.userId } }
const quotaPayload = { code: 0, data: { window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 4, total_amount: '100', used_amount: '3' }] }] } } }
const modelsPayload = { code: 0, data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { model_list: { item_list: [{ model_item_key: model.modelItemKey, name: model.name, default_mode: '3' }] } } } }] } }
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const result: WorkStreamEvent[] = []; for await (const event of stream) result.push(event); return result }
const jsonResult = (payload: unknown) => ({ status: 200, text: JSON.stringify(payload) })

function fixture() {
  const state = { available: true, officialUser: identity.userId, identityValid: true, direct: 0, ensured: 0, streamed: 0, checked: 0,
    requests: [] as Array<{ path: string; body?: Record<string, any>; protocol?: string }> }
  const transport: BridgeTransport = {
    available: async () => state.available,
    ensure: async () => { state.ensured++; return state.available },
    json: async (url, body, _port, _signal, protocol) => {
      const path = new URL(url).pathname
      if (path === PATHS.identity) {
        state.checked++
        return state.identityValid ? jsonResult({ code: 0, data: { name: 'Offline', user_id_str: state.officialUser } }) : { status: 200, text: 'invalid private response' }
      }
      state.requests.push({ path, ...(body ? { body: JSON.parse(body) } : {}), protocol })
      if (path === PATHS.quota) return jsonResult(quotaPayload)
      if (path === PATHS.models) return jsonResult(modelsPayload)
      if (path === PATHS.projectList) return jsonResult({ status_code: 0, downlink_body: { list_projects_downlink_body: { projects: [{ project_id: 'fixture-project', name: 'Alpha', status: 1 }] } } })
      if (path === PATHS.projectCreate) return jsonResult({ status_code: 0, downlink_body: { create_project_downlink_body: { project: { project_id: 'created-project', name: 'Beta' } } } })
      if (path === PATHS.ack) return jsonResult({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } })
      if (path === PATHS.breakStream) return jsonResult({ status_code: 0 })
      throw new Error(`unexpected signed request ${path}`)
    },
    stream: async function* (url, body) {
      state.streamed++
      state.requests.push({ path: new URL(url).pathname, body: JSON.parse(body) })
      yield answer
    },
  }
  const options: DoubaoClientOptions = { session, identity, bridge: true, bridgeTransport: transport,
    fetch: async () => { state.direct++; throw new Error('unsigned account request must not be sent') },
  }
  return { state, transport, options, client: () => new DoubaoClient(options) }
}

const operations = ['identity', 'quota', 'models', 'projects', 'create-project', 'chat'] as const
type Operation = typeof operations[number]
function operate(client: DoubaoClient, operation: Operation): Promise<unknown> {
  if (operation === 'identity') return client.getIdentity()
  if (operation === 'quota') return client.getQuota()
  if (operation === 'models') return client.listModels()
  if (operation === 'projects') return client.listProjects(new AbortController().signal)
  if (operation === 'create-project') return client.createProject('Beta', new AbortController().signal)
  return collect(client.streamWorkChat('offline', { model, requestMode: 'chat' }))
}

test.each(operations)('strict %s uses a fresh client without an unsigned probe or a restart dialog for background work', async operation => {
  const f = fixture()
  const result = await operate(f.client(), operation)
  if (operation === 'identity') assert.deepEqual(result, { nickname: 'Offline', userId: identity.userId })
  if (operation === 'quota') assert.equal((result as Awaited<ReturnType<DoubaoClient['getQuota']>>).available, 97)
  if (operation === 'models') assert.equal((result as ModelConfig[])[0].modelItemKey, model.modelItemKey)
  assert.equal(f.state.direct, 0)
  if (operation === 'identity') assert.equal(f.state.checked, 1, 'account info reuses the response already verified for this request')
  else assert.ok(f.state.checked >= 1)
  assert.equal(f.state.ensured, operation === 'chat' ? 1 : 0)
  for (const request of f.state.requests.filter(request => request.path.startsWith('/im/'))) assert.equal(request.protocol, 'im')
})

test('manual model discovery prepares the signing bridge before reading the catalog', async () => {
  const f = fixture()
  const result = await f.client().listModels({ prepareBridge: true })
  assert.equal((result as ModelConfig[])[0].modelItemKey, model.modelItemKey)
  assert.equal(f.state.ensured, 1)
  assert.equal(f.state.checked, 1)
  assert.deepEqual(f.state.requests.map(request => request.path), [PATHS.models])
  assert.equal(f.state.direct, 0)
})

test('manual quota refresh prepares the signing bridge before reading the allowance', async () => {
  const f = fixture()
  const result = await f.client().getQuota({ prepareBridge: true })
  assert.equal(result.available, 97)
  assert.equal(f.state.ensured, 1)
  assert.equal(f.state.checked, 1)
  assert.deepEqual(f.state.requests.map(request => request.path), [PATHS.quota])
  assert.equal(f.state.direct, 0)
})

test.each(['cancel', 'timeout'] as const)('%s interrupts an unavailable transport check even if the probe ignores its signal', async reason => {
  vi.useFakeTimers()
  const f = fixture(), controller = new AbortController()
  let probe: AbortSignal | undefined, finish!: (ready: boolean) => void
  f.transport.available = async (_port, signal?: AbortSignal) => { probe = signal; return new Promise<boolean>(resolve => { finish = resolve }) }
  const client = new DoubaoClient({ ...f.options, timeoutMs: 50 })
  let settled = false
  const run = client.getQuota({ signal: controller.signal }).catch(error => { settled = true; return error })
  try {
    await vi.advanceTimersByTimeAsync(0)
    if (reason === 'cancel') controller.abort()
    await vi.advanceTimersByTimeAsync(reason === 'cancel' ? 0 : 50)
    assert.equal(probe?.aborted, true)
    assert.equal(settled, true)
    assert.equal(reason === 'cancel' ? (await run).name : (await run).code, reason === 'cancel' ? 'AbortError' : 'TIMEOUT')
    assert.equal(f.state.checked, 0)
  } finally { finish(true); await run; vi.useRealTimers() }
})

test('a local pause before bridge preparation reports the request shape without starting the transport', async () => {
  const f = fixture(), accountId = randomUUID(), scheduler = getAccountScheduler(accountId)
  const pause = new DoubaoError('本地暂停', 'RISK_CHALLENGE', 429, undefined, true)
  scheduler.pause(pause)
  try {
    const client = new DoubaoClient({ ...f.options, accountId })
    await assert.rejects(collect(client.streamWorkChat('中文', {
      model, requestMode: 'chat', requestKind: 'harness', reasoningEffort: '3', clearContext: true,
      conversation: { conversationId: 'offline' }, declaredTools: [{ type: 'function', function: { name: 'read_file' } }],
    })), error => {
      assert.ok(error instanceof WorkRiskDiagnosticError)
      assert.equal(error.code, pause.code)
      assert.equal(error.local, true)
      assert.deepEqual(error.diagnostics, { kind: 'harness', requestMode: 'chat', promptBytes: 6, toolCount: 1,
        effort: '3', continued: true, clearContext: true, riskSource: 'local-block' })
      return true
    })
    assert.equal(scheduler.pauseReason, pause)
    assert.equal(scheduler.retryAt, undefined)
    assert.equal(f.state.ensured + f.state.checked + f.state.streamed + f.state.direct, 0)
    assert.deepEqual(f.state.requests, [])
  } finally { resetAccountScheduler(accountId) }
})

test.each(['before-start', 'prepare', 'availability', 'dispatch'] as const)('a cooldown at %s cannot resume an earlier generation after expiry', async stage => {
  vi.useFakeTimers()
  const f = fixture(), accountId = randomUUID(), scheduler = getAccountScheduler(accountId)
  const block = () => { scheduler.backoff(); vi.advanceTimersByTime(10_000) }
  if (stage === 'before-start') scheduler.backoff()
  if (stage === 'prepare') f.transport.ensure = async () => { block(); return true }
  if (stage === 'availability') f.transport.available = async () => { block(); return true }
  f.transport.stream = async function* (_url, _body, _port, _signal, _response, _userId, onDispatch) {
    if (stage === 'dispatch') block()
    onDispatch?.()
    f.state.streamed++
    yield answer
  }
  try {
    const client = new DoubaoClient({ ...f.options, accountId })
    await assert.rejects(client.testModel(model), { code: 'REQUEST_COOLDOWN', local: true })
    if (stage === 'before-start') assert.equal(f.state.ensured, 0)
    assert.equal(f.state.streamed, 0)
    assert.equal(scheduler.pauseReason, undefined)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(operations.flatMap(operation => (['unavailable', 'other-account', 'invalid-identity'] as const).map(failure => ({ operation, failure }))))(
  'strict $operation stops locally for $failure and never falls back to unsigned transport', async ({ operation, failure }) => {
    const f = fixture()
    if (failure === 'unavailable') f.state.available = false
    if (failure === 'other-account') f.state.officialUser = 'another-account'
    if (failure === 'invalid-identity') f.state.identityValid = false
    const expected = { unavailable: 'BRIDGE_UNAVAILABLE', 'other-account': 'BRIDGE_ACCOUNT_MISMATCH', 'invalid-identity': 'BRIDGE_IDENTITY_UNCONFIRMED' }[failure]
    await assert.rejects(operate(f.client(), operation), error => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, expected)
      assert.equal(error.local, true)
      assert.doesNotMatch(error.message, /private|fixture-user|another-account|https:/)
      return true
    })
    assert.equal(f.state.direct, 0)
    assert.equal(f.state.streamed, 0)
    assert.deepEqual(f.state.requests, [])
  },
)

test('strict signing rechecks the desktop account before every later operation', async () => {
  const f = fixture(), client = f.client()
  await client.getQuota()
  f.state.officialUser = 'another-account'
  await assert.rejects(client.listModels(), { code: 'BRIDGE_ACCOUNT_MISMATCH', local: true })
  assert.deepEqual(f.state.requests.map(request => request.path), [PATHS.quota])
  assert.equal(f.state.direct, 0)
})

test.each([
  { label: 'a different account', userId: 'another-account', code: 'BRIDGE_ACCOUNT_MISMATCH' },
  { label: 'a missing ID', userId: undefined, code: 'BRIDGE_IDENTITY_UNCONFIRMED' },
  { label: 'an empty ID', userId: '', code: 'BRIDGE_IDENTITY_UNCONFIRMED' },
  { label: 'an oversized ID', userId: 'x'.repeat(201), code: 'BRIDGE_IDENTITY_UNCONFIRMED' },
  { label: 'control characters in the ID', userId: 'private\naccount', code: 'BRIDGE_IDENTITY_UNCONFIRMED' },
  { label: 'an unsafe numeric ID', userId: Number.MAX_SAFE_INTEGER + 1, code: 'BRIDGE_IDENTITY_UNCONFIRMED' },
])('a nameless identity with $label still blocks quota and chat', async ({ userId, code }) => {
  const f = fixture(), original = f.transport.json
  f.transport.json = async (...args) => new URL(args[0]).pathname === PATHS.identity
    ? jsonResult({ code: 0, data: { user_id_str: userId } })
    : original(...args)
  for (const operation of ['quota', 'chat'] as const) {
    await assert.rejects(operate(f.client(), operation), { code, local: true })
  }
  assert.equal(f.state.direct, 0)
  assert.equal(f.state.streamed, 0)
  assert.deepEqual(f.state.requests, [])
})

test('signed project status_code verification pauses every later entry for the same account', async () => {
  vi.useFakeTimers()
  const f = fixture(), accountId = randomUUID(), original = f.transport.json
  f.transport.json = async (...args) => {
    const path = new URL(args[0]).pathname
    if (path === PATHS.projectList) {
      f.state.requests.push({ path, body: JSON.parse(args[1]!), protocol: args[4] })
      return jsonResult({ status_code: 710022004, decision: { type: 'verify' }, status_desc: 'private upstream details' })
    }
    return original(...args)
  }
  const options = { ...f.options, accountId }
  try {
    await assert.rejects(new DoubaoClient(options).listProjects(new AbortController().signal), error => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, 'RISK_CHALLENGE')
      assert.equal(error.upstreamCode, 710022004)
      assert.equal(error.local, false)
      assert.doesNotMatch(error.message, /private/)
      return true
    })
    const checks = f.state.checked
    await assert.rejects(new DoubaoClient(options).getQuota(), { code: 'REQUEST_COOLDOWN', local: true })
    await vi.advanceTimersByTimeAsync(10_000)
    await assert.rejects(new DoubaoClient(options).listModels(), { code: 'RISK_CHALLENGE', local: true })
    assert.equal(f.state.checked, checks, 'paused clients do not make even an identity verification request')
    assert.deepEqual(f.state.requests.map(request => request.path), [PATHS.projectList])
    assert.equal(f.state.direct, 0)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test('a missing saved account identity stops strict requests before business dispatch', async () => {
  const f = fixture()
  const client = new DoubaoClient({ ...f.options, identity: undefined })
  await assert.rejects(client.getQuota(), { code: 'BRIDGE_IDENTITY_UNCONFIRMED', local: true })
  assert.equal(f.state.direct, 0)
  assert.deepEqual(f.state.requests, [])
})

test('a strict JSON connection failure reports a local bridge error and leaves the account scheduler usable', async () => {
  const f = fixture(), accountId = randomUUID()
  const original = f.transport.json
  f.transport.json = async (...args) => {
    if (new URL(args[0]).pathname === PATHS.identity) return original(...args)
    throw new Error('private endpoint connection failed')
  }
  try {
    await assert.rejects(new DoubaoClient({ ...f.options, accountId }).getQuota(), error => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, 'BRIDGE_TRANSPORT')
      assert.equal(error.local, true)
      assert.doesNotMatch(error.message, /private|endpoint/)
      return true
    })
    assert.equal(f.state.direct, 0)
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
  } finally { resetAccountScheduler(accountId) }
})

test('strict signed generation failures are never replayed through another transport', async () => {
  const f = fixture()
  f.transport.stream = async function* () { f.state.streamed++; throw new Error('private accepted generation disconnected') }
  await assert.rejects(collect(f.client().streamWorkChat('offline', { model, requestMode: 'chat' })), error => error instanceof DoubaoError && ['BRIDGE_TRANSPORT', 'TRANSPORT'].includes(error.code))
  assert.equal(f.state.streamed, 1)
  assert.equal(f.state.direct, 0)
})

test('strict task ACK polling uses the signed transport and the accepted key', async () => {
  const f = fixture()
  const events = await collect(f.client().streamWorkChat('offline task', { model, requestMode: 'task' }))
  const chat = f.state.requests.find(request => request.path === PATHS.chat)!
  const poll = f.state.requests.find(request => request.path === PATHS.ack)!
  assert.deepEqual(poll.body?.msg_ids, [`${chat.body!.option.unique_key}:fixture-device:fixture-app:message:0`])
  assert.equal(events.at(-1)?.done, true)
  assert.equal(f.state.direct, 0)
})

test('strict native task command upload and completion share the signed transport', async () => {
  const f = fixture(), original = f.transport.json
  f.transport.json = async (...args) => {
    const path = new URL(args[0]).pathname
    if (path === PATHS.ack || path === PATHS.upload || path === PATHS.complete) {
      f.state.requests.push({ path, body: JSON.parse(args[1]!) })
      return jsonResult(path === PATHS.ack ? { code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'fixture.txt', content: 'offline' }] }) } } }] } } : { code: 0 })
    }
    return original(...args)
  }
  const events = await collect(f.client().streamWorkChat('offline task', { model, requestMode: 'task', declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.length, 1)
  assert.deepEqual(f.state.requests.map(request => request.path), [PATHS.chat, PATHS.ack, PATHS.upload, PATHS.complete])
  assert.equal(f.state.direct, 0)
})

test.each(['bridge-loss', 'account-switch'] as const)('cancelling an accepted strict generation after %s never sends an unsigned stop', async failure => {
  const f = fixture()
  f.transport.stream = async function* (_url, _body, _port, signal) {
    f.state.streamed++
    yield accepted
    await new Promise<void>((_resolve, reject) => {
      const abort = () => reject(signal?.reason ?? new DOMException('cancelled', 'AbortError'))
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
    })
  }
  const iterator = f.client().streamWorkChat('offline', { model, requestMode: 'chat' })
  assert.equal((await iterator.next()).value?.conversationId, 'fixture-conversation')
  if (failure === 'bridge-loss') f.state.available = false
  else f.state.officialUser = 'another-account'
  // End the consumer while it is suspended at a yielded ACK.
  await iterator.return(undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(f.state.direct, 0)
  assert.ok(f.state.requests.every(request => request.path !== PATHS.breakStream))
})

test('an accepted strict generation sends its stop through the signed IM protocol', async () => {
  const f = fixture()
  f.transport.stream = async function* () { f.state.streamed++; yield accepted }
  const iterator = f.client().streamWorkChat('offline', { model, requestMode: 'chat' })
  await iterator.next()
  await iterator.return(undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  const stop = f.state.requests.find(request => request.path === PATHS.breakStream)
  assert.equal(stop?.protocol, 'im')
  assert.equal(stop?.body?.cmd, 2240)
  assert.equal(f.state.direct, 0)
})

test('explicit bridge:false stops locally instead of sending unsigned account requests', async () => {
  let direct = 0
  const client = new DoubaoClient({ session, identity, bridge: false, fetch: async () => { direct++; return Response.json(identityPayload) } })
  await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === 'BRIDGE_DISABLED' && error.local)
  assert.equal(direct, 0)
})

test('a deprecated fallback policy stays strict when the bridge is unavailable', async () => {
  const f = fixture()
  f.state.available = false
  const client = new DoubaoClient({ ...f.options, bridgePolicy: 'fallback', fetch: async () => { f.state.direct++; return Response.json(identityPayload) } })
  await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === 'BRIDGE_UNAVAILABLE' && error.local)
  assert.equal(f.state.direct, 0)
})

test('strict image preparation is signed while storage requests retain their own temporary authorization', async () => {
  const f = fixture(), original = f.transport.json
  const image = { data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png', name: 'fixture.png' }
  const storage: string[] = []
  f.transport.json = async (...args) => {
    const path = new URL(args[0]).pathname
    if (path === '/alice/resource/prepare_upload') {
      f.state.requests.push({ path, body: JSON.parse(args[1]!) })
      return jsonResult({ code: 0, data: { service_id: 'fixture-service', upload_auth_token: { access_key: 'fixture-access', secret_key: 'fixture-secret', session_token: 'fixture-token' } } })
    }
    return original(...args)
  }
  const client = new DoubaoClient({ ...f.options, fetch: async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers), action = url.searchParams.get('Action')
    assert.equal(headers.get('cookie'), null, 'storage must never borrow the saved account cookie')
    storage.push(action ?? url.pathname)
    if (action === 'ApplyImageUpload') {
      assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /)
      return Response.json({ Result: { UploadAddress: { StoreInfos: [{ StoreUri: 'fixture/image.png', Auth: 'fixture-binary-auth' }], UploadHosts: ['tos.byteimg.com'], SessionKey: 'fixture-commit' } } })
    }
    if (action === 'CommitImageUpload') {
      assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /)
      return Response.json({ Result: { Results: [{ Uri: 'fixture/image.png', UriStatus: 2000 }] } })
    }
    assert.equal(url.origin, 'https://tos.byteimg.com')
    assert.equal(headers.get('authorization'), 'fixture-binary-auth')
    assert.equal(headers.get('content-crc32'), imageCrc32(image.data))
    return Response.json({ code: 2000 })
  } })
  await collect(client.streamWorkChat('offline image', { model, requestMode: 'chat', images: [image] }))
  assert.deepEqual(storage, ['ApplyImageUpload', '/upload/v1/fixture/image.png', 'CommitImageUpload'])
  assert.deepEqual(f.state.requests.map(request => request.path), ['/alice/resource/prepare_upload', PATHS.chat])
})

test.each((['availability', 'identity'] as const).flatMap(stage => (['pause', 'cooldown'] as const).map(block => ({ stage, block }))))(
  'strict admission rechecks a shared $block after awaiting $stage and never dispatches the business request', async ({ stage, block }) => {
    const f = fixture(), accountId = randomUUID()
    let announce!: () => void, release!: () => void
    const checking = new Promise<void>(resolve => { announce = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    if (stage === 'availability') f.transport.available = async () => { announce(); await gate; return true }
    else {
      const original = f.transport.json
      f.transport.json = async (...args) => {
        if (new URL(args[0]).pathname === PATHS.identity) { announce(); await gate }
        return original(...args)
      }
    }
    try {
      const client = new DoubaoClient({ ...f.options, accountId })
      const pending = assert.rejects(client.getQuota(), { code: block === 'pause' ? 'RISK_CHALLENGE' : 'REQUEST_COOLDOWN', local: true })
      await checking
      const scheduler = getAccountScheduler(accountId)
      if (block === 'pause') scheduler.pause(new DoubaoError('此前安全校验后本地暂停。', 'RISK_CHALLENGE', 429, undefined, true))
      else scheduler.backoff()
      release()
      await pending
      assert.equal(f.state.direct, 0)
      assert.deepEqual(f.state.requests, [], 'a request admitted before the pause must not dispatch after its asynchronous signer checks')
    } finally { release(); resetAccountScheduler(accountId) }
  },
)

test.each(['cancel', 'session-update'] as const)('a signed project JSON rejection arriving after %s cannot cool or pause the account', async interruption => {
  const f = fixture(), accountId = randomUUID(), controller = new AbortController(), original = f.transport.json
  let announce!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { announce = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  f.transport.json = async (...args) => {
    if (new URL(args[0]).pathname !== PATHS.projectList) return original(...args)
    announce()
    await gate
    return { status: 429, text: JSON.stringify({ status_code: 710022004, decision: { type: 'verify' } }) }
  }
  try {
    const client = new DoubaoClient({ ...f.options, accountId })
    const pending = assert.rejects(client.listProjects(controller.signal), interruption === 'cancel'
      ? { name: 'AbortError' }
      : { code: 'ACCOUNT_CHANGED', local: true })
    await started
    if (interruption === 'cancel') controller.abort()
    else resumeAccountScheduler(accountId)
    release()
    await pending
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable(), 'a cancelled or obsolete signed response cannot modify current account admission')
    assert.equal(f.state.direct, 0)
  } finally { release(); controller.abort(); resetAccountScheduler(accountId) }
})

test.each(['pause', 'cooldown'] as const)('stopping an accepted strict generation may bypass a shared $block while retaining signed IM transport', async block => {
  const f = fixture(), accountId = randomUUID()
  f.transport.stream = async function* () { f.state.streamed++; yield accepted }
  const iterator = new DoubaoClient({ ...f.options, accountId }).streamWorkChat('offline', { model, requestMode: 'chat' })
  try {
    await iterator.next()
    const scheduler = getAccountScheduler(accountId)
    if (block === 'pause') scheduler.pause(new DoubaoError('此前安全校验后本地暂停。', 'RISK_CHALLENGE', 429, undefined, true))
    else scheduler.backoff()
    await iterator.return(undefined)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(f.state.requests.find(request => request.path === PATHS.breakStream)?.protocol, 'im')
    assert.equal(f.state.direct, 0)
  } finally { await iterator.return(undefined); resetAccountScheduler(accountId) }
})
